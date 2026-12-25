// Which macros are those of `log` and `tracing`. They bind and define nothing, though `?x` and `%x` are syntax of their
// own.
import {
	attributesNamed,
	attributesOf,
	type FileDecls,
	type UseDecl,
} from "./declarations.js";
import { type Known, mayLeave, rootOf } from "./macro-statements.js";
import type { ModuleGraph } from "./module-graph.js";
import { STD_CRATES } from "./prelude.js";
import { words } from "./std-table.js";

const CRATES = words("log tracing");

// Those that `#[macro_use]` brings, which no line of the source names.
const BROUGHT_UNSEEN = words(
	"trace debug info warn error log event span trace_span debug_span info_span warn_span error_span",
);

const linesOf = ({ uses, localUses }: FileDecls): UseDecl[] =>
	[...uses, ...localUses].filter(({ path }) => path.length > 0);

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

/** Tells the macros of `log` and `tracing` by the crate that their path, a `use` line or the manifest leads to. */
export function loggingIn(
	graph: ModuleGraph,
	known: Omit<Known, "isLogging">,
): Known["isLogging"] {
	const files = [...graph.files.values()];
	const roots = rootsIn(graph, files, files.flatMap(linesOf));
	const isFrom = (path: readonly string[]): boolean => roots.has(rootOf(path));
	const imported = new Set<string>();
	const others = new Set<string>();
	let hasUnseen = roots.size === 0;
	for (const file of files) {
		for (const line of linesOf(file)) {
			const { glob, path, node } = line;
			if (STD_CRATES.has(rootOf(path))) continue;
			if (glob || node.type === "extern_crate_declaration")
				hasUnseen ||=
					!isFrom(path) &&
					mayLeave(known.roots, path) &&
					(glob || attributesNamed(node, file.source, "macro_use").length > 0);
			else (isFrom(path) ? imported : others).add(givenBy(line));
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
	return (path) => {
		if (path.length > 1) return isFrom(path);
		const [name] = path;
		if (others.has(name) || known.own.has(name) || known.isMade(name))
			return false;
		return imported.has(name) || (!hasUnseen && BROUGHT_UNSEEN.has(name));
	};
}
