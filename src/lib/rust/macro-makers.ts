// The macros that other macros define or rename. A call that is matched to a rule shows them: it is written out, and what
// it writes is read in turn. Of any other call each word may be the name of one.
import { isIdentifier, lexRust, renamedIn, type Token } from "./lexer.js";
import { plain } from "./macro-bindings.js";
import {
	type Budget,
	budgetFor,
	expand,
	type Rule,
	ruleOf,
	textsOf,
} from "./macro-expansion.js";
import {
	mayBeHanded,
	MOST_STEPS,
	type Names,
	namesBehind,
	OPENERS,
	REPEATS,
	UNNAMED,
} from "./macro-statements.js";
import { Tokens } from "./macro-tokens.js";
import { CORE_MACROS, STD_ONLY_MACROS } from "./prelude.js";
import { words } from "./std-table.js";

/** One `macro_rules!`. */
export type Definition = {
	name: string;
	file: string; // "" for one that a call writes
	tokens: Tokens;
	open: number; // where its rules open
	// "macro": it stands in the rules of another one, whose metavariables it may hold. "call": as a call of that writes it.
	writtenBy: "source" | "macro" | "call";
	seenIn: readonly [start: number, end: number]; // where its file can call it by its name alone
	rules?: readonly Rule[] | null; // null: not all of them can be read
	takers?: readonly Taker[] | null; // see `takersOf`
	key?: string; // its name and rules, to compare them with others
};

/** A file. `lineCalls`: the texts of its calls that give a macro a `use` line or a `macro_rules!`. */
export type SourceText = {
	file: string;
	source: string;
	lineCalls: () => readonly string[];
};

export type Definitions = ReadonlyMap<string, readonly Definition[]>;

/** The macros of a repo, with those that its macros define. */
export type Made = {
	definitions: Definitions;
	aliases: Names;
	mayBe: (name: string) => boolean; // whether a call may give this name to a macro and does not show to which
};

export function rulesOf(definition: Definition): readonly Rule[] | null {
	if (definition.rules === undefined) {
		const { tokens, open, writtenBy } = definition;
		const texts = writtenBy === "macro" ? null : textsOf(tokens, open);
		const rules = (texts ?? [null]).map(
			(text) => text && ruleOf(text.matcher, tokens, text.body),
		);
		const read = rules.filter((rule) => rule !== null);
		definition.rules = read.length === rules.length ? read : null;
	}
	return definition.rules;
}

const textAt = (tokens: readonly Token[], i: number): string =>
	tokens[i]?.text ?? "";

/** Whether the `macro_rules` at `i` starts a macro whose name is written there. */
const isWhole = (tokens: readonly Token[], i: number): boolean =>
	textAt(tokens, i + 1) === "!" &&
	tokens[i + 2] !== undefined &&
	isIdentifier(tokens[i + 2]) &&
	OPENERS.has(textAt(tokens, i + 3));

/** A line up to its `;`, one with metavariables, words without that `;`, or no import. `end`: the place behind its last word. */
type UseLine = { kind: "whole" | "given" | "part" | "none"; end: number };

const IN_IMPORT = words(":: { } , * $");

/** Whether an import may consist of these tokens as they stand, where each `$` is that of `$crate`. */
const mayBeImport = (tokens: readonly Token[]): boolean =>
	tokens.length > 0 &&
	tokens.every((token, i) => {
		if (!isIdentifier(token)) return IN_IMPORT.has(token.text);
		const next = tokens[i + 1];
		return (
			!next || !isIdentifier(next) || token.text === "as" || next.text === "as"
		);
	});

/** What the `use` at `i` starts. */
function useAt(tokens: readonly Token[], i: number): UseLine {
	if (textAt(tokens, i + 1) === "<") return { kind: "none", end: i };
	let isGiven = false;
	let depth = 0;
	let end = i + 1;
	for (; end < tokens.length; end++) {
		const text = textAt(tokens, end);
		if (text === ";" && depth === 0) {
			if (isGiven) return { kind: "given", end };
			return {
				kind: mayBeImport(tokens.slice(i + 1, end)) ? "whole" : "part",
				end,
			};
		}
		if (OPENERS.has(text)) depth++;
		else if (/^[)\]}]$/u.test(text) && --depth < 0) break;
		else if (text === "$" && textAt(tokens, end + 1) !== "crate")
			isGiven = true;
	}
	return { kind: "part", end };
}

