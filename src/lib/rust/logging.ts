// Which macros are those of `log` and `tracing`. They bind and define nothing, though `?x` and `%x` are syntax of their
// own.
import { heldAt, heldIn, type Verdict, waysOf, whether } from "./conditions.js";
import {
	attributesNamed,
	attributesOf,
	type FileDecls,
	type UseDecl,
} from "./declarations.js";
import { lexRust, plain } from "./lexer.js";
import { type Known, mayLeave, rootOf } from "./macro-statements.js";
import {
	addTo,
	CRATELESS,
	type ModuleGraph,
	modulesAt,
	type Target,
	textIn,
	UNKNOWN,
} from "./module-graph.js";
import { localBlocks } from "./module-imports.js";
import { aloneUnder, isAbsent, leftUnder } from "./module-lookup.js";
import { meaningsOf, writtenModules } from "./modules.js";
import { nodesOf } from "./nodes.js";
import { STD_CRATES } from "./prelude.js";
import { words } from "./std-table.js";
import { scopeAtOffset, scopesOf } from "./token-paths.js";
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
			const nameAt = (at: number): string => plain(tokens[at]?.text ?? "");
			const crate = nameAt(i + 2);
			const path = ["", isName(crate) ? crate : NO_NAME];
			const alias = tokens[i + 3]?.text === "as" && nameAt(i + 4);
			found.push({ name: "*", path }, { name: alias || path[1], path });
		});
	}
	return found;
}

/** The names that a `Cargo.toml` of the repo gives to one of the two crates. */
function declaredIn(graph: ModuleGraph): ReadonlySet<string> {
	const crates = new Set(graph.modules.map(({ crate }) => crate.crate));
	return new Set(
		[...crates].flatMap((crate) =>
			[...(crate?.outside ?? [])]
				.filter(([, { package: from }]) => CRATES.has(from))
				.map(([name]) => name),
		),
	);
}

const leadThere = (targets: readonly Target[]): boolean =>
	targets.length > 0 &&
	targets.every(
		(t) =>
			t.kind === "outside" &&
			!t.isGuess &&
			[t.path[0], ...(t.others?.crates ?? [])].every((c) => CRATES.has(c)),
	);

/** What a line of the source brings, once the imports are resolved: the macro, or the module behind a glob. */
function targetsOf(
	graph: ModuleGraph,
	{ file, use }: { file: FileDecls; use: UseDecl },
): Target[] {
	const at = use.node.startIndex;
	const { modPath, locals } = scopeAtOffset(file, at);
	return modulesAt(graph, file.file, modPath).flatMap((module) => {
		const [block] = localBlocks(graph, module, locals);
		const imports = (block ?? module).imports.filter((i) => i.use === use);
		const ns = use.glob || isCrateLine(use) ? "type" : "macro";
		if (imports.length === 0) return [UNKNOWN];
		const held = heldAt(graph, module, at);
		return imports.flatMap((imp) =>
			aloneUnder(
				leftUnder(imp[ns] ?? [UNKNOWN], () => held),
				held,
			),
		);
	});
}

/** Tells the macros of `log` and `tracing` by the crate that their path, a `use` line or `Cargo.toml` leads to. */
export type Logging = {
	/** For a macro that the source calls by `path` at an offset of a file. */
	isCalled: (file: FileDecls, at: number, path: readonly string[]) => boolean;
	/** For what stands in the arguments of a macro that is called at an offset of a file. */
	inArguments: (file: FileDecls, at: number) => Known["isLogging"];
	/** For what stands in the rules of a macro at an offset of a file. No file: a call has written the macro. */
	inRules: (file: FileDecls | undefined, at: number) => Known["isLogging"];
};

