import { isIdentifier, matchingBrackets, type Token } from "./lexer.js";

export const LISTED_MACROS: ReadonlySet<string> = new Set([
	"assert",
	"assert_eq",
	"assert_ne",
	"debug_assert",
	"debug_assert_eq",
	"debug_assert_ne",
	"format",
	"print",
	"println",
	"eprint",
	"eprintln",
	"write",
	"writeln",
	"panic",
	"todo",
	"unimplemented",
	"unreachable",
	"dbg",
	"vec",
	"anyhow",
	"bail",
	"ensure",
	"matches",
]);

// The grammar takes this letter as part of an identifier, so one character turns `name!` or `raw` into a plain name.
const MARK = "\u01C3";

// A call that replaces `name! { ... }` needs no `;` only where one of these, or the end of the file, follows.
const AFTER_BRACED = new Set([";", ",", ".", "?", ")", "]", "}"]);

/** Index of the first token of the path that ends in the name at `at`, such as `::std::vec`. */
function pathStart(tokens: Token[], at: number): number {
	let start = at;
	// The adjacency keeps `return ::std::vec!` from taking `return` as a segment.
	while (tokens[start - 1]?.text === "::") {
		const segment = tokens[start - 2];
		if (
			!segment ||
			!isIdentifier(segment) ||
			segment.end !== tokens[start - 1].start
		)
			return start - 1;
		start -= 2;
	}
	return tokens[start - 1]?.text === "$" ? start - 1 : start;
}

/** The comma that ends the first argument of the call whose arguments run from `from` to `to`. */
function firstComma(
	tokens: Token[],
	from: number,
	to: number,
	pairs: Map<number, number>,
): Token | undefined {
	let angles = 0;
	for (let i = from; i < to; i++) {
		const { text } = tokens[i];
		const close = pairs.get(i);
		if (close !== undefined) {
			i = close;
		} else if (
			text === "<" &&
			(angles > 0 || i === from || tokens[i - 1].text === "::")
		) {
			angles++;
		} else if (text === ">" && angles > 0) {
			angles--;
		} else if (text === "," && angles === 0) {
			return tokens[i];
		}
	}
	return undefined;
}

/**
 * Rewrites `source` so that the grammar reads the arguments of the listed macros as code. No character moves, and names
 * must still be read from `source`.
 */
export function maskRust(
	source: string,
	tokens: Token[],
	repoMacros: ReadonlySet<string>,
): { text: string; vecStarts: ReadonlySet<number> } {
	const out = source.split("");
	const vecStarts = new Set<number>();
	const pairs = matchingBrackets(tokens);
	const blanked: { from: number; to: number }[] = [];
	const blank = (from: number, to: number): void => {
		for (let i = from; i < to; i++) {
			if (out[i] !== "\n" && out[i] !== "\r") out[i] = " ";
		}
	};

	tokens.forEach((token, i) => {
		if (
			!isIdentifier(token) ||
			blanked.some(({ from, to }) => token.start >= from && token.start < to)
		)
			return;

		// The grammar reads `&raw` only as the start of `&raw const` or `&raw mut`.
		const next = tokens[i + 1]?.text;
		if (
			token.text === "raw" &&
			tokens[i - 1]?.text === "&" &&
			next !== "const" &&
			next !== "mut"
		) {
			out[token.end - 1] = MARK;
		}

		if (!LISTED_MACROS.has(token.text) || repoMacros.has(token.text)) return;
		const bang = tokens[i + 1];
		const closeIndex = pairs.get(i + 2);
		if (
			bang?.text !== "!" ||
			bang.start !== token.end ||
			closeIndex === undefined
		)
			return;
		const open = tokens[i + 2];
		const close = tokens[closeIndex];
		const following = tokens[closeIndex + 1]?.text;
		if (
			open.text === "{" &&
			following !== undefined &&
			!AFTER_BRACED.has(following)
		)
			return;

		const isVec = token.text === "vec";
		out[open.start] = isVec ? "[" : "(";
		out[close.start] = isVec ? "]" : ")";
		if (!isVec && token.text !== "matches") {
			out[bang.start] = MARK;
			return;
		}
		blank(tokens[pathStart(tokens, i)].start, open.start);
		if (isVec) {
			vecStarts.add(open.start);
			return;
		}
		// The other arguments of `matches!` are a pattern, which is not an expression.
		const comma = firstComma(tokens, i + 3, closeIndex, pairs);
		if (!comma) return;
		blank(comma.start, close.start);
		blanked.push({ from: comma.start, to: close.start });
	});

	return { text: out.join(""), vecStarts };
}