/** Whether a macro may get its name from another one in these tokens. */
export const mayNameMacros = (tokens: readonly Token[]): boolean =>
	tokens.some(({ text }, i) => {
		if (text === "macro_rules") return !isWhole(tokens, i);
		return text === "use" && ["given", "part"].includes(useAt(tokens, i).kind);
	});

const isLine = (tokens: readonly Token[], i: number): boolean => {
	const text = textAt(tokens, i);
	return (
		text === "macro_rules" || (text === "use" && textAt(tokens, i + 1) !== "<")
	);
};

/** Whether a macro is given a `use` line or a `macro_rules!` in these tokens. */
export function givesLines(tokens: readonly Token[]): boolean {
	const around: boolean[] = []; // of each open bracket: whether a macro is given what is in it
	for (const [i, { text }] of tokens.entries()) {
		if (OPENERS.has(text))
			around.push(around.at(-1) === true || textAt(tokens, i - 1) === "!");
		else if (/^[)\]}]$/u.test(text)) around.pop();
		else if (around.at(-1) === true && isLine(tokens, i)) return true;
	}
	return false;
}

/** Whether a word or metavariable may come at `at`, once the repetitions there are written. */
function mayMeetName(tokens: Tokens, at: number, end: number): boolean {
	const places = new Set([at]);
	// The set grows while it is read.
	for (const place of places) {
		if (places.size > MOST_STEPS) return true;
		if (place >= end) continue;
		const open = tokens.repetitionTo(place);
		if (open !== undefined) {
			const operator = tokens.text(place + 1);
			const hasSeparator = !REPEATS.has(operator);
			if (hasSeparator) places.add(place + 1);
			else if (operator !== "?") places.add(open + 1);
			places.add(place + (hasSeparator ? 3 : 2));
		} else if (tokens.text(place) === "$" && tokens.text(place + 1) === "(") {
			const close = tokens.closers.get(place + 1) ?? end;
			places.add(place + 2);
			places.add(close + (REPEATS.has(tokens.text(close + 1)) ? 2 : 3));
		} else if (tokens.isVariable(place)) {
			return true;
		} else if (tokens.isWord(place) && tokens.text(place) !== "as") {
			return true;
		}
	}
	return false;
}

const FRAGMENTS = words(
	"block expr expr_2021 ident item lifetime literal meta pat pat_param path stmt tt ty vis",
);
// What one of these stands for holds no `as` beside other words.
const NAME_FRAGMENTS = words("ident path");

/** The kinds of each metavariable that is matched between `from` and `to`. */
function kindsIn(
	tokens: Tokens,
	from: number,
	to: number,
): Map<string, Set<string>> {
	const found = new Map<string, Set<string>>();
	for (let i = from; i < to; i++)
		if (tokens.isVariable(i) && tokens.text(i + 2) === ":")
			if (FRAGMENTS.has(tokens.text(i + 3)))
				addName(found, plain(tokens.text(i + 1)), tokens.text(i + 3));
	return found;
}

/** Whether the `use` line from `at` to `end` may bring something under another name, and does not show which. */
function mayRename(
	tokens: Tokens,
	at: number,
	end: number,
	kinds: Names,
): boolean {
	for (let i = at + 1; i < end; i++) {
		if (tokens.text(i) === "as") {
			if (tokens.text(i + 1) === "_") continue;
			if (tokens.name(i - 1) === undefined || !tokens.isWord(i + 1))
				return true;
		} else if (tokens.isVariable(i)) {
			const own = kinds.get(plain(tokens.text(i + 1)));
			if (!own || [...own].some((kind) => !NAME_FRAGMENTS.has(kind)))
				return true;
			if (mayMeetName(tokens, i + 2, end)) return true;
		}
	}
	return false;
}

/** The brackets around each place in `list` for which `isWanted` holds, from outside in. Those of a repetition do not count. */
function pathsIn(
	list: Tokens,
	from: number,
	to: number,
	isWanted: (i: number) => boolean,
): Map<number, string> {
	const found = new Map<number, string>();
	const around: string[] = [];
	for (let i = from; i < to; i++) {
		const text = list.text(i);
		if (OPENERS.has(text)) around.push(list.text(i - 1) === "$" ? "" : text);
		else if (/^[)\]}]$/u.test(text)) around.pop();
		else if (isWanted(i)) found.set(i, around.join(""));
	}
	return found;
}

/** A metavariable that takes tokens one by one: a word, any token or bracket, or all that is left. */
type Taker = { path: string; kind: "word" | "any" | "run" };

