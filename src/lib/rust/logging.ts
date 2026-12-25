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
import { addTo, type ModuleGraph, textIn } from "./module-graph.js";
import { nodesOf } from "./nodes.js";
import { STD_CRATES } from "./prelude.js";
import { words } from "./std-table.js";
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

// A name that no manifest declares may be one that a macro gives to a module or to another crate.
const WRITES_ROOT = /\b(?:mod|as)\s+(?:r#)?(?:log\b|tracing\b|\$)/u;

/** The names by which each crate of the repo that has one knows `log` or `tracing`. */
function rootsIn(
	graph: ModuleGraph,
	files: readonly FileDecls[],
	lines: readonly UseDecl[],
): Set<string> {
	const isWritten = files.some(({ source }) => WRITES_ROOT.test(source));
	const found = new Set(isWritten ? [] : CRATES);
	const others = new Set(
		lines.filter((l) => !l.glob && givenBy(l) !== rootOf(l.path)).map(givenBy),
	);
	for (const { path } of graph.modules)
		if (path.length > 0) others.add(path.at(-1)!);
	for (const { crate } of new Set(graph.modules.map((m) => m.crate))) {
		for (const name of crate?.names.keys() ?? []) others.add(name);
		for (const [name, { package: from }] of crate?.outside ?? [])
			(CRATES.has(from) ? found : others).add(name);
	}
	return new Set([...found].filter((name) => !others.has(name)));
}

/** A macro that a line may bring, or "*" for each of what `path` leads to. */
type Brought = { name: string; path: readonly string[] };

function broughtBy({ source }: FileDecls, line: UseDecl): Brought[] {
	const { glob, path, node } = line;
	if (node.type !== "extern_crate_declaration")
		return [{ name: glob ? "*" : givenBy(line), path }];
	const isBringing = attributesNamed(node, source, "macro_use").length > 0;
	return isBringing ? [{ name: "*", path }] : [];
}

/** What the lines in the calls and rules of macros may bring. */
function broughtInMacros({ source, tree }: FileDecls): Brought[] {
	const found: Brought[] = [];
	for (const node of nodesOf(tree, "macro_invocation", "macro_definition")) {
		const text = textIn(source, node);
		if (!/\b(?:use|macro_use)\b/u.test(text)) continue;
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
			found.push({ name: "*", path: ["", isName(crate) ? crate : NO_NAME] });
		});
	}
	return found;
}

/** Tells the macros of `log` and `tracing` in the code at an offset of a file; in any code of the repo without one. */
export type LoggingAt = (file?: FileDecls, at?: number) => Known["isLogging"];

/** Tells the macros of `log` and `tracing` by the crate that their path, a `use` line or the manifest leads to. */
export function loggingIn(
	graph: ModuleGraph,
	known: Omit<Known, "isLogging">,
): LoggingAt {
	const files = [...graph.files.values()];
	const roots = rootsIn(graph, files, files.flatMap(linesOf));
	const isFrom = (path: readonly string[]): boolean => roots.has(rootOf(path));
	const { inside, outside } = known.roots;
	const isOfStd = (path: readonly string[]): boolean => {
		const root = rootOf(path);
		const isOther = [inside, outside, known.aliases].some((s) => s.has(root));
		return STD_CRATES.has(root) && !isOther;
	};
	const mayLeadOut = (path: readonly string[]): boolean =>
		mayLeave(known.roots, path) ||
		path.some((name) => known.aliases.has(name) || known.taken.has(name));
	const imported = new Map<FileDecls, Map<string, UseDecl[]>>();
	const others = new Set<string>();
	let hasUnseen = roots.size === 0 || graph.hasUnread;
	for (const file of files) {
		const byName = new Map<string, UseDecl[]>();
		imported.set(file, byName);
		for (const line of linesOf(file))
			if (!line.glob) addTo(byName, givenBy(line), line);
		for (const { name, path } of [
			...linesOf(file).flatMap((line) => broughtBy(file, line)),
			...broughtInMacros(file),
		]) {
			if (isFrom(path) || isOfStd(path)) continue;
			if (name !== "*") others.add(name);
			else hasUnseen ||= mayLeadOut(path);
		}
		for (const { kind, name, node } of file.decls)
			if (
				kind === "function" &&
				attributesOf(node).some((a) =>
					/\bproc_macro/u.test(file.source.slice(a.startIndex, a.endIndex)),
				)
			)
				others.add(name);
	}
	/** Whether the nearest line that brings the name leads to one of them; undefined where none is sure to be there. */
	const isBrought = (
		name: string,
		file: FileDecls,
		at: number,
	): boolean | undefined => {
		const lines = imported.get(file)?.get(name);
		if (!lines?.some(({ path }) => isFrom(path))) return undefined;
		let around = file.tree.rootNode.descendantForIndex(at);
		for (; around && around.type !== "mod_item"; around = around.parent) {
			const { id } = around;
			const here = lines.filter(({ node }) => node.parent?.id === id);
			if (here.some(({ path }) => !isFrom(path))) return false;
			const isGated = ({ node }: UseDecl): boolean =>
				attributesNamed(node, file.source, "cfg").length > 0;
			if (here.length > 0 && !here.every(isGated)) return true;
		}
		return undefined;
	};
	return (file, at = 0) =>
		(path) => {
			if (path.length > 1) return isFrom(path);
			const [name] = path;
			if (known.own.has(name) || known.isMade(name)) return false;
			const isHere = file && isBrought(name, file, at);
			if (isHere !== undefined) return isHere;
			return !hasUnseen && !others.has(name) && BROUGHT_UNSEEN.has(name);
		};
}
