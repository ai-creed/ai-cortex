// Which macros are those of `log` and `tracing`. They bind and define nothing, though `?x` and `%x` are syntax of their
// own.
import {
	attributesNamed,
	attributesOf,
	type FileDecls,
	type UseDecl,
} from "./declarations.js";
import { lexRust } from "./lexer.js";
import { type Known, mayLeave, rootOf } from "./macro-statements.js";
import {
	addTo,
	type ModuleGraph,
	modulesAt,
	type Target,
	textIn,
	UNKNOWN,
} from "./module-graph.js";
import { localBlocks } from "./module-imports.js";
import { isAbsent, resolveSegments } from "./module-lookup.js";
import { meaningsOf, writtenModules } from "./modules.js";
import { nodesOf } from "./nodes.js";
import { STD_CRATES } from "./prelude.js";
import { words } from "./std-table.js";
import { scopeAtOffset } from "./token-paths.js";
import { linePaths, NO_NAME } from "./use-lines.js";

const CRATES = words("log tracing");

// Those that `#[macro_use]` brings, which no line of the source names.
const BROUGHT_UNSEEN = words(
	"trace debug info warn error log event span trace_span debug_span info_span warn_span error_span",
);

const linesOf = ({ uses, localUses }: FileDecls): UseDecl[] =>
	[...uses, ...localUses].filter(({ path }) => path.length > 0);

const isName = (text: string): boolean => /^[\p{L}_]/u.test(text);

const givenBy = ({ alias, path }: UseDecl): string => alias ?? path.at(-1)!;

const isCrateLine = ({ node }: UseDecl): boolean =>
	node.type === "extern_crate_declaration";

/** A name that a line gives, or "*" for each of what `path` leads to. `line`: that of the source, if it is there. */
type Brought = {
	name: string;
	path: readonly string[];
	line?: { file: FileDecls; use: UseDecl };
};

function broughtBy(file: FileDecls, use: UseDecl): Brought[] {
	const { glob, path, node } = use;
	const line = { file, use };
	const all = { name: "*", path, line };
	if (glob) return [all];
	const one = { name: givenBy(use), path, line };
	return isCrateLine(use) &&
		attributesNamed(node, file.source, "macro_use").length > 0
		? [one, all]
		: [one];
}

/** What the lines in the calls and rules of macros may bring. */
function broughtInMacros({ source, tree }: FileDecls): Brought[] {
	const found: Brought[] = [];
	for (const node of nodesOf(tree, "macro_invocation", "macro_definition")) {
		const text = textIn(source, node);
		if (!/\b(?:use|extern)\b/u.test(text)) continue;
		const tokens = lexRust(text);
		tokens.forEach((token, i) => {
			const next = tokens[i + 1]?.text;
			if (token.text === "use" && next !== "<")
				for (const { name, path } of linePaths(tokens, i, tokens.length)) {
					const isShown = isName(name) && path.at(-2) !== NO_NAME;
					found.push({ name: isShown ? name : "*", path });
				}
			if (token.text !== "extern" || next !== "crate") return;
			const crate = tokens[i + 2]?.text ?? "";
			const path = ["", isName(crate) ? crate : NO_NAME];
			const alias = tokens[i + 3]?.text === "as" && tokens[i + 4]?.text;
			found.push({ name: "*", path }, { name: alias || path[1], path });
		});
	}
	return found;
}

/**
 * The names that start a path to one of the two crates wherever they stand: `Cargo.toml` or the lines of the repo say so,
 * and nothing in the repo has the name that is something else. `isOnly`: whether no line may bring a name unseen, where
 * the names that are given stand for the crates. Then a name counts as well that no `Cargo.toml` has.
 */
