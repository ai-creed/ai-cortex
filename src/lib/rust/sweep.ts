import type { Node } from "web-tree-sitter";
import type { Range } from "../models.js";
import { type Decl, type FileDecls, isFunction } from "./declarations.js";
import {
	type CallToken,
	isIdentifier,
	KEYWORDS,
	matchingBrackets,
	type Token,
} from "./lexer.js";
import type { ModuleGraph, Resolution } from "./modules.js";
import {
	macroUses,
	mayCallAt,
	modPathAt,
	pathAt,
	resolveAt,
} from "./token-paths.js";
import type { TrackedCall } from "./tracker.js";

// What stands in these is read by the compiler and its tools, never run.
const UNREAD_ATTRIBUTES = new Set(
	"cfg derive doc path allow deny warn expect repr link inline deprecated must_use".split(
		" ",
	),
);

/** An attribute that is not built in: its name, and the tokens from `from` to before `to` that it is given. */
export type Attribute = { name: string; from: number; to: number };

/**
 * `skipped`: the indices of the tokens that are no call, even in front of a `(`. `attributes`: those that are not built
 * in.
 */
export function notCalls(tokens: Token[]): {
	skipped: ReadonlySet<number>;
	attributes: readonly Attribute[];
} {
	const attributes: Attribute[] = [];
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
		if (name === from && UNREAD_ATTRIBUTES.has(text)) {
			skip(from, to - 1);
			return;
		}
		skipped.add(name);
		if (name !== from || text !== "cfg_attr") {
			attributes.push({ name: text, from: name + 1, to });
			return;
		}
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
	return { skipped, attributes };
}

/** A renaming `use`, and the module or block in which it holds. */
type Rename = { original: string; scope: Node; modPath: string };

/** The renaming `use` lines of the file that give a repo function another name, by that name, in source order. */
function renames(
	file: FileDecls,
	repoNames: ReadonlySet<string>,
): Map<string, Rename[]> {
	const found = new Map<string, Rename[]>();
	const uses = [...file.uses, ...file.localUses].sort(
		(a, b) => a.node.startIndex - b.node.startIndex,
	);
	for (const { alias, path, node, onlyType } of uses) {
		const original = path.at(-1);
		if (
			onlyType ||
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
		const rename = {
			original,
			scope,
			modPath: modPathAt(file, node.startIndex),
		};
		const list = found.get(alias);
		if (list) list.push(rename);
		else found.set(alias, [rename]);
	}
	return found;
}

/**
 * The function that a renaming `use` means at an offset. With several originals it is the one of the innermost module or
 * block around: of those in which the rename holds, else of any, since a glob may bring it from there. One row is the
 * limit, so it is the first when none is around.
 */
function renamedAt(list: Rename[], offset: number, modPath: string): string {
	if (list.every((r) => r.original === list[0].original))
		return list[0].original;
	let best = list[0];
	let size = Infinity;
	let isHeld = false;
	for (const rename of list) {
		const { startIndex, endIndex } = rename.scope;
		if (offset < startIndex || offset >= endIndex) continue;
		const held = holds(rename, offset, modPath);
		const length = endIndex - startIndex;
		if (held === isHeld ? length < size : held) {
			best = rename;
			size = length;
			isHeld = held;
		}
	}
	return best.original;
}

/** Whether a rename is in scope at an offset. A module inside its block does not see it. */
const holds = (rename: Rename, offset: number, modPath: string): boolean =>
	offset >= rename.scope.startIndex &&
	offset < rename.scope.endIndex &&
	rename.modPath === modPath;

/** The one name of the repo functions that a path names, if it names functions only. */
function functionName(found: Resolution): string | undefined {
	if (found.kind !== "decls") return undefined;
	const [first] = found.decls;
	return found.decls.every((d) => isFunction(d) && d.name === first.name)
		? first.name
		: undefined;
}

/** Turns offsets of `source` into positions as the rows have them. */
export function rangesIn(source: string): (from: number, to: number) => Range {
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
export function callers(
	decls: readonly Decl[],
): (offset: number) => Decl | null {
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
 * Those of `calls`, the calls that the tokens show, that name a repo function and that the tracker did not look at, such
 * as the ones in the body of a macro or in a region that did not parse. What they call cannot be told, so each is
 * unproved.
 */
export function sweepCalls(
	file: FileDecls,
	graph: ModuleGraph,
	tokens: Token[],
	calls: readonly CallToken[],
	visited: ReadonlySet<number>,
	repoNames: ReadonlySet<string>,
): TrackedCall[] {
	const renamed = renames(file, repoNames);
	const { skipped } = notCalls(tokens);
	const indexAt = new Map(tokens.map((token, i) => [token.start, i]));
	const rangeOf = rangesIn(file.source);
	const callerAt = callers(file.decls);
	const found: TrackedCall[] = [];
	const usedInMacro = macroUses(file, tokens);
	/** The function that a call without a receiver calls, where that is not what is written. */
	const renamedName = (
		at: number,
		start: number,
		name: string,
	): string | undefined => {
		const path = pathAt(tokens, at);
		const brought = usedInMacro(at, path).paths;
		if (brought) {
			const all = brought.map((from) => {
				const written = [...from, ...path.slice(1)];
				const found = resolveAt(graph, file, start, written, "value");
				return { last: written.at(-1)!, found };
			});
			const guess = ({ last, found }: (typeof all)[number]): string => {
				// Where the path is in doubt, a `use` elsewhere in the file may still tell what an alias stands for.
				const elsewhere =
					found.kind === "unknown" && !repoNames.has(last) && renamed.get(last);
				return elsewhere
					? renamedAt(elsewhere, start, modPathAt(file, start))
					: last;
			};
			// One row is the limit, so the first of the lines that `cfg` picks between and that brings a repo function.
			const original =
				all.map(({ found }) => functionName(found)).find(Boolean) ??
				all.map(guess).find((o) => repoNames.has(o));
			return original === name ? undefined : original;
		}
		const named =
			functionName(resolveAt(graph, file, start, path, "value")) ??
			mayCallAt(graph, file, start, path);
		if (named !== undefined) return named === name ? undefined : named;
		const list = renamed.get(name);
		if (!list) return undefined;
		const modPath = modPathAt(file, start);
		// Where the path does not resolve, a written name that is a repo function stays, unless a `use` may mean it.
		if (!repoNames.has(name) || ["self", "super", "crate"].includes(path[0]))
			return renamedAt(list, start, modPath);
		const held = list.filter((rename) => holds(rename, start, modPath));
		return path.length === 1 && held.length > 0
			? renamedAt(held, start, modPath)
			: undefined;
	};
	for (const call of calls) {
		const { name, start, nameEnd, close, afterDot } = call;
		const at = indexAt.get(start)!;
		if (visited.has(start) || skipped.has(at) || KEYWORDS.has(tokens[at].text))
			continue;
		const original = afterDot ? undefined : renamedName(at, start, name);
		if (original === undefined && !repoNames.has(name)) continue;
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
