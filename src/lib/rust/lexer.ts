import { PRIMITIVES } from "./prelude.js";

/** Offsets are JS string indices. `isRaw`: the name had an `r#`, which `withPlainNames` took. */
export type Token = {
	start: number;
	end: number;
	text: string;
	isRaw?: true;
};
/** How much was read of one or more sources. Reading stops when `tokens` passes `most`. */
export type LexedSize = { tokens: number; most: number };
export type CallToken = {
	name: string;
	start: number;
	nameEnd: number;
	close: number;
	afterDot: boolean;
};

// A repo function can have one of these as a raw name, and `match (a, b)` is still no call to it. A word that some
// edition allows as a plain name, such as `gen`, stays out, except `dyn`, since `dyn (Trait)` is a type.
export const KEYWORDS = new Set(
	"as break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while".split(
		" ",
	),
);

// The other words that have a meaning of their own in some place or edition. Written `r#dyn` or `r#union` they are names.
const MORE_WORDS = new Set(
	"_ abstract async auto await become box builtin default do final gen macro macro_rules override priv raw safe try typeof union unsized virtual yield".split(
		" ",
	),
);

/** Whether the grammar, or a macro, may read a word as something else than a name where it has no `r#`. */
const isSpecial = (word: string): boolean =>
	KEYWORDS.has(word) || MORE_WORDS.has(word) || PRIMITIVES.has(word);

// What stands for the `r#` of a name: spaces that real code does not have.
const RAW_MARK = "\v\v";

