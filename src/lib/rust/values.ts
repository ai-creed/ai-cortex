// The functions that are named without being called, in the code that the tracker does not walk.
import type { RefEdge } from "../models.js";
import { type FileDecls, isFunction } from "./declarations.js";
import {
	afterGenerics,
	isIdentifier,
	KEYWORDS,
	lexRust,
	matchingBrackets,
	plain,
	stringValue,
	type Token,
} from "./lexer.js";
import type { ModuleGraph, Resolution } from "./modules.js";
import { nodesOf } from "./nodes.js";
import { behindMacros } from "./renames.js";
import { heldBy, structArguments } from "./source.js";
import { callers, notCalls, originalsIn, rangesIn } from "./sweep.js";
import {
	type Brought,
	isGenericAt,
	macroUses,
	mayNameAt,
	pathAt,
	resolveAt,
} from "./token-paths.js";

export type RepoNames = {
	any: ReadonlySet<string>; // of functions and methods
	free: ReadonlySet<string>; // of functions, which a plain name can reach
	made: ReadonlySet<string>; // of structs and variants, which a call or a literal can make
};

const names = new WeakMap<ModuleGraph, RepoNames>();

export function repoNamesOf(graph: ModuleGraph): RepoNames {
	let found = names.get(graph);
	if (!found) {
		const any = new Set<string>();
		const free = new Set<string>();
		const made = new Set<string>();
		for (const file of graph.files.values())
			for (const decl of file.decls) {
				if (decl.kind === "struct" || decl.kind === "enum_member")
					made.add(decl.name);
				if (!isFunction(decl)) continue;
				any.add(decl.name);
				if (decl.kind === "function") free.add(decl.name);
			}
		found = { any, free, made };
		names.set(graph, found);
	}
	return found;
}

/** The rows of a value without a target: one for each original name that it may have. */
export const unresolvedRows = (
	row: RefEdge,
	names: readonly string[],
): RefEdge[] =>
	[...new Set(names)].map((name) =>
		name === row.name ? row : { ...row, original: name },
	);

// Built-in attributes that take strings which are never paths.
const PLAIN_STRINGS = new Set(
	"crate_name crate_type export_name feature lang link_name link_section rustc_diagnostic_item should_panic target_feature windows_subsystem".split(
		" ",
	),
);

// After one of these a name is declared, bound or a member of something.
const BEFORE_NO_VALUE = new Set(
	". $ fn struct enum union trait mod let const static type for impl dyn ref as".split(
		" ",
	),
);

/** The index of the last name in the tokens of a string, if they are a path as a whole, generic arguments included. */
function lastNameOf(tokens: Token[]): number | null {
	const pairs = matchingBrackets(tokens);
	let i = tokens[0]?.text === "::" ? 1 : 0;
	if (tokens[0]?.text === "<") {
		i = afterGenerics(tokens, 0, pairs);
		if (tokens[i++]?.text !== "::") return null;
	}
	while (tokens[i] && isIdentifier(tokens[i])) {
		const name = i++;
		if (tokens[i]?.text === "::" && tokens[i + 1]?.text === "<")
			i = afterGenerics(tokens, i + 1, pairs);
		if (i >= tokens.length) return name;
		if (tokens[i++].text !== "::") break;
	}
	return null;
}

/** Whether the name at `at` is declared there, is called, is a key or is only the start of a path. */
function isNoValue(
	tokens: Token[],
	at: number,
	pairs: ReadonlyMap<number, number>,
): boolean {
	const previous = tokens[at - 1]?.text;
	if (BEFORE_NO_VALUE.has(previous)) return true;
	if (previous === "mut" && tokens[at - 2]?.text === "let") return true;
	if (previous === "!" && tokens[at - 2]?.text === "macro_rules") return true;
	let next = at + 1;
	if (tokens[next]?.text === "::" && tokens[next + 1]?.text === "<")
		next = afterGenerics(tokens, next + 1, pairs);
	const text = tokens[next]?.text;
	// A function has no fields, though it can have methods.
	if (text === ".") {
		let after = next + 2;
		if (tokens[after]?.text === "::" && tokens[after + 1]?.text === "<")
			after = afterGenerics(tokens, after + 1, pairs);
		return tokens[after]?.text !== "(";
	}
	if (text === "!") return ["(", "[", "{"].includes(tokens[next + 1]?.text);
	if (text === "=") return tokens[next + 1]?.text !== "=";
	return text === "(" || text === "::" || text === ":";
}

/** The indices of the tokens of the `use` lines, which only bring names. */
function useLines(tokens: Token[]): Set<number> {
	const found = new Set<number>();
	for (let i = 0; i < tokens.length; i++) {
		// `impl Trait + use<'a>` is no import.
		if (tokens[i].text !== "use" || tokens[i + 1]?.text === "<") continue;
		// A bracket that closes what is around ends a line without `;`.
		for (let depth = 0; i < tokens.length; i++) {
			const { text } = tokens[i];
			if (["(", "[", "{"].includes(text)) depth++;
			else if ([")", "]", "}"].includes(text) && --depth < 0) break;
			found.add(i);
			if (text === ";") break;
		}
	}
	return found;
}