/** What the macro takes one by one, each with the brackets around it; null where that is not known. */
function takersOf(definition: Definition): readonly Taker[] | null {
	if (definition.takers !== undefined) return definition.takers;
	const rules = textsOf(definition.tokens, definition.open);
	const found = (rules ?? []).flatMap(({ matcher }) => {
		const isTyped = (i: number): boolean =>
			matcher.isVariable(i) && matcher.text(i + 2) === ":";
		const paths = pathsIn(matcher, 1, matcher.list.length - 1, isTyped);
		return [...paths].flatMap(([i, path]): Taker[] => {
			const kind = matcher.text(i + 3);
			if (kind === "ident") return [{ path, kind: "word" }];
			// Anything else keeps together what it stands for.
			if (kind !== "tt" && FRAGMENTS.has(kind)) return [];
			return [{ path, kind: matcher.isRun(i) ? "run" : "any" }];
		});
	});
	return (definition.takers = rules && found);
}

/** Whether the macro may take the words of a `use` line or a `macro_rules!` one by one. */
export const takesApart = (definition: Definition): boolean =>
	takersOf(definition)?.some(({ kind }) => kind !== "run") ?? true;

/**
 * Whether the macro may do so with a line that has the brackets `path` around it, or give it to one that does. `passes`:
 * whether it calls such a macro.
 */
const mayTake = (
	definition: Definition,
	path: string,
	passes: boolean,
): boolean =>
	takersOf(definition)?.some(
		(taker) =>
			(taker.kind !== "run" && taker.path === path) ||
			(passes && taker.kind !== "word" && path.startsWith(taker.path)),
	) ?? true;

/** The first name of the path of the `use` line at `at`; undefined where it is given. */
const rootAt = (tokens: Tokens, at: number): string | undefined =>
	tokens.name(tokens.text(at + 1) === "::" ? at + 2 : at + 1);

function addName(
	to: Map<string, Set<string>>,
	key: string,
	name: string,
): void {
	const names = to.get(key);
	if (names) names.add(name);
	else to.set(key, new Set([name]));
}

/** The macros of a repo by what they do to others, each set with those that name one of it. */
type Makers = {
	all: Set<string>; // define or rename one
	naming: Set<string>; // may give one a name that they are given
	joining: Set<string>; // write a `use` line if they are given the word
	taking: Set<string>; // may take the words of a `use` line or a `macro_rules!` one by one
	passing: Set<string>; // may give what they are given to one that does
	lining: Set<string>; // may give such a line of their own to one that does
};

// Behind one of these a statement starts.
const BEFORE_STATEMENT = new Set([";", "{", "}", "=>"]);

/** Whether the statement at `start` may be an import whose first word is given: `$use q::name as $other`. */
const mayJoin = (tokens: Tokens, start: number): boolean =>
	tokens.isVariable(start) &&
	tokens.text(start + 2) !== "as" &&
	(tokens.isWord(start + 2) || ["::", "$"].includes(tokens.text(start + 2)));