const SPACE = /\s+/y;
const STRING_OPEN = /(?:[bc]?r(#*)|[bc]?)"/y;
const CHAR = /b?'(?:\\(?:u\{[^}\n]*\}|x[^'\n]{2}|[^\n])|[^\\'\n])'/uy;
const IDENTIFIER = /(?:r#)?[_\p{XID_Start}]\p{XID_Continue}*/uy;
const NUMBER =
	/0[xob]\w*|\d[\d_]*(?:\.(?![.\p{XID_Start}_])[\d_]*)?(?:[eE][+-]?_*\d[\d_]*)?\w*/uy;
const TUPLE_INDEX = /\d\w*/y;
const PUNCTUATION = /::|->|=>|\.\.\.|\.\.=|\.\./y;
const IDENTIFIER_START = /^(?:r#)?[_\p{XID_Start}]/u;
const OPENERS = new Map([
	[")", "("],
	["]", "["],
	["}", "{"],
]);

const codesOf = (characters: string): ReadonlySet<number> =>
	new Set([...characters].map((character) => character.charCodeAt(0)));

const BLANK = 0x20;
const ASCII = 0x7f; // the last of its characters
const [QUOTE, SLASH, ZERO, NINE, SMALL_B] = codesOf("'/09b");
const STRING_STARTS = codesOf('"bcr');
const PUNCTUATION_STARTS = codesOf(":-=.");
const WORD_STARTS = codesOf(
	"_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
);

function matchAt(
	pattern: RegExp,
	source: string,
	at: number,
): RegExpExecArray | null {
	pattern.lastIndex = at;
	return pattern.exec(source);
}

export function blockCommentEnd(source: string, at: number): number {
	let depth = 0;
	let i = at;
	do {
		if (source.startsWith("/*", i)) {
			depth++;
			i += 2;
		} else if (source.startsWith("*/", i)) {
			depth--;
			i += 2;
		} else {
			i++;
		}
	} while (depth > 0 && i < source.length);
	return i;
}

/**
 * `hashes` is undefined for a string that has escapes, and the run of `#` for a raw one. `end` is behind the end of the
 * source when the string never closes.
 */
function readString(
	source: string,
	from: number,
	hashes: string | undefined,
): { end: number; escapes: number } {
	if (hashes !== undefined) {
		const quote = source.indexOf(`"${hashes}`, from);
		const close = quote < 0 ? source.length : quote + hashes.length;
		return { end: close + 1, escapes: 0 };
	}
	let i = from;
	let escapes = 0;
	while (i < source.length && source[i] !== '"') {
		if (source[i] === "\\") {
			escapes++;
			i++;
		}
		i++;
	}
	return { end: i + 1, escapes };
}

/** The text of a string literal without its quotes, or null when it is none. */
export function stringValue(literal: string): string | null {
	return /^r?(#*)"(.*)"\1$/su.exec(literal)?.[2] ?? null;
}

/**
 * Whether `bracket` behind `tokens` holds a token tree: it opens a macro call, the body of a `macro_rules!` or an
 * attribute.
 */
const opensTokenTree = (tokens: Token[], bracket: string): boolean =>
	tokens.at(-1)?.text === "!" ||
	tokens.at(-3)?.text === "macro_rules" ||
	(bracket === "[" && tokens.at(-1)?.text === "#");

// What the grammar makes of a comment (its mark, the kind of a doc comment, its text) and of a string (two quotes and
// its text).
const PARTS = 3;

/**
 * Comments, strings and char literals give no token. A lifetime or label gives its name as `text`, with `start` on the
 * quote, so that it cannot be taken for an identifier. `literals` gets the strings and chars, when a list is given.
 *
 * `size` counts at least as many tokens as the parser will make, which are what its memory goes to.
 *
 * With a list for the comments the text is read as the arguments of a macro: `a.0.1` ends with one number there, and
 * a word that touches a string belongs to it.
 */
export function lexRust(
	source: string,
	literals?: Token[],
	size: LexedSize = { tokens: 0, most: Infinity },
	comments?: Token[],
): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	let macroDepth = 0;
	const comment = (end: number): void => {
		comments?.push({ start: i, end, text: source.slice(i, end) });
		size.tokens += PARTS;
		i = end;
	};
	const literal = (to: number): void => {
		const hasSuffix = comments && matchAt(IDENTIFIER, source, to);
		const end = hasSuffix ? IDENTIFIER.lastIndex : to;
		literals?.push({ start: i, end, text: source.slice(i, end) });
		i = end;
	};
	// In a macro the parser takes about twice the memory for each token.
	const countOne = (): void => {
		size.tokens += macroDepth > 0 ? 2 : 1;
	};
	const push = (end: number, text = source.slice(i, end)): void => {
		const isOpener = text === "(" || text === "[" || text === "{";
		const isCloser = text === ")" || text === "]" || text === "}";
		if (isOpener && (macroDepth > 0 || opensTokenTree(tokens, text)))
			macroDepth++;
		countOne();
		if (isCloser && macroDepth > 0) macroDepth--;
		tokens.push({ start: i, end, text });
		i = end;
	};
	while (i < source.length && size.tokens <= size.most) {
		let match: RegExpExecArray | null;
		// A pattern is tried only where the first character can start it.
		const first = source.charCodeAt(i);
		const isDigit = first >= ZERO && first <= NINE;
		if ((first <= BLANK || first > ASCII) && matchAt(SPACE, source, i)) {
			i = SPACE.lastIndex;
		} else if (first === SLASH && source.startsWith("//", i)) {
			const newline = source.indexOf("\n", i);
			comment(newline < 0 ? source.length : newline);
		} else if (first === SLASH && source.startsWith("/*", i)) {
			comment(blockCommentEnd(source, i));
		} else if (
			STRING_STARTS.has(first) &&
			(match = matchAt(STRING_OPEN, source, i))
		) {
			const { end, escapes } = readString(
				source,
				STRING_OPEN.lastIndex,
				match[1],
			);
			// Behind a quote that never closes the parser reads the rest as code. Text can follow each escape.
			size.tokens += end > source.length ? end - i : PARTS + 2 * escapes;
			literal(end);
		} else if (
			(first === QUOTE || first === SMALL_B) &&
			matchAt(CHAR, source, i)
		) {
			literal(CHAR.lastIndex);
			countOne();
		} else if (first === QUOTE) {
			const name = matchAt(IDENTIFIER, source, i + 1);
			countOne();
			if (name) push(IDENTIFIER.lastIndex, name[0]);
			else i++;
		} else if (
			isDigit &&
			!comments &&
			tokens[tokens.length - 1]?.text === "." &&
			matchAt(TUPLE_INDEX, source, i)
		) {
			push(TUPLE_INDEX.lastIndex);
		} else if (isDigit && matchAt(NUMBER, source, i)) {
			push(NUMBER.lastIndex);
		} else if (
			(WORD_STARTS.has(first) || first > ASCII) &&
			matchAt(IDENTIFIER, source, i)
		) {
			const before = isPrefixed(source, i) ? i - 1 : i;
			const isRaw = source.startsWith(RAW_MARK, before - RAW_MARK.length);
			push(IDENTIFIER.lastIndex);
			if (isRaw) tokens.at(-1)!.isRaw = true;
		} else if (
			PUNCTUATION_STARTS.has(first) &&
			matchAt(PUNCTUATION, source, i)
		) {
			push(PUNCTUATION.lastIndex);
		} else {
			push(i + String.fromCodePoint(source.codePointAt(i)!).length);
		}
	}
	return tokens;
}

export function isIdentifier({ start, end, text }: Token): boolean {
	if (end - start !== text.length) return false;
	const first = text.charCodeAt(0);
	return first > ASCII ? IDENTIFIER_START.test(text) : WORD_STARTS.has(first);
}

/** The name that a word writes: `r#go` and `go` are one name. */
export const plain = (word: string): string =>
	word.startsWith("r#") ? word.slice(2) : word;

/**
 * The source of `tokens` with one spelling of each name, so that every comparison sees `r#Box` as `Box`. No character
 * moves. The `r#` stays in front of a word that would have another meaning without it.
 */
export function withPlainNames(source: string, tokens: Token[]): string {
	if (!/r#[_\p{XID_Start}]/u.test(source)) return source;
	const parts: string[] = [];
	let done = 0;
	for (const token of tokens) {
		const { start, text } = token;
		const name = plain(text);
		if (name === text || !isIdentifier(token) || isSpecial(name)) continue;
		const before = isPrefixed(source, start) ? source[start - 1] : "";
		parts.push(source.slice(done, start - before.length), RAW_MARK, before);
		done = start + RAW_MARK.length;
	}
	return parts.join("") + source.slice(done);
}

/** Whether a sign that may not be cut off from the name at `start` is in front of it: `$name`, or `1.name`. */
const isPrefixed = (source: string, start: number): boolean =>
	source[start - 1] === "$" ||
	(source[start - 1] === "." && source[start - 2] !== ".");

const brackets = new WeakMap<readonly Token[], ReadonlyMap<number, number>>();

/** Token index of each closed `(`, `[` and `{`, mapped to the index of its closer. */
export function matchingBrackets(
	tokens: readonly Token[],
): ReadonlyMap<number, number> {
	let pairs = brackets.get(tokens);
	if (!pairs) {
		pairs = bracketsIn(tokens);
		brackets.set(tokens, pairs);
	}
	return pairs;
}

function bracketsIn(tokens: readonly Token[]): Map<number, number> {
	const pairs = new Map<number, number>();
	const open: number[] = [];
	// How many of each opener are open: a closer that has none is not looked for among all of them.
	const count: Record<string, number> = { "(": 0, "[": 0, "{": 0 };
	tokens.forEach(({ text }, i) => {
		if (text.length !== 1) return;
		if (text === "(" || text === "[" || text === "{") {
			open.push(i);
			count[text]++;
			return;
		}
		const opener = OPENERS.get(text);
		if (!opener || count[opener] === 0) return;
		let at: number;
		do {
			at = open.pop()!;
			count[tokens[at].text]--;
		} while (tokens[at].text !== opener);
		pairs.set(at, i);
	});
	return pairs;
}

/** Token index of each `<` that a `>` between the same brackets closes, mapped to the index of that `>`. */
function matchingAngles(
	tokens: Token[],
	pairs: ReadonlyMap<number, number>,
): Map<number, number> {
	const found = new Map<number, number>();
	const around: { end: number; open: number[] }[] = [];
	let here = { end: tokens.length, open: [] as number[] };
	tokens.forEach(({ text }, i) => {
		const close = pairs.get(i);
		if (i === here.end) {
			here = around.pop()!;
		} else if (close !== undefined) {
			around.push(here);
			here = { end: close, open: [] };
		} else if (text === "<") {
			here.open.push(i);
		} else if (text === ">") {
			const from = here.open.pop();
			if (from !== undefined) found.set(from, i);
		} else if (text === ";" || OPENERS.has(text)) {
			here.open = [];
		}
	});
	return found;
}

const angles = new WeakMap<
	ReadonlyMap<number, number>,
	ReadonlyMap<number, number>
>();

/** Index of the token after the generic arguments that open at `from`. */
export function afterGenerics(
	tokens: Token[],
	from: number,
	pairs: ReadonlyMap<number, number>,
): number {
	let known = angles.get(pairs);
	if (!known) {
		known = matchingAngles(tokens, pairs);
		angles.set(pairs, known);
	}
	const close = known.get(from);
	return close === undefined ? tokens.length : close + 1;
}

export function callTokens(tokens: Token[]): CallToken[] {
	const pairs = matchingBrackets(tokens);
	const calls: CallToken[] = [];
	tokens.forEach((token, i) => {
		// `fn(u8)` is a function pointer type.
		if (!isIdentifier(token) || token.text === "fn") return;
		const previous = tokens[i - 1]?.text;
		if (previous === "fn" || previous === "$") return;
		let open = i + 1;
		if (tokens[open]?.text === "::" && tokens[open + 1]?.text === "<")
			open = afterGenerics(tokens, open + 1, pairs);
		if (tokens[open]?.text !== "(") return;
		const close = pairs.get(open);
		calls.push({
			name: plain(token.text),
			start: token.start,
			nameEnd: token.end,
			close:
				close === undefined
					? tokens[tokens.length - 1].end
					: tokens[close].start,
			afterDot: previous === ".",
		});
	});
	return calls;
}

/** The place behind the rules of the `macro_rules!` at `i`, or behind that word where none follow. */
function behindRules(tokens: readonly Token[], i: number, to: number): number {
	if (tokens[i + 1]?.text !== "!") return i + 1;
	let depth = 0;
	for (let at = i + 2; at < to; at++) {
		const { text } = tokens[at]!;
		if (text === "(" || text === "[" || text === "{") depth++;
		else if (OPENERS.has(text) && --depth <= 0) return at + 1;
	}
	return to;
}

/**
 * The names that the `use` lines from `from` to `to` give, each with the name that it stands for. Those in the arguments
 * of a macro count, and those in the rules of one do not: they are there only where a call of it writes them.
 */
export function renamedIn(
	tokens: readonly Token[],
	from = 0,
	to = tokens.length,
): [name: string, original: string][] {
	const found: [string, string][] = [];
	for (let i = from; i < to; i++) {
		if (tokens[i]!.text === "macro_rules") i = behindRules(tokens, i, to) - 1;
		if (tokens[i]!.text !== "use") continue;
		for (i++; i < to && tokens[i]!.text !== ";"; i++) {
			if (tokens[i]!.text !== "as") continue;
			const [original, name] = [tokens[i - 1]!, tokens[i + 1]];
			if (name && isIdentifier(original) && isIdentifier(name))
				found.push([plain(name.text), plain(original.text)]);
		}
	}
	return found;
}