/** As long as the imports are not resolved. */
export const NOT_LOGGING: Logging = {
	isCalled: () => false,
	inArguments: () => () => false,
	inRules: () => () => false,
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

	const declared = declaredIn(graph);
	const modules = writtenModules(graph);
	const isMade = modules.has("$") || modules.has("#");
	/** Whether the text of a macro may give the name to something else, which no scope shows. */
	const isGivenInMacros = (name: string): boolean =>
		modules.has(name) ||
		linesInMacros.some((b) => b.name === name && !isCrate(b.path)) ||
		(!declared.has(name) &&
			(isMade ||
				graph.hasUnread ||
				linesInMacros.some((b) => isUnseen(b) && !isCrate(b.path))));
	const scopes = files.flatMap(scopesOf);
	const roots = [...new Set(graph.modules.map(({ crate }) => crate.root))].map(
		({ file, modPath }) => ({ file, modPath, locals: [] }),
	);
	const answers = new Map<string, boolean>();
	/** Whether the path of a macro leads there from each scope of the repo in which it means anything. */
	const leadsInEach = (path: readonly string[]): boolean => {
		const [head] = path;
		const key = path.join("::");
		const answer = answers.get(key);
		if (answer !== undefined) return answer;
		// A line may lead to itself.
		answers.set(key, false);
		if (head === "self" || head === "super") return false;
		const isRooted = head === "crate" || head === "";
		if (!isRooted && isGivenInMacros(head)) return false;
		let found = false;
		for (const scope of head === "crate" ? roots : scopes) {
			const targets = meaningsOf(graph, scope, path, "macro");
			const left = targets.filter((t) => !isAbsent(t) && t !== CRATELESS);
			if (left.length === 0) continue;
			if (!leadThere(left)) return false;
			found = true;
		}
		answers.set(key, found);
		return found;
	};
	// Both crates have a macro of this name.
	const isCrate = (path: readonly string[]): boolean =>
		leadsInEach([...path, "info"]);

	const resolved = new Map<UseDecl, boolean>();
	const isFrom = ({ name, path, line }: Brought): boolean => {
		if (!line) return name === "*" ? isCrate(path) : leadsInEach(path);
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
		!(
			[...CRATES, ...declared].some((name) => isCrate([name])) ||
			brought.some((b) => b.name === "*" && isFrom(b))
		);

	/** Whether the nearest line that brings the name leads to one of them; undefined where none is sure to be there. */
	const isBrought = (
		name: string,
		file: FileDecls,
		at: number,
	): boolean | undefined => {
		const lines = imported.get(file)?.get(name);
		if (!lines?.some(isFrom)) return undefined;
		const scope = scopeAtOffset(file, at);
		const held = heldIn(graph, scope);
		const isThere = (some: readonly Brought[]): Verdict => {
			const ways = some.flatMap(({ line }) =>
				waysOf(graph, file, scope.modPath, line!.use.node),
			);
			return ways.length > 0 ? whether(held, ways) : "no";
		};
		let around = file.tree.rootNode.descendantForIndex(at);
		for (; around && around.type !== "mod_item"; around = around.parent) {
			const { id } = around;
			const here = lines.filter(({ line }) => line!.use.node.parent?.id === id);
			if (isThere(here.filter((b) => !isFrom(b))) !== "no") return false;
			if (isThere(here.filter(isFrom)) === "yes") return true;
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

	const isAt = (file: FileDecls, at: number, path: readonly string[]) =>
		leadThere(meaningsOf(graph, scopeAtOffset(file, at), path, "macro"));
	const isHeld = (
		file: FileDecls | undefined,
		at: number,
		path: readonly string[],
	): boolean => leadsInEach(path) && (!file || isAt(file, at, path));
	const isBareInMacro = (name: string, file?: FileDecls, at?: number) =>
		!othersInMacros.has(name) && isBare(name, file, at);
	return {
		isCalled: (file, at, path) =>
			path.length === 1 ? isBare(path[0], file, at) : isAt(file, at, path),
		inArguments: (file, at) => (path) =>
			path.length === 1
				? isBareInMacro(path[0], file, at)
				: isHeld(file, at, path),
		inRules: (file, at) => (path) =>
			path.length === 1 ? isBareInMacro(path[0]) : isHeld(file, at, path),
	};
}