/** `isOutside`: whether a path that starts with this name leads to another crate. */
function makersIn(
	definitions: Definitions,
	aliases: Names,
	isOutside: (root: string) => boolean,
): Makers {
	const all = new Set<string>();
	const naming = new Set<string>();
	const joining = new Set<string>();
	const taking = new Set<string>();
	const passing = new Set<string>();
	const lining = new Set<string>();
	// The lines that a macro is given in the rules of `by`, each with a call around it.
	const given: { by: string; tokens: Tokens; call: number; line: number }[] =
		[];
	const callers = new Map<string, Set<string>>();
	const byText = new Map<Tokens, Map<number, string>>();
	for (const definition of [...definitions.values()].flat()) {
		const { name, tokens, open } = definition;
		byText.set(tokens, (byText.get(tokens) ?? new Map()).set(open, name));
		if (takesApart(definition)) taking.add(name);
	}
	for (const [tokens, names] of byText) {
		// The macros around `i`. `calls`: those in its rules that are open. `rule`: where its next rule starts.
		const around: {
			name: string;
			open: number;
			end: number;
			calls: number[];
			rule: number;
		}[] = [];
		let start = 0;
		let kinds: Names | undefined; // those in the outermost macro around `i`
		for (let i = 0; i < tokens.list.length; i++) {
			while (around.length > 0 && around.at(-1)!.end <= i) around.pop();
			const macro = around.at(-1);
			const by = macro?.name;
			if (macro?.rule === i) {
				const arrow = (tokens.closers.get(i) ?? i) + 1;
				if (tokens.text(i) === ";") macro.rule++;
				else if (tokens.text(arrow) === "=>") {
					// A macro does not write what it only matches.
					macro.rule = (tokens.closers.get(arrow + 1) ?? arrow) + 1;
					i = arrow - 1;
					continue;
				}
			}
			const name = names.get(i);
			if (name !== undefined) {
				const end = tokens.closers.get(i) ?? tokens.list.length;
				if (around.length === 0) kinds = undefined;
				around.push({ name, open: i, end, calls: [], rule: i + 1 });
				if (by !== undefined) addName(callers, name, by);
			}
			const text = tokens.text(i);
			if (BEFORE_STATEMENT.has(text)) start = i + 1;
			if (macro === undefined || by === undefined) continue;
			if (tokens.isVariable(i) && isCalled(tokens, i + 1)) {
				passing.add(by);
				macro.calls.push(i + 1);
			}
			if (!tokens.isWord(i)) continue;
			if (isCalled(tokens, i)) macro.calls.push(i);
			if (isLine(tokens.list, i))
				for (const call of macro.calls)
					if (i < (tokens.closers.get(call + 2) ?? 0))
						given.push({ by, tokens, call, line: i });
			if (text === "macro_rules") {
				all.add(by);
				if (!isWhole(tokens.list, i)) naming.add(by);
			}
			const line = text === "use" ? useAt(tokens.list, i) : undefined;
			if (line && renamedIn(tokens.list, i, line.end).length > 0) all.add(by);
			if (line?.kind === "part") for (const set of [all, naming]) set.add(by);
			if (line?.kind === "given") {
				kinds ??= kindsIn(tokens, around[0].open, around[0].end);
				if (mayRename(tokens, i, line.end, kinds)) {
					all.add(by);
					if (!isOutside(rootAt(tokens, i) ?? "")) naming.add(by);
				}
			}
			if (text === "as" && mayJoin(tokens, start)) joining.add(by);
			const word = tokens.name(i);
			if (word === undefined) continue;
			for (const named of namesBehind(aliases, word))
				if (definitions.has(named)) addName(callers, named, by);
		}
	}
	const addCallers = (macros: Set<string>): void => {
		// The set grows while it is read.
		for (const macro of macros)
			for (const by of callers.get(macro) ?? []) macros.add(by);
	};
	addCallers(taking);
	for (const macro of taking)
		for (const by of callers.get(macro) ?? []) passing.add(by);
	for (const { by, tokens, call, line } of given) {
		if (lining.has(by) || !(taking.has(by) || passing.has(by))) continue;
		const name = tokens.name(call);
		const own = [...namesBehind(aliases, name ?? "")].flatMap(
			(behind) => definitions.get(behind) ?? [],
		);
		const path = pathsIn(tokens, call + 3, line + 1, (i) => i === line);
		const isTaken = own.some((definition) =>
			mayTake(definition, path.get(line) ?? "", passing.has(definition.name)),
		);
		let isGiven = own.length === 0 || tokens.text(call - 1) === "$";
		const end = tokens.closers.get(call + 2) ?? 0;
		for (let i = call + 3; i < end && !isGiven; i++)
			isGiven =
				taking.has(tokens.name(i) ?? "") &&
				!isCalled(tokens, i) &&
				mayBeHanded(tokens, i);
		if (isTaken || isGiven) lining.add(by);
	}
	for (const macros of [all, naming, joining, lining]) addCallers(macros);
	return { all, naming, joining, taking, passing, lining };
}

const isCalled = (tokens: Tokens, i: number): boolean =>
	tokens.givenBehind(i + 1) !== undefined;

/** Where words stand that matter, in order. */
type Places = {
	makers: number[];
	loose: number[]; // makers that may be handed over
	naming: number[]; // macros that may give another one its name, and parts of what does
	parts: number[]; // a `macro_rules!` or `use` that is not whole, which a macro may put together
	lines: number[]; // each `macro_rules!` and `use`
	taking: number[]; // macros that may take one of those apart
	lining: number[]; // macros that may give one of those to such a macro
};

/** Whether one of the places is between `from` and `to`. */
function hasOne(places: readonly number[], from: number, to: number): boolean {
	let low = 0;
	let high = places.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (places[middle] < from) low = middle + 1;
		else high = middle;
	}
	return low < places.length && places[low] < to;
}

type Text = { tokens: Tokens; budget: Budget };

/** Some calls: where the name of each stands, and where its arguments end. */
type Marks = Map<Tokens, Map<number, number>>;

