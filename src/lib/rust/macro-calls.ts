// What the macro calls of the repo do to the names around them.
import type { Node } from "web-tree-sitter";
import type { FileDecls } from "./declarations.js";
import { lexRust } from "./lexer.js";
import { isLogging, plain } from "./macro-bindings.js";
import {
	addCall,
	type Call,
	type Effect,
	handOn,
	isReading,
	type Known,
	MOST_STEPS,
	type Matched,
	mayOpen,
	NO_WORDS,
	namesBehind,
	newOutcome,
	type Outcome,
	ownAmong,
	REPEATS,
	readStatements,
	type Statements,
	stronger,
	Tokens,
	UNNAMED,
	type Words,
	wordsAt,
} from "./macro-statements.js";
import {
	addTo,
	type Generated,
	KEYWORD_SEGMENTS,
	type ModuleGraph,
	modulesAt,
	type Scope,
	segmentsIn,
	textIn,
} from "./module-graph.js";
import { heldBy, isTooDeep } from "./source.js";
import { words } from "./std-table.js";

type Macros = Known & {
	outcomes: ReadonlyMap<string, Outcome>;
	files: ReadonlyMap<string, ReadonlySet<string>>; // those that define a macro, by its name
};

// What these match does not start with `::`.
const WITHOUT_SEPARATOR = words("ident lifetime literal block vis");
const NO_WORDS_END = words("( [ { , ; =>");

/** What each metavariable of the matcher from `from` to `to` stands for. */
function matchedIn(
	tokens: Tokens,
	from: number,
	to: number,
): Map<string, Matched> {
	const found = new Map<string, Matched>();
	for (let i = from; i < to; i++) {
		if (tokens.text(i) !== "$" || tokens.text(i + 2) !== ":") continue;
		const isRun =
			tokens.repetitionTo(i + 4) === i - 1 &&
			["*", "+"].includes(tokens.text(i + 5));
		found.set(plain(tokens.text(i + 1)), { kind: tokens.text(i + 3), isRun });
	}
	return found;
}

/** Whether what stands at `at` in a matcher, or behind something there that can be empty, can match `::`. */
function mayMatchSeparator(tokens: Tokens, at: number): boolean {
	const places = new Set([at]);
	// The set grows while it is read.
	for (const place of places) {
		if (places.size > MOST_STEPS || tokens.text(place) === "::") return true;
		const hasOperator = REPEATS.has(tokens.text(place + 1));
		const open = tokens.repetitionTo(place);
		if (open !== undefined) {
			places.add(hasOperator ? open + 1 : place + 1);
			places.add(hasOperator ? place + 2 : place + 3);
		} else if (tokens.text(place) !== "$") {
			continue;
		} else if (tokens.text(place + 1) === "(") {
			const close = tokens.closers.get(place + 1);
			if (close === undefined) return true;
			places.add(place + 2);
			places.add(close + (REPEATS.has(tokens.text(close + 1)) ? 2 : 3));
		} else {
			const kind = tokens.text(place + 3);
			if (!WITHOUT_SEPARATOR.has(kind)) return true;
			if (kind === "vis") places.add(place + 4);
		}
	}
	return false;
}

/**
 * Whether a metavariable of the matcher from `from` to `to` can take a name out of a path. What `$($t:tt)*` or `$e:expr`
 * takes stays together.
 */
function maySplit(tokens: Tokens, from: number, to: number): boolean {
	for (let i = from; i < to; i++) {
		if (tokens.text(i) !== "$" || tokens.text(i + 2) !== ":") continue;
		const kind = tokens.text(i + 3);
		if (kind !== "ident" && kind !== "tt") continue;
		const isRun =
			tokens.repetitionTo(i + 4) === i - 1 &&
			["*", "+"].includes(tokens.text(i + 5));
		if (kind === "tt" && isRun) continue;
		// A `tt` may be the `::` itself.
		if (kind === "tt" && !isFirst(tokens, i)) return true;
		if (tokens.text(i - 1) === "::" || mayMatchSeparator(tokens, i + 4))
			return true;
	}
	return false;
}

