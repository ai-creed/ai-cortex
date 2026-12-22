// The functions that are named without being called, in the code that the tracker does not walk.
import type { RefEdge } from "../models.js";
import { type Decl, type FileDecls, stringValue } from "./declarations.js";
import {
	afterGenerics,
	isIdentifier,
	matchingBrackets,
	type Token,
} from "./lexer.js";
import type { ModuleGraph } from "./modules.js";
import { callers, KEYWORDS, notCalls, rangesIn } from "./sweep.js";
import { pathAt, resolveAt } from "./token-paths.js";

export type RepoNames = {
	any: ReadonlySet<string>; // of functions and methods
	free: ReadonlySet<string>; // of functions, which a plain name can reach
};

const names = new WeakMap<ModuleGraph, RepoNames>();

export function repoNamesOf(graph: ModuleGraph): RepoNames {
	let found = names.get(graph);
	if (!found) {
		const any = new Set<string>();
		const free = new Set<string>();
		for (const file of graph.files.values())
			for (const decl of file.decls) {
				if (!isFunction(decl)) continue;
				any.add(decl.name);
				if (decl.kind === "function") free.add(decl.name);
			}
		found = { any, free };
		names.set(graph, found);
	}
	return found;
}

export const isFunction = (decl: Decl): boolean =>
	decl.kind === "function" || decl.kind === "method";

// Built-in attributes that take strings which are never paths.
const PLAIN_STRINGS = new Set(
	"crate_name crate_type export_name feature link_name link_section should_panic target_feature windows_subsystem".split(
		" ",
	),
);

// After one of these a name is declared, bound or a member of something.
const BEFORE_NO_VALUE = new Set(
	". $ fn struct enum union trait mod let const static type for impl dyn ref as".split(
		" ",
	),
);

const PATH =
	/^(?:::)?[_\p{XID_Start}]\p{XID_Continue}*(?:::[_\p{XID_Start}]\p{XID_Continue}*)*$/u;

/** Whether the name at `at` is declared there, is called, is a key or is only the start of a path. */
function isNoValue(
	tokens: Token[],
	at: number,
	pairs: Map<number, number>,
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
	if (text === ".") return tokens[next + 2]?.text !== "(";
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
		for (; i < tokens.length && tokens[i].text !== ";"; i++) found.add(i);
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
			if (tokens[i + 1]?.text !== ":") bound.add(text);
		} else if (!bound.has(text)) want(i);
	}
}

/** The parts of a file that the tracker does not walk, as far as the tree shows them. */
function unwalked(file: FileDecls): Span[] {
	const root = file.tree.rootNode;
	// The query drops the other types when `ERROR` is one of them.
	const nodes = [
		...root.descendantsOfType(["macro_invocation", "macro_definition"]),
		...root.descendantsOfType("ERROR"),
	];
	return nodes.flatMap((node) => {
		const part =
			node?.type === "macro_invocation"
				? node.namedChildren.find((c) => c?.type === "token_tree")
				: node;
		return part ? [{ from: part.startIndex, to: part.endIndex }] : [];
	});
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
	const { any } = repoNamesOf(graph);
	const { skipped, attributes } = notCalls(tokens);
	const pairs = matchingBrackets(tokens);
	const uses = useLines(tokens);
	const rangeOf = rangesIn(file.source);
	const found: {
		start: number;
		end: number;
		name: string;
		to: string | undefined;
	}[] = [];

	/** Takes the row of a path, if it can mean a repo function. */
	const take = (start: number, end: number, segments: string[]): void => {
		const name = segments[segments.length - 1];
		const resolved = resolveAt(graph, file, start, segments, "value");
		if (resolved.kind === "decls") {
			const { decls } = resolved;
			if (!decls.some(isFunction)) return;
			const [first] = decls;
			const isOne = decls.every((d) => isFunction(d) && d.key === first.key);
			found.push({ start, end, name, to: isOne ? first.key : undefined });
		} else if (
			resolved.kind === "unknown" &&
			segments.length > 1 &&
			any.has(name)
		) {
			found.push({ start, end, name, to: undefined });
		}
	};

	const wanted = new Set<number>();
	const want = (from: number, to: number): void => {
		for (let i = from; i < to; i++) wanted.add(i);
	};
	const indexFrom = (offset: number): number => {
		let low = 0;
		let high = tokens.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (tokens[middle].start < offset) low = middle + 1;
			else high = middle;
		}
		return low;
	};
	const spans = isUnwalked
		? [{ from: 0, to: file.source.length }]
		: unwalked(file);
	for (const { from, to } of spans) want(indexFrom(from), indexFrom(to));
	if (!isUnwalked)
		for (const { from, to } of patterns)
			wantGuard(tokens, indexFrom(from), indexFrom(to), (i) => wanted.add(i));
	for (const { from, to } of attributes) want(from, to);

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
		take(token.start, token.end, pathAt(tokens, at));
	}

	for (const { name, from, to } of attributes) {
		if (PLAIN_STRINGS.has(name) || from >= to) continue;
		const argumentsEnd = tokens[to - 1].end;
		for (const string of strings) {
			if (string.start < tokens[from].start || string.end > argumentsEnd)
				continue;
			const value = stringValue(string.text);
			if (value === null || !PATH.test(value)) continue;
			const segments = value.split("::");
			const last = segments[segments.length - 1];
			// The quote and the `#`s of a raw string end it.
			const contentEnd = string.text.lastIndexOf('"');
			const end = string.start + contentEnd;
			take(end - last.length, end, segments);
		}
	}

	const callerAt = callers(file.decls);
	return found
		.sort((a, b) => a.start - b.start)
		.map(({ start, end, name, to }) => {
			const from = callerAt(start)?.key;
			return {
				file: file.file,
				name,
				kind: "value",
				range: rangeOf(start, end),
				...(to === undefined ? {} : { to }),
				...(from ? { from } : {}),
			};
		});
}