function namesIn(
	graph: ModuleGraph,
	{ roots }: Omit<Known, "isLogging">,
	brought: readonly Brought[],
	isOnly: (names: ReadonlySet<string>) => boolean,
): ReadonlySet<string> {
	const modules = writtenModules(graph);
	const declared = new Set<string>();
	const others = new Set([...roots.inside, ...modules]);
	for (const { crate } of new Set(graph.modules.map((m) => m.crate)))
		for (const [name, { package: from }] of crate?.outside ?? [])
			(CRATES.has(from) ? declared : others).add(name);
	const given = new Map<string, (string | null)[]>();
	for (const { name, path } of brought) {
		const from = path.at(-1)!;
		const isKnown =
			path.length === 1 || path[0] === "" || !mayLeave(roots, path);
		if (name !== "*" && !(isKnown && from === name))
			addTo(given, name, isKnown ? from : null);
	}
	const found = new Set<string>();
	const candidates = new Set([...declared, ...CRATES, ...given.keys()]);
	const isFound = (name: string): boolean =>
		!others.has(name) &&
		(given.has(name) || declared.has(name) || CRATES.has(name)) &&
		(given.get(name) ?? []).every((from) => from !== null && found.has(from));
	for (let size = -1; size < found.size; ) {
		size = found.size;
		for (const name of candidates) if (isFound(name)) found.add(name);
	}
	// A macro makes one up.
	const isMade = modules.has("$") || modules.has("#");
	return !isMade && isOnly(found)
		? found
		: new Set([...found].filter((name) => declared.has(name)));
}

const leadThere = (targets: readonly Target[]): boolean =>
	targets.length > 0 &&
	targets.every(
		(t) => t.kind === "outside" && !t.isGuess && CRATES.has(t.path[0]),
	);

/** What a line of the source brings, once the imports are resolved: the macro, or the module behind a glob. */
function targetsOf(
	graph: ModuleGraph,
	{ file, use }: { file: FileDecls; use: UseDecl },
): Target[] {
	const { modPath, locals } = scopeAtOffset(file, use.node.startIndex);
	return modulesAt(graph, file.file, modPath).flatMap((module) => {
		const [block] = localBlocks(graph, module, locals);
		const imports = (block ?? module).imports.filter((i) => i.use === use);
		const ns = use.glob || isCrateLine(use) ? "type" : "macro";
		return imports.length > 0
			? imports.flatMap((imp) => imp[ns] ?? [UNKNOWN])
			: [UNKNOWN];
	});
}

/** Tells the macros of `log` and `tracing` by the crate that their path, a `use` line or `Cargo.toml` leads to. */
export type Logging = {
	/** For a macro that the source calls by `path` at an offset of a file. */
	isCalled: (file: FileDecls, at: number, path: readonly string[]) => boolean;
	/** For what a macro holds: the arguments of one at an offset of a file, or those in any code of the repo. */
	inMacros: (file?: FileDecls, at?: number) => Known["isLogging"];
};

/** As long as the imports are not resolved. */
export const NOT_LOGGING: Logging = {
	isCalled: () => false,
	inMacros: () => () => false,
};

