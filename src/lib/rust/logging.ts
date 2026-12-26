// Which macros are those of `log` and `tracing`. They bind and define nothing, though `?x` and `%x` are syntax of their
// own.
import {
	heldIn,
	heldUnder,
	type Verdict,
	waysOf,
	whether,
	writtenAt,
} from "./conditions.js";
import {
	attributesNamed,
	attributesOf,
	type FileDecls,
	type UseDecl,
} from "./declarations.js";
import { lexRust, plain, stringValue, type Token } from "./lexer.js";
import { type Area, type Areas, isShared } from "./macro-areas.js";
import { useTreeEnd } from "./macro-fragments.js";
import { type Known, mayLeave, rootOf } from "./macro-statements.js";
import {
	addTo,
	type CrateContext,
	CRATELESS,
	type ModuleGraph,
	modulesAt,
	type Target,
	textIn,
	UNKNOWN,
} from "./module-graph.js";
import { localBlocks } from "./module-imports.js";
import { casesUnder, isAbsent } from "./module-lookup.js";
import { meaningsOf } from "./modules.js";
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

/**
 * A name that a line gives, or "*" for each of what `path` leads to. `line`: that of the source; a line in a macro has
 * the offset of that instead.
 */
type Brought = {
	name: string;
	path: readonly string[];
	line?: { file: FileDecls; use: UseDecl };
	macro?: Place;
};

type Place = { file: FileDecls; at: number };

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

/** The name behind the word `mod` in the text of a macro. `$` or `#`: a macro makes one up. */
type WrittenModule = { name: string; macro: Place };

type MacroText = { text: string; at: number; isString: boolean };

/** The calls and rules of macros and the attributes of a file; with `inStrings` its strings too, which code may parse. */
function macroTexts(file: FileDecls, inStrings: boolean): MacroText[] {
	const { tree, source } = file;
	const strings: Token[] = [];
	if (inStrings) lexRust(source, strings);
	return [
		...nodesOf(
			tree,
			"macro_invocation",
			"macro_definition",
			"attribute_item",
		).map((node) => ({
			text: textIn(source, node),
			at: node.startIndex,
			isString: false,
		})),
		...strings.map(({ text, start }) => ({
			text: stringValue(text)?.replace(/\\./gsu, " ") ?? "",
			at: start,
			isString: true,
		})),
	];
}

