import type { Node } from "web-tree-sitter";
import type { Range } from "../models.js";
import type { Decl, FileDecls } from "./declarations.js";
import {
	callTokens,
	isIdentifier,
	matchingBrackets,
	type Token,
} from "./lexer.js";
import type { TrackedCall } from "./tracker.js";

// A repo function can have one of these as a raw name, and `match (a, b)` is still no call to it. A word that some
// edition allows as a plain name, such as `gen`, stays out, except `dyn`, since `dyn (Trait)` is a type.
const KEYWORDS = new Set(
	"as break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while".split(
		" ",
	),
);

// What stands in these is read by the compiler and its tools, never run.
const BUILT_IN_ATTRIBUTES = new Set(
	"cfg derive doc path allow deny warn expect repr link inline deprecated must_use".split(
		" ",
	),
);

/** The indices of the tokens that are no call, even in front of a `(`. */
function notCalls(tokens: Token[]): Set<number> {
	const pairs = matchingBrackets(tokens);
	const skipped = new Set<number>();
	const skip = (from: number, to: number): void => {
		for (let i = from; i <= to; i++) skipped.add(i);
	};

	/** One attribute, whose tokens run from `from` to before `to`. */
	const attribute = (from: number, to: number): void => {
		let name = from;
		while (tokens[name + 1]?.text === "::") name += 2;
		const text = tokens[name]?.text;
		if (name === from && BUILT_IN_ATTRIBUTES.has(text)) {
			skip(from, to - 1);
			return;
		}
		skipped.add(name);
		if (name !== from || text !== "cfg_attr") return;
		// The condition comes first, and each of the others is an attribute.
		let start = from + 2;
		let isCondition = true;
		for (let i = start; i < to; i++) {
			const close = pairs.get(i);
			if (close !== undefined) i = close;
			if (i < to - 1 && tokens[i].text !== ",") continue;
			if (isCondition) skip(start, i);
			else if (i > start) attribute(start, i);
			isCondition = false;
			start = i + 1;
		}
	};

	/** The names that the body between `open` and its closer declares as tuple variants. */
	const variants = (open: number): void => {
		const close = pairs.get(open);
		if (close === undefined) return;
		for (let i = open + 1; i < close; i++) {
			const inner = pairs.get(i);
			if (inner !== undefined) i = inner;
			else if (["{", ",", "]"].includes(tokens[i - 1].text)) skipped.add(i);
		}
	};

	/** The `{` of the body of the `enum` at `at`, when it has one. */
	const enumBody = (at: number): number | null => {
		const name = at + (tokens[at + 1]?.text === "$" ? 2 : 1);
		if (!tokens[name] || !isIdentifier(tokens[name])) return null;
		if (!["{", "<", "where"].includes(tokens[name + 1]?.text)) return null;
		let angles = 0;
		// Stopping at the next `enum` keeps a run of the word from being read once for each.
		for (let i = name + 1; i < tokens.length; i++) {
			const { text } = tokens[i];
			if (text === "{" && angles === 0) return i;
			if ([")", "]", "}", ";", "enum"].includes(text)) return null;
			if (text === "<") angles++;
			else if (text === ">") angles--;
			else i = pairs.get(i) ?? i;
		}
		return null;
	};

	tokens.forEach(({ text }, i) => {
		if (text === "#") {
			const open = tokens[i + 1]?.text === "!" ? i + 2 : i + 1;
			const close = pairs.get(open);
			if (tokens[open]?.text === "[" && close !== undefined)
				attribute(open + 1, close);
		} else if (text === "cfg" && tokens[i + 1]?.text === "!") {
			const close = pairs.get(i + 2);
			if (close !== undefined) skip(i + 2, close);
		} else if (text === "struct") {
			skipped.add(i + 1);
		} else if (text === "enum") {
			const open = enumBody(i);
			if (open !== null) variants(open);
		}
	});
	return skipped;
}

/** A renaming `use`, and the module or block in which it holds. */
type Rename = { original: string; scope: Node };

