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
	/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|=>|[(){}<>=]|[^\s(){}<>="'`/]+|\//gu;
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
const HAS_ELEMENTS = /\.(?:[cm]?js|[jt]sx)$/u;
const KEYWORD =
	/(?:^|[^.\p{ID_Continue}$])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|await|yield)$/u;

/** Whether the code `before` ends an operand, so that a `/` divides; undefined for a bracket, which may do so. */
function endsOperand(before: string): boolean | undefined {
	if (/[)}]$|^>$/u.test(before)) return undefined;
	return (
		/(?:(?:\p{ID_Continue}|[$"'`\]])!?|\)!|\+\+|--)$/u.test(before) &&
		!KEYWORD.test(before)
	);
}

/**
 * The regex that opens at `at` behind the code `before`; undefined for a `/` that is none, and null when nothing tells
 * which it is and it matters.
 */
function regexAt(
	code: string,
	at: number,
	before: string,
): string | null | undefined {
	const divides = endsOperand(before);
	if (divides) return undefined;
	REGEX.lastIndex = at;
	const regex = REGEX.exec(code)?.[0];
	if (!regex || divides === false) return regex;
	return /[(){}<>"'`]/u.test(regex) ? null : undefined;
}

// What only looks like an element: `<T,>(a: T) => a`.
const TYPE_PARAMETERS =
	/<\s*(?:const\s+)?[\p{ID_Continue}$]+\s*(?:[,=]|extends\s+[^\s=>/])/uy;

/** Whether the `<` at `at` behind the code `before` opens an element such as `<a>`; null when nothing tells. */
function opensElement(
	code: string,
	at: number,
	before: string,
): boolean | null {
	const compares = endsOperand(before);
	const isShift = code[at - 1] === "<";
	TYPE_PARAMETERS.lastIndex = at;
	if (compares || isShift || TYPE_PARAMETERS.test(code)) return false;
	if (compares === false) return true;
	return /[\p{ID_Start}$_>]/u.test(code[at + 1] ?? "") ? null : false;
}

/** Where a reader stands: in code, in a tag, or in the text between two tags. */
type Place = "code" | "tag" | "text";

const TAG =
	/(\/\s*>|[{>])|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"[^"]*"|'[^']*'|[\s\p{ID_Continue}$.:=-]+/uy;
const TEXT = /[^<{]*(<\s*\/[\s\p{ID_Continue}$.:-]*>|[<{])/uy;

/**
 * Passes tags and text from `at` on, and returns where code goes on; undefined for what is no element. `places` holds
 * where the reader stands, behind all that is open around it.
 */
function passElement(
	code: string,
	at: number,
	places: Place[],
): number | undefined {
	for (let place = places.at(-1); place !== "code"; place = places.at(-1)) {
		const pattern = place === "tag" ? TAG : TEXT;
		pattern.lastIndex = at;
		const found = pattern.exec(code);
		if (!found) return undefined;
		at = pattern.lastIndex;
		const [, mark] = found;
		if (mark === "{") places.push("code");
		else if (mark === "<") places.push("tag");
		else if (mark === ">") places[places.length - 1] = "text";
		else if (mark) places.pop();
	}
	return at;
}

/**
 * The brackets of the code, and whatever else stands between them. Comments give no token. Undefined when it is not
 * clear where a literal ends, because the brackets that seem to follow may be part of it.
 */
function tokensOf(file: string, code: string): Token[] | undefined {
	if (isRust(file)) return lexRust(code);
	const isPython = file.endsWith(".py");
	const pattern = new RegExp(isPython ? PYTHON : C_LIKE);
	const hasElements = HAS_ELEMENTS.test(file) && /<\s*\/|\/\s*>/u.test(code);
	const places: Place[] = ["code"];
	const tokens: Token[] = [];
	for (let m = pattern.exec(code); m; m = pattern.exec(code)) {
		let [text] = m;
		if (isPython ? text.startsWith("#") : /^\/[/*]/u.test(text)) continue;
		const last = tokens.at(-1);
		const before = last?.text ?? "";
		// `f()!` is two tokens.
		const isJoined = before === "!" && tokens.at(-2)?.end === last?.start;
		const operand = isJoined ? tokens.at(-2)!.text + before : before;
		if (text === "/" && HAS_REGEX.test(file)) {
			const regex = regexAt(code, m.index, operand);
			if (regex === null) return undefined;
			text = regex ?? text;
		}
		if (hasElements) {
			const opens = text === "<" && opensElement(code, m.index, operand);
			if (opens === null) return undefined;
			if (opens) places.push("tag");
			if (text === "{") places.push("code");
			if (text === "}") places.pop();
			if (places.length === 0) return undefined;
			const end = passElement(code, m.index + text.length, places);
			if (end === undefined) return undefined;
			text = code.slice(m.index, end);
		}
		const token = { text, start: m.index, end: m.index + text.length };
		pattern.lastIndex = token.end;
		if (isCutOff(token, last?.end === token.start ? before : ""))
			return undefined;
		tokens.push(token);
	}
	return places.length === 1 ? tokens : undefined;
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
