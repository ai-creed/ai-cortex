// What the macro calls of the repo do to the names around them.
import type { Node } from "web-tree-sitter";
import type { FileDecls } from "./declarations.js";
import { lexRust } from "./lexer.js";
import { isLogging, namesIn, plain } from "./macro-bindings.js";
import {
	addCall,
	type Call,
	type Effect,
	handOn,
	isReading,
	type Known,
	type Matched,
	mayOpen,
	namesBehind,
	newOutcome,
	type Outcome,
	ownAmong,
	readStatements,
	type Statements,
	stronger,
	Tokens,
	UNNAMED,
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

type Macros = Known & {
	outcomes: ReadonlyMap<string, Outcome>;
	files: ReadonlyMap<string, ReadonlySet<string>>; // those that define a macro, by its name
};

const NO_NAMES: ReadonlySet<string> = new Set();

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
		rules.push(readStatements({ ...part, isOpen: false }, known));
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

/** Adds to each macro what those do that it calls, until nothing changes. */
function follow(known: Known, texts: ReadonlyMap<string, Statements[]>) {
	const outcomes = new Map<string, Outcome>();
	const callers = new Map<string, { by: string; call: Call }[]>();
	// The calls that are known, by the names in their arguments: nested ones share those.
	const seen = new WeakMap<ReadonlySet<string>, Set<string>>();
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
			addCall(own, rule, { macro: name, words: NO_NAMES, holdsNames: true });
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
			for (const word of call.words)
				if (known.own.has(word)) addCaller(by, { ...call, macro: word });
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
	const add = (macro: string, words: ReadonlySet<string>): void => {
		const from = known.outcomes.get(macro)!;
		addCall(found, from, { macro, words, holdsNames: false });
		if (!from.runsGiven) return;
		for (const word of words)
			if (known.own.has(word))
				addCall(found, known.outcomes.get(word)!, {
					macro: word,
					words,
					holdsNames: false,
				});
	};
	for (const macro of own) add(macro, namesIn(given));
	if (MAY_DEFINE.test(given)) {
		const { calls, ...items } = readGiven(known, given, own.length > 0);
		addCall(found, items, { macro: "", words: NO_NAMES, holdsNames: false });
		for (const { macro, words } of calls) add(macro, words);
	}
	return found;
}

/** The block in which a macro call is a statement. */
function blockOf(node: Node): Node | null {
	const { parent } = node;
	const around =
		parent?.type === "expression_statement" ? parent.parent : parent;
	return around?.type === "block" ? around : null;
}

const generated = new WeakMap<FileDecls, Map<number, Generated>>();

/** Finds what the macros of the bodies may define in the blocks in which they are called. */
export function readGenerated(graph: ModuleGraph): void {
	for (const file of graph.files.values()) {
		const blocks = new Map<number, Outcome>();
		const calls = file.tree.rootNode.descendantsOfType("macro_invocation");
		for (const node of calls) {
			const defined = node && definedBy(graph, file, node);
			if (!defined) continue;
			if (defined.names.size === 0 && !defined.any && !defined.imports)
				continue;
			const block = blockOf(node);
			if (!block) continue;
			const known = blocks.get(block.startIndex);
			if (known)
				addCall(known, defined, {
					macro: "",
					words: NO_NAMES,
					holdsNames: false,
				});
			else blocks.set(block.startIndex, defined);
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
