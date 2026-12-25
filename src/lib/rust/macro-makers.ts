// The macros that other macros define or rename. A call that is matched to a rule shows them: it is written out, and what
// it writes is read in turn. Of any other call each word may be the name of one.
import { isIdentifier, renamedIn, type Token } from "./lexer.js";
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
	isReading,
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

/** A line up to its `;`, one with metavariables, only a part of one, or no import. `end`: the place behind its last word. */
type UseLine = { kind: "whole" | "given" | "part" | "none"; end: number };

/** What the `use` at `i` starts. */
function useAt(tokens: readonly Token[], i: number): UseLine {
	if (textAt(tokens, i + 1) === "<") return { kind: "none", end: i };
	let isGiven = false;
	let depth = 0;
	let end = i + 1;
	for (; end < tokens.length; end++) {
		const text = textAt(tokens, end);
		if (text === ";" && depth === 0)
			return { kind: isGiven ? "given" : "whole", end };
		if (OPENERS.has(text)) depth++;
		else if (/^[)\]}]$/u.test(text) && --depth < 0) break;
		else if (text === "$" && textAt(tokens, end + 1) !== "crate")
			isGiven = true;
	}
	return { kind: isGiven ? "given" : "part", end };
}

/** Whether a macro may get its name from another one in these tokens. */
export const mayNameMacros = (tokens: readonly Token[]): boolean =>
	tokens.some(({ text }, i) => {
		if (text === "macro_rules") return !isWhole(tokens, i);
		return text === "use" && ["given", "part"].includes(useAt(tokens, i).kind);
	});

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
	const callers = new Map<string, Set<string>>();
	const byText = new Map<Tokens, Map<number, string>>();
	for (const { name, tokens, open } of [...definitions.values()].flat())
		byText.set(tokens, (byText.get(tokens) ?? new Map()).set(open, name));
	for (const [tokens, names] of byText) {
		const around: { name: string; open: number; end: number }[] = []; // the macros around `i`
		let start = 0;
		let kinds: Names | undefined; // those in the outermost macro around `i`
		for (let i = 0; i < tokens.list.length; i++) {
			while (around.length > 0 && around.at(-1)!.end <= i) around.pop();
			const by = around.at(-1)?.name;
			const name = names.get(i);
			if (name !== undefined) {
				const end = tokens.closers.get(i) ?? tokens.list.length;
				if (around.length === 0) kinds = undefined;
				around.push({ name, open: i, end });
				if (by !== undefined) addName(callers, name, by);
			}
			const text = tokens.text(i);
			if (BEFORE_STATEMENT.has(text)) start = i + 1;
			if (by === undefined || !tokens.isWord(i)) continue;
			if (text === "macro_rules") {
				all.add(by);
				if (!isWhole(tokens.list, i)) naming.add(by);
			}
			const line = text === "use" ? useAt(tokens.list, i) : undefined;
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
	// The sets grow while they are read.
	for (const makers of [all, naming, joining])
		for (const maker of makers)
			for (const by of callers.get(maker) ?? []) makers.add(by);
	return { all, naming, joining };
}

const isCalled = (tokens: Tokens, i: number): boolean =>
	tokens.text(i + 1) === "!" && OPENERS.has(tokens.text(i + 2));

/** Whether the word at `i` may be the name of a macro that is handed over, and is no field or start of a path. */
const mayBeHanded = (tokens: Tokens, i: number): boolean =>
	tokens.text(i - 1) !== "." && ![".", "::"].includes(tokens.text(i + 1));

/** Where words stand that matter, in order. */
type Places = {
	makers: number[];
	loose: number[]; // makers that may be handed over
	naming: number[]; // macros that may give another one its name, and parts of what does
	parts: number[]; // a `macro_rules!` or `use` that is not whole, which a macro may put together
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
};

/** Reads the calls that may define or rename a macro. */
class CallReader {
	readonly made = new Map<string, Definition[]>();
	readonly aliases: Map<string, Set<string>>;
	readonly unshown = new Set<string>(); // the names that calls may give to a macro and do not show to which
	isShown = true; // whether the calls show each macro that they define

	private readonly makers: ReadonlySet<string>;
	private readonly naming: ReadonlySet<string>;
	private readonly texts: Text[] = [];
	private readonly seen = new Set<string>(); // the macros in `made`, as text
	private readonly marked: Marks = new Map(); // the calls that show nothing
	private readonly handed: Marks = new Map(); // those of macros of another crate
	private readonly unread = new Set<string>(); // the macros that such calls may run

	constructor(private readonly before: Before) {
		const { aliases, makers } = before;
		this.aliases = new Map([...aliases].map(([k, v]) => [k, new Set(v)]));
		this.makers = this.withAliases(makers.all);
		this.naming = this.withAliases(makers.naming);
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
		return [...new Set([...this.makers, ...joining])];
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
		const places: Places = { makers: [], loose: [], naming: [], parts: [] };
		for (let i = 0; i < tokens.list.length; i++) {
			const text = tokens.text(i);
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
			if (name === undefined || !this.makers.has(name)) continue;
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
			} else if (isCalled(tokens, i)) {
				this.readCall(tokens, i, places, budget);
			}
		}
	}

	private addMade(tokens: Tokens, at: number): void {
		const open = at + 1;
		const end = tokens.closers.get(open) ?? tokens.list.length;
		const text = tokens.list.slice(at, end).map((token) => token.text);
		const key = text.join(" ");
		if (this.seen.has(key)) return;
		this.seen.add(key);
		const name = plain(tokens.text(at));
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
		if (!isMaker && !holds("makers") && !holds("parts")) return;
		const behind = [...namesBehind(aliases, name)];
		const own = behind.flatMap((n) => callable.get(n) ?? []);
		const isNaming = this.naming.has(name) || holds("naming");
		if (own.length === 0 && !isMaker) {
			// One of another crate is taken to write the calls that it is given as they are.
			if (holds("loose") && !isReading(name))
				this.giveUp(tokens, at, to, isNaming ? this.handed : null);
			return;
		}
		const isOther = (n: string): boolean =>
			open!.has(n) ||
			written.get(n)?.some((d) => d.writtenBy === "macro") === true;
		const isRead = this.writeOut(own, { tokens, budget }, from, to);
		if (!isRead || (open && behind.some(isOther)))
			this.giveUp(tokens, at, to, isNaming ? this.marked : null);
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
			const text = rules && expand(rules, tokens, from, to, budget);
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
		const ends = marks?.get(tokens) ?? new Map<number, number>();
		marks?.set(tokens, ends.set(at, to));
	}

	private addUnread(name: string): void {
		for (const at of namesBehind(this.before.aliases, name))
			if (this.before.makers.naming.has(at)) this.unread.add(at);
	}

	/** Whether another crate may give a macro the name at `i`. A call of a macro that is there without it stays a call. */
	private mayBeNew(tokens: Tokens, i: number): boolean {
		const name = tokens.name(i);
		if (name === undefined || !mayBeHanded(tokens, i)) return false;
		if (!isCalled(tokens, i)) return true;
		return !STD_ONLY_MACROS.has(name) && !this.before.callable.has(name);
	}

	/** Takes the words that the calls hand over which show nothing, and those in the rules of what they may run. */
	finish(): void {
		const add = (tokens: Tokens, i: number, isGiven: boolean): void => {
			const name = tokens.name(i);
			if (name === undefined) return;
			this.addUnread(name);
			if (isGiven && !CORE_MACROS.has(name)) this.unshown.add(name);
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
		// The set grows while it is read.
		for (const macro of this.unread)
			for (const { tokens, open } of this.before.written.get(macro) ?? []) {
				const end = tokens.closers.get(open) ?? tokens.list.length;
				let givenUntil = open;
				for (let i = open; i < end; i++) {
					if (tokens.text(i) === "!")
						givenUntil = Math.max(givenUntil, tokens.closers.get(i + 1) ?? 0);
					add(tokens, i, i < givenUntil);
				}
			}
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
 * Finds the macros that those in `written`, which stand in the source, define and rename. `isOutside`: whether a path that
 * starts with this name leads to another crate.
 */
export function madeBy(
	written: Definitions,
	files: Iterable<{ file: string; source: string }>,
	aliases: Names,
	isOutside: (root: string) => boolean,
): Made {
	const read = new Map<string, Tokens>();
	for (const { file, tokens } of [...written.values()].flat())
		read.set(file, tokens);
	const all = [...files];
	for (const { file, source } of all)
		if (!read.has(file) && source.includes("macro_rules"))
			read.set(file, Tokens.of(source));
	const source = fromSource(written);
	let made: Definitions = new Map();
	let before: Before = {
		callable: source,
		written,
		makers: makersIn(written, aliases, isOutside),
		aliases,
		open: null,
	};
	const { makers } = before;
	const isMaking =
		makers.all.size + makers.joining.size > 0 ||
		[...read.values()].some(({ list }) => mayNameMacros(list));
	if (!isMaking) return { definitions: written, aliases, mayBe: () => false };
	for (let round = 0; round < MOST_STEPS; round++) {
		const reader = new CallReader(before);
		const names = reader.names();
		for (const { file, source } of all) {
			let tokens = read.get(file);
			if (!tokens && names.some((name) => source.includes(name)))
				read.set(file, (tokens = Tokens.of(source)));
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
				(isShown && makers.all.size === before.makers.all.size));
		made = reader.made;
		if (isKnown && (isShown || unshown.size === before.open?.size))
			return {
				definitions: joined(isShown ? source : written, made),
				aliases: reader.aliases,
				mayBe: (name) => unshown.has(name),
			};
		before = {
			callable: joined(source, made),
			written: together,
			makers,
			aliases: reader.aliases,
			open: isKnown ? unshown : before.open,
		};
	}
	return {
		definitions: before.written,
		aliases: before.aliases,
		mayBe: () => true,
	};
}