/** Whether no word can stand right in front of what the matcher has at `i`. */
function isFirst(tokens: Tokens, i: number): boolean {
	if (tokens.text(i - 1) !== "(" || tokens.text(i - 2) !== "$")
		return NO_WORDS_END.has(tokens.text(i - 1));
	const close = tokens.closers.get(i - 1) ?? 0;
	return NO_WORDS_END.has(tokens.text(close + 1)) && isFirst(tokens, i - 2);
}

/** What each rule does of the macro whose rules open at `open`. */
function rulesAt(
	tokens: Tokens,
	open: number,
	isNested: boolean,
	known: Known,
): Statements[] {
	const unread: Statements = {
		...newOutcome(),
		effect: "any",
		any: true,
		given: true,
		splits: true,
		calls: [],
	};
	const end = tokens.closers.get(open);
	if (end === undefined) return [unread];
	const rules: Statements[] = [];
	for (let i = open + 1; i < end; i++) {
		if (tokens.text(i) === ";") continue;
		const matcher = tokens.closers.get(i) ?? end;
		const from = matcher + 2;
		const to = tokens.closers.get(from);
		if (to === undefined || tokens.text(matcher + 1) !== "=>") return [unread];
		const matched = matchedIn(tokens, i, matcher);
		const part = { tokens, from: from + 1, to, matched, isNested };
		const rule = readStatements({ ...part, isOpen: false }, known);
		rule.splits ||= isNested || maySplit(tokens, i, matcher);
		rules.push(rule);
		i = to;
	}
	return rules;
}

/** Every `macro_rules!` of a text, those in bodies and in other macros too, with the place where its rules open. */
function* definitionsIn(
	tokens: Tokens,
): Generator<{ name: string; open: number; isNested: boolean }> {
	let nestedUntil = 0;
	for (let i = 0; i < tokens.list.length; i++) {
		if (tokens.text(i) !== "macro_rules" || tokens.text(i + 1) !== "!")
			continue;
		const isUnnamed = tokens.text(i + 2) === "$";
		const open = isUnnamed ? i + 4 : i + 3;
		const isNested = i < nestedUntil;
		const name = isUnnamed ? UNNAMED : plain(tokens.text(i + 2));
		yield { name, open, isNested };
		nestedUntil = Math.max(nestedUntil, tokens.closers.get(open) ?? 0);
	}
}

/** The macros of the repo that arguments name. */
const macrosIn = ({ own }: Known, { names, inPaths }: Words): string[] =>
	[...names, ...inPaths].filter((name) => own.has(name));

/** Adds to each macro what those do that it calls, until nothing changes. */
function follow(known: Known, texts: ReadonlyMap<string, Statements[]>) {
	const outcomes = new Map<string, Outcome>();
	const callers = new Map<string, { by: string; call: Call }[]>();
	// The calls that are known, by the names in their arguments: nested ones share those.
	const seen = new WeakMap<Words, Set<string>>();
	const stale = new Set<string>(texts.keys());
	const addCaller = (by: string, call: Call): void => {
		const known = seen.get(call.words) ?? new Set();
		const key = `${by}\0${call.macro}\0${call.holdsNames}`;
		if (known.has(key)) return;
		seen.set(call.words, known.add(key));
		addTo(callers, call.macro, { by, call });
		stale.add(call.macro);
	};
	for (const [name, rules] of texts) {
		const own = newOutcome();
		for (const rule of rules) {
			// A rule does to its own macro what a call with metavariables would do.
			addCall(own, rule, { macro: name, words: NO_WORDS, holdsNames: true });
			for (const call of rule.calls) addCaller(name, call);
		}
		outcomes.set(name, own);
	}
	// The set grows while it is read.
	for (const macro of stale) {
		stale.delete(macro);
		const from = outcomes.get(macro)!;
		for (const { by, call } of [...(callers.get(macro) ?? [])]) {
			if (handOn(outcomes.get(by)!, from, call)) stale.add(by);
			if (!from.runsGiven) continue;
			for (const macro of macrosIn(known, call.words))
				addCaller(by, { ...call, macro });
		}
	}
	return outcomes;
}

