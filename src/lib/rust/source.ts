import type { Node, Parser, Tree } from "web-tree-sitter";
import {
	afterGenerics,
	blockCommentEnd,
	isIdentifier,
	KEYWORDS,
	lexRust,
	matchingBrackets,
	plain,
	type Token,
} from "./lexer.js";
import { nodesOf } from "./nodes.js";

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

const OPERAND_KEYWORDS = new Set([
	"self",
	"Self",
	"super",
	"crate",
	"true",
	"false",
]);

/** Whether the token is a word that ends an operand, and not one in front of it such as `return`. */
const isOperandWord = (token: Token): boolean =>
	isIdentifier(token) &&
	(!KEYWORDS.has(token.text) || OPERAND_KEYWORDS.has(token.text));

/** Index of the first token of the path that ends in the name at `at`, such as `::std::vec`. */
function pathStart(tokens: Token[], at: number): number {
	let start = at;
	while (tokens[start - 1]?.text === "::") {
		const segment = tokens[start - 2];
		if (!segment || !isOperandWord(segment)) return start - 1;
		start -= 2;
	}
	return tokens[start - 1]?.text === "$" ? start - 1 : start;
}

/** Token index of the `]` of each attribute. */
function attributeEnds(
	tokens: Token[],
	pairs: ReadonlyMap<number, number>,
): Set<number> {
	const ends = new Set<number>();
	for (const [open, close] of pairs) {
		const hash = tokens[open - 1]?.text === "!" ? open - 2 : open - 1;
		if (tokens[open].text === "[" && tokens[hash]?.text === "#")
			ends.add(close);
	}
	return ends;
}

/** Offset of the first character that `is` accepts between `from` and `to` and that is not part of a comment. */
function findOutsideComments(
	source: string,
	from: number,
	to: number,
	is: (character: string) => boolean,
): number | undefined {
	let i = from;
	while (i < to) {
		if (source.startsWith("//", i)) {
			const newline = source.indexOf("\n", i);
			i = newline < 0 ? to : newline;
		} else if (source.startsWith("/*", i)) {
			i = blockCommentEnd(source, i);
		} else if (is(source[i])) {
			return i;
		} else {
			i++;
		}
	}
	return undefined;
}

const CLOSERS = new Set([")", "]", "}", "?"]);

/** Whether the path that ends in the token at `at` is the type behind an `as`, a `->` or a `:`. */
function endsWrittenType(tokens: Token[], at: number): boolean {
	if (!isIdentifier(tokens[at])) return false;
	let before = pathStart(tokens, at) - 1;
	const isPrefix = ({ text, start, end }: Token): boolean =>
		/^(?:[&*]|mut|const|dyn)$/u.test(text) ||
		// A lifetime.
		text.length < end - start;
	while (tokens[before] && isPrefix(tokens[before])) before--;
	return /^(?:as|->|:)$/u.test(tokens[before]?.text ?? "");
}

/** The comma that ends the first argument of the call whose arguments run from `from` to `to`. */
function firstComma(
	source: string,
	tokens: Token[],
	from: number,
	to: number,
	pairs: ReadonlyMap<number, number>,
): Token | undefined {
	let angles = 0;
	let lastClosed: number | undefined;
	let first: Token | undefined;
	/** Whether an operand starts at `i`, so that what stands there is no operator between two of them. */
	const startsOperand = (i: number): boolean => {
		const previous = tokens[i - 1];
		// A string or char literal gives no token.
		if (
			findOutsideComments(source, previous.end, tokens[i].start, (c) =>
				/\S/u.test(c),
			) !== undefined
		)
			return false;
		if (i === from) return true;
		return !(
			CLOSERS.has(previous.text) ||
			i - 1 === lastClosed ||
			/^\d/u.test(previous.text) ||
			isOperandWord(previous)
		);
	};
	const touches = (i: number): boolean =>
		tokens[i - 1].text === tokens[i].text &&
		tokens[i - 1].end === tokens[i].start;
	const opensGenerics = (i: number): boolean => {
		if (angles > 0 || tokens[i - 1].text === "::") return true;
		if (i > from && touches(i)) return false;
		return startsOperand(i) || endsWrittenType(tokens, i - 1);
	};
	for (let i = from; i < to; i++) {
		const { text } = tokens[i];
		const close = pairs.get(i);
		if (close !== undefined) {
			i = close;
		} else if (text === "|") {
			if (startsOperand(i)) {
				// The parameters of a closure run to the next one.
				do i = pairs.get(i) ?? i;
				while (++i < to && tokens[i].text !== "|");
			} else if (tokens[i + 1] && touches(i + 1)) i++;
		} else if (text === "<" && opensGenerics(i)) {
			angles++;
		} else if (text === ">" && angles > 0) {
			angles--;
			lastClosed = i;
		} else if (text === ",") {
			if (angles === 0) return tokens[i];
			first ??= tokens[i];
		}
	}
	// An angle that never closes was an operator.
	return angles > 0 ? first : undefined;
}

