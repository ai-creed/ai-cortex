// The line of an unproved call site that shows the called name.
import fs from "node:fs";
import path from "node:path";
import { isRust } from "./blast-tiers.js";
import type { Range } from "./models.js";
import { lexRust } from "./rust/lexer.js";

export type NameRow = { name: string; range: Range };

const MOST_TEXT = 160;
const NAME_GOES_ON = /^[\p{ID_Continue}$]/u;

const C_LIKE =
	/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|[()<>]|[^\s()<>"'`/]+|\//gu;
const PYTHON =
	/#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[()<>]|[^\s()<>"'#]+/gu;

function lineStarts(source: string): number[] {
	const starts = [0];
	for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1))
		starts.push(i + 1);
	return starts;
}

/** The line of `site` that holds the called name, or undefined when `source` no longer has `name` at `nameRange`. */
export function callSiteText(
	source: string,
	site: Range,
	nameRange: Range,
	name: string,
): string | undefined {
	if (nameRange.line < site.line || nameRange.line > site.endLine)
		return undefined;
	let start = 0;
	for (let line = 1; line < nameRange.line && start >= 0; line++)
		start = source.indexOf("\n", start) + 1 || -1;
	if (start < 0) return undefined;
	const end = source.indexOf("\n", start);
	const line = source.slice(start, end < 0 ? source.length : end);
	const found = line.slice(nameRange.column - 1, nameRange.endColumn);
	if (found !== name && found !== `r#${name}`) return undefined;
	if (NAME_GOES_ON.test(line.slice(nameRange.endColumn))) return undefined;
	const text = line.trim().slice(0, MOST_TEXT);
	// A cut between the two units of a character would leave half of it.
	return /[\uD800-\uDBFF]$/u.test(text) ? text.slice(0, -1) : text;
}

type Token = { text: string; start: number; end: number };

/** The brackets of the code, and whatever else stands between them. Comments give no token. */
function tokensOf(file: string, code: string): Token[] {
	if (isRust(file)) return lexRust(code);
	const pattern = file.endsWith(".py") ? PYTHON : C_LIKE;
	return [...code.matchAll(pattern)]
		.filter(([text]) => !/^(?:\/[/*]|#)/u.test(text))
		.map((m) => ({
			text: m[0],
			start: m.index,
			end: m.index + m[0].length,
		}));
}

/** Index of the token that opens what `tokens[from]` closes. */
function openerOf(
	tokens: Token[],
	from: number,
	open: string,
	close: string,
): number | undefined {
	for (let i = from, depth = 0; i >= 0; i--) {
		if (tokens[i].text === close) depth++;
		else if (tokens[i].text === open && --depth === 0) return i;
	}
	return undefined;
}

/** Where the argument list that closes the code starts, with its generic arguments. */
function argumentsStart(tokens: Token[]): number | undefined {
	const last = tokens.length - 1;
	if (tokens[last]?.text !== ")") return undefined;
	let open = openerOf(tokens, last, "(", ")");
	if (open !== undefined && tokens[open - 1]?.text === ">")
		open = openerOf(tokens, open - 1, "<", ">");
	return open === undefined ? undefined : tokens[open].start;
}

/** What may stand between a called name and its arguments, besides comments. */
const BEFORE_ARGUMENTS = /^\s*(?:::|\?\.|!)?\s*$/u;
const COMMENTS = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*/gu;

/**
 * The name that a call calls: the one whose arguments close the call. Where no argument list can be told apart, it is
 * the first one of the stored name for a struct literal, and else the last one that is inside the fewest brackets.
 */
export function calledName(
	file: string,
	source: string,
	site: Range,
	refs: NameRow[],
	name: string,
): NameRow | undefined {
	const starts = lineStarts(source);
	const offset = (line: number, column: number): number =>
		(starts[line - 1] ?? source.length) + column;
	const begin = offset(site.line, site.column - 1);
	const code = source.slice(begin, offset(site.endLine, site.endColumn));
	const inside = refs
		.map((ref) => ({
			ref,
			start: offset(ref.range.line, ref.range.column - 1) - begin,
			end: offset(ref.range.endLine, ref.range.endColumn) - begin,
		}))
		.filter(({ start, end }) => start >= 0 && end <= code.length);
	const tokens = tokensOf(file, code);
	const args = argumentsStart(tokens);
	if (args !== undefined) {
		const before = inside.filter(({ end }) => end <= args).at(-1);
		if (
			before &&
			BEFORE_ARGUMENTS.test(code.slice(before.end, args).replace(COMMENTS, ""))
		)
			return before.ref;
	}
	const named = inside.filter(({ ref }) => ref.name === name);
	if (code.endsWith("}")) return named[0]?.ref;
	let next = 0;
	let depth = 0;
	let best: { ref: NameRow; depth: number } | undefined;
	for (const { ref, start } of named) {
		for (; next < tokens.length && tokens[next].start < start; next++)
			if (tokens[next].text === "(") depth++;
			else if (tokens[next].text === ")") depth--;
		if (!best || depth <= best.depth) best = { ref, depth };
	}
	return best?.ref;
}

/** Reads files of the worktree only, each once. */
export function reader(worktreePath: string | undefined) {
	const read = new Map<string, string | undefined>();
	return (file: string): string | undefined => {
		if (!read.has(file)) {
			let source: string | undefined;
			try {
				if (worktreePath) {
					const root = fs.realpathSync(worktreePath);
					const real = fs.realpathSync(path.join(root, file));
					if (real.startsWith(root + path.sep))
						source = fs.readFileSync(real, "utf8");
				}
			} catch {
				source = undefined;
			}
			read.set(file, source);
		}
		return read.get(file);
	};
}
