// Which files a crate may have beside those of its modules: `include!` reads them, or a macro writes their `mod` line.
import path from "node:path";
import type { FileDecls } from "./declarations.js";
import { addTo, type CrateContext, textIn } from "./module-graph.js";
import { nodesOf } from "./nodes.js";

const { basename, dirname, join } = path.posix;

type CratesOf = ReadonlyMap<string, ReadonlySet<CrateContext>>;

/**
 * The files that a path in a file may lead to: that of an `include!`, or of a `#[path]` in a macro. One that is put
 * together may lead to any file of its last name.
 */
function filesByPath(
	{ file, source }: FileDecls,
	named: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
	if (!/\binclude\b|\bpath\s*=/u.test(source)) return [];
	return [...source.matchAll(/"([^"\n]*\.rs)"/gu)].flatMap(([, written]) => {
		const place = join(dirname(file), written);
		const found = named.get(basename(written)) ?? [];
		return found.includes(place) ? [place] : found;
	});
}

/** The words in the macros of a file that may be the name behind a `mod`. */
const moduleNames = ({ source, tree }: FileDecls): ReadonlySet<string> =>
	new Set(
		nodesOf(tree, "macro_invocation", "macro_definition").flatMap(
			(node) =>
				textIn(source, node).match(/(?<![\w.])\w+\b(?![.(]|::)/gu) ?? [],
		),
	);

const moduleOf = (file: string): string => {
	const name = basename(file, ".rs");
	return name === "mod" ? basename(dirname(file)) : name;
};

/** The files that each file may bring into its crates unseen. `cratesOf`: those of which the crates are known. */
export function broughtFiles(
	files: ReadonlyMap<string, FileDecls>,
	cratesOf: CratesOf,
): Map<FileDecls, readonly string[]> {
	const named = new Map<string, string[]>();
	const inside = new Map<string, string[]>(); // the files in a folder, also in one of its own
	for (const file of cratesOf.keys()) {
		addTo(named, basename(file), file);
		for (let at = dirname(file); ; at = dirname(at)) {
			addTo(inside, at, file);
			if (at === dirname(at)) break;
		}
	}
	const brought = new Map<FileDecls, readonly string[]>();
	for (const file of files.values()) {
		const own = [...(cratesOf.get(file.file) ?? [])];
		if (own.length === 0) continue;
		const others = (inside.get(dirname(file.file)) ?? []).filter((other) =>
			own.some((crate) => !cratesOf.get(other)?.has(crate)),
		);
		const words = others.length > 0 ? moduleNames(file) : new Set();
		const found = [
			...filesByPath(file, named),
			...others.filter((other) => words.has(moduleOf(other))),
		];
		if (found.length > 0) brought.set(file, found);
	}
	return brought;
}