const macros = new WeakMap<ModuleGraph, Macros>();

function macrosOf(graph: ModuleGraph): Macros {
	const done = macros.get(graph);
	if (done) return done;
	const files = new Map<string, Set<string>>();
	const aliases = new Map<string, Set<string>>();
	const defined: { name: string; read: (known: Known) => Statements[] }[] = [];
	for (const file of graph.files.values()) {
		for (const { alias, path } of [...file.uses, ...file.localUses]) {
			const original = path.at(-1);
			if (alias && original && alias !== original)
				aliases.set(alias, (aliases.get(alias) ?? new Set()).add(original));
		}
		if (!file.source.includes("macro_rules")) continue;
		const tokens = new Tokens(lexRust(file.source));
		for (const { name, open, isNested } of definitionsIn(tokens)) {
			defined.push({
				name,
				read: (known) => rulesAt(tokens, open, isNested, known),
			});
			if (!isNested)
				files.set(name, (files.get(name) ?? new Set()).add(file.file));
		}
	}
	const known = { own: new Set(defined.map((d) => d.name)), aliases };
	const texts = new Map<string, Statements[]>();
	for (const { name, read } of defined) {
		const rules = texts.get(name) ?? [];
		for (const rule of read(known)) rules.push(rule);
		texts.set(name, rules);
	}
	const found = { ...known, outcomes: follow(known, texts), files };
	macros.set(graph, found);
	return found;
}

/** Whether a path, or a `use` line of the file, takes the macro from somewhere else than the crate. */
function isTaken(file: FileDecls, path: readonly string[]): boolean {
	const leaves = (from: readonly string[]): boolean =>
		from.length > 1 && !KEYWORD_SEGMENTS.has(from[0]);
	const name = path.at(-1);
	return (
		leaves(path) ||
		[...file.uses, ...file.localUses].some(
			(use) => (use.alias ?? use.path.at(-1)) === name && leaves(use.path),
		)
	);
}

/** The macros of the repo that a call by `path` may mean. */
function ownAt(
	known: Macros,
	file: FileDecls,
	path: readonly string[],
): string[] {
	const names = namesBehind(known, path.at(-1)!);
	return ownAmong(known, names, path.length === 1 && !isTaken(file, path));
}

/** What a macro call is given, read as statements. `isOwn`: the macro is one of the repo. */
function readGiven(known: Known, given: string, isOwn: boolean): Statements {
	const tokens = new Tokens(lexRust(given));
	const to = tokens.closers.get(0) ?? tokens.list.length;
	const isOpen = isOwn || mayOpen(tokens.text(0));
	const part = { tokens, from: 1, to, matched: new Map(), isOpen };
	return readStatements({ ...part, isNested: false }, known);
}

/**
 * Which of the names in `given` the macro at `path` may bind as variables. One that is not of the repo is taken to
 * write its arguments as they are.
 */
export function macroEffect(
	graph: ModuleGraph,
	scope: Scope,
	path: readonly string[],
	given: string,
): Effect {
	const name = path.at(-1)!;
	const known = macrosOf(graph);
	const file = graph.files.get(scope.file)!;
	const effectOf = (macro: string): Effect => known.outcomes.get(macro)!.effect;
	const effect = ownAt(known, file, path)
		.map(effectOf)
		.reduce(stronger, "none");
	const modules = modulesAt(graph, scope.file, scope.modPath);
	const isOwn =
		known.files.get(name)?.has(scope.file) ||
		(modules.length > 0 && modules.every((m) => m.crate.macros.has(name)));
	const own =
		isOwn && !isTaken(file, path) ? effect : stronger(effect, "written");
	if (own !== "written" || !given.includes("!")) return own;
	return readGiven(known, given, true)
		.calls.map(({ macro }) => effectOf(macro))
		.reduce(stronger, own);
}

// What the arguments of a macro have to hold to define something on their own.
const MAY_DEFINE =
	/\b(?:fn|const|static|struct|enum|union|type|mod|trait|use|extern|impl)\b|\w\s*!/u;