/** What is known of a repo before its calls are read. */
type Before = {
	callable: Definitions;
	written: Definitions; // also those that stand in the rules of others
	makers: Makers;
	aliases: Names;
	open: ReadonlySet<string> | null; // `unshown`, or null as long as `callable` may lack some
	hasUnread: boolean; // whether code that is not read may call any of them
};

/** Reads the calls that may define or rename a macro. */
class CallReader {
	readonly made = new Map<string, Definition[]>();
	readonly aliases: Map<string, Set<string>>;
	readonly unshown = new Set<string>(); // the names that calls may give to a macro and do not show to which
	isShown: boolean; // whether the calls show each macro that they define
	readonly taking: ReadonlySet<string>; // the names of macros that may take a line apart

	private readonly makers: ReadonlySet<string>;
	private readonly naming: ReadonlySet<string>;
	private readonly lining: ReadonlySet<string>;
	private readonly texts: Text[] = [];
	private readonly seen = new Set<string>(); // the macros in `made`, each with all that tells how it is read
	private readonly marked: Marks = new Map(); // the calls that show nothing
	private readonly handed: Marks = new Map(); // those of which not every word may be the name of a macro
	private readonly unread = new Set<string>(); // the macros that such calls may run
	private readonly hidden: Marks = new Map(); // all calls that show nothing
	private readonly inRules = new Map<Tokens, Set<number>>(); // where the rules of the macros start that those may write

	constructor(private readonly before: Before) {
		const { aliases, makers } = before;
		this.isShown = !before.hasUnread;
		this.aliases = new Map([...aliases].map(([k, v]) => [k, new Set(v)]));
		this.makers = this.withAliases(makers.all);
		this.naming = this.withAliases(makers.naming);
		this.taking = this.withAliases(makers.taking);
		this.lining = this.withAliases(makers.lining);
	}

	/** Some macros, and all names that they may have. */
	private withAliases(macros: ReadonlySet<string>): Set<string> {
		const { aliases, open } = this.before;
		const found = new Set([
			...macros,
			...(macros.has(UNNAMED) && open ? open : []),
		]);
		for (const alias of aliases.keys())
			if ([...namesBehind(aliases, alias)].some((name) => macros.has(name)))
				found.add(alias);
		found.delete(UNNAMED);
		return found;
	}

	/** The names of the macros whose calls matter. */
	names(): string[] {
		const joining = this.withAliases(this.before.makers.joining);
		return [...new Set([...this.makers, ...joining, ...this.lining])];
	}

	read(tokens: Tokens): void {
		const budget = budgetFor(tokens.list.length);
		this.readText({ tokens, budget }, false);
		// The list grows while it is read.
		for (const text of this.texts) {
			for (const [name, original] of renamedIn(text.tokens.list))
				addName(this.aliases, name, original);
			this.readText(text, true);
		}
		this.texts.length = 0;
	}

	private placesIn(tokens: Tokens): Places {
		const places: Places = {
			makers: [],
			loose: [],
			naming: [],
			parts: [],
			lines: [],
			taking: [],
			lining: [],
		};
		for (let i = 0; i < tokens.list.length; i++) {
			const text = tokens.text(i);
			if (isLine(tokens.list, i)) places.lines.push(i);
			const isPart =
				text === "macro_rules"
					? !isWhole(tokens.list, i)
					: text === "use" && useAt(tokens.list, i).kind === "part";
			if (isPart) {
				places.parts.push(i);
				places.naming.push(i);
			} else if (text === "macro_rules") {
				i = tokens.closers.get(i + 3) ?? i;
				continue;
			}
			const name = tokens.name(i);
			if (name === undefined) continue;
			if (this.taking.has(name)) places.taking.push(i);
			if (this.lining.has(name)) places.lining.push(i);
			if (!this.makers.has(name)) continue;
			places.makers.push(i);
			if (this.naming.has(name)) places.naming.push(i);
			if (!isCalled(tokens, i) && mayBeHanded(tokens, i)) places.loose.push(i);
		}
		return places;
	}

	private readText({ tokens, budget }: Text, isWritten: boolean): void {
		const places = this.placesIn(tokens);
		for (let i = 0; i < tokens.list.length; i++) {
			if (tokens.text(i) === "macro_rules" && isWhole(tokens.list, i)) {
				if (isWritten) this.addMade(tokens, i + 2);
				i = tokens.closers.get(i + 3) ?? tokens.list.length;
			} else if (isCalled(tokens, i) && OPENERS.has(tokens.text(i + 2))) {
				this.readCall(tokens, i, places, budget);
			} else if (tokens.opensAttribute(i)) {
				const to = tokens.closers.get(i) ?? tokens.list.length;
				this.readForeign(tokens, i, i + 1, to, places);
			}
		}
	}

