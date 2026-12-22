import type { Node, Parser, Tree } from "web-tree-sitter";
import {
	blockCommentEnd,
	isIdentifier,
	matchingBrackets,
	type Token,
} from "./lexer.js";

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

// Before one of these, or the end of the file, a call that replaces `name! { ... }` needs nothing after it.
const AFTER_BRACED = new Set([";", ",", ".", "?", ")", "]", "}"]);

// One of these continues an expression that a braced macro started. After a statement they start the next one.
const OPERATORS = new Set([
	"+",
	"-",
	"*",
	"/",
	"%",
	"^",
	"&",
	"|",
	"<",
	">",
	"=",
	"!",
	"..",
	"..=",
	"as",
	"else",
]);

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

/** Token index of the `]` of each attribute. */
function attributeEnds(
	tokens: Token[],
	pairs: Map<number, number>,
): Set<number> {
	const ends = new Set<number>();
	for (const [open, close] of pairs) {
		const hash = tokens[open - 1]?.text === "!" ? open - 2 : open - 1;
		if (tokens[open].text === "[" && tokens[hash]?.text === "#")
			ends.add(close);
	}
	return ends;
}

/** Offset of the first space or tab between `from` and `to` that is not part of a comment. */
function blankBetween(
	source: string,
	from: number,
	to: number,
): number | undefined {
	let i = from;
	while (i < to) {
		if (source[i] === " " || source[i] === "\t") return i;
		if (source.startsWith("//", i)) {
			const newline = source.indexOf("\n", i);
			i = newline < 0 ? to : newline;
		} else if (source.startsWith("/*", i)) {
			i = blockCommentEnd(source, i);
		} else {
			i++;
		}
	}
	return undefined;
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
): {
	text: string;
	vecStarts: ReadonlySet<number>;
	patterns: readonly { from: number; to: number }[]; // of `matches!`, which the grammar does not get to see
} {
	const out = source.split("");
	const vecStarts = new Set<number>();
	const pairs = matchingBrackets(tokens);
	const attributes = attributeEnds(tokens, pairs);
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

		// The grammar knows neither `unsafe extern` blocks nor the `safe` items in them. The ABI string gives no token.
		if (
			token.text === "unsafe" &&
			tokens[i + 1]?.text === "extern" &&
			tokens[i + 2]?.text === "{"
		) {
			blank(token.start, token.end);
			const end = pairs.get(i + 2) ?? tokens.length;
			for (let j = i + 3; j < end; j++) {
				const item = tokens[j + 1]?.text;
				if (tokens[j].text === "safe" && (item === "fn" || item === "static"))
					blank(tokens[j].start, tokens[j].end);
			}
		}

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
		const following = tokens[closeIndex + 1];
		const start = pathStart(tokens, i);
		if (open.text === "{" && following && !AFTER_BRACED.has(following.text)) {
			const previous = tokens[start - 1]?.text;
			const isStatement =
				previous === undefined ||
				previous === "{" ||
				previous === "}" ||
				previous === ";" ||
				attributes.has(start - 1);
			const continues = !isStatement && OPERATORS.has(following.text);
			if (!continues) {
				if (!isStatement && previous !== "=>") return;
				// With the next code at column 0 or right against the brace, no character is free for the separator.
				const at = blankBetween(source, close.end, following.start);
				if (at === undefined) return;
				out[at] = isStatement ? ";" : ",";
			}
		}

		const isVec = token.text === "vec";
		out[open.start] = isVec ? "[" : "(";
		out[close.start] = isVec ? "]" : ")";
		if (!isVec && token.text !== "matches") {
			out[bang.start] = MARK;
			return;
		}
		blank(tokens[start].start, open.start);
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

	return { text: out.join(""), vecStarts, patterns: blanked };
}

/** Where a `::` stands before type arguments that the grammar could not read. */
function refusedSeparators(text: string, error: Node): number[] {
	const found: number[] = [];
	for (const child of error.namedChildren) {
		const args =
			child?.type === "generic_type_with_turbofish"
				? child.childForFieldName("type_arguments")
				: child?.type === "type_arguments"
					? child
					: null;
		if (!args) continue;
		let at = args.startIndex - 1;
		while (/\s/u.test(text[at] ?? "")) at--;
		if (text.startsWith("::", at - 1)) found.push(at - 1);
	}
	return found;
}

const errorLength = (errors: (Node | null)[]): number => {
	let length = 0;
	let end = 0;
	// Errors nest, and only the outer one of a nest counts.
	for (const error of errors) {
		if (!error || error.startIndex < end) continue;
		length += error.endIndex - error.startIndex;
		end = error.endIndex;
	}
	return length;
};

// Each pass can free the type arguments inside which the next separator stands.
const MAX_PASSES = 4;

/**
 * Parses masked text. The grammar does not know `Vec::<T>` where a type is written, so a `::` that it could not read
 * is blanked and the text parsed again. An expression, which needs the `::`, parses and is left as it is. Where the
 * blank makes it worse, as in a turbofish in a pattern, the first tree stays.
 */
export function parseRust(parser: Parser, text: string): Tree | null {
	const first = parser.parse(text);
	if (!first?.rootNode.hasError) return first;
	let best = first;
	let bestLength: number | undefined;
	let tree = first;
	const out = text.split("");
	for (let pass = 0; pass < MAX_PASSES && tree.rootNode.hasError; pass++) {
		const errors = tree.rootNode.descendantsOfType("ERROR");
		bestLength ??= errorLength(errors);
		const separators = errors.flatMap((error) =>
			refusedSeparators(text, error!),
		);
		let blanked = false;
		for (const at of separators) {
			if (out[at] !== ":") continue;
			out[at] = out[at + 1] = " ";
			blanked = true;
		}
		if (!blanked) break;
		const next = parser.parse(out.join(""));
		if (!next) break;
		if (tree !== best) tree.delete();
		tree = next;
		const length = errorLength(next.rootNode.descendantsOfType("ERROR"));
		if (length < bestLength) {
			if (best !== tree) best.delete();
			best = tree;
			bestLength = length;
		}
	}
	if (tree !== best) tree.delete();
	return best;
}