const BEFORE_TYPES = new Set(["..", "break", "return", "}"]);

/** Offsets of the `<` that may start a `<Type>::name` although the grammar takes them for an operator. */
function typeStarts(source: string, tokens: Token[]): Set<number> {
	const found = new Set<number>();
	tokens.forEach(({ text, start }, i) => {
		if (text !== "<" || i === 0) return;
		const previous = tokens[i - 1];
		const isLabel =
			source[previous.start] === "'" && tokens[i - 2]?.text === "break";
		if (isLabel || BEFORE_TYPES.has(previous.text)) found.add(start);
	});
	return found;
}

/**
 * The listed names under which a repo has or may have a macro of its own. `everywhere`: any call by such a name may be one
 * of it. `imported`: only those that a path or an import leads to it. In front of the others stands the one of core, and
 * rustc rejects them where it is in doubt. `stdCrates`: the names of std, core and alloc that lead to these in all of the
 * repo.
 */
export type RepoMacros = Record<
	"everywhere" | "imported" | "stdCrates",
	ReadonlySet<string>
>;

type Range = { from: number; to: number };

/** Which of the places in `tokens` hold a name of `imported` that a path or an import leads past the macro of core. */
function importedAt(
	tokens: Token[],
	pairs: ReadonlyMap<number, number>,
	{ imported: names, stdCrates }: RepoMacros,
): ReadonlySet<number> {
	if (names.size === 0) return new Set();
	/** Whether the path that starts at `at` leads into std. */
	const isIntoStd = (at: number): boolean =>
		stdCrates.has(tokens[tokens[at]?.text === "::" ? at + 1 : at]?.text ?? "");
	const found = new Set<number>();
	type Block = Range & { module: number; imports: Set<string> };
	const file: Block = {
		from: -1,
		to: tokens.length,
		module: -1,
		imports: new Set(),
	};
	const around = [file]; // the blocks around `i`
	const bare: { at: number; blocks: Block[] }[] = [];
	tokens.forEach(({ text }, i) => {
		while (around.length > 1 && around.at(-1)!.to <= i) around.pop();
		const block = around.at(-1)!;
		if (text === "{") {
			const module = tokens[i - 2]?.text === "mod" ? i : block.module;
			const to = pairs.get(i) ?? tokens.length;
			around.push({ from: i, to, module, imports: new Set() });
		} else if (text === "use" && !isIntoStd(i + 1)) {
			for (let at = i + 1; at < block.to && tokens[at].text !== ";"; at++)
				if (/^[,;}]$/u.test(tokens[at + 1]?.text ?? ""))
					block.imports.add(plain(tokens[at].text));
		} else if (names.has(text)) {
			const start = pathStart(tokens, i);
			if (start === i) {
				const blocks = around.filter(({ module }) => module === block.module);
				bare.push({ at: i, blocks });
			} else if (!isIntoStd(start)) found.add(i);
		}
	});
	// A block may hold the import behind the call.
	for (const { at, blocks } of bare)
		if (blocks.some(({ imports }) => imports.has(tokens[at].text)))
			found.add(at);
	return found;
}

/** `source` with the characters of `written` at their offsets. */
function replacedIn(
	source: string,
	written: ReadonlyMap<number, string>,
): string {
	let text = "";
	let done = 0;
	for (const at of [...written.keys()].sort((a, b) => a - b)) {
		text += source.slice(done, at) + written.get(at)!;
		done = at + 1;
	}
	return text + source.slice(done);
}

// The only words at which `maskRust` changes something.
const MASKED_WORDS = new Set([...LISTED_MACROS, "unsafe", "extern", "raw"]);

/**
 * Rewrites `source` so that the grammar reads the arguments of the listed macros as code. No character moves, and names
 * must still be read from `source`.
 */