	/** An attribute or a macro of another crate is taken to write the calls, lines and macros that it is given as they are. */
	private readForeign(
		tokens: Tokens,
		at: number,
		from: number,
		to: number,
		places: Places,
	): void {
		const holds = (kind: keyof Places): boolean =>
			hasOne(places[kind], from, to);
		if (holds("loose") || holds("parts"))
			this.giveUp(tokens, at, to, holds("naming") ? this.handed : null);
	}

	private addMade(tokens: Tokens, at: number): void {
		const open = at + 1;
		const end = tokens.closers.get(open) ?? tokens.list.length;
		const key = tokens.keyOf(at, end);
		if (this.seen.has(key)) return;
		this.seen.add(key);
		const name = plain(tokens.text(at));
		if (this.isInSource(name, key)) return;
		const list = this.made.get(name) ?? [];
		this.made.set(name, list);
		list.push({
			name,
			file: "",
			tokens,
			open,
			writtenBy: "call",
			seenIn: [0, 0],
		});
	}

	/** Whether a call has only written a macro as it stands in its arguments. */
	private isInSource(name: string, key: string): boolean {
		return (this.before.written.get(name) ?? []).some((definition) => {
			const { tokens, open, writtenBy } = definition;
			if (writtenBy !== "source") return false;
			const end = tokens.closers.get(open) ?? open;
			definition.key ??= tokens.keyOf(open - 1, end);
			return definition.key === key;
		});
	}

	private readCall(
		tokens: Tokens,
		at: number,
		places: Places,
		budget: Budget,
	): void {
		const { callable, written, aliases, open } = this.before;
		const name = tokens.name(at);
		if (name === undefined) return;
		const from = at + 3;
		const to = tokens.closers.get(at + 2) ?? tokens.list.length;
		const holds = (kind: keyof Places): boolean =>
			hasOne(places[kind], from, to);
		const isMaker = this.makers.has(name);
		const isLining = this.lining.has(name) || holds("lining");
		const mayTakeLine =
			(this.taking.has(name) || holds("taking")) && holds("lines");
		if (!isMaker && !isLining && !mayTakeLine)
			if (!holds("makers") && !holds("parts")) return;
		const behind = [...namesBehind(aliases, name)];
		const own = behind.flatMap((n) => callable.get(n) ?? []);
		const takesLine =
			isLining ||
			(mayTakeLine &&
				(holds("taking") || this.takesOne(own, tokens, from, to)));
		if (!isMaker && !takesLine && !holds("makers") && !holds("parts")) return;
		if (own.length === 0 && !isMaker)
			return this.readForeign(tokens, at, from, to, places);
		const isNaming = this.naming.has(name) || holds("naming");
		const isOther = (n: string): boolean =>
			open!.has(n) ||
			written.get(n)?.some((d) => d.writtenBy === "macro") === true;
		const isRead = this.writeOut(own, { tokens, budget }, from, to);
		if (isRead && !(open && behind.some(isOther))) return;
		const marks = isNaming ? this.marked : takesLine ? this.handed : null;
		this.giveUp(tokens, at, to, marks);
	}

	/** Whether one of `macros` may take a line in the arguments apart. */
	private takesOne(
		macros: readonly Definition[],
		tokens: Tokens,
		from: number,
		to: number,
	): boolean {
		if (macros.length === 0) return true;
		const { passing } = this.before.makers;
		const lines = pathsIn(tokens, from, to, (i) => isLine(tokens.list, i));
		return [...new Set(lines.values())].some((path) =>
			macros.some((macro) => mayTake(macro, path, passing.has(macro.name))),
		);
	}

	/** Adds what the call becomes with each of `macros`. Tells whether the tokens show it. */
	private writeOut(
		macros: readonly Definition[],
		{ tokens, budget }: Text,
		from: number,
		to: number,
	): boolean {
		let isTaken = false;
		for (const macro of macros) {
			const rules = rulesOf(macro);
			const text = rules && expand(rules, tokens, from, to, budget, "macros");
			if (!text) return false;
			// rustc rejects such a call, so it is another one of the name that is called.
			if (text === "no") continue;
			isTaken = true;
			this.texts.push({ tokens: text, budget });
		}
		return isTaken;
	}