/** `graph`: with its imports resolved. */
export function loggingIn(
	graph: ModuleGraph,
	known: Omit<Known, "isLogging">,
): Logging {
	const files = [...graph.files.values()];
	const { inside, outside } = known.roots;
	const isOfStd = (path: readonly string[]): boolean => {
		const root = rootOf(path);
		const isOther = [inside, outside, known.aliases].some((s) => s.has(root));
		return STD_CRATES.has(root) && !isOther;
	};
	const mayLeadOut = (path: readonly string[]): boolean =>
		mayLeave(known.roots, path) ||
		path.some((name) =>
			[known.aliases, known.taken, outside].some((s) => s.has(name)),
		);
	const imported = new Map<FileDecls, Map<string, Brought[]>>();
	const lines: Brought[] = [];
	for (const file of files) {
		const byName = new Map<string, Brought[]>();
		imported.set(file, byName);
		for (const brought of linesOf(file).flatMap((l) => broughtBy(file, l))) {
			lines.push(brought);
			if (brought.name !== "*") addTo(byName, brought.name, brought);
		}
	}
	const linesInMacros = files.flatMap(broughtInMacros);
	const brought = [...lines, ...linesInMacros];
	const isUnseen = ({ name, path }: Brought): boolean =>
		name === "*" && !isOfStd(path) && mayLeadOut(path);
	const names = namesIn(
		graph,
		known,
		brought,
		(found) =>
			!graph.hasUnread &&
			!brought.some((b) => isUnseen(b) && !found.has(rootOf(b.path))),
	);

	const resolved = new Map<UseDecl, boolean>();
	const isFrom = ({ path, line }: Brought): boolean => {
		if (!line) return names.has(rootOf(path));
		let found = resolved.get(line.use);
		if (found === undefined) {
			found = leadThere(targetsOf(graph, line));
			resolved.set(line.use, found);
		}
		return found;
	};
	const bringsOther = (b: Brought): boolean =>
		BROUGHT_UNSEEN.has(b.name) && !isOfStd(b.path) && !isFrom(b);
	const othersInMacros = new Set(
		linesInMacros.filter(bringsOther).map(({ name }) => name),
	);
	const others = new Set(lines.filter(bringsOther).map(({ name }) => name));
	for (const { decls, source } of files)
		for (const { kind, name, node } of decls)
			if (
				kind === "function" &&
				attributesOf(node).some((a) =>
					/\bproc_macro/u.test(source.slice(a.startIndex, a.endIndex)),
				)
			)
				others.add(name);
	const hasUnseen =
		graph.hasUnread ||
		brought.some((b) => isUnseen(b) && !isFrom(b)) ||
		(names.size === 0 && !brought.some((b) => b.name === "*" && isFrom(b)));

	/** Whether the nearest line that brings the name leads to one of them; undefined where none is sure to be there. */
	const isBrought = (
		name: string,
		file: FileDecls,
		at: number,
	): boolean | undefined => {
		const lines = imported.get(file)?.get(name);
		if (!lines?.some(isFrom)) return undefined;
		let around = file.tree.rootNode.descendantForIndex(at);
		for (; around && around.type !== "mod_item"; around = around.parent) {
			const { id } = around;
			const here = lines.filter(({ line }) => line!.use.node.parent?.id === id);
			if (here.some((b) => !isFrom(b))) return false;
			const isGated = ({ line }: Brought): boolean =>
				attributesNamed(line!.use.node, file.source, "cfg").length > 0;
			if (here.length > 0 && !here.every(isGated)) return true;
		}
		return undefined;
	};
	const isBare = (name: string, file?: FileDecls, at = 0): boolean => {
		if (known.own.has(name) || known.isMade(name)) return false;
		return (
			(file && isBrought(name, file, at)) ??
			(!hasUnseen &&
				!others.has(name) &&
				!othersInMacros.has(name) &&
				BROUGHT_UNSEEN.has(name))
		);
	};

	const crates = new Set(graph.modules.map((module) => module.crate));
	const everywhere = new Map<string, boolean>();
	/** Whether a path behind `crate` leads there in each crate that has it. */
	const isInEach = (path: readonly string[]): boolean => {
		const key = path.join("::");
		let found = everywhere.get(key);
		if (found === undefined) {
			const targets = [...crates].flatMap(({ root }) =>
				resolveSegments(graph, root, [], path, "macro", undefined, false),
			);
			found = leadThere(targets.filter((t) => !isAbsent(t)));
			everywhere.set(key, found);
		}
		return found;
	};
	const isAt = (file: FileDecls, at: number, path: readonly string[]) =>
		leadThere(meaningsOf(graph, scopeAtOffset(file, at), path, "macro"));
	return {
		isCalled: (file, at, path) =>
			path.length === 1 ? isBare(path[0], file, at) : isAt(file, at, path),
		inMacros: (file, at) => (path) =>
			path.length > 1
				? names.has(rootOf(path)) || (path[0] === "crate" && isInEach(path))
				: !othersInMacros.has(path[0]) && isBare(path[0], file, at),
	};
}
