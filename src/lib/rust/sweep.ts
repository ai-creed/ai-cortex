import type { Range } from "../models.js";
import type { Decl, FileDecls } from "./declarations.js";
import { callTokens, matchingBrackets, type Token } from "./lexer.js";
import type { TrackedCall } from "./tracker.js";

// A repo function can have one of these as a raw name, and `match (a, b)` is still no call to it.
const KEYWORDS = new Set(
	"as async await break const continue crate dyn else enum extern false fn for gen if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while".split(
		" ",
	),
);

// What stands in these is read by the compiler and its tools, never run.
const BUILT_IN_ATTRIBUTES = new Set(
	"cfg derive doc path allow deny warn expect repr link inline deprecated must_use".split(
		" ",
	),
);

/** The ranges of token indices, ends included, in which a `name(` is no call. */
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
		const close = pairs.get(open) ?? tokens.length;
		for (let i = open + 1; i < close; i++) {
			const inner = pairs.get(i);
			if (inner !== undefined) i = inner;
			else if (["{", ",", "]"].includes(tokens[i - 1].text)) skipped.add(i);
		}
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
			let open = i + 2;
			while (open < tokens.length && !["{", ";"].includes(tokens[open].text))
				open++;
			if (tokens[open]?.text === "{") variants(open);
		}
	});
	return skipped;
}

/** The names that a renaming `use` of the file gives to a repo function, each with the original. */
function renames(
	file: FileDecls,
	repoNames: ReadonlySet<string>,
): Map<string, string> {
	const found = new Map<string, string>();
	const uses = [...file.uses, ...file.localUses].sort(
		(a, b) => a.node.startIndex - b.node.startIndex,
	);
	for (const { alias, path } of uses) {
		const original = path.at(-1);
		if (
			alias &&
			alias !== "_" &&
			original !== undefined &&
			original !== alias &&
			repoNames.has(original) &&
			!found.has(alias)
		)
			found.set(alias, original);
	}
	return found;
}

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
		const original = afterDot ? undefined : renamed.get(name);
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
			site: rangeOf(start, Math.min(close + 1, file.source.length)),
			kind: afterDot ? "method" : "call",
			outcome: { kind: "unproved", name: original ?? name },
		});
	}
	return found;
}
