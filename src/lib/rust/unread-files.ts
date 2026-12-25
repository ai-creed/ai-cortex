import path from "node:path";
import { plainName, stringValue, type Token } from "./lexer.js";

type LexedFile = { file: string; source: string; tokens: readonly Token[] };

const { dirname, join, parse } = path.posix;

/** The files that the line `mod name;` in `from` may read, where neither an attribute nor a block tells another place. */
function placesOf(from: string, name: string): string[] {
	const { dir, name: stem } = parse(from);
	return [dir, join(dir, stem)].flatMap((folder) => [
		join(folder, `${name}.rs`),
		join(folder, name, "mod.rs"),
	]);
}

/** The file that the `include` at `i` reads; undefined where that is no call which holds just a path. */
function included(
	{ file, source, tokens }: LexedFile,
	i: number,
): string | undefined {
	const [bang, open, close] = tokens.slice(i + 1, i + 4);
	if (bang?.text !== "!" || !close || !/^[)\]}]$/u.test(close.text))
		return undefined;
	const value = stringValue(source.slice(open.end, close.start).trim());
	return value === null ? undefined : join(dirname(file), value);
}

/**
 * Whether the repo may have code beside `files`, which are those that are read: what `include!` brings, under whatever
 * name, and the file of a module that the build writes or that has no `.rs`.
 */
export function hasUnreadFiles(files: readonly LexedFile[]): boolean {
	const names = new Set(files.map(({ file }) => file));
	return files.some((file) =>
		file.tokens.some(({ text }, i) => {
			if (text === "mod" && file.tokens[i + 2]?.text === ";")
				return !placesOf(file.file, plainName(file.tokens[i + 1].text)).some(
					(place) => names.has(place),
				);
			return (
				plainName(text) === "include" && !names.has(included(file, i) ?? "")
			);
		}),
	);
}
