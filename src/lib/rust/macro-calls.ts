// What the macro calls of the repo do to the names around them.
import type { Node } from "web-tree-sitter";
import { attributesAt, runsMacro } from "./attributes.js";
import type { Crate } from "./cargo.js";
import type { FileDecls } from "./declarations.js";
import { lexRust, plain, renamedIn, type Token } from "./lexer.js";
import { type Logging, loggingIn, NOT_LOGGING } from "./logging.js";
import { type Budget, budgetFor, expand, textsOf } from "./macro-expansion.js";
import {
	type Definition,
	type Definitions,
	givesLines,
	madeBy,
	mayNameMacros,
	rulesOf,
	takesApart,
} from "./macro-makers.js";
import { type Callable, MacroReach, type Namesakes } from "./macro-reach.js";
import {
	addCall,
	addUnread,
	type Call,
	type Effect,
	type Known,
	MOST_STEPS,
	type Matched,
	mayBeHanded,
	mayInclude,
	mayLeave,
	type Meanings,
	meaningsOf,
	namesBehind,
	NO_WORDS,
	newOutcome,
	type Outcome,
	pathTo,
	REPEATS,
	type Roots,
	readStatements,
	sizeOf,
	startOf,
	startsOf,
	type Statements,
	stronger,
	UNNAMED,
	type Words,
	wordsAt,
} from "./macro-statements.js";
import { Tokens } from "./macro-tokens.js";
import {
	addTo,
	type Generated,
	type ModuleGraph,
	modulesAt,
	type Scope,
	segmentsIn,
	textIn,
} from "./module-graph.js";
import { nodesOf } from "./nodes.js";
import { CORE_MACROS, STD_CRATES } from "./prelude.js";
import { heldBy, isTooDeep, LISTED_MACROS, type RepoMacros } from "./source.js";
import { words } from "./std-table.js";
import { hasLoneDyn, objectsOf, type Pointers } from "./trait-objects.js";

type Source = Pick<FileDecls, "file" | "source">;

export type Macros = Known & {
	hasUnread: boolean; // that of the graph for which they were read, as is `frozen`
	frozen: boolean;
	logging: Logging;
	definitions: Definitions;
	outcomes: () => ReadonlyMap<string, Outcome>;
	texts: () => Texts;
};

/** What the rules of the macros hold. */
type Texts = {
	bringing: ReadonlySet<string>; // those that may write a `mod` line or an `include!`
	implementing: ReadonlySet<string>; // those that may write an `impl`
	making: ReadonlySet<string>; // those with a `dyn` in their rules
	opaque: ReadonlySet<string>; // those that may run a macro whose rules are not read
	renaming: ReadonlyMap<string, Renaming>; // those that may write an alias
};

/** What the rules of a macro hold that may write an alias of a type. */
export type Renaming = {
	aliases: Set<string>; // "$" for a name that it is given
	names: Set<string>;
	runs: Set<string>; // the others that it calls
};

// What these match does not start with `::`.
const WITHOUT_SEPARATOR = words("ident lifetime literal block vis");
const NO_WORDS_END = words("( [ { , ; =>");

const NOT_MATCHED: ReadonlyMap<string, Matched> = new Map();
const NO_CALL = { words: NO_WORDS, holdsNames: false };