export function maskRust(
	source: string,
	tokens: Token[],
	repoMacros: RepoMacros,
): {
	text: string;
	macros: ReadonlyMap<number, string>; // the names of the masked ones, by the start of their arguments
	patterns: readonly { from: number; to: number }[]; // of `matches!`, which the grammar does not get to see
	typeStarts: ReadonlySet<number>; // for `parseRust`
} {
	const written = new Map<number, string>(); // the characters that stand in place of those of the source
	const macros = new Map<number, string>();
	const pairs = matchingBrackets(tokens);
	let attributes: ReadonlySet<number> | undefined;
	const endsAttribute = (at: number): boolean =>
		(attributes ??= attributeEnds(tokens, pairs)).has(at);
	const others = importedAt(tokens, pairs, repoMacros);
	const blanked: { from: number; to: number }[] = [];
	const blank = (from: number, to: number): void => {
		for (let i = from; i < to; i++) {
			if (source[i] !== "\n" && source[i] !== "\r") written.set(i, " ");
		}
	};

	tokens.forEach((token, i) => {
		if (
			!MASKED_WORDS.has(token.text) ||
			!isIdentifier(token) ||
			blanked.some(({ from, to }) => token.start >= from && token.start < to)
		)
			return;

		// The grammar knows neither `unsafe extern` blocks nor the `safe` items and `unsafe` statics in them. The ABI string
		// gives no token.
		if (
			token.text === "unsafe" &&
			tokens[i + 1]?.text === "extern" &&
			tokens[i + 2]?.text === "{"
		) {
			blank(token.start, token.end);
			const end = pairs.get(i + 2) ?? tokens.length;
			for (let j = i + 3; j < end; j++) {
				const word = tokens[j].text;
				const item = tokens[j + 1]?.text;
				if (
					(word === "safe" && (item === "fn" || item === "static")) ||
					(word === "unsafe" && item === "static")
				)
					blank(tokens[j].start, tokens[j].end);
			}
		}

		// Nor does it know a raw string as the ABI.
		if (token.text === "extern" && tokens[i + 1]) {
			const strings: Token[] = [];
			const behind = token.end;
			lexRust(source.slice(behind, tokens[i + 1].start), strings);
			const [abi] = strings;
			if (abi?.text.startsWith("r")) {
				const quote = abi.text.indexOf('"');
				const last = abi.text.lastIndexOf('"');
				blank(behind + abi.start, behind + abi.start + quote);
				blank(behind + abi.start + last + 1, behind + abi.end);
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
			written.set(token.end - 1, MARK);
		}

		if (!LISTED_MACROS.has(token.text)) return;
		if (repoMacros.everywhere.has(token.text) || others.has(i)) return;
		const bang = tokens[i + 1];
		const closeIndex = pairs.get(i + 2);
		if (bang?.text !== "!" || closeIndex === undefined) return;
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
				endsAttribute(start - 1);
			const isArm = previous === "=>" && !OPERATORS.has(following.text);
			// Anywhere else, as in front of the block of an `if`, the code goes on.
			if (isStatement || isArm) {
				// With the next code at column 0 or right against the brace, no character is free for the separator.
				const at = findOutsideComments(
					source,
					close.end,
					following.start,
					(c) => c === " " || c === "\t",
				);
				if (at === undefined) return;
				written.set(at, isStatement ? ";" : ",");
			}
		}

		const isVec = token.text === "vec";
		written.set(open.start, isVec ? "[" : "(");
		written.set(close.start, isVec ? "]" : ")");
		macros.set(open.start, token.text);
		if (!isVec && token.text !== "matches") {
			written.set(bang.start, bang.start === token.end ? MARK : " ");
			return;
		}
		blank(tokens[start].start, open.start);
		if (isVec) return;
		// The other arguments of `matches!` are a pattern, which is not an expression.
		const comma = firstComma(source, tokens, i + 3, closeIndex, pairs);
		if (!comma) return;
		blank(comma.start, close.start);
		blanked.push({ from: comma.start, to: close.start });
	});

	return {
		text: replacedIn(source, written),
		macros,
		patterns: blanked,
		typeStarts: typeStarts(source, tokens),
	};
}

// A statement ends behind one of these, where the grammar may go on with an operator.
const STATEMENTS = new Set([
	"block",
	"const_block",
	"for_expression",
	"if_expression",
	"loop_expression",
	"macro_invocation",
	"match_expression",
	"unsafe_block",
	"while_expression",
]);

