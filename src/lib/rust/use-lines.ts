// What a `use` line brings that is read token by token.
import { isIdentifier, KEYWORDS, plainName, type Token } from "./lexer.js";

// Stands for a part of a path that is no name, so that the path resolves to nothing.
export const NO_NAME = "<";

// The keywords that can be a part of a path.
const PATH_KEYWORDS = new Set(["self", "Self", "super", "crate"]);

export const isPathName = (token: Token | undefined): token is Token =>
	token !== undefined &&
	isIdentifier(token) &&
	(!KEYWORDS.has(token.text) || PATH_KEYWORDS.has(token.text));

// No real path is this long, and a longer one would be copied once for each name in its braces.
const LONGEST_PATH = 64;

/** `onlyType`: see `UseDecl`. */
type LineName = { name: string; path: string[]; onlyType: boolean };

/** The names that the `use` line at the token `at` brings, each with its path, in the order in which they stand. */
export function linePaths(
	tokens: Token[],
	at: number,
	end: number,
): LineName[] {
	const found: LineName[] = [];
	const groups: string[][] = [];
	let path: string[] = [];
	const add = (segment: string): void => {
		if (path.length >= LONGEST_PATH) path = [NO_NAME];
		path.push(segment);
	};
	for (let i = at + 1; i < end; i++) {
		const { text } = tokens[i];
		if (text === ";" || text === "use") break;
		if (text === "{") {
			groups.push(path.slice());
		} else if (text === "," || text === "}") {
			if (text === "}") groups.pop();
			path = groups.at(-1)?.slice() ?? [];
		} else if (text === "::") {
			if (path.length === 0) add("");
		} else if (text === "$") {
			if (tokens[i + 1]?.text !== "crate") add(NO_NAME);
		} else if (isPathName(tokens[i])) {
			add(plainName(text));
			const next = tokens[i + 1]?.text;
			const alias = next === "as" ? tokens[i + 2] : undefined;
			if (!alias && i + 1 < end && ![",", "}", ";"].includes(next)) continue;
			// `a::{self}` names `a`.
			const onlyType = path.length > 1 && path.at(-1) === "self";
			if (onlyType) path.pop();
			const name = alias ? plainName(alias.text) : path.at(-1)!;
			found.push({ name, path: path.slice(), onlyType });
			if (alias) i += 2;
		} else if (text === "*") {
			found.push({ name: "*", path: path.slice(), onlyType: false });
		} else {
			add(NO_NAME);
		}
	}
	return found;
}