/** The modules in `texts` of a file, and what the lines there may bring. */
function writtenInMacros(
	file: FileDecls,
	texts: readonly MacroText[],
): {
	lines: Brought[];
	modules: WrittenModule[];
} {
	const lines: Brought[] = [];
	const modules: WrittenModule[] = [];
	for (const { text, at, isString } of texts) {
		const macro = { file, at };
		for (const [, name] of text.matchAll(/\bmod\s+([$#]|\w+)/gu))
			modules.push({ name, macro });
		if (!/\b(?:use|extern)\b/u.test(text)) continue;
		const tokens = lexRust(text);
		// A message may speak of what to use.
		const isLine = (i: number): boolean =>
			!isString || tokens[useTreeEnd(tokens, i + 1) ?? -1]?.text === ";";
		tokens.forEach((token, i) => {
			const next = tokens[i + 1]?.text;
			if (token.text === "use" && next !== "<" && isLine(i))
				for (const { name, path } of linePaths(tokens, i, tokens.length)) {
					const isShown = isName(name) && path.at(-2) !== NO_NAME;
					lines.push({ name: isShown ? name : "*", path, macro });
				}
			if (token.text !== "extern" || next !== "crate") return;
			const nameAt = (at: number): string => plain(tokens[at]?.text ?? "");
			const crate = nameAt(i + 2);
			const path = ["", isName(crate) ? crate : NO_NAME];
			const alias = tokens[i + 3]?.text === "as" && nameAt(i + 4);
			const names = ["*", alias || path[1]];
			lines.push(...names.map((name) => ({ name, path, macro })));
		});
	}
	return { lines, modules };
}

/** The names that the `Cargo.toml` of a crate gives to one of the two crates. */
function declaredFor(crates: ReadonlySet<CrateContext>): ReadonlySet<string> {
	return new Set(
		[...crates].flatMap(({ crate }) =>
			[...(crate?.outside ?? [])]
				.filter(([, { package: from }]) => CRATES.has(from))
				.map(([name]) => name),
		),
	);
}

const leadThere = (targets: readonly Target[]): boolean =>
	targets.length > 0 &&
	targets.every(
		(t) => t.kind === "outside" && !t.isGuess && CRATES.has(t.path[0]),
	);

/**
 * What a line of the source brings, once the imports are resolved: the macro, or the module behind a glob. `under`: the
 * `cfg` attributes of the code that takes it, in the same module.
 */
function targetsOf(
	graph: ModuleGraph,
	{ file, use }: { file: FileDecls; use: UseDecl },
	under: readonly string[],
): Target[] {
	const at = use.node.startIndex;
	const { modPath, locals } = scopeAtOffset(file, at);
	const written = [...writtenAt(graph, file.file, at), ...under];
	return modulesAt(graph, file.file, modPath).flatMap((module) => {
		const [block] = localBlocks(graph, module, locals);
		const imports = (block ?? module).imports.filter((i) => i.use === use);
		const ns = use.glob || isCrateLine(use) ? "type" : "macro";
		if (imports.length === 0) return [UNKNOWN];
		const held = heldUnder(module, written);
		return imports.flatMap((imp) => casesUnder(imp[ns] ?? [UNKNOWN], held));
	});
}

/**
 * Tells the macros of `log` and `tracing` by the crate that their path, a `use` line or `Cargo.toml` leads to. `own`: the
 * macros of the repo that can be called there.
 */
export type Logging = {
	/** For a macro that the source calls by `path` at an offset of a file. */
	isCalled: (
		file: FileDecls,
		at: number,
		path: readonly string[],
		own: Known["own"],
	) => boolean;
	/** For what stands in the arguments of a macro that is called at an offset of a file. */
	inArguments: (
		file: FileDecls,
		at: number,
		own: Known["own"],
	) => Known["isLogging"];
	/** For what stands in the rules of a macro at an offset of a file. No file: a call has written the macro. */
	inRules: (
		file: FileDecls | undefined,
		at: number,
		own: Known["own"],
	) => Known["isLogging"];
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
	areas: Areas,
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
	const inMacros = files.map((file) =>
		writtenInMacros(file, macroTexts(file, areas.writesTokens(file))),
	);
	const linesInMacros = inMacros.flatMap(({ lines }) => lines);
	const modulesInMacros = inMacros.flatMap(({ modules }) => modules);
	const brought = [...lines, ...linesInMacros];
	const isUnseen = ({ name, path }: Brought): boolean =>
		name === "*" && !isOfStd(path) && mayLeadOut(path);

	const read = new Map<Area, ReturnType<typeof readArea>>();
	const readArea = (area: Area) => {
		const { crates, files: own } = area;
		const isWritten = ({ macro }: { macro?: Place }): boolean =>
			isShared(areas.ofRules(macro!.file, macro!.at, area), area);
		return {
			declared: declaredFor(crates),
			modules: new Set(
				modulesInMacros.filter(isWritten).map(({ name }) => name),
			),
			linesInMacros: linesInMacros.filter(isWritten),
			scopes: files.filter(({ file }) => own.has(file)).flatMap(scopesOf),
			roots: [...crates].map(({ root: { file, modPath } }) => ({
				file,
				modPath,
				locals: [],
			})),
			answers: new Map<string, boolean>(),
		};
	};
	const readingOf = (area: Area): ReturnType<typeof readArea> => {
		const found = read.get(area) ?? readArea(area);
		read.set(area, found);
		return found;
	};
	/** Whether the text of a macro may give the name to something else in an area, which no scope shows. */
	const isGivenInMacros = (name: string, area: Area): boolean => {
		const { declared, modules, linesInMacros } = readingOf(area);
		const isOther = (b: Brought): boolean => !isCrate(b.path, areaOf(b, area));
		return (
			modules.has(name) ||
			linesInMacros.some((b) => b.name === name && isOther(b)) ||
			(!declared.has(name) &&
				(modules.has("$") ||
					modules.has("#") ||
					graph.hasUnread ||
					linesInMacros.some((b) => isUnseen(b) && isOther(b))))
		);
	};
	/** Whether the path of a macro leads there from each scope of an area in which it means anything. */
	const leadsInEach = (path: readonly string[], area: Area): boolean => {
		const { answers, roots, scopes } = readingOf(area);
		const [head] = path;
		const key = path.join("::");
		const answer = answers.get(key);
		if (answer !== undefined) return answer;
		// A line may lead to itself.
		answers.set(key, false);
		if (head === "self" || head === "super") return false;
		const isRooted = head === "crate" || head === "";
		if (!isRooted && isGivenInMacros(head, area)) return false;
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
	const isCrate = (path: readonly string[], area: Area): boolean =>
		leadsInEach([...path, "info"], area);
	const areaOf = ({ macro }: Brought, other?: Area): Area =>
		areas.ofRules(macro!.file, macro!.at, other);

	const resolved = new Map<UseDecl, Map<string, boolean>>();
	/** `under`: see `targetsOf`. */
	const isFrom = (b: Brought, under: readonly string[] = []): boolean => {
		const { name, path, line } = b;
		if (!line)
			return name === "*"
				? isCrate(path, areaOf(b))
				: leadsInEach(path, areaOf(b));
		const answers = resolved.get(line.use) ?? new Map<string, boolean>();
		resolved.set(line.use, answers);
		const key = under.join("\0");
		let found = answers.get(key);
		if (found === undefined) {
			found = leadThere(targetsOf(graph, line, under));
			answers.set(key, found);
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
	const hasCrate = (area: Area): boolean =>
		[...CRATES, ...readingOf(area).declared].some((name) =>
			isCrate([name], area),
		);
	const hasUnseen =
		graph.hasUnread ||
		brought.some((b) => isUnseen(b) && !isFrom(b)) ||
		!(
			files.some((file) => hasCrate(areas.ofFile(file))) ||
			brought.some((b) => b.name === "*" && isFrom(b))
		);

	/** Whether the nearest line that brings the name leads to one of them; undefined where none is sure to be there. */
	const isBrought = (
		name: string,
		file: FileDecls,
		at: number,
	): boolean | undefined => {
		const lines = imported.get(file)?.get(name);
		if (!lines) return undefined;
		const under = writtenAt(graph, file.file, at);
		const isFromHere = (b: Brought): boolean => isFrom(b, under);
		if (!lines.some(isFromHere)) return undefined;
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
			if (isThere(here.filter((b) => !isFromHere(b))) !== "no") return false;
			if (isThere(here.filter(isFromHere)) === "yes") return true;
		}
		return undefined;
	};
	const isBare = (
		name: string,
		own: Known["own"],
		file?: FileDecls,
		at = 0,
	): boolean => {
		if (own.has(name) || known.isMade(name)) return false;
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
		area: Area,
	): boolean => leadsInEach(path, area) && (!file || isAt(file, at, path));
	const isBareInMacro = (
		name: string,
		own: Known["own"],
		file?: FileDecls,
		at?: number,
	) => !othersInMacros.has(name) && isBare(name, own, file, at);
	return {
		isCalled: (file, at, path, own) =>
			path.length === 1 ? isBare(path[0], own, file, at) : isAt(file, at, path),
		inArguments: (file, at, own) => (path) =>
			path.length === 1
				? isBareInMacro(path[0], own, file, at)
				: isHeld(file, at, path, areas.ofFile(file)),
		inRules: (file, at, own) => (path) =>
			path.length === 1
				? isBareInMacro(path[0], own)
				: isHeld(file, at, path, file ? areas.ofRules(file, at) : areas.all),
	};
}
