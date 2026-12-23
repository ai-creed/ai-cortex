// The line of an unproved call site that shows the called name.
import fs from "node:fs";
import path from "node:path";
import { isRust } from "./blast-common.js";
import type { Range } from "./models.js";
import { lexRust } from "./rust/lexer.js";

export type NameRow = { name: string; range: Range };

const MOST_TEXT = 160;
// In one class with `$`, V8 finds no letter outside the BMP in front of the end.
const NAME_BEFORE = /(?:\p{ID_Continue}|\$)$/u;
const NAME_GOES_ON = /^[\p{ID_Continue}$]/u;

// `=>` is one token, so that its `>` closes no generic arguments.
const C_LIKE =
	/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|=>|[()<>=]|[^\s()<>="'`/]+|\//gu;
const REGEX =
	/\/(?:\\[^\n]|\[(?:\\[^\n]|[^\]\\\n])*\]|[^/\\[\n])+\/[\p{ID_Continue}$]*/uy;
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
	if (
		NAME_BEFORE.test(line.slice(0, nameRange.column - 1)) ||
		NAME_GOES_ON.test(line.slice(nameRange.endColumn))
	)
		return undefined;
	const text = line.trim().slice(0, MOST_TEXT);
	// A cut between the two units of a character would leave half of it.
	return /[\uD800-\uDBFF]$/u.test(text) ? text.slice(0, -1) : text;
}

type Token = { text: string; start: number; end: number };

const count = (text: string, part: string): number =>
	text.split(part).length - 1;

/** Whether the literal goes on behind the token, because it holds code with quotes of its own, or is a raw string. */
function isCutOff({ text }: Token, before: string): boolean {
	if (text.startsWith("`")) return count(text, "${") > count(text, "}");
	if (!/^["']/u.test(text)) return false;
	if (/(?:^|[^\p{ID_Continue}])(?:u8|[uUL])?R$/u.test(before)) return true;
	return (
		/(?:^|[^\p{ID_Continue}])(?:[fFtT][rR]?|[rR][fFtT])$/u.test(before) &&
		count(text, "{") > count(text, "}")
	);
}

const HAS_REGEX = /\.[cm]?[jt]sx?$/u;
// Behind these a `/` divides. Behind a bracket it may do so, or open a regex.
const OPERAND = /(?:(?:\p{ID_Continue}|[$"'`\]])!?|\)!|\+\+|--)$/u;
const BRACKET = /[)}]$|^>$/u;
const KEYWORD =
	/(?:^|[^.\p{ID_Continue}$])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|await|yield)$/u;

/**
 * The regex that opens at `at` behind the code `before`; undefined for a `/` that is none, and null when nothing tells
 * which it is and it matters.
 */
function regexAt(
	code: string,
	at: number,
	before: string,
): string | null | undefined {
	// The end of an element: `</a>`.
	if (before === "<") return undefined;
	if (OPERAND.test(before) && !KEYWORD.test(before)) return undefined;
	REGEX.lastIndex = at;
	const regex = REGEX.exec(code)?.[0];
	if (!regex || !BRACKET.test(before)) return regex;
	const isElementEnd = code[at + 1] === ">";
	return !isElementEnd && /[()<>"'`]/u.test(regex) ? null : undefined;
}

/**
 * The brackets of the code, and whatever else stands between them. Comments give no token. Undefined when it is not
 * clear where a literal ends, because the brackets that seem to follow may be part of it.
 */
function tokensOf(file: string, code: string): Token[] | undefined {
	if (isRust(file)) return lexRust(code);
	const isPython = file.endsWith(".py");
	const pattern = new RegExp(isPython ? PYTHON : C_LIKE);
	const tokens: Token[] = [];
	for (let m = pattern.exec(code); m; m = pattern.exec(code)) {
		let [text] = m;
		if (isPython ? text.startsWith("#") : /^\/[/*]/u.test(text)) continue;
		const last = tokens.at(-1);
		const before = last?.text ?? "";
		if (text === "/" && HAS_REGEX.test(file)) {
			// `f()!` is two tokens.
			const isJoined = tokens.at(-2)?.end === last?.start;
			const regex = regexAt(
				code,
				m.index,
				before === "!" && isJoined ? tokens.at(-2)!.text + before : before,
			);
			if (regex === null) return undefined;
			if (regex) {
				text = regex;
				pattern.lastIndex = m.index + text.length;
			}
		}
		const token = { text, start: m.index, end: m.index + text.length };
		if (isCutOff(token, last?.end === token.start ? before : ""))
			return undefined;
		tokens.push(token);
	}
	return tokens;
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

function isBalanced(tokens: Token[]): boolean {
	let depth = 0;
	for (const { text } of tokens) {
		if (text === "(") depth++;
		else if (text === ")" && --depth < 0) return false;
	}
	return depth === 0;
}

/**
 * Where the argument list that closes the code starts, with its generic arguments. Code whose brackets do not balance
 * holds a literal that the patterns misread, and then the bracket found could be that of an inner call.
 */
function argumentsStart(tokens: Token[]): number | undefined {
	const last = tokens.length - 1;
	if (tokens[last]?.text !== ")" || !isBalanced(tokens)) return undefined;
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
 * the first one of the stored name for a struct literal, and else the only one.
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
	const args = tokens && argumentsStart(tokens);
	if (args !== undefined) {
		const before = inside.filter(({ end }) => end <= args).at(-1);
		if (
			before &&
			BEFORE_ARGUMENTS.test(code.slice(before.end, args).replace(COMMENTS, ""))
		)
			return before.ref;
	}
	const named = inside.filter(({ ref }) => ref.name === name);
	// Of several, nothing says which one the call is, and no line is better than the line of another call.
	return code.endsWith("}") || named.length === 1 ? named[0]?.ref : undefined;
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