type Span = { from: number; to: number };

/**
 * Takes the tokens of the arguments of a `matches!` behind its value, from `from` to before `to`. The pattern calls
 * nothing and names no function, and what it binds is a variable in the guard behind it.
 */
function wantGuard(
	tokens: Token[],
	from: number,
	to: number,
	want: (i: number) => void,
): void {
	const bound = new Set<string>();
	let inGuard = false;
	for (let i = from; i < to; i++) {
		const { text } = tokens[i];
		if (text === "if") inGuard = true;
		else if (!inGuard) {
			// A name before `:` is that of a field, and binds nothing.
			if (tokens[i + 1]?.text !== ":") bound.add(plain(text));
		} else if (!bound.has(plain(text)) || tokens[i - 1]?.text === "::") want(i);
	}
}

/** The parts of a file that the tracker does not walk, as far as the tree shows them. */
function unwalked({ tree }: FileDecls): Span[] {
	const root = tree.rootNode;
	const nodes = [
		...nodesOf(tree, "macro_invocation", "macro_definition"),
		...(root.hasError ? root.descendantsOfType("ERROR") : []),
	];
	// Array lengths and const arguments are values too, inside a type.
	const inTypes = nodesOf(tree, "array_type", "type_arguments").flatMap(
		(node) =>
			node.type === "array_type"
				? [node.childForFieldName("length")]
				: node.namedChildren.filter((c) => c?.type === "block"),
	);
	return [...nodes, ...inTypes].flatMap((node) => {
		const part = node?.type === "macro_invocation" ? heldBy(node) : node;
		return part ? [{ from: part.startIndex, to: part.endIndex }] : [];
	});
}

/** The index of the first of the tokens, in their order, that starts at `offset` or behind it. */
function firstFrom(tokens: Token[], offset: number): number {
	let low = 0;
	let high = tokens.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (tokens[middle].start < offset) low = middle + 1;
		else high = middle;
	}
	return low;
}

/** What `unwalked` takes from types, for the types between two tokens: blocks, array lengths and the arguments of macros. */
function valuesInTypes(
	tokens: Token[],
	start: number,
	end: number,
	pairs: ReadonlyMap<number, number>,
): Span[] {
	const found: Span[] = [];
	const arrayEnds: number[] = [];
	for (let from = start; from < end; from++) {
		const { text } = tokens[from];
		const close = pairs.get(from) ?? end;
		const isValue =
			text === "{" || (close < end && tokens[from - 1].text === "!");
		if (text === "[" && !isValue) arrayEnds.push(close);
		else if (text === "]") arrayEnds.pop();
		if (!isValue && text !== ";") continue;
		const to = isValue ? close : (arrayEnds.pop() ?? end);
		found.push({ from, to });
		from = to;
	}
	return found;
}

/**
 * The values in the type arguments of struct patterns as the indices of their tokens. The tree has none of them:
 * `parseRust` blanks the type arguments there.
 */
function blankedArguments(
	file: FileDecls,
	tokens: Token[],
	pairs: ReadonlyMap<number, number>,
): Span[] {
	const root = file.tree.rootNode;
	return structArguments(tokens, pairs).flatMap(({ open, to, brace }) =>
		root.descendantForIndex(brace)?.parent?.type === "struct_pattern"
			? valuesInTypes(
					tokens,
					firstFrom(tokens, open),
					firstFrom(tokens, to),
					pairs,
				)
			: [],
	);
}

export type SweptFile = {
	tokens: Token[];
	strings: Token[];
	patterns: readonly Span[]; // those of `matches!`
	isUnwalked: boolean; // the tracker could not walk any of it
};

/**
 * The `value` rows of the names, and of the strings in attributes, that the tracker does not look at. A name is read
 * in the module around it, so a local variable there is not seen.
 */