	/** `marks`: where to keep the arguments of a call that may give a macro one of the names in them. */
	private giveUp(
		tokens: Tokens,
		at: number,
		to: number,
		marks: Marks | null,
	): void {
		this.isShown = false;
		for (const calls of [this.hidden, marks]) {
			const ends = calls?.get(tokens) ?? new Map<number, number>();
			calls?.set(tokens, ends.set(at, to));
		}
	}

	private addUnread(name: string): void {
		const { aliases, written } = this.before;
		for (const at of namesBehind(aliases, name))
			if (written.has(at)) this.unread.add(at);
	}

	/** Whether another crate may give a macro the name at `i`. A call of a macro that is there without it stays a call. */
	private mayBeNew(tokens: Tokens, i: number): boolean {
		const name = tokens.name(i);
		if (name === undefined || !mayBeHanded(tokens, i)) return false;
		if (!isCalled(tokens, i)) return true;
		const isOfStd = CORE_MACROS.has(name) || STD_ONLY_MACROS.has(name);
		return !isOfStd && !this.before.callable.has(name);
	}

	/** Takes the words that the calls hand over which show nothing, and those in the rules of what they may run. */
	finish(): void {
		const add = (tokens: Tokens, i: number, isGiven: boolean): void => {
			const name = tokens.name(i);
			if (name === undefined) return;
			this.addUnread(name);
			if (isGiven) this.unshown.add(name);
		};
		for (const marks of [this.marked, this.handed])
			for (const [tokens, ends] of marks) {
				let done = 0;
				for (const [at, to] of [...ends].sort(([a], [b]) => a - b)) {
					add(tokens, at, false);
					for (let i = Math.max(at + 3, done); i < to; i++)
						if (marks === this.marked || this.mayBeNew(tokens, i))
							add(tokens, i, true);
					done = Math.max(done, to);
				}
			}
		const { written, makers, hasUnread } = this.before;
		if (hasUnread) for (const macro of makers.naming) this.unread.add(macro);
		// The set grows while it is read.
		for (const macro of this.unread) {
			const isNaming = makers.naming.has(macro);
			for (const { tokens, open } of written.get(macro) ?? []) {
				const end = tokens.closers.get(open) ?? tokens.list.length;
				for (let i = open; i < end; i++)
					add(tokens, i, isNaming || this.mayBeNew(tokens, i));
			}
		}
		this.findWritten();
	}

	/** Finds the macros that the calls may run which show nothing, and what the rules of those define and rename. */
	private findWritten(): void {
		const { aliases, written, hasUnread } = this.before;
		const run = new Set(hasUnread ? written.keys() : []);
		const add = (tokens: Tokens, from: number, to: number): void => {
			const opened = this.inRules.get(tokens) ?? new Set();
			this.inRules.set(tokens, opened);
			for (let i = from; i < to; i++) {
				if (tokens.text(i) === "macro_rules")
					opened.add(tokens.isVariable(i + 2) ? i + 4 : i + 3);
				const name = tokens.name(i);
				if (name === undefined) continue;
				for (const behind of namesBehind(aliases, name)) run.add(behind);
				if (this.unshown.has(name)) run.add(UNNAMED);
			}
		};
		for (const [tokens, ends] of this.hidden) {
			let done = 0;
			for (const [at, to] of [...ends].sort(([a], [b]) => a - b)) {
				add(tokens, Math.max(at, done), to);
				done = Math.max(done, to);
			}
		}
		// The set grows while it is read.
		for (const macro of run)
			for (const { tokens, open, writtenBy } of written.get(macro) ?? []) {
				// What stands in its rules was in those of a macro without a name.
				if (writtenBy === "call") run.add(UNNAMED);
				const end = tokens.closers.get(open) ?? tokens.list.length;
				for (const [name, original] of renamedIn(tokens.list, open, end))
					addName(this.aliases, name, original);
				if (!this.inRules.get(tokens)?.has(open)) add(tokens, open, end);
			}
	}

	/** The macros of `all` without those in the rules of others that no call may write which shows nothing. */
	withoutUnrun(all: Definitions): Definitions {
		const found = new Map<string, readonly Definition[]>();
		for (const [name, list] of all)
			found.set(
				name,
				list.filter(
					({ tokens, open, writtenBy }) =>
						writtenBy !== "macro" || this.inRules.get(tokens)?.has(open),
				),
			);
		return found;
	}
}

