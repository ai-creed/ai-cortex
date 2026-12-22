export type Token = { start: number; end: number; text: string }; // offsets are JS string indices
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

const SPACE = /\s+/y;
const STRING_OPEN = /(?:[bc]?r(#*)|[bc]?)"/y;
const CHAR = /b?'(?:\\(?:u\{[^}\n]*\}|x[^'\n]{2}|[^\n])|[^\\'\n])'/uy;
const IDENTIFIER = /(?:r#)?[_\p{XID_Start}]\p{XID_Continue}*/uy;
const NUMBER =
	/0[xob]\w*|\d[\d_]*(?:\.(?![.\p{XID_Start}_])[\d_]*)?(?:[eE][+-]?_*\d[\d_]*)?\w*/uy;
const TUPLE_INDEX = /\d\w*/y;
const PUNCTUATION = /::|->|=>|\.\.\.|\.\.=|\.\./y;
const IDENTIFIER_START = /^(?:r#)?[_\p{XID_Start}]/u;
const OPENERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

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

/** `hashes` is undefined for a string that has escapes, and the run of `#` for a raw one. */
function stringEnd(
	source: string,
	from: number,
	hashes: string | undefined,
): number {
	if (hashes !== undefined) {
		const quote = source.indexOf(`"${hashes}`, from);
		return quote < 0 ? source.length : quote + 1 + hashes.length;
	}
	let i = from;
	while (i < source.length && source[i] !== '"')
		i += source[i] === "\\" ? 2 : 1;
	return i + 1;
}

/**
 * Comments, strings and char literals give no token. A lifetime or label gives its name as `text`, with `start` on the
 * quote, so that it cannot be taken for an identifier. `strings` gets the string literals, when a list is given.
 */
export function lexRust(source: string, strings?: Token[]): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	const push = (end: number, text = source.slice(i, end)): void => {
		tokens.push({ start: i, end, text });
		i = end;
	};
	while (i < source.length) {
		let match: RegExpExecArray | null;
		if (matchAt(SPACE, source, i)) {
			i = SPACE.lastIndex;
		} else if (source.startsWith("//", i)) {
			const newline = source.indexOf("\n", i);
			i = newline < 0 ? source.length : newline;
		} else if (source.startsWith("/*", i)) {
			i = blockCommentEnd(source, i);
		} else if ((match = matchAt(STRING_OPEN, source, i))) {
			const end = stringEnd(source, STRING_OPEN.lastIndex, match[1]);
			strings?.push({ start: i, end, text: source.slice(i, end) });
			i = end;
		} else if (matchAt(CHAR, source, i)) {
			i = CHAR.lastIndex;
		} else if (source[i] === "'") {
			const name = matchAt(IDENTIFIER, source, i + 1);
			if (name) push(IDENTIFIER.lastIndex, name[0]);
			else i++;
		} else if (
			tokens[tokens.length - 1]?.text === "." &&
			matchAt(TUPLE_INDEX, source, i)
		) {
			push(TUPLE_INDEX.lastIndex);
		} else if (matchAt(NUMBER, source, i)) {
			push(NUMBER.lastIndex);
		} else if (matchAt(IDENTIFIER, source, i)) {
			push(IDENTIFIER.lastIndex);
		} else if (matchAt(PUNCTUATION, source, i)) {
			push(PUNCTUATION.lastIndex);
		} else {
			push(i + String.fromCodePoint(source.codePointAt(i)!).length);
		}
	}
	return tokens;
}

export function isIdentifier(token: Token): boolean {
	return (
		token.end - token.start === token.text.length &&
		IDENTIFIER_START.test(token.text)
	);
}

function plainName(text: string): string {
	return text.startsWith("r#") ? text.slice(2) : text;
}

/** Token index of each closed `(`, `[` and `{`, mapped to the index of its closer. */
export function matchingBrackets(tokens: Token[]): Map<number, number> {
	const pairs = new Map<number, number>();
	const open: number[] = [];
	tokens.forEach(({ text }, i) => {
		if (text === "(" || text === "[" || text === "{") {
			open.push(i);
			return;
		}
		if (!(text in OPENERS)) return;
		for (let depth = open.length - 1; depth >= 0; depth--) {
			if (tokens[open[depth]].text !== OPENERS[text]) continue;
			pairs.set(open[depth], i);
			open.length = depth;
			return;
		}
	});
	return pairs;
}

/** Index of the token after the generic arguments that open at `from`. */
export function afterGenerics(
	tokens: Token[],
	from: number,
	pairs: Map<number, number>,
): number {
	let depth = 0;
	for (let i = from; i < tokens.length; i++) {
		const { text } = tokens[i];
		const close = pairs.get(i);
		if (close !== undefined) {
			i = close;
		} else if (text === "<") {
			depth++;
		} else if (text === ">") {
			if (--depth === 0) return i + 1;
		} else if (text === ";" || text in OPENERS) {
			break;
		}
	}
	return tokens.length;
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
			name: plainName(token.text),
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

export function repoMacroNames(tokens: Token[]): string[] {
	return tokens
		.filter(
			(token, i) =>
				isIdentifier(token) &&
				tokens[i - 1]?.text === "!" &&
				tokens[i - 2]?.text === "macro_rules",
		)
		.map((token) => plainName(token.text));
}