/** Where the statements of all blocks start that are expressions. */
function statementStarts(tree: Tree): ReadonlySet<number | undefined> {
	const nodes = tree.rootNode.descendantsOfType([
		"block",
		"expression_statement",
	]);
	return new Set(
		nodes.map((node) =>
			node?.type === "block"
				? node.namedChildren.filter((child) => !child?.isExtra).at(-1)
						?.startIndex
				: node?.startIndex,
		),
	);
}

/**
 * Rust starts a `<Type>::name` behind an open range, a `break`, a `return` and a block, where the grammar may read a
 * comparison or a shift. Another operator in place of the range or the word, which `replacedAt` tells from a written
 * one, or a `;` behind the block makes it read the type.
 */
function openTypes(
	parser: Parser,
	masked: string,
	starts: ReadonlySet<number>,
): string {
	let text = masked;
	// Each pass can free the arguments in which the next one stands.
	for (let pass = 0; starts.size > 0 && pass < MAX_PASSES; pass++) {
		const tree = parser.parse(text);
		if (!tree) return text;
		const out = text.split("");
		let statements: ReturnType<typeof statementStarts> | undefined;
		const put = (operator: string, from: number, to: number): void => {
			for (let i = from; i < to; i++)
				if (out[i] !== "\n" && out[i] !== "\r")
					out[i] = operator[i - from] ?? " ";
		};
		for (const node of tree.rootNode.descendantsOfType("binary_expression")) {
			const start = node?.childForFieldName("operator")?.startIndex;
			const left = node?.childForFieldName("left");
			if (!left || start === undefined || !starts.has(start)) continue;
			if (left.type === "range_expression") {
				const { startIndex, endIndex } = left.lastChild!;
				put(left.childCount > 1 ? "||" : "-", startIndex, endIndex);
			} else if (
				left.type === "break_expression" ||
				left.type === "return_expression"
			) {
				put("-", left.startIndex, left.endIndex);
			} else if (STATEMENTS.has(left.type)) {
				statements ??= statementStarts(tree);
				if (!statements.has(left.startIndex)) continue;
				const free = findOutsideComments(
					text,
					left.endIndex,
					start,
					(c) => c === " " || c === "\t",
				);
				if (free !== undefined) out[free] = ";";
			}
		}
		tree.delete();
		const next = out.join("");
		if (next === text) break;
		text = next;
	}
	return text;
}

