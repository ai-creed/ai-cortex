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
import { behindMacros } from "./renames.js";
import {
	type Brought,
	macroUses,
	mayCallAt,
	mayStartInRepoAt,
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
type Rename = {
	original: string;
	path: readonly string[];
	scope: Node;
	modPath: string;
};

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
			path,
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
 * The functions that a renaming `use` may mean at an offset: those of the innermost module or block around, of those in
 * which the rename holds, else of any, since a glob may bring it from there. All of them when none is around.
 */
function renamedAt(list: Rename[], offset: number, modPath: string): string[] {
	let best = list;
	let size = Infinity;
	let isHeld = false;
	for (const rename of list) {
		const { startIndex, endIndex } = rename.scope;
		if (offset < startIndex || offset >= endIndex) continue;
		const held = holds(rename, offset, modPath);
		const length = endIndex - startIndex;
		if (held === isHeld && length === size) best.push(rename);
		else if (held === isHeld ? length < size : held) {
			best = [rename];
			size = length;
			isHeld = held;
		}
	}
	return best.map((rename) => rename.original);
}

/** Whether a rename is in scope at an offset. A module inside its block does not see it. */
const holds = (rename: Rename, offset: number, modPath: string): boolean =>
	offset >= rename.scope.startIndex &&
	offset < rename.scope.endIndex &&
	rename.modPath === modPath;

const functionNames = (found: Resolution): string[] =>
	found.kind === "decls"
		? found.decls.filter(isFunction).map((d) => d.name)
		: [];

/** Whether a path names repo functions of one name and nothing else. */
const isOneName = (found: Resolution): boolean =>
	found.kind === "decls" &&
	found.decls.every((d) => isFunction(d) && d.name === found.decls[0].name);

/**
 * Tells the original names of the repo functions that a path at an offset may mean, more than one where `cfg` picks
 * between renames. `used`: what the `use` lines inside a macro say of the path.
 */
export function originalsIn(
	file: FileDecls,
	graph: ModuleGraph,
	repoNames: ReadonlySet<string>,
): (start: number, path: readonly string[], used?: Brought) => string[] {
	const renamed = renames(file, repoNames);
	const resolve = (start: number, path: readonly string[]): Resolution =>
		resolveAt(graph, file, start, path, "value");
	/** Whether a path without an answer may still name something of the repo. */
	const isInDoubt = (
		start: number,
		path: readonly string[],
		{ kind }: Resolution,
	): boolean =>
		kind === "unknown" && mayStartInRepoAt(graph, file, start, path);

	const broughtBy = (
		start: number,
		paths: readonly (readonly string[])[],
	): string[] => {
		const names: string[] = [];
		// What is outside, or no function, is only taken where nothing else is there.
		const others: string[] = [];
		for (const path of paths) {
			const found = resolve(start, path);
			const last = path.at(-1)!;
			const own =
				found.kind === "unknown"
					? mayCallAt(graph, file, start, path)
					: functionNames(found);
			// Where the path is in doubt, a `use` elsewhere in the file may still tell what an alias stands for.
			const elsewhere =
				found.kind === "unknown" && !repoNames.has(last) && renamed.get(last);
			if (own.length > 0) names.push(...own);
			else if (elsewhere)
				names.push(...renamedAt(elsewhere, start, modPathAt(file, start)));
			else (isInDoubt(start, path, found) ? names : others).push(last);
		}
		const known = names.filter((name) => repoNames.has(name));
		return known.length > 0 ? known : others;
	};

	const around = (start: number, path: readonly string[]): string[] => {
		const found = resolve(start, path);
		if (isOneName(found)) return functionNames(found);
		const others =
			found.kind === "outside"
				? []
				: behindMacros(graph, path, "value").filter((name) =>
						repoNames.has(name),
					);
		return [...seenAround(start, path, found), ...others];
	};

	/** What the module tree and the `use` lines of the file show. */
	const seenAround = (
		start: number,
		path: readonly string[],
		found: Resolution,
	): string[] => {
		const name = path.at(-1)!;
		const list = renamed.get(name) ?? [];
		const modPath = modPathAt(file, start);
		const held =
			path.length === 1
				? list.filter((rename) => holds(rename, start, modPath))
				: [];
		const names = [
			...functionNames(found),
			...mayCallAt(graph, file, start, path),
			...held
				.filter((r) => isInDoubt(start, r.path, resolve(start, r.path)))
				.map((r) => r.original),
		];
		if (names.length > 0) return names;
		// Where the path does not resolve, a written name that is a repo function stays, unless a `use` may mean it.
		const isElsewhere =
			!repoNames.has(name) || ["self", "super", "crate"].includes(path[0]);
		const meant = isElsewhere ? list : held;
		return meant.length > 0 ? renamedAt(meant, start, modPath) : [name];
	};

	return (start, path, used) => {
		const { paths, globs = [] } = used ?? {};
		const names = [
			...(paths ? broughtBy(start, paths) : around(start, path)),
			...globs.flatMap((glob) =>
				mayCallAt(graph, file, start, [...glob, ...path]),
			),
		].filter((name) => repoNames.has(name));
		const written = path.at(-1)!;
		if (names.length === 0 && repoNames.has(written)) return [written];
		return [...new Set(names)];
	};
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
	const originals = originalsIn(file, graph, repoNames);
	const { skipped } = notCalls(tokens);
	const indexAt = new Map(tokens.map((token, i) => [token.start, i]));
	const rangeOf = rangesIn(file.source);
	const callerAt = callers(file.decls);
	const found: TrackedCall[] = [];
	const usedInMacro = macroUses(file, tokens);
	/** What a call without a receiver may call. */
	const namesAt = (at: number, start: number): string[] => {
		const path = pathAt(tokens, at);
		return originals(start, path, usedInMacro(at, path));
	};
	for (const call of calls) {
		const { name, start, nameEnd, close, afterDot } = call;
		const at = indexAt.get(start)!;
		if (visited.has(start) || skipped.has(at) || KEYWORDS.has(tokens[at].text))
			continue;
		const names = afterDot
			? [name].filter((own) => repoNames.has(own))
			: namesAt(at, start);
		if (names.length === 0) continue;
		found.push({
			file: file.file,
			from: callerAt(start),
			writtenName: name,
			nameStart: start,
			nameRange: rangeOf(start, nameEnd),
			// A `(` that is never closed has the end of the last token in place of a `)`.
			site: rangeOf(start, file.source[close] === ")" ? close + 1 : close),
			kind: afterDot ? "method" : "call",
			outcome: { kind: "unproved", names },
		});
	}
	return found;
}