/** What each metavariable of a matcher stands for. */
function matchedIn(tokens: Tokens): Map<string, Matched> {
	const found = new Map<string, Matched>();
	for (let i = 0; i < tokens.list.length; i++) {
		if (tokens.text(i) !== "$" || tokens.text(i + 2) !== ":") continue;
		found.set(plain(tokens.text(i + 1)), {
			kind: tokens.text(i + 3),
			isRun: tokens.isRun(i),
		});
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
 * Whether a metavariable of a matcher can take a name out of a path. What `$($t:tt)*` or `$e:expr` takes stays together.
 */
function maySplit(tokens: Tokens): boolean {
	for (let i = 0; i < tokens.list.length; i++) {
		if (tokens.text(i) !== "$" || tokens.text(i + 2) !== ":") continue;
		const kind = tokens.text(i + 3);
		if (kind !== "ident" && kind !== "tt") continue;
		if (kind === "tt" && tokens.isRun(i)) continue;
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

/** What each rule of a macro does. */
function statementsOf(definition: Definition, known: Known): Statements[] {
	const { tokens, open, writtenBy } = definition;
	const isNested = writtenBy === "macro";
	const rules = textsOf(tokens, open);
	if (!rules)
		return [
			{
				...newOutcome(),
				effect: "any",
				any: true,
				given: true,
				splits: true,
				imports: true,
				unread: true,
				mentions: new Set([""]),
				calls: [],
			},
		];
	return rules.map(({ matcher, body: [from, to] }) => {
		const part = { tokens, from, to, matched: matchedIn(matcher), isNested };
		const rule = readStatements(
			{ ...part, isOpen: false, isExpanded: false },
			known,
		);
		rule.splits ||= isNested || maySplit(matcher);
		return rule;
	});
}

/** Every `macro_rules!` of a file, those in bodies and in other macros too. */
function* definitionsIn({ file, source }: Source): Generator<Definition, void> {
	if (!source.includes("macro_rules")) return;
	const tokens = Tokens.of(source);
	let nestedUntil = 0;
	const blockEnds: number[] = []; // of the braces around `i`
	for (let i = 0; i < tokens.list.length; i++) {
		while (blockEnds.length > 0 && blockEnds.at(-1)! <= i) blockEnds.pop();
		if (tokens.text(i) === "{")
			blockEnds.push(tokens.closers.get(i) ?? tokens.list.length);
		if (tokens.text(i) !== "macro_rules" || tokens.text(i + 1) !== "!")
			continue;
		const isUnnamed = tokens.text(i + 2) === "$";
		const open = isUnnamed ? i + 4 : i + 3;
		const writtenBy = i < nestedUntil ? "macro" : "source";
		const name = isUnnamed ? UNNAMED : plain(tokens.text(i + 2));
		const end = tokens.list[blockEnds.at(-1) ?? Infinity]?.start ?? Infinity;
		const seenIn = [tokens.list[i].start, end] as const;
		yield { name, file, tokens, open, writtenBy, seenIn };
		nestedUntil = Math.max(nestedUntil, tokens.closers.get(open) ?? 0);
	}
}

function definitionsOf(files: readonly Source[]): Map<string, Definition[]> {
	const found = new Map<string, Definition[]>();
	for (const file of files)
		for (const definition of definitionsIn(file))
			addTo(found, definition.name, definition);
	return found;
}

const modulesIn = (tokens: readonly Token[]): string[] =>
	tokens.flatMap(({ text }, i) =>
		text === "mod" ? [plain(tokens[i + 1]?.text ?? "")] : [],
	);

/** Whether an `extern crate` brings the macros of that crate to every place in this one. */
const bringsMacros = (tokens: readonly Token[]): boolean =>
	tokens.some(({ text }, i) => {
		if (text !== "extern" || tokens[i + 1]?.text !== "crate") return false;
		// Only attributes and a visibility can stand between this and what comes before it.
		for (let at = i - 1; at >= 0 && !/^[;{}]$/u.test(tokens[at].text); at--)
			if (tokens[at].text === "macro_use") return true;
		return false;
	});

const NO_MACROS: RepoMacros = {
	everywhere: new Set(),
	imported: new Set(),
	stdCrates: new Set(),
};

/**
 * Whether these tokens may give `name` to a module or a crate, or to a macro that does so. Else it only stands in front of
 * `::` or in `extern crate name;`.
 */
const mayGiveName = (tokens: readonly Token[], name: string): boolean =>
	tokens.some(({ text }, i) => {
		if (plain(text) !== name) return false;
		const next = tokens[i + 1]?.text;
		return !(
			next === "::" ||
			(tokens[i - 1]?.text === "crate" && (next === ";" || next === "as"))
		);
	});

/**
 * The macros of std whose arguments are read as code, but under whose name the repo has or may have another: by a
 * `macro_rules!`, by one of its macros, or by a `use` line. `hasUnread`: whether it may have code beside `files`.
 */
export function listedMacrosMade(
	files: readonly (Source & { tokens: Token[] })[],
	crates: readonly Pick<Crate, "names" | "outside">[] = [],
	hasUnread = false,
): RepoMacros {
	const aliases = new Map<string, Set<string>>();
	for (const { tokens } of files)
		for (const [name, original] of renamedIn(tokens))
			aliases.set(name, (aliases.get(name) ?? new Set()).add(original));
	const definitions = definitionsOf(files);
	const inRules = [...definitions.values()].flatMap((list) =>
		list.flatMap(({ tokens, open }) =>
			renamedIn(tokens.list, open, tokens.closers.get(open)),
		),
	);
	const named = new Set([
		...definitions.keys(),
		...aliases.keys(),
		...inRules.map(([name]) => name),
	]);
	const isMaking =
		files.some(({ tokens }) => mayNameMacros(tokens)) ||
		([...definitions.values()].flat().some(takesApart) &&
			files.some(({ tokens }) => givesLines(tokens)));
	const listed = [...LISTED_MACROS].filter(
		(name) => isMaking || named.has(name),
	);
	if (listed.length === 0) return NO_MACROS;
	const modules = new Set(files.flatMap(({ tokens }) => modulesIn(tokens)));
	const made = madeBy(
		definitions,
		files.map(({ file, source, tokens }) => ({
			file,
			source,
			lineCalls: () => (givesLines(tokens) ? [source] : []),
		})),
		aliases,
		(root) => STD_CRATES.has(root) && !modules.has(root) && !aliases.has(root),
		hasUnread,
	);
	const hasMacroUse = files.some(({ tokens }) => bringsMacros(tokens));
	const everywhere = new Set<string>();
	const imported = new Set<string>();
	for (const name of listed) {
		const behind = [...namesBehind(made.aliases, name)];
		if (behind.some((n) => made.definitions.has(n))) everywhere.add(name);
		else if (behind.some(made.mayBe)) {
			const isAlone = behind.length === 1 && !hasMacroUse;
			(isAlone && CORE_MACROS.has(name) ? imported : everywhere).add(name);
		}
	}
	const isStd = (name: string): boolean =>
		!hasUnread &&
		!crates.some((c) => c.names.has(name) || c.outside.has(name)) &&
		!files.some(({ tokens }) => mayGiveName(tokens, name));
	const stdCrates = imported.size > 0 ? [...STD_CRATES].filter(isStd) : [];
	return { everywhere, imported, stdCrates: new Set(stdCrates) };
}

/** The macros of the repo that arguments name. */
function macrosIn({ own, aliases, isMade }: Known, given: Words): string[] {
	const names = [...given.names, ...given.inPaths].flatMap((name) =>
		aliases.has(name) ? [...namesBehind(aliases, name)] : name,
	);
	const found = names.filter((name) => own.has(name));
	return own.has(UNNAMED) && names.some(isMade) ? [...found, UNNAMED] : found;
}

/** Counts what a macro that arguments name may do when it is not of the repo. Tells whether that changed `into`. */
function addGiven(into: Outcome, { own }: Known, given: Words): boolean {
	const isOwn = (name: string): boolean => own.has(name);
	if ([...given.names].every(isOwn) && [...given.inPaths].every(isOwn))
		return false;
	const { unread, unseen } = into;
	const size = sizeOf(into);
	addUnread(into, given);
	return !unread || into.unseen !== unseen || sizeOf(into) > size;
}

// How many names the macros of a repo may hand on, all in all. Far more than in real code.
const MOST_HANDED_ON = 2 ** 20;

/**
 * Counts the names that macros hand on to those that call them, or to where they are called. When there are too many, all
 * macros of the repo may define any name: the ones that were read first are no better than the others.
 */
class HandedOn {
	private left = MOST_HANDED_ON;

	get isFull(): boolean {
		return this.left < 0;
	}

	/** `from`, or what is left of it when no more names are taken. */
	take(from: Outcome): Outcome {
		if (!from.any) this.left -= sizeOf(from);
		return this.isFull ? withoutNames(from) : from;
	}
}

function withoutNames(from: Outcome): Outcome {
	const { names, inPaths, mentioned, alone, macros } = newOutcome();
	return { ...from, names, inPaths, mentioned, alone, macros };
}

// A rule does to its own macro what a call with metavariables would do.
const AS_ITS_OWN = { words: NO_WORDS, holdsNames: true };

/** Adds to each macro what those do that it calls, until nothing changes. */
function follow(
	knownIn: KnownIn,
	reach: MacroReach,
	texts: ReadonlyMap<Namesakes, Statements[]>,
	handedOn: HandedOn,
): Map<Namesakes, Outcome> {
	const outcomes = new Map<Namesakes, Outcome>();
	const callers = new Map<Namesakes, { by: Namesakes; call: Call }[]>();
	// The calls that are known, by the names in their arguments: nested ones share those.
	const seen = new WeakMap<Words, Set<string>>();
	const stale = new Set(texts.keys());
	const addCaller = (by: Namesakes, call: Call): void => {
		const known = seen.get(call.words) ?? new Set();
		const key = `${by.id}\0${call.macro}\0${call.holdsNames}`;
		if (known.has(key)) return;
		seen.set(call.words, known.add(key));
		for (const macro of reach.callableFrom(by.reach).named.get(call.macro)!) {
			addTo(callers, macro, { by, call });
			stale.add(macro);
		}
	};
	for (const [macros, rules] of texts) {
		const own = newOutcome();
		for (const rule of rules) {
			addCall(own, rule, AS_ITS_OWN);
			for (const call of rule.calls) addCaller(macros, call);
		}
		outcomes.set(macros, own);
	}
	// The set grows while it is read.
	for (const macro of stale) {
		stale.delete(macro);
		const from = outcomes.get(macro)!;
		for (const { by, call } of [...(callers.get(macro) ?? [])]) {
			const into = outcomes.get(by)!;
			if (addCall(into, handedOn.take(from), call)) stale.add(by);
			if (!from.runsGiven) continue;
			const known = knownIn(by.definitions[0], 0);
			if (addGiven(into, known, call.words)) stale.add(by);
			for (const macro of macrosIn(known, call.words))
				addCaller(by, { ...call, macro });
		}
	}
	return outcomes;
}

// Behind one of these `impl` is a type.
const BEFORE_IMPL_TYPE = words("-> : & < = + dyn as mut");

/** Whether the word at `i` is an `impl` that is no type. */
function isImpl(tokens: Tokens, i: number): boolean {
	if (tokens.text(i) !== "impl" || !tokens.isWord(i)) return false;
	if (BEFORE_IMPL_TYPE.has(tokens.text(i - 1))) return false;
	if (!["(", ","].includes(tokens.text(i - 1))) return true;
	// In a list only a header has parameters or `for`, and only a macro is given the word alone.
	if (tokens.text(i + 1) === "<") return true;
	// The first `for` of `impl for<'a> Go<'a>` names lifetimes.
	let at = tokens.text(i + 1) === "for" ? tokens.behindArguments(i + 2) : i + 1;
	while (at < tokens.list.length && !/^[,;){+]$|^for$/u.test(tokens.text(at)))
		at = tokens.behindGroup(at);
	return at === i + 1 || ["for", "{"].includes(tokens.text(at));
}

/** Where the body of the `impl` or trait ends whose keyword stands at `i`. */
function endOfBody(tokens: Tokens, i: number): number {
	let at = i + 1;
	while (
		at < tokens.list.length &&
		!/^(?:[{;]|impl|trait)$/u.test(tokens.text(at))
	)
		at = tokens.behindGroup(at);
	return tokens.closers.get(at) ?? i;
}

/** Whether the `type` at `i` starts an item. A macro may also take it as a word of its own. */
function definesType(tokens: Tokens, i: number): boolean {
	const behind = tokens.isVariable(i + 1) ? i + 3 : i + 2;
	return (
		["=", "<"].includes(tokens.text(behind)) ||
		(tokens.text(behind) === "$" && tokens.text(behind + 1) === "(")
	);
}

/**
 * Tells of each token in turn which name it makes an alias: "$" for one that a macro is given. A type of an `impl` or a
 * trait is none.
 */
function aliasReader(tokens: Tokens): (i: number) => string | undefined {
	let bodyEnd = 0;
	let isInUse = false;
	return (i) => {
		const text = tokens.text(i);
		if (text === ";" || text === "=>") isInUse = false;
		if (isInUse && tokens.isVariable(i)) return "$";
		if (!tokens.isWord(i) || tokens.text(i - 1) === "$") return undefined;
		if (text === "macro_rules") bodyEnd = 0;
		else if (text === "trait" || isImpl(tokens, i))
			bodyEnd = Math.max(bodyEnd, endOfBody(tokens, i));
		else if (text === "use") isInUse = tokens.text(i + 1) !== "<";
		const isAlias =
			text === "type"
				? i >= bodyEnd && definesType(tokens, i)
				: isInUse && text === "as";
		// `as _` gives no name.
		return isAlias && tokens.text(i + 1) !== "_"
			? (tokens.name(i + 1) ?? "$")
			: undefined;
	};
}

/**
 * Whether the attribute whose `#` stands at `i` may run a macro. `given`: the metavariables that stand for an attribute
 * of the arguments, which is read there.
 */
function mayRunMacro(tokens: Tokens, i: number, given: Set<string>): boolean {
	const open = tokens.text(i + 1) === "!" ? i + 2 : i + 1;
	const close = tokens.closers.get(open);
	if (tokens.text(open) !== "[" || close === undefined) return false;
	if (tokens.text(open + 1) !== "$")
		// What is on the item is not a type of the source, and a derive adds to nothing else.
		return attributesAt(tokens, open).some(
			(a) => a.name !== "derive" && runsMacro(a),
		);
	for (let at = open + 1; at < close; at++) {
		if (!tokens.isVariable(at)) continue;
		const name = plain(tokens.text(at + 1));
		if (tokens.text(at + 2) === ":") given.add(name);
		else if (!given.has(name)) return true;
	}
	return false;
}

/** Whether a macro may run at `i` whose rules are not read. */
function mayRunUnread(
	knownHere: () => Known,
	tokens: Tokens,
	i: number,
	given: Set<string>,
): boolean {
	if (tokens.text(i) === "#") return mayRunMacro(tokens, i, given);
	if (tokens.givenBehind(i) === undefined) return false;
	// `$m!(...)`
	if (tokens.isVariable(i - 2)) return true;
	// `$($part)::+!(...)`
	if (REPEATS.has(tokens.text(i - 1)))
		return [i - 2, i - 3].some((at) => tokens.repetitionTo(at) !== undefined);
	return (
		tokens.name(i - 1) !== undefined &&
		meaningsOf(knownHere(), pathTo(tokens, i - 1).path).isUnread
	);
}

/** The call of a macro in the rules of another one. */
type InnerCall = { by: Namesakes; tokens: Tokens; from: number; to: number };

/** Adds the macros that have one of `renaming` write an alias. */
function addRenaming(
	renaming: Map<Namesakes, Renaming>,
	calls: ReadonlyMap<Namesakes, readonly InnerCall[]>,
): void {
	// The map grows while it is read.
	for (const macro of renaming.keys())
		for (const { by, tokens, from, to } of calls.get(macro) ?? []) {
			const into = renamingOf(renaming, by);
			into.runs.add(macro.name);
			for (let i = from; i < Math.min(to, tokens.list.length); i++) {
				const name = tokens.isVariable(i) ? "$" : tokens.name(i);
				if (name !== undefined) into.aliases.add(name);
			}
		}
}

function renamingOf<T>(all: Map<T, Renaming>, macro: T): Renaming {
	const found = all.get(macro) ?? {
		aliases: new Set(),
		names: new Set(),
		runs: new Set(),
	};
	all.set(macro, found);
	return found;
}

/** What is known of the macros at a token in the rules of a definition. */
type KnownIn = (definition: Definition, i: number) => Known;

type TextKinds = "bringing" | "implementing" | "making" | "opaque";

/** See `Texts`, which has these by name for the code of one area. */
type TextsRead = Record<TextKinds, ReadonlySet<Namesakes>> & {
	renaming: ReadonlyMap<Namesakes, Renaming>;
};

/**
 * The macros with a `mod`, an `include!`, an `impl`, a `dyn` or an alias in their text, and those that may run one whose
 * rules are not read. Each with those that name or write one of them.
 */
function textsRead(
	known: Omit<Known, "isLogging">,
	reach: MacroReach,
	knownIn: KnownIn,
): TextsRead {
	const bringing = new Set<Namesakes>();
	const implementing = new Set<Namesakes>();
	const making = new Set<Namesakes>();
	const opaque = new Set<Namesakes>();
	const renaming = new Map<Namesakes, Renaming>();
	const calls = new Map<Namesakes, InnerCall[]>();
	const names = new Map<Namesakes, Set<string>>();
	const naming = new Map<Namesakes, Namesakes[]>();
	const running = new Map<Namesakes, Namesakes[]>(); // `naming` without the names that no macro can have there
	const byFile = new Map<Tokens, Definition[]>();
	const attributes = new Map<Namesakes, Set<string>>();
	const macrosNamed = (word: string, by: Namesakes): readonly Namesakes[] => {
		const { named } = reach.callableFrom(by.reach);
		return known.aliases.has(word)
			? [...namesBehind(known.aliases, word)].flatMap((n) => named.get(n) ?? [])
			: (named.get(word) ?? []);
	};
	for (const macros of reach.list) {
		const { definitions } = macros;
		attributes.set(macros, new Set());
		for (const definition of definitions)
			addTo(byFile, definition.tokens, definition);
		// What another macro writes into its rules does not show.
		if (definitions.some((d) => d.writtenBy !== "source")) opaque.add(macros);
	}
	for (const [tokens, list] of byFile) {
		const starts = new Map(list.map((d) => [d.open, d]));
		const around: { definition: Definition; end: number }[] = [];
		const aliasAt = aliasReader(tokens);
		const readTo = new Map<Namesakes, number>(); // the end of the last call of each macro
		for (let i = 0; i < tokens.list.length; i++) {
			while (around.length > 0 && around.at(-1)!.end <= i) around.pop();
			const holder = around.at(-1)?.definition;
			const definition = starts.get(i);
			const alias = aliasAt(i);
			if (holder) {
				const by = reach.of(holder);
				if (isImpl(tokens, i)) implementing.add(by);
				if (tokens.text(i) === "dyn") making.add(by);
				if (tokens.moduleAt(i)?.mayBeFile) bringing.add(by);
				const knownHere = (): Known => knownIn(holder, i);
				if (mayRunUnread(knownHere, tokens, i, attributes.get(by)!))
					opaque.add(by);
				if (alias !== undefined) renamingOf(renaming, by).aliases.add(alias);
				const word = tokens.name(i);
				if (word !== undefined)
					names.set(by, (names.get(by) ?? new Set()).add(word));
				if (definition) addTo(naming, reach.of(definition), by);
				const given = tokens.givenBehind(i + 1);
				const isRun = given !== undefined || mayBeHanded(tokens, i);
				if (isRun && word !== undefined && mayInclude(known, [word]))
					bringing.add(by);
				for (const macro of word === undefined ? [] : macrosNamed(word, by)) {
					addTo(naming, macro, by);
					if (isRun) addTo(running, macro, by);
					if (!given || i < (readTo.get(macro) ?? 0)) continue;
					addTo(calls, macro, { by, tokens, from: given.from, to: given.to });
					readTo.set(macro, given.to);
				}
			}
			if (definition)
				around.push({
					definition,
					end: tokens.closers.get(i) ?? tokens.list.length,
				});
		}
	}
	// The sets grow while they are read.
	for (const macro of bringing)
		for (const by of running.get(macro) ?? []) bringing.add(by);
	for (const macros of [implementing, making, opaque])
		for (const macro of macros)
			for (const by of naming.get(macro) ?? []) macros.add(by);
	addRenaming(renaming, calls);
	for (const [macro, found] of renaming)
		found.names = names.get(macro) ?? new Set();
	return { bringing, implementing, making, opaque, renaming };
}

function rootsOf(graph: ModuleGraph): Roots {
	const inside = new Set<string>();
	const outside = new Set<string>();
	const crates = new Set(graph.modules.map((module) => module.crate));
	for (const { path } of graph.modules)
		if (path.length > 0) inside.add(path.at(-1)!);
	for (const { crate } of crates) {
		for (const name of crate?.names.keys() ?? []) inside.add(name);
		for (const name of crate?.outside.keys() ?? []) outside.add(name);
	}
	return { inside, outside };
}

/** The macros that the `use` lines of a file take from another crate, by their names there. */
function takenIn(file: FileDecls, roots: Roots): Set<string> {
	const taken = new Set<string>();
	for (const { alias, path } of [...file.uses, ...file.localUses])
		if (path.length > 1 && !STD_CRATES.has(path[0]) && mayLeave(roots, path))
			taken.add(alias ?? path.at(-1)!);
	return taken;
}

const macros = new WeakMap<ModuleGraph, MacrosRead>();

/** The names that `use` lines give, also those in the arguments of macros, with what they stand for. */
function aliasesIn(
	files: readonly FileDecls[],
	definitions: Definitions,
): Map<string, Set<string>> {
	const aliases = new Map<string, Set<string>>();
	const add = (alias: string, original: string): void => {
		if (alias !== original && alias !== "_")
			aliases.set(alias, (aliases.get(alias) ?? new Set()).add(original));
	};
	const lexed = new Set<string>();
	for (const { file, tokens } of [...definitions.values()].flat()) {
		if (lexed.has(file)) continue;
		lexed.add(file);
		for (const [alias, original] of renamedIn(tokens.list))
			add(alias, original);
	}
	for (const { file, tree, source, uses, localUses } of files) {
		for (const { alias, path } of [...uses, ...localUses])
			if (alias && path.length > 0) add(alias, path.at(-1)!);
		if (lexed.has(file)) continue;
		for (const node of nodesOf(tree, "macro_invocation")) {
			const given = textIn(source, node);
			if (/\buse\b/u.test(given) && /\bas\b/u.test(given))
				for (const [alias, original] of renamedIn(lexRust(given)))
					add(alias, original);
		}
	}
	return aliases;
}

/** What does not depend on where the imports lead. */
type Written = Omit<Known, "isLogging"> &
	Pick<Macros, "hasUnread" | "definitions">;

function writtenIn(graph: ModuleGraph): Written {
	const files = [...graph.files.values()];
	const source = definitionsOf(files);
	const roots = rootsOf(graph);
	const renamed = aliasesIn(files, source);
	const isOutside = (root: string): boolean =>
		(STD_CRATES.has(root) || roots.outside.has(root)) &&
		!roots.inside.has(root) &&
		!renamed.has(root);
	const sources = files.map(({ file, source, tree }) => ({
		file,
		source,
		lineCalls: () =>
			nodesOf(tree, "macro_invocation")
				.map((node) => textIn(source, node))
				.filter((text) => /\b(?:use|macro_rules)\b/u.test(text)),
	}));
	const { hasUnread } = graph;
	const made = madeBy(source, sources, renamed, isOutside, hasUnread);
	const { definitions, aliases, mayBe: isMade } = made;
	const taken = new Set(files.flatMap((file) => [...takenIn(file, roots)]));
	const own = new Set(definitions.keys());
	const mayBeTaken = (name: string): boolean => taken.has(name);
	const names = { own, aliases, isMade, roots, taken, mayBeTaken };
	return { ...names, hasUnread, definitions };
}

function joinedOutcome(outcomes: readonly Outcome[]): Outcome {
	if (outcomes.length === 1) return outcomes[0];
	const all = newOutcome();
	for (const outcome of outcomes) addCall(all, outcome, AS_ITS_OWN);
	return all;
}

function joinedRenaming(list: readonly Renaming[]): Renaming {
	const all = <T extends keyof Renaming>(part: T): Set<string> =>
		new Set(list.flatMap((renaming) => [...renaming[part]]));
	return { aliases: all("aliases"), names: all("names"), runs: all("runs") };
}

/** Reads something once, and not before it is asked for. */
function lazily<T extends object>(read: () => T): () => T {
	let found: T | undefined;
	return () => (found ??= read());
}

/** What the macros of a repo do, for the code of each crate that can call them. */
class MacrosRead {
	/** What some code of the repo can call. */
	readonly all: Macros;
	private readonly logging: Logging;
	private readonly outcomes: () => ReadonlyMap<Namesakes, Outcome>;
	private readonly texts: () => TextsRead;
	private readonly seen = new Map<Callable, Macros>();

	constructor(
		graph: ModuleGraph,
		readonly written: Written,
		readonly reach: MacroReach,
	) {
		// No call is known to be of `log` until the imports are resolved.
		const logging = graph.frozen
			? loggingIn(graph, written, reach.areas)
			: NOT_LOGGING;
		this.logging = logging;
		const knownIn: KnownIn = (definition, i) => {
			const { own } = reach.callableFrom(reach.of(definition).reach);
			const at = definition.tokens.list[i].start;
			const file = graph.files.get(definition.file);
			return { ...written, own, isLogging: logging.inRules(file, at, own) };
		};
		this.outcomes = lazily(() => {
			const statements = new Map(
				reach.list.map((macros) => [
					macros,
					macros.definitions.flatMap((d) =>
						statementsOf(d, knownIn(d, d.open)),
					),
				]),
			);
			const handedOn = new HandedOn();
			const outcomes = follow(knownIn, reach, statements, handedOn);
			if (handedOn.isFull)
				for (const found of outcomes.values()) found.any = true;
			return outcomes;
		});
		this.texts = lazily(() => textsRead(written, reach, knownIn));
		this.all = this.seenBy(reach.all, graph.frozen);
	}

	/** What the code of a file can call. */
	of(file: FileDecls): Macros {
		const { areas } = this.reach;
		const callable = this.reach.callableFrom(areas.ofFile(file));
		return this.seenBy(callable, this.all.frozen);
	}

	private seenBy(callable: Callable, frozen: boolean): Macros {
		let found = this.seen.get(callable);
		if (!found) {
			const { logging } = this;
			const { own, named } = callable;
			const joined = <From, To>(
				from: ReadonlyMap<Namesakes, From>,
				join: (list: From[]) => To,
			): Map<string, To> => {
				const all = new Map<string, To>();
				for (const [name, list] of named) {
					const some = list.filter((macros) => from.has(macros));
					if (some.length > 0)
						all.set(name, join(some.map((macros) => from.get(macros)!)));
				}
				return all;
			};
			const namesOf = (macros: ReadonlySet<Namesakes>): Set<string> =>
				new Set(
					[...named]
						.filter(([, list]) => list.some((m) => macros.has(m)))
						.map(([name]) => name),
				);
			const definitions = new Map(
				[...named].map(([name, list]) => [
					name,
					list.flatMap((macros) => macros.definitions),
				]),
			);
			found = {
				...this.written,
				own,
				definitions,
				isLogging: logging.inRules(undefined, 0, own),
				frozen,
				logging,
				outcomes: lazily(() => joined(this.outcomes(), joinedOutcome)),
				texts: lazily(() => {
					const texts = this.texts();
					return {
						bringing: namesOf(texts.bringing),
						implementing: namesOf(texts.implementing),
						making: namesOf(texts.making),
						opaque: namesOf(texts.opaque),
						renaming: joined(texts.renaming, joinedRenaming),
					};
				}),
			};
			this.seen.set(callable, found);
		}
		return found;
	}
}

/** The macros of the repo. With a file only those that a call in it can name: its own, and what others export to it. */
export function macrosOf(graph: ModuleGraph, file?: FileDecls): Macros {
	const before = macros.get(graph);
	const written =
		before?.written.hasUnread === graph.hasUnread
			? before.written
			: writtenIn(graph);
	const isReached =
		before?.written === written && before.reach.named === graph.named;
	let found = before;
	if (!found || !isReached || found.all.frozen !== graph.frozen) {
		const reach = isReached
			? before.reach
			: new MacroReach(graph, written.definitions);
		found = new MacrosRead(graph, written, reach);
		macros.set(graph, found);
	}
	return file ? found.of(file) : found.all;
}

/** What the `use` lines of a file bring from other crates. `hasGlob`: one of them is a glob, which may bring any macro. */
type FromOutside = { names: ReadonlySet<string>; hasGlob: boolean };

const fromOutside = new WeakMap<FileDecls, FromOutside>();

function broughtTo(file: FileDecls, roots: Roots): FromOutside {
	let found = fromOutside.get(file);
	if (!found) {
		const hasGlob = [...file.uses, ...file.localUses].some(
			({ glob, path }) =>
				glob && !STD_CRATES.has(path[0]) && mayLeave(roots, path),
		);
		found = { names: takenIn(file, roots), hasGlob };
		fromOutside.set(file, found);
	}
	return found;
}

/** What is known of the macros that the macros in a file hold at an offset. */
export function knownAt(all: Macros, file: FileDecls, at: number): Known {
	const { names, hasGlob } = broughtTo(file, all.roots);
	const isSeen = (name: string): boolean =>
		all.definitions
			.get(name)
			?.some(
				({ file: from, seenIn: [start, end] }) =>
					from === file.file && start < at && at < end,
			) === true;
	const mayBeTaken = (name: string): boolean =>
		names.has(name) || (hasGlob && all.own.has(name) && !isSeen(name));
	const isLogging = all.logging.inArguments(file, at, all.own);
	return { ...all, mayBeTaken, isLogging };
}

/** What the macro may be that a file calls by `path` at an offset; without a path it may be any. */
function calledAt(
	all: Macros,
	file: FileDecls,
	at: number,
	path: readonly string[] | null,
): { known: Known; meanings: Meanings; isLogging: boolean } {
	const known = knownAt(all, file, at);
	if (!path) {
		const meanings = { own: [], isUnread: true, isThreadLocal: false };
		return { known, meanings, isLogging: false };
	}
	const isLogging = all.logging.isCalled(file, at, path, all.own);
	// `known` tells of a path in a macro, which may be written elsewhere.
	const meanings = meaningsOf({ ...known, isLogging: () => isLogging }, path);
	return { known, meanings, isLogging };
}

/** What the calls in the arguments of a macro of the repo are, where it writes these as they are. */
function callsGiven(known: Known, given: string): Call[] {
	const tokens = Tokens.of(given);
	const to = tokens.closers.get(0) ?? tokens.list.length;
	const part = { tokens, from: 1, to, matched: NOT_MATCHED, isNested: false };
	return readStatements({ ...part, isOpen: true, isExpanded: false }, known)
		.calls;
}

/**
 * Which of the names in `given`, which starts at the offset `at`, the macro at `path` may bind as variables. One that is
 * not of the repo is taken to write its arguments as they are.
 */
export function macroEffect(
	graph: ModuleGraph,
	scope: Scope,
	path: readonly string[],
	given: string,
	at: number,
): Effect {
	const name = path.at(-1)!;
	const file = graph.files.get(scope.file)!;
	const all = macrosOf(graph, file);
	const { known, meanings, isLogging } = calledAt(all, file, at, path);
	if (isLogging) return "none";
	const effectOf = (macro: string): Effect => all.outcomes().get(macro)!.effect;
	const effect = meanings.own.map(effectOf).reduce(stronger, "none");
	const modules = modulesAt(graph, scope.file, scope.modPath);
	const isOwn =
		all.definitions
			.get(name)
			?.some((d) => d.file === scope.file && d.writtenBy === "source") ||
		(modules.length > 0 && modules.every((m) => m.crate.macros.has(name)));
	const own =
		isOwn && !meanings.isUnread ? effect : stronger(effect, "written");
	if (own !== "written" || !given.includes("!")) return own;
	return callsGiven(known, given)
		.map(({ macro }) => effectOf(macro))
		.reduce(stronger, own);
}

/** What the macro calls of one block or module define. */
type Defined = {
	outcome: Outcome;
	all: Set<string>; // the macros of which each rule counts, since the tokens do not tell which one is taken
};

type Arguments = { macro: string; tokens: Tokens; from: number; to: number };

/** Reads what one macro call defines. */
class CallReader {
	private readonly budget: Budget;

	constructor(
		private readonly all: Macros,
		private readonly known: Known,
		private readonly into: Defined,
		private readonly handedOn: HandedOn,
		size: number,
	) {
		this.budget = budgetFor(size);
	}

	/** Adds what a macro of the repo writes for these arguments, and what the macros write that it calls. */
	add(call: Arguments): void {
		const queue = [call];
		// The queue grows while it is read.
		for (const at of queue) {
			const texts = this.expansionsOf(at);
			if (!texts) {
				this.addAny(at);
				continue;
			}
			for (const tokens of texts)
				queue.push(...this.read(tokens, 0, tokens.list.length, false));
		}
	}

	/** Adds what these statements define, and gives the macros of the repo that they call. */
	read(tokens: Tokens, from: number, to: number, isOpen: boolean): Arguments[] {
		const { calls, ...found } = readStatements(
			{
				tokens,
				from,
				to,
				matched: NOT_MATCHED,
				isNested: false,
				isOpen,
				isExpanded: true,
			},
			this.known,
		);
		addCall(this.into.outcome, found, NO_CALL);
		return calls.map(({ macro, from, to }) => ({ macro, tokens, from, to }));
	}

	/** What the macro may write: more than one text where there are several of its name; null when that is open. */
	private expansionsOf(call: Arguments): Tokens[] | null {
		const found: Tokens[] = [];
		for (const definition of this.all.definitions.get(call.macro) ?? []) {
			const rules = rulesOf(definition);
			const { tokens, from, to } = call;
			const text =
				rules && expand(rules, tokens, from, to, this.budget, "items");
			if (!text) return null;
			// rustc rejects such a call, so it is another one of the name that is called.
			if (text !== "no") found.push(text);
		}
		return found.length > 0 ? found : null;
	}

	/** Adds what the macro does with any of its rules. */
	private addAny({ macro, tokens, from, to }: Arguments): void {
		this.addRules(macro, wordsAt(tokens, from, to, this.known));
		const part = { tokens, from, to, matched: NOT_MATCHED, isNested: false };
		// It may write its arguments as they are.
		const { calls, ...items } = readStatements(
			{ ...part, isOpen: true, isExpanded: false },
			this.known,
		);
		addCall(this.into.outcome, items, NO_CALL);
		for (const call of calls) this.addRules(call.macro, call.words);
	}

	private addRules(macro: string, given: Words): void {
		const { all, into, known, handedOn } = this;
		const add = (name: string): Outcome => {
			const found = all.outcomes().get(name)!;
			const isKnown = into.all.has(name);
			into.all.add(name);
			const from = isKnown ? withoutNames(found) : handedOn.take(found);
			addCall(into.outcome, from, { words: given, holdsNames: false });
			return found;
		};
		if (!add(macro).runsGiven) return;
		for (const name of macrosIn(known, given)) add(name);
		addGiven(into.outcome, known, given);
	}

	/** Adds what the macros do that one of another crate is given: it may run them with any of its other words. */
	addHandedOver(): void {
		const { all, outcome } = this.into;
		const given = { ...NO_WORDS, names: outcome.mentioned };
		// The set grows while it is read.
		for (const macro of outcome.macros)
			if (!all.has(macro)) this.addRules(macro, given);
	}
}

/** Adds what the macro call at `node` may define around it. */
function addDefined(
	all: Macros,
	file: FileDecls,
	node: Node,
	into: Defined,
	handedOn: HandedOn,
): void {
	const { outcome } = into;
	const tree = isTooDeep(node) ? null : heldBy(node);
	if (!tree) {
		outcome.any = outcome.imports = outcome.unread = true;
		return;
	}
	const path = segmentsIn(node.childForFieldName("macro"), file.source);
	const { known, meanings } = calledAt(all, file, node.startIndex, path);
	const { own, isUnread, isThreadLocal } = meanings;
	if (own.length === 0 && !isUnread && !isThreadLocal) return;
	const tokens = Tokens.of(textIn(file.source, tree));
	const to = tokens.closers.get(0) ?? tokens.list.length;
	const reader = new CallReader(all, known, into, handedOn, to);
	for (const macro of own) reader.add({ macro, tokens, from: 1, to });
	if (isUnread || isThreadLocal) {
		const isOpen = isThreadLocal || tokens.text(0) === "{";
		const calls = reader.read(tokens, 1, to, isOpen);
		if (isUnread) {
			const given = wordsAt(tokens, 1, to, known, startsOf(calls));
			addUnread(outcome, given, new Set(path && [startOf(path)]));
			outcome.unseen ||= !path || mayInclude(known, path);
		}
		for (const call of calls) reader.add(call);
	}
	reader.addHandedOver();
}

/** The block, module or file in which a macro call is a statement or an item. */
function listAround(node: Node): Node | null {
	const { parent } = node;
	const list = parent?.type === "expression_statement" ? parent.parent : parent;
	// What is in an `extern` block is an item of what is around it.
	if (list?.parent?.type === "foreign_mod_item") return listAround(list.parent);
	return list && LISTS.has(list.type) ? list : null;
}

const LISTS = words("block source_file declaration_list");

/** Whether a macro call is the value of a block, in which rustc takes no items: `m!(..)` at the end, without a `;`. */
const isValueOf = (list: Node, call: Node): boolean =>
	list.type === "block" &&
	call.parent?.type === "block" &&
	heldBy(call)?.child(0)?.type !== "{";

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

/** A block, module or file, and what the macros may define that are called in it. */
type List = { file: FileDecls; node: Node; outcome: Outcome };

/** What macros may define in the blocks, and unless `onlyBlocks` in the modules too. */
function listsOf(graph: ModuleGraph, onlyBlocks: boolean): List[] {
	const handedOn = new HandedOn();
	const lists: { file: FileDecls; node: Node; defined: Defined }[] = [];
	for (const file of graph.files.values()) {
		const all = macrosOf(graph, file);
		const here = new Map<number, Defined>();
		for (const node of nodesOf(file.tree, "macro_invocation")) {
			const list = listAround(node);
			if (!list || isValueOf(list, node)) continue;
			if (onlyBlocks && list.type !== "block") continue;
			let defined = here.get(list.id);
			if (!defined) {
				defined = { outcome: newOutcome(), all: new Set() };
				here.set(list.id, defined);
				lists.push({ file, node: list, defined });
			}
			addDefined(all, file, node, defined, handedOn);
		}
	}
	return lists.map(({ file, node, defined: { outcome, all } }) => {
		outcome.any ||= handedOn.isFull && all.size > 0;
		if (outcome.splits)
			for (const name of outcome.inPaths) outcome.names.add(name);
		return { file, node, outcome };
	});
}

function keepBlocks(graph: ModuleGraph, lists: readonly List[]): void {
	for (const file of graph.files.values()) generated.set(file, new Map());
	for (const { file, node, outcome } of lists) {
		const { names, mentioned, any, imports } = outcome;
		if (node.type !== "block") continue;
		if (names.size > 0 || mentioned.size > 0 || any || imports)
			generated.get(file)!.set(node.startIndex, outcome);
	}
}

/**
 * Finds again what macros may define in the blocks, once the imports tell which of them are of `log`. That can only
 * become less, so a block that had nothing before still has nothing.
 */
export function readBlocksAgain(graph: ModuleGraph): void {
	keepBlocks(graph, listsOf(graph, true));
	graph.blocks.clear();
	graph.paths.clear();
}

/** Finds what the macros may define in the blocks and modules in which they are called. */
export function readGenerated(graph: ModuleGraph): void {
	const lists = listsOf(graph, false);
	keepBlocks(graph, lists);
	for (const { file, node, outcome } of lists) {
		if (node.type === "block") continue;
		const modPath = modPathOf(node, file.source);
		for (const module of modPath ? modulesAt(graph, file.file, modPath) : []) {
			// Two modules of one name share what their macros define.
			const before = module.generated;
			module.generated = {
				names: new Set([...(before?.names ?? []), ...outcome.names]),
				any: outcome.any || before?.any === true,
				imports: outcome.imports || before?.imports === true,
			};
			module.unseen ||= outcome.any || outcome.unseen;
			if (outcome.unread)
				module.unread = new Set([
					...(module.unread ?? []),
					...outcome.mentioned,
				]);
		}
	}
}

/** What macros may define in the block that starts at an offset; null for nothing. */
export const generatedAt = (file: FileDecls, start: number): Generated | null =>
	generated.get(file)?.get(start) ?? null;

/** The macros of the repo that the macro call at `node` may run; null where one may run whose rules are not read. */
export function macrosRun(
	graph: ModuleGraph,
	file: FileDecls,
	node: Node,
): readonly string[] | null {
	const tree = isTooDeep(node) ? null : heldBy(node);
	const path = segmentsIn(node.childForFieldName("macro"), file.source);
	if (!tree || !path) return null;
	const all = macrosOf(graph, file);
	const { known, meanings } = calledAt(all, file, node.startIndex, path);
	const { own, isUnread } = meanings;
	if (isUnread) return null;
	const tokens = Tokens.of(textIn(file.source, tree));
	const given = wordsAt(tokens, 1, tokens.list.length, known);
	const macros = [...own, ...macrosIn(known, given)];
	if ([...given.names, ...given.inPaths].some(known.isMade)) return null;
	if (macros.some((name) => all.texts().opaque.has(name))) return null;
	const attributes = new Set<string>();
	const isUnreadAt = (_: Token, i: number): boolean =>
		mayRunUnread(() => known, tokens, i, attributes);
	return tokens.list.some(isUnreadAt) ? null : macros;
}

/** The names that a macro may have been defined by which is called `name`. */
export const macrosBehind = (
	graph: ModuleGraph,
	name: string,
): ReadonlySet<string> => namesBehind(macrosOf(graph).aliases, name);

/** Whether what is called `name` somewhere in the repo may be a macro of which nothing shows what it writes. */
export function mayBeUnread(graph: ModuleGraph, name: string): boolean {
	const all = macrosOf(graph);
	const { own, isUnread } = meaningsOf(all, [name]);
	const isWritten = (macro: string): boolean =>
		all.definitions.get(macro)?.some((d) => d.writtenBy !== "source") === true;
	return isUnread || own.some(isWritten);
}

/** Whether a macro that a file defines runs no other than those whose rules are read. */
export function isRead(
	graph: ModuleGraph,
	file: FileDecls,
	macro: string,
): boolean {
	const { definitions, texts } = macrosOf(graph, file);
	return definitions.has(macro) && !texts().opaque.has(macro);
}

/** Whether a macro of the repo may write an `impl`; with a file one that it defines. */
export const writesImpl = (
	graph: ModuleGraph,
	macro: string,
	file?: FileDecls,
): boolean => macrosOf(graph, file).texts().implementing.has(macro);

/** The macros of the repo that may write an alias. */
export const renamingMacros = (
	graph: ModuleGraph,
): ReadonlyMap<string, Renaming> => macrosOf(graph).texts().renaming;

/** The names in the arguments of a call of `macros` that may become aliases there. */
export function aliasesGiven(
	graph: ModuleGraph,
	given: string,
	macros: readonly string[],
): string[] {
	const renaming = renamingMacros(graph);
	const isAny = macros.some((name) => renaming.get(name)?.aliases.has("$"));
	if (!isAny && !/\b(?:type|use)\b/u.test(given)) return [];
	const tokens = Tokens.of(given);
	const aliasAt = aliasReader(tokens);
	const read = isAny ? (i: number) => tokens.name(i) : aliasAt;
	return tokens.list.flatMap((_, i) => read(i) ?? []);
}

/** A macro call at a node: what it may be, and its arguments with the brackets around them. */
type CallAt = { all: Macros; known: Known; meanings: Meanings; tokens: Tokens };

function callAt(
	graph: ModuleGraph,
	file: FileDecls,
	node: Node,
): CallAt | null {
	const tree = heldBy(node);
	if (!tree) return null;
	const all = macrosOf(graph, file);
	const path = segmentsIn(node.childForFieldName("macro"), file.source);
	const { known, meanings } = calledAt(all, file, node.startIndex, path);
	const tokens = Tokens.of(textIn(file.source, tree));
	return { all, known, meanings, tokens };
}

/** Whether the call may run one of `macros`, by its name or by one in its arguments. */
function mayRun(
	{ known, meanings, tokens }: CallAt,
	macros: ReadonlySet<string>,
): boolean {
	const isOne = (name: string): boolean => macros.has(name);
	return (
		meanings.own.some(isOne) ||
		macrosIn(known, wordsAt(tokens, 1, tokens.list.length, known)).some(isOne)
	);
}

/** Whether the macro call at `node` may write an `impl`. */
export function mayImplement(
	graph: ModuleGraph,
	file: FileDecls,
	node: Node,
): boolean {
	const call = callAt(graph, file, node);
	if (!call) return true;
	const { all, tokens } = call;
	return (
		mayRun(call, all.texts().implementing) ||
		tokens.list.some((_, i) => isImpl(tokens, i))
	);
}

/** Whether a text that starts at the offset `at` names a macro that may write an `impl`. */
export function namesImplementing(
	graph: ModuleGraph,
	file: FileDecls,
	text: string,
	at: number,
): boolean {
	const all = macrosOf(graph, file);
	const { implementing } = all.texts();
	if (implementing.size === 0) return false;
	const known = knownAt(all, file, at);
	const tokens = Tokens.of(text);
	return macrosIn(known, wordsAt(tokens, 0, tokens.list.length, known)).some(
		(name) => implementing.has(name),
	);
}

/** Whether the rules of a macro that a file defines, or of one that they name, hold a `dyn`. */
export const isMakingObjects = (
	graph: ModuleGraph,
	file: FileDecls,
	macro: string,
): boolean => macrosOf(graph, file).texts().making.has(macro);

/**
 * All that macros of the repo called `own` may write for the arguments from `from` to `to`; null where that is open. More
 * than one text comes where there are several of a name.
 */
export function writtenBy(
	{ definitions }: Macros,
	own: readonly string[],
	args: Tokens,
	{ from, to }: { from: number; to: number },
	budget: Budget,
): Tokens[] | null {
	const written = own
		.flatMap((name) => definitions.get(name) ?? [])
		.map((definition) => {
			const rules = rulesOf(definition);
			return rules && expand(rules, args, from, to, budget, "all");
		});
	const found: Tokens[] = [];
	for (const text of written) {
		if (!text) return null;
		// rustc rejects such a call, so it is another one of the name that is called.
		if (text !== "no") found.push(text);
	}
	return found.length > 0 ? found : null;
}

/**
 * The trait objects for which the macro call at `node` may write an `impl`, read from what it becomes once every macro of
 * the repo in it is written out. A macro of another crate is taken to write what it is given as it is. Null where the
 * call cannot be written out, or where another crate may take its arguments apart: then any name in them may be the one of
 * an object.
 */
export function objectsWritten(
	graph: ModuleGraph,
	file: FileDecls,
	node: Node,
	pointers: Pointers,
): readonly string[] | null {
	const call = isTooDeep(node) ? null : callAt(graph, file, node);
	if (!call) return null;
	const { all, known, meanings, tokens } = call;
	const hasDyn = tokens.list.some(({ text }) => text === "dyn");
	if (!hasDyn && !mayRun(call, all.texts().making)) return [];
	const budget = budgetFor(tokens.list.length);
	const texts: Tokens[] = [];
	const writeOut = (
		own: readonly string[],
		args: Tokens,
		given: { from: number; to: number },
	): boolean => {
		const written = writtenBy(all, own, args, given, budget);
		texts.push(...(written ?? []));
		return written !== null;
	};
	const mayTakeApart = (args: Tokens, from: number, to: number): boolean =>
		macrosIn(known, wordsAt(args, from, to, known)).length > 0 ||
		hasLoneDyn(args.list.slice(from, to));
	const { own, isUnread } = meanings;
	const end = tokens.closers.get(0) ?? tokens.list.length;
	if (own.length > 0 && !writeOut(own, tokens, { from: 1, to: end }))
		return null;
	if (isUnread && mayTakeApart(tokens, 1, end)) return null;
	if (own.length === 0 || isUnread) texts.push(tokens);
	const objects: string[] = [];
	// The list grows while it is read.
	for (const text of texts) {
		const left: Token[] = []; // without what macros of the repo are given
		for (let i = 0; i < text.list.length; i++) {
			left.push(text.list[i]);
			const given = text.isWord(i) ? text.givenBehind(i + 1) : undefined;
			if (!given) continue;
			const { own, isUnread } = meaningsOf(known, pathTo(text, i).path);
			if (own.length > 0 && !writeOut(own, text, given)) return null;
			if (isUnread && mayTakeApart(text, given.from, given.to)) return null;
			if (own.length > 0 && !isUnread) i = given.last;
		}
		objects.push(...objectsOf(left, pointers));
	}
	return objects;
}