/** What `parseRust` wrote an operator in place of, if it did. */
export function replacedAt(
	source: string,
	{ startIndex }: Node,
): "range" | "jump" | null {
	if (source.startsWith("..", startIndex)) return "range";
	return /^(?:break|return)/u.test(source.slice(startIndex, startIndex + 6))
		? "jump"
		: null;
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
 * blank makes it worse, as in a turbofish in a pattern, the first text stays.
 */
function parseSeparators(
	parser: Parser,
	text: string,
): { tree: Tree | null; text: string } {
	let tree = parser.parse(text);
	if (!tree?.rootNode.hasError) return { tree, text };
	let parsed = text;
	let best = { text, length: Infinity };
	const out = text.split("");
	for (let pass = 0; tree; pass++) {
		const errors = tree.rootNode.descendantsOfType("ERROR");
		const length = errorLength(errors);
		if (length < best.length) best = { text: parsed, length };
		if (pass === MAX_PASSES || !tree.rootNode.hasError) break;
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
		// Two trees of a large file at once would not fit in the parser's memory.
		tree.delete();
		parsed = out.join("");
		tree = parser.parse(parsed);
	}
	if (parsed === best.text) return { tree, text: parsed };
	tree?.delete();
	return { tree: parser.parse(best.text), text: best.text };
}

/** Type arguments from their `::` to behind their `>`, and the brackets `<` and `{`, which follow in a struct. */
type StructArguments = Record<"from" | "open" | "to" | "brace", number>;

/** The type arguments in front of a `{`, of which those in a struct pattern are not in the tree. */
export function structArguments(
	tokens: Token[],
	pairs: ReadonlyMap<number, number>,
): StructArguments[] {
	const found: StructArguments[] = [];
	for (let i = 0; i + 1 < tokens.length; i++) {
		if (tokens[i].text !== "::" || tokens[i + 1].text !== "<") continue;
		const end = afterGenerics(tokens, i + 1, pairs);
		if (tokens[end]?.text !== "{") continue;
		found.push({
			from: tokens[i].start,
			open: tokens[i + 1].start,
			to: tokens[end - 1].end,
			brace: tokens[end].start,
		});
	}
	return found;
}

/** Where the braces of all struct patterns open. */
const patternBraces = (tree: Tree | null): ReadonlySet<number | undefined> =>
	new Set(
		tree?.rootNode
			.descendantsOfType("struct_pattern")
			.map((node) => node?.children.find((c) => c?.type === "{")?.startIndex),
	);

/**
 * Parses masked text. The grammar knows no type arguments in a struct pattern. Its error can start behind them, or far
 * away, so all that may be such are blanked with their `::`, and those where it then reads no pattern are put back.
 */
function parsePatterns(
	parser: Parser,
	masked: string,
): ReturnType<typeof parseSeparators> & { hidden: readonly Range[] } {
	let read = parseSeparators(parser, masked);
	if (!read.tree?.rootNode.hasError) return { ...read, hidden: [] };
	const tokens = lexRust(masked);
	const all = structArguments(tokens, matchingBrackets(tokens));
	const parseWithout = (hidden: readonly StructArguments[]): void => {
		read.tree?.delete();
		const out = masked.split("");
		for (const { from, to } of hidden)
			for (let i = from; i < to; i++)
				if (out[i] !== "\n" && out[i] !== "\r") out[i] = " ";
		read = parseSeparators(parser, out.join(""));
	};
	if (all.length === 0) return { ...read, hidden: [] };
	parseWithout(all);
	const braces = patternBraces(read.tree);
	const inPattern = all.filter(({ brace }) => braces.has(brace));
	if (inPattern.length < all.length) parseWithout(inPattern);
	return { ...read, hidden: inPattern };
}

/**
 * How many blocks and lists of type arguments may stand in each other. What stands in one costs time for each one around
 * it. Code written by hand stays below 20, and generated types reach 64.
 */
export const MAX_NESTING = 128;

/** Those with exactly as many others around them as there may be. */
function tooDeep(tree: Tree): { from: number; to: number }[] {
	const found: { from: number; to: number }[] = [];
	const ends: number[] = [];
	for (const node of nodesOf(
		tree,
		"block",
		"declaration_list",
		"type_arguments",
	)) {
		while (ends.length > 0 && ends[ends.length - 1] <= node.startIndex)
			ends.pop();
		ends.push(node.endIndex);
		if (ends.length === MAX_NESTING + 1) {
			// A block starts with its label.
			const brace = node.children.find((child) => child?.type === "{");
			found.push({
				from: brace?.startIndex ?? node.startIndex,
				to: node.endIndex,
			});
		}
	}
	return found;
}

const OPENING = `${MARK}!{`;

/** Whether a macro call stands for code that is too deep. */
export const isTooDeep = (macro: Node): boolean =>
	macro.childForFieldName("macro")?.text === MARK;

/** The code that a macro call holds: its arguments, or all of it when it stands for code that is too deep. */
export const heldBy = (macro: Node): Node | null =>
	isTooDeep(macro)
		? macro
		: (macro.namedChildren.find((c) => c?.type === "token_tree") ?? null);

/**
 * Parses masked text. Code that is too deep comes out as the call of an unknown macro. `starts`: the `typeStarts` that
 * came with the text. `hidden` gets the type arguments that the tree does not have.
 */
export function parseRust(
	parser: Parser,
	masked: string,
	starts: ReadonlySet<number> = new Set(),
	hidden: Range[] = [],
): Tree | null {
	const {
		tree,
		text,
		hidden: inPatterns,
	} = parsePatterns(parser, openTypes(parser, masked, starts));
	for (const { from, to } of inPatterns) hidden.push({ from, to });
	const deep = tree ? tooDeep(tree) : [];
	if (deep.length === 0) return tree;
	const out = text.split("");
	for (const { from, to } of deep) {
		const end = /[}>]/u.test(text[to - 1]) ? to - 1 : to;
		const free: number[] = [];
		for (let i = from + 1; i < end; i++)
			if (out[i] !== "\n" && out[i] !== "\r") free.push(i);
		// Less than that has no room for the macro call, nor for much that could be too deep.
		if (free.length <= OPENING.length) continue;
		free.forEach((at, i) => (out[at] = OPENING[i] ?? " "));
		out[free.at(-1)!] = "}";
	}
	tree!.delete();
	return parser.parse(out.join(""));
}