export function sweepValues(
	file: FileDecls,
	graph: ModuleGraph,
	{ tokens, strings, patterns, isUnwalked }: SweptFile,
	visited: ReadonlySet<number>,
): RefEdge[] {
	const { any, free } = repoNamesOf(graph);
	const { skipped, attributes } = notCalls(tokens);
	const pairs = matchingBrackets(tokens);
	const uses = useLines(tokens);
	const usedInMacro = macroUses(file, tokens);
	const rangeOf = rangesIn(file.source);
	const originals = originalsIn(file, graph, any);
	const found: {
		start: number;
		end: number;
		name: string;
		to: string | undefined;
		names: string[]; // the original ones, of a row without a target
	}[] = [];

	const mayBeFunction = (start: number, segments: readonly string[]) =>
		mayNameAt(graph, file, start, segments).some(isFunction);

	/** The one key that every one of the paths names, when all of them name functions. */
	const keyOf = (all: Resolution[]): string | undefined => {
		const decls = all.flatMap((r) => (r.kind === "decls" ? r.decls : []));
		const one =
			all.every((r) => r.kind === "decls") &&
			decls.every((d) => isFunction(d) && d.key === decls[0].key);
		return one ? decls[0].key : undefined;
	};

	/** Takes the rows of a path, if it can mean a repo function. `used`: what the `use` lines inside a macro say of it. */
	const take = (
		start: number,
		end: number,
		segments: string[],
		used?: Brought,
	): void => {
		const name = segments[segments.length - 1];
		const isAlone = segments.length === 1;
		const brought = used?.paths;
		const paths = brought ?? [segments];
		const parameter = brought
			? "no"
			: isGenericAt(
					graph,
					file,
					start,
					segments[0],
					isAlone ? "value" : "type",
				);
		if (isAlone && parameter === "yes" && !used?.globs) return;
		// A `use` line cannot name a method.
		const reachable = brought && isAlone ? free : any;
		const resolved = paths.map((p) =>
			resolveAt(graph, file, start, p, "value"),
		);
		// A function that a glob brings need not be visible by the name alone.
		const isGlobbed = used?.globs?.some((glob) =>
			mayBeFunction(start, [...glob, ...segments]),
		);
		// What a type parameter has shows in its bounds alone.
		const isOfParameter = !isAlone && parameter !== "no" && reachable.has(name);
		const mayMean = (path: readonly string[], found: Resolution): boolean => {
			if (found.kind === "decls") return found.decls.some(isFunction);
			if (found.kind !== "unknown") return false;
			if (path.length === 1) return mayBeFunction(start, path);
			if (!reachable.has(name) && !reachable.has(path.at(-1)!)) return false;
			// A module of the name is what the path means, as in `serde(with = "..")`, unless a function may share it.
			return (
				resolveAt(graph, file, start, path, "type").kind !== "module" ||
				mayBeFunction(start, path)
			);
		};
		const isMeant =
			parameter !== "yes" &&
			paths.some((path, i) => mayMean(path, resolved[i]));
		// The written name alone may as well be that of a variable.
		const isRenamed =
			!brought &&
			behindMacros(graph, segments, "value").some(
				(own) => own !== name && reachable.has(own),
			);
		if (!isMeant && !isOfParameter && !isGlobbed && !isRenamed) return;
		const isDoubtful = used?.isDoubtful || parameter !== "no";
		const to = isDoubtful ? undefined : keyOf(resolved);
		const names =
			to === undefined
				? originals(start, segments, used).filter((own) => reachable.has(own))
				: [];
		found.push({ start, end, name, to, names });
	};

	const wanted = new Set<number>();
	const want = (from: number, to: number): void => {
		for (let i = from; i < to; i++) wanted.add(i);
	};
	const spans = isUnwalked
		? [{ from: 0, to: file.source.length }]
		: unwalked(file);
	for (const { from, to } of spans)
		want(firstFrom(tokens, from), firstFrom(tokens, to));
	if (!isUnwalked)
		for (const { from, to } of patterns)
			wantGuard(tokens, firstFrom(tokens, from), firstFrom(tokens, to), (i) =>
				wanted.add(i),
			);
	for (const { from, to } of attributes) want(from, to);
	for (const { from, to } of blankedArguments(file, tokens, pairs))
		want(from, to);

	for (const at of wanted) {
		const token = tokens[at];
		if (
			!isIdentifier(token) ||
			KEYWORDS.has(token.text) ||
			skipped.has(at) ||
			uses.has(at) ||
			visited.has(token.start) ||
			isNoValue(tokens, at, pairs)
		)
			continue;
		const path = pathAt(tokens, at);
		take(token.start, token.end, path, usedInMacro(at, path));
	}

	for (const { name, from, to } of attributes) {
		if (PLAIN_STRINGS.has(name) || from >= to) continue;
		// A string is no token, so the last one may be behind all of them.
		const argumentsEnd = tokens[to]?.start ?? file.source.length;
		for (
			let i = firstFrom(strings, tokens[from].start);
			i < strings.length && strings[i].end <= argumentsEnd;
			i++
		) {
			const string = strings[i];
			const value = stringValue(string.text);
			if (value === null) continue;
			const inner = lexRust(value);
			const last = lastNameOf(inner);
			// Comments and literals give no token, and make text of a string that has a path in it.
			const spelled = inner.map((t) => value.slice(t.start, t.end)).join("");
			if (last === null || spelled !== value.replace(/\s/gu, "")) continue;
			// The quote and the `#`s of a raw string end it.
			const content =
				string.start + string.text.lastIndexOf('"') - value.length;
			take(
				content + inner[last].start,
				content + inner[last].end,
				pathAt(inner, last),
			);
		}
	}

	const callerAt = callers(file.decls);
	return found
		.sort((a, b) => a.start - b.start)
		.flatMap(({ start, end, name, to, names }) => {
			const from = callerAt(start)?.key;
			const row: RefEdge = {
				file: file.file,
				name,
				kind: "value",
				range: rangeOf(start, end),
				...(from ? { from } : {}),
			};
			if (to !== undefined) return [{ ...row, to }];
			return unresolvedRows(row, names.length > 0 ? names : [name]);
		});
}