/** The renaming `use` lines of the file that give a repo function another name, by that name, in source order. */
function renames(
	file: FileDecls,
	repoNames: ReadonlySet<string>,
): Map<string, Rename[]> {
	const found = new Map<string, Rename[]>();
	const uses = [...file.uses, ...file.localUses].sort(
		(a, b) => a.node.startIndex - b.node.startIndex,
	);
	for (const { alias, path, node } of uses) {
		const original = path.at(-1);
		if (
			!alias ||
			alias === "_" ||
			original === undefined ||
			original === alias ||
			!repoNames.has(original)
		)
			continue;
		let scope = node;
		while (scope.parent && !["block", "declaration_list"].includes(scope.type))
			scope = scope.parent;
		const list = found.get(alias);
		if (list) list.push({ original, scope });
		else found.set(alias, [{ original, scope }]);
	}
	return found;
}

/**
 * The function that a renaming `use` means at an offset. With several originals it is the one of the innermost module or
 * block around that has such a `use`, and the first when none is around, since one row is the limit.
 */
function renamedAt(list: Rename[], offset: number): string {
	if (list.every((r) => r.original === list[0].original))
		return list[0].original;
	let best = list[0];
	let size = Infinity;
	for (const rename of list) {
		const { startIndex, endIndex } = rename.scope;
		if (offset < startIndex || offset >= endIndex) continue;
		if (endIndex - startIndex < size) {
			best = rename;
			size = endIndex - startIndex;
		}
	}
	return best.original;
}

/** Whether the name at `at` can be one that a `use` gave: not a method, and not an item of some other path. */
const canBeRenamed = (tokens: Token[], at: number): boolean =>
	tokens[at - 1]?.text !== "." &&
	(tokens[at - 1]?.text !== "::" ||
		["self", "super", "crate"].includes(tokens[at - 2]?.text));

/** Turns offsets of `source` into positions as the rows have them. */
function rangesIn(source: string): (from: number, to: number) => Range {
	const starts = [0];
	for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1))
		starts.push(i + 1);
	const lineOf = (offset: number): number => {
		let low = 0;
		let high = starts.length;
		while (high - low > 1) {
			const middle = (low + high) >> 1;
			if (starts[middle] <= offset) low = middle;
			else high = middle;
		}
		return low;
	};
	return (from, to) => {
		const first = lineOf(from);
		const last = lineOf(to);
		return {
			line: first + 1,
			column: from - starts[first] + 1,
			endLine: last + 1,
			endColumn: to - starts[last],
		};
	};
}

/**
 * The symbol that makes a call at an offset: the innermost one around it that is not a module. Offsets have to be asked
 * for in rising order.
 */
function callers(decls: readonly Decl[]): (offset: number) => Decl | null {
	const sorted = decls
		.filter((decl) => decl.kind !== "namespace")
		.sort((a, b) => a.node.startIndex - b.node.startIndex);
	const around: Decl[] = [];
	let next = 0;
	return (offset) => {
		for (; next < sorted.length; next++) {
			if (sorted[next].node.startIndex > offset) break;
			around.push(sorted[next]);
		}
		while (around.length > 0 && around.at(-1)!.node.endIndex <= offset)
			around.pop();
		return around.at(-1) ?? null;
	};
}

/**
 * The calls to a repo name that the tracker did not look at, such as those in the body of a macro or in a region that
 * did not parse. What they call cannot be told, so each is unproved.
 */
export function sweepCalls(
	file: FileDecls,
	tokens: Token[],
	visited: ReadonlySet<number>,
	repoNames: ReadonlySet<string>,
): TrackedCall[] {
	const renamed = renames(file, repoNames);
	const skipped = notCalls(tokens);
	const indexAt = new Map(tokens.map((token, i) => [token.start, i]));
	const rangeOf = rangesIn(file.source);
	const callerAt = callers(file.decls);
	const found: TrackedCall[] = [];
	for (const call of callTokens(tokens)) {
		const { name, start, nameEnd, close, afterDot } = call;
		const at = indexAt.get(start)!;
		const uses = canBeRenamed(tokens, at) ? renamed.get(name) : undefined;
		const original = uses && renamedAt(uses, start);
		if (
			visited.has(start) ||
			skipped.has(at) ||
			KEYWORDS.has(tokens[at].text) ||
			(original === undefined && !repoNames.has(name))
		)
			continue;
		found.push({
			file: file.file,
			from: callerAt(start),
			writtenName: name,
			nameStart: start,
			nameRange: rangeOf(start, nameEnd),
			// A `(` that is never closed has the end of the last token in place of a `)`.
			site: rangeOf(start, file.source[close] === ")" ? close + 1 : close),
			kind: afterDot ? "method" : "call",
			outcome: { kind: "unproved", name: original ?? name },
		});
	}
	return found;
}
