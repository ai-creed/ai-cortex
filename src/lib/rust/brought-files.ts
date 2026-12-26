// Which files a macro of another crate may bring that is given their names, since its rules are not read.
import path from "node:path";
import type { FileDecls } from "./declarations.js";
import { addTo, type CrateContext, textIn } from "./module-graph.js";
import { nodesOf } from "./nodes.js";
import { CORE_MACROS, STD_ONLY_MACROS } from "./prelude.js";

const { basename, dirname, join } = path.posix;

type CratesOf = ReadonlyMap<string, ReadonlySet<CrateContext>>;

/** The macros in a file, without the calls of those of std, of which only `include!` brings a file. */
const macrosIn = ({ source, tree }: FileDecls): string[] =>
	nodesOf(tree, "macro_invocation", "macro_definition")
		.map((node) => textIn(source, node))
		.filter((text) => {
			const name = /^\w+(?=!)/u.exec(text)?.[0] ?? "";
			return !CORE_MACROS.has(name) && !STD_ONLY_MACROS.has(name);
		});

/** The files that a string in a macro may lead to. One that is put together may lead to any file of its last name. */
function filesByPath(
	file: FileDecls,
	named: ReadonlyMap<string, readonly string[]>,
): string[] {
	if (!file.source.includes('.rs"')) return [];
	const written = macrosIn(file).flatMap((text) => [
		...text.matchAll(/"([^"\n]*\.rs)"/gu),
	]);
	return written.flatMap(([, name]) => {
		const place = join(dirname(file.file), name);
		const found = named.get(basename(name)) ?? [];
		return found.includes(place) ? [place] : found;
	});
}

/** The words in the macros of a file that may be the name behind a `mod`. */
const moduleNames = (file: FileDecls): ReadonlySet<string> =>
	new Set(
		macrosIn(file).flatMap(
			(text) => text.match(/(?<![\w.])\w+\b(?![.(]|::)/gu) ?? [],
		),
	);

const moduleOf = (file: string): string => {
	const name = basename(file, ".rs");
	return name === "mod" ? basename(dirname(file)) : name;
};

/** The files that the macros in each file may bring into its crates. `cratesOf`: the files whose crates are known. */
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