const countOf = (
	names: ReadonlyMap<string, ReadonlySet<string> | readonly Definition[]>,
): number =>
	[...names.values()].reduce((sum, list) => sum + [...list].length, 0);

function joined(...all: Definitions[]): Map<string, readonly Definition[]> {
	const found = new Map<string, readonly Definition[]>();
	for (const definitions of all)
		for (const [name, list] of definitions)
			found.set(name, [...(found.get(name) ?? []), ...list]);
	return found;
}

function fromSource(definitions: Definitions): Definitions {
	const found = new Map<string, readonly Definition[]>();
	for (const [name, list] of definitions) {
		const own = list.filter((d) => d.writtenBy === "source");
		if (own.length > 0) found.set(name, own);
	}
	return found;
}

/**
 * Finds the macros that those in `written`, which stand in the source, define and rename. What stands in the rules of one
 * counts where a call writes it, or may do so. `aliases`: the names that `use` lines outside of rules give. `isOutside`:
 * whether a path that starts with this name leads to another crate. `hasUnread`: whether the repo may have code beside
 * `files`.
 */
export function madeBy(
	written: Definitions,
	files: Iterable<SourceText>,
	aliases: Names,
	isOutside: (root: string) => boolean,
	hasUnread: boolean,
): Made {
	const read = new Map<string, Tokens>();
	for (const { file, tokens } of [...written.values()].flat())
		read.set(file, tokens);
	const all = [...files];
	const lineCalls = new Map<SourceText, readonly string[]>();
	const lineCallsIn = (at: SourceText): readonly string[] => {
		const found = lineCalls.get(at) ?? at.lineCalls();
		lineCalls.set(at, found);
		return found;
	};
	const givesLine = (at: SourceText, taking: readonly string[]): boolean =>
		taking.length > 0 &&
		lineCallsIn(at).some((text) => taking.some((name) => text.includes(name)));
	const givesParts = (at: SourceText): boolean =>
		written.size > 0 &&
		lineCallsIn(at).some((text) => mayNameMacros(lexRust(text)));
	for (const at of all)
		if (!read.has(at.file))
			if (at.source.includes("macro_rules") || givesParts(at))
				read.set(at.file, Tokens.of(at.source));
	const source = fromSource(written);
	let made: Definitions = new Map();
	let before: Before = {
		callable: source,
		written,
		makers: makersIn(written, aliases, isOutside),
		aliases,
		open: null,
		hasUnread,
	};
	const { makers } = before;
	const taking = [...new CallReader(before).taking];
	const isMaking =
		makers.all.size + makers.joining.size + makers.lining.size > 0 ||
		[...read.values()].some(({ list }) => mayNameMacros(list)) ||
		all.some((at) => givesLine(at, taking));
	if (!isMaking) return { definitions: source, aliases, mayBe: () => false };
	/** Whether there are as many macros whose calls matter. */
	const areSame = (a: Makers, b: Makers): boolean =>
		a.all.size === b.all.size &&
		a.lining.size === b.lining.size &&
		(a.taking.size === b.taking.size ||
			all.every((at) => lineCallsIn(at).length === 0));
	for (let round = 0; round < MOST_STEPS; round++) {
		const reader = new CallReader(before);
		const names = reader.names();
		const taking = [...reader.taking];
		for (const at of all) {
			const isIn = (name: string): boolean => at.source.includes(name);
			let tokens = read.get(at.file);
			if (!tokens && (names.some(isIn) || givesLine(at, taking)))
				read.set(at.file, (tokens = Tokens.of(at.source)));
			if (tokens) reader.read(tokens);
		}
		reader.finish();
		const { isShown, unshown } = reader;
		const together = joined(written, reader.made);
		const makers = makersIn(together, reader.aliases, isOutside);
		// Another round finds more only if there are more names, or more macros that can be called.
		const isKnown =
			countOf(reader.aliases) === countOf(before.aliases) &&
			(countOf(reader.made) === countOf(made) ||
				(isShown && areSame(makers, before.makers)));
		made = reader.made;
		if (isKnown && (isShown || unshown.size === before.open?.size))
			return {
				definitions: joined(
					isShown ? source : reader.withoutUnrun(written),
					made,
				),
				aliases: reader.aliases,
				mayBe: (name) => unshown.has(name),
			};
		before = {
			callable: joined(source, made),
			written: together,
			makers,
			aliases: reader.aliases,
			open: isKnown ? unshown : before.open,
			hasUnread,
		};
	}
	return {
		definitions: before.written,
		aliases: before.aliases,
		mayBe: () => true,
	};
}