/** What the macro call at `node` may define around it; null for nothing. */
function definedBy(
	graph: ModuleGraph,
	file: FileDecls,
	node: Node,
): Outcome | null {
	const known = macrosOf(graph);
	const tree = isTooDeep(node) ? null : heldBy(node);
	if (!tree) return null;
	const path = segmentsIn(node.childForFieldName("macro"), file.source);
	const own = path ? ownAt(known, file, path) : [];
	if (path && own.length === 0)
		if (isReading(path.at(-1)!) || isLogging(graph, path)) return null;
	const given = textIn(file.source, tree);
	const found = newOutcome();
	const add = (macro: string, words: Words): void => {
		const from = known.outcomes.get(macro)!;
		addCall(found, from, { macro, words, holdsNames: false });
		for (const word of from.runsGiven ? macrosIn(known, words) : [])
			addCall(found, known.outcomes.get(word)!, {
				macro: word,
				words,
				holdsNames: false,
			});
	};
	const tokens = new Tokens(own.length > 0 ? lexRust(given) : []);
	const written = wordsAt(tokens, 0, tokens.list.length);
	for (const macro of own) add(macro, written);
	if (MAY_DEFINE.test(given)) {
		const { calls, ...items } = readGiven(known, given, own.length > 0);
		addCall(found, items, { macro: "", words: NO_WORDS, holdsNames: false });
		for (const { macro, words } of calls) add(macro, words);
	}
	if (found.splits) for (const name of found.inPaths) found.names.add(name);
	return { ...found, inPaths: new Set() };
}

/** The block, module or file in which a macro call is a statement or an item. */
function listAround(node: Node): Node | null {
	const { parent } = node;
	return parent?.type === "expression_statement" ? parent.parent : parent;
}

/** The inline modules of a file down to the one with the items of `list`; null for the list of something else. */
function modPathOf(list: Node, source: string): string[] | null {
	const path: string[] = [];
	let at: Node | null = list;
	while (at && at.type !== "source_file") {
		const owner: Node | null = at.parent;
		const name = owner?.childForFieldName("name");
		if (owner?.type !== "mod_item" || !name) return null;
		path.unshift(plain(textIn(source, name)));
		at = owner.parent;
	}
	return path;
}

const generated = new WeakMap<FileDecls, Map<number, Generated>>();

/** Finds what the macros may define in the blocks and modules in which they are called. */
export function readGenerated(graph: ModuleGraph): void {
	for (const file of graph.files.values()) {
		const lists = new Map<number, { node: Node; defined: Outcome }>();
		const calls = file.tree.rootNode.descendantsOfType("macro_invocation");
		for (const node of calls) {
			const defined = node && definedBy(graph, file, node);
			if (!defined) continue;
			if (defined.names.size === 0 && !defined.any && !defined.imports)
				continue;
			const list = listAround(node);
			if (!list) continue;
			const known = lists.get(list.id)?.defined;
			if (known)
				addCall(known, defined, {
					macro: "",
					words: NO_WORDS,
					holdsNames: false,
				});
			else lists.set(list.id, { node: list, defined });
		}
		const blocks = new Map<number, Generated>();
		for (const { node, defined } of lists.values()) {
			if (node.type === "block") blocks.set(node.startIndex, defined);
			if (node.type !== "source_file" && node.type !== "declaration_list")
				continue;
			const modPath = modPathOf(node, file.source);
			for (const module of modPath ? modulesAt(graph, file.file, modPath) : [])
				module.generated = defined;
		}
		generated.set(file, blocks);
	}
}

/** What macros may define in the block that starts at an offset; null for nothing. */
export const generatedAt = (file: FileDecls, start: number): Generated | null =>
	generated.get(file)?.get(start) ?? null;

/** Whether the macro call at `node` may write an `impl`. */
export const mayImplement = (
	graph: ModuleGraph,
	file: FileDecls,
	node: Node,
): boolean => definedBy(graph, file, node)?.impls ?? false;
