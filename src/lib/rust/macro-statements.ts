// What a macro does to the names of the block in which it is a statement, read from the statements that it writes.
import { KEYWORDS, plain } from "./lexer.js";
import type { Tokens } from "./macro-tokens.js";
import { STD_CRATES } from "./prelude.js";
import { LISTED_MACROS } from "./source.js";
import { words } from "./std-table.js";

/**
 * Which names a macro may bind as variables when it is a statement: none, those that its arguments bind where they
 * stand, any that they write, or any at all.
 */
export type Effect = "none" | "written" | "any" | "every";

const EFFECTS: readonly Effect[] = ["none", "written", "any", "every"];

export const stronger = (a: Effect, b: Effect): Effect =>
	EFFECTS.indexOf(a) > EFFECTS.indexOf(b) ? a : b;

/** What a macro, or the text that one is given, may do to the names around it. */
export type Outcome = {
	effect: Effect;
	names: Set<string>; // of the items that it writes itself
	inPaths: Set<string>; // names of items too if `splits`
	any: boolean; // it may define an item of any name, such as through a glob
	imports: boolean; // it may write a `use` line
	given: boolean; // it may define items under the names that its arguments write
	runsGiven: boolean; // it calls a macro that its arguments name
	splits: boolean; // it, or a macro that it calls, may take a path in its arguments apart
	unread: boolean; // it may call a macro whose rules are not read
	mentioned: Set<string>; // the names that such a macro is given
	alone: Set<string>; // those of them that stand alone
	macros: Set<string>; // the macros of the repo that it is given, and so may run
	mentions: Set<string>; // it may be given those of the arguments too: the `startOf` its path
	unseen: boolean; // it may bring what no name shows that it is given: the items of a file, or those behind a glob
};

export const newOutcome = (): Outcome => ({
	effect: "none",
	names: new Set(),
	inPaths: new Set(),
	any: false,
	imports: false,
	given: false,
	runsGiven: false,
	splits: false,
	unread: false,
	mentioned: new Set(),
	alone: new Set(),
	macros: new Set(),
	mentions: new Set(),
	unseen: false,
});

/**
 * The names in the arguments of a macro. `inPaths`: those that stand in a path, such as `a` and `b` in `a::b`. `alone`:
 * those of both that `isAlone` holds for. `macros`: the macros of the repo that are handed over. `leads`: see `mayLead`.
 */
export type Words = Readonly<{
	names: ReadonlySet<string>;
	inPaths: ReadonlySet<string>;
	alone: ReadonlySet<string>;
	macros: ReadonlySet<string>;
	leads: boolean;
}>;

export const NO_WORDS: Words = {
	names: new Set(),
	inPaths: new Set(),
	alone: new Set(),
	macros: new Set(),
	leads: false,
};

const BEFORE_ARGUMENT = words("( [ { } , ; =>");
const BEHIND_ARGUMENT = words(") ] } , ; => {");
const REFERENCE = words("& mut");

/** Where the attributes and the visibility in front of `i` start. */
export function modifiersTo(tokens: Tokens, i: number): number {
	let start = i;
	for (;;) {
		const last = tokens.text(start - 1);
		if (last === "pub") {
			start--;
			continue;
		}
		const open = tokens.openerOf(start - 1);
		const mark = last === ")" ? "pub" : last === "]" ? "#" : undefined;
		if (open === undefined || !mark || tokens.text(open - 1) !== mark)
			return start;
		start = open - 1;
	}
}

/**
 * Whether the path that ends with the name at `i` stands alone between two separators: `a::K` in `(a::K, u8)` and
 * `(pub K<u8>)`, but not `K` in `(x: K)`. `inHeader`: also behind the `for` of an `impl`, as in `(T for K)` and
 * `(T for &'a mut K)`.
 */
export function isAlone(tokens: Tokens, i: number, inHeader = false): boolean {
	const behind = tokens.text(tokens.behindArguments(i + 1));
	const isEnd = BEHIND_ARGUMENT.has(behind);
	if (!isEnd && !(inHeader && behind === "where")) return false;
	const { start } = pathTo(tokens, i);
	if (inHeader) {
		let at = start - 1;
		while (REFERENCE.has(tokens.text(at)) || tokens.isLifetime(at)) at--;
		if (tokens.text(at) === "for") return true;
	}
	return (
		isEnd && BEFORE_ARGUMENT.has(tokens.text(modifiersTo(tokens, start) - 1))
	);
}

const TEXT = /^"(?:r#*)?"/u;

/** Whether what stands at `i` may be the name of a file, or lead to a module without its name: `crate` or `super::*`. */
function mayLead(tokens: Tokens, i: number): boolean {
	const text = tokens.text(i);
	if (text === "*") {
		const before = tokens.text(i - 1);
		if (before === "::") return tokens.name(i - 2) === undefined;
		if (!["}", ","].includes(tokens.text(i + 1))) return false;
		const isOfName =
			tokens.text(i - 2) === "::" && tokens.name(i - 3) !== undefined;
		return before === "," || (before === "{" && !isOfName);
	}
	if (text === "crate" || text === "super")
		return (
			BEHIND_ARGUMENT.has(tokens.text(i + 1)) && tokens.text(i - 2) !== "pub"
		);
	return TEXT.test(text);
}

/** Whether the word at `i` may be the name of a macro that is handed over, and is no field or start of a path. */
export const mayBeHanded = (tokens: Tokens, i: number): boolean =>
	tokens.text(i - 1) !== "." && ![".", "::"].includes(tokens.text(i + 1));

/** `read`: where the arguments of the calls start that are read as calls, so that their names are not handed over. */
export function wordsAt(
	tokens: Tokens,
	from: number,
	to: number,
	{ own, aliases, isMade }: Known,
	read?: ReadonlySet<number>,
): Words {
	const names = new Set<string>();
	const inPaths = new Set<string>();
	const alone = new Set<string>();
	const macros = new Set<string>();
	let leads = false;
	for (let i = from; i < to; i++) {
		leads ||= mayLead(tokens, i);
		const name = tokens.name(i);
		if (name === undefined) continue;
		const isInPath = tokens.text(i - 1) === "::" || tokens.text(i + 1) === "::";
		(isInPath ? inPaths : names).add(name);
		if (isAlone(tokens, i)) alone.add(name);
		if (!mayBeHanded(tokens, i)) continue;
		if (read?.has(tokens.givenBehind(i + 1)?.from ?? -1)) continue;
		if (own.has(name) || aliases.has(name))
			for (const behind of namesBehind(aliases, name))
				if (own.has(behind)) macros.add(behind);
		if (own.has(UNNAMED) && isMade(name)) macros.add(UNNAMED);
	}
	return { names, inPaths, alone, macros, leads };
}

const addAll = (to: Set<string>, from: Iterable<string>): void => {
	for (const name of from) to.add(name);
};

function addNames(
	into: Outcome,
	{ names, inPaths }: Pick<Words, "names" | "inPaths">,
): void {
	if (into.any) return;
	addAll(into.names, names);
	addAll(into.inPaths, inPaths);
}

/** The first name of the path of a macro; "" where it has none before its own. */
export const startOf = (path: readonly string[]): string =>
	path.length > 1 ? path[0] : "";

/**
 * `words` without the one that the path of the macro starts with, as in `log::info!("{}", log)`: rustc takes no macro that
 * gives this name to a module, a type or a crate where it is called. It may do so for the code that it is given, so the
 * name counts where a path in there starts with it. `starts`: of all the macros that may be given the words.
 */
function withoutStart(words: Words, starts: ReadonlySet<string>): Words {
	const [start] = starts;
	if (starts.size !== 1 || !words.names.has(start) || words.inPaths.has(start))
		return words;
	const without = (names: ReadonlySet<string>): Set<string> =>
		new Set([...names].filter((name) => name !== start));
	return {
		...words,
		names: without(words.names),
		alone: without(words.alone),
	};
}

/** Counts the words that a macro of another crate is given. `starts`: see `withoutStart`. */
export function addUnread(
	into: Outcome,
	words: Words,
	starts: ReadonlySet<string> = new Set(),
): void {
	const { names, inPaths, alone, macros, leads } = withoutStart(words, starts);
	into.unread = true;
	into.unseen ||= leads;
	addAll(into.mentioned, names);
	addAll(into.mentioned, inPaths);
	addAll(into.alone, alone);
	addAll(into.macros, macros);
}

/** The call of a macro of the repo. `words`: those in its arguments, or in those of a call around it. */
export type Call = {
	macro: string;
	words: Words;
	holdsNames: boolean; // its arguments hold metavariables that may be names
	isForeign?: boolean; // it stands in an `extern` block, where nothing binds a variable
	from: number; // where its arguments start and end
	to: number;
};

export const sizeOf = (outcome: Outcome): number => {
	const { names, inPaths, mentioned, alone, macros, mentions } = outcome;
	return [names, inPaths, mentioned, alone, macros, mentions].reduce(
		(sum, { size }) => sum + size,
		0,
	);
};

/** Adds what a call of the macro that does `from` does. Tells whether that changed `into`. */
export function addCall(
	into: Outcome,
	from: Outcome,
	call: Pick<Call, "words" | "holdsNames" | "isForeign">,
): boolean {
	const flags = { ...into };
	const size = sizeOf(into);
	into.any ||= from.any;
	into.imports ||= from.imports;
	into.splits ||= from.splits;
	into.unread ||= from.unread;
	into.unseen ||= from.unseen;
	addNames(into, from);
	addAll(into.mentioned, from.mentioned);
	addAll(into.alone, from.alone);
	addAll(into.macros, from.macros);
	if (from.given) addNames(into, call.words);
	if (from.mentions.size > 0) addUnread(into, call.words, from.mentions);
	if (!call.isForeign && (call.holdsNames || from.effect === "every"))
		into.effect = stronger(into.effect, from.effect);
	if (call.holdsNames) {
		into.given ||= from.given;
		into.runsGiven ||= from.runsGiven;
		addAll(into.mentions, from.mentions);
	}
	return (
		sizeOf(into) > size ||
		Object.entries(flags).some(([key, value]) => into[key as "any"] !== value)
	);
}

/** What the text of a macro does on its own, and the macros of the repo that it calls. */
export type Statements = Outcome & { calls: Call[] };

export type Names = ReadonlyMap<string, ReadonlySet<string>>;

/** The first names of paths: of what the repo has, and of the crates from outside. */
export type Roots = Record<"inside" | "outside", ReadonlySet<string>>;

/** `own`: the macros of the repo. `aliases`: what is behind the names that `use` lines give. */
export type Known = {
	own: ReadonlySet<string>;
	aliases: Names;
	isMade: (name: string) => boolean; // whether another macro may give this name to one that does not show
	roots: Roots;
	taken: ReadonlySet<string>; // the names that `use` lines of the repo take from another crate
	mayBeTaken: (name: string) => boolean; // whether one may bring this name to where the code stands
	isLogging: (path: readonly string[]) => boolean; // whether it is one of `log` or `tracing`
};

/** Stands for the macros in the rules of others that get their name there. */
export const UNNAMED = "$";

/** The names that a macro may have been defined by: `name`, and what it is an alias of. */
export function namesBehind(aliases: Names, name: string): Set<string> {
	const found = new Set([name]);
	// The set grows while it is read.
	for (const at of found)
		for (const original of aliases.get(at) ?? []) found.add(original);
	return found;
}

export const OPENERS = words("( [ {");
export const REPEATS = words("* + ?");

// What these stand for is no name that something else can bind, and no `let`.
const WITHOUT_NAMES = words(
	"expr expr_2021 ty literal block path lifetime vis meta",
);
const PATTERNS = words("pat pat_param");
const ITEMS = words("fn const static struct enum union type mod trait");
const MODIFIERS = words("mut ref");
const LOOP_OR_BRANCH = words("if while & |");
const BEFORE_EXPRESSION = words("= return break if match while in & | !");
// Behind one of these no statement starts.
const NO_START = words(
	"= . :: : -> & | ! < > - / % ^ += -= return break in match if while for as impl dyn mut ref fn struct enum union type mod trait",
);
const BETWEEN = words("as in if else for where");

// Far more than what stands between a word and the name behind it in real rules.
export const MOST_STEPS = 32;

// Macros of std that bind and define nothing, beside those whose arguments are read as code.
const READING_MACROS = words(
	"concat stringify env option_env include_str include_bytes compile_error format_args line column file module_path cfg asm global_asm naked_asm",
);

const OWN_ROOTS = words("$ crate self super");

/** The first name of a path, which may start with `::`. */
export const rootOf = ([first, second]: readonly string[]): string =>
	first === "" ? second : first;

/** Whether a path of more than one name may lead out of the repo. */
export function mayLeave(
	{ inside, outside }: Roots,
	path: readonly string[],
): boolean {
	const root = rootOf(path);
	return !OWN_ROOTS.has(root) && (!inside.has(root) || outside.has(root));
}

/** The path of the macro whose name stands at `at`, with `$` in front of a metavariable, and where it starts. */
export function pathTo(
	tokens: Tokens,
	at: number,
): { path: string[]; start: number } {
	const path = [plain(tokens.text(at))];
	let start = at;
	while (tokens.text(start - 1) === "::") {
		start--;
		if (!tokens.isWord(start - 1)) {
			path.unshift("");
			break;
		}
		start--;
		const isGiven = tokens.isVariable(start - 1);
		path.unshift(`${isGiven ? "$" : ""}${plain(tokens.text(start))}`);
		if (tokens.text(start - 1) === "$") start--;
	}
	return { path, start };
}

/** What a macro may be. More than one of these can be there. */
export type Meanings = {
	own: readonly string[]; // macros of the repo
	isUnread: boolean; // one that is not read
	isThreadLocal: boolean; // the one of std, which defines the `static` items in its arguments and nothing else
};

/** Whether the macro at `path` may be `include!`. Its file may be named by another macro, such as `env!`. */
export const mayInclude = (
	{ aliases }: Pick<Known, "aliases">,
	path: readonly string[],
): boolean => namesBehind(aliases, path.at(-1)!).has("include");

/** What the macro at `path` may be. One that only reads its arguments, such as `assert!`, is none of these. */
export function meaningsOf(known: Known, path: readonly string[]): Meanings {
	if (known.isLogging(path))
		return { own: [], isUnread: false, isThreadLocal: false };
	const name = path.at(-1)!;
	const isAlone = path.length === 1;
	const root = rootOf(path);
	const isForeign = isAlone
		? known.mayBeTaken(name)
		: mayLeave(known.roots, path) || known.taken.has(name);
	const isElsewhere =
		!isAlone &&
		!OWN_ROOTS.has(root) &&
		!root.startsWith("$") &&
		!known.roots.inside.has(root) &&
		!known.aliases.has(root);
	const behind = isElsewhere
		? new Set([name])
		: namesBehind(known.aliases, name);
	const own = isElsewhere ? [] : [...behind].filter((n) => known.own.has(n));
	const isMade = !isElsewhere && [...behind].some(known.isMade);
	if (own.length === 0 && behind.size === 1 && !isMade) {
		const isOfStd = !isForeign || (!isAlone && STD_CRATES.has(root));
		const isReading =
			LISTED_MACROS.has(name) || (isOfStd && READING_MACROS.has(name));
		if (isReading) return { own, isUnread: false, isThreadLocal: false };
		if (isOfStd && name === "thread_local")
			return { own, isUnread: false, isThreadLocal: true };
	}
	const isUnread =
		isForeign ||
		isMade ||
		own.length === 0 ||
		[...behind].some((n) => !known.own.has(n) && !known.aliases.has(n));
	if (known.own.has(UNNAMED) && (isMade || (own.length === 0 && isAlone)))
		own.push(UNNAMED);
	return { own, isUnread, isThreadLocal: false };
}

/** What a metavariable stands for. `isRun`: it is matched as `$($t:tt)*`, so what it holds stays in its order. */
export type Matched = { kind: string; isRun: boolean };

/** The part of `tokens` that is read. */
type Part = {
	tokens: Tokens;
	from: number;
	to: number;
	matched: ReadonlyMap<string, Matched>;
	// It stands inside of the rules of another macro, which may have replaced some of its metavariables.
	isNested: boolean;
	isOpen: boolean; // a macro may take off the brackets in it
	isExpanded: boolean; // it is what a macro has written, and what the calls in it write is read on its own
};

/** Where the arguments of these calls start. */
export const startsOf = (
	calls: readonly { from: number }[],
): ReadonlySet<number> => new Set(calls.map(({ from }) => from));

/** Reads one part of a text of statements. */
class StatementReader {
	readonly found: Statements = { ...newOutcome(), calls: [] };
	private openUntil = 0; // up to here the brackets lie that a macro may take off
	private foreignUntil = 0; // the end of the last `extern` block
	private isForeign = false; // what is read stands in it
	private words = NO_WORDS;
	private wordsUntil = 0; // the end of the arguments that hold `words`
	private mentionedUntil = 0; // the end of those that a macro of another crate was given
	private readonly mentioned: { from: number; to: number; start: string }[] =
		[]; // where all of those stand, and the `startOf` its path
	private held: Int32Array | undefined; // how many metavariables that may hold names stand before each token

	constructor(
		private readonly part: Part,
		private readonly known: Known,
	) {
		if (part.isOpen) this.openUntil = part.to;
	}

	private bind(effect: Effect): void {
		if (!this.isForeign)
			this.found.effect = stronger(this.found.effect, effect);
	}

	private matchedAt(i: number): Matched | undefined {
		return this.part.matched.get(plain(this.part.tokens.text(i + 1)));
	}

	/** Whether a metavariable stands at `i` that may be a name or hold one. */
	private holdsName(i: number): boolean {
		return (
			this.part.tokens.isVariable(i) &&
			!WITHOUT_NAMES.has(this.matchedAt(i)?.kind ?? "")
		);
	}

	private holdNames(from: number, to: number): boolean {
		const { from: start, matched, isExpanded } = this.part;
		if (matched.size === 0 && isExpanded) return false;
		if (!this.held) {
			this.held = new Int32Array(this.part.to - start + 1);
			for (let i = start; i < this.part.to; i++)
				this.held[i - start + 1] =
					this.held[i - start] + (this.holdsName(i) ? 1 : 0);
		}
		return this.held[to - start] > this.held[from - start];
	}

	/** Whether another macro has replaced the metavariable at `i`. */
	private isReplaced(i: number): boolean {
		return this.part.isNested && !this.matchedAt(i);
	}

	/** Takes the name of an item from the metavariable at `i`. */
	private defineGiven(i: number): void {
		this.found.given = true;
		this.found.any ||= this.isReplaced(i);
	}

	/** Gives up on brackets that do not close. */
	private giveUp(): number {
		this.bind("any");
		this.found.any = true;
		return this.part.to;
	}

	/** What is inside brackets does nothing to the code behind the macro. */
	read(): Statements {
		const { tokens, from, to } = this.part;
		for (let i = from; i < to; i++) {
			const text = tokens.text(i);
			this.isForeign = i < this.foreignUntil;
			if (OPENERS.has(text)) {
				const end = tokens.closers.get(i) ?? this.giveUp();
				// A repetition writes what it holds as statements.
				const isRead = i < this.openUntil || tokens.text(i - 1) === "$";
				const isExtern = tokens.opensExtern(i);
				if (isExtern) this.foreignUntil = Math.max(this.foreignUntil, end);
				if (!isRead && !isExtern) i = end;
			} else if (text === "$") {
				if (tokens.givenBehind(i + 2)) i = this.givenMacro(i);
				else if (this.holdsName(i)) this.fragment(i);
			} else if (tokens.isWord(i)) {
				i = this.word(i);
			} else if (text === "!" && tokens.givenBehind(i)) {
				// `$($part)::+!(...)`
				if (tokens.repetitionTo(i - 3) !== undefined)
					i = this.givenMacro(i - 2);
			}
		}
		if (this.mentioned.length > 0) {
			const calls = startsOf(this.found.calls);
			for (const { from, to, start } of this.mentioned) {
				const words = wordsAt(tokens, from, to, this.known, calls);
				addUnread(this.found, words, new Set([start]));
			}
		}
		return this.found;
	}

	/** Reads what starts with the word at `i`, and gives the place of its last token. */
	private word(i: number): number {
		const { tokens } = this.part;
		const text = tokens.text(i);
		const previous = tokens.text(i - 1);
		if (text === "let")
			return LOOP_OR_BRANCH.has(previous) ? i : this.pattern(i);
		if (text === "use") return this.useLine(i);
		if (text === "crate" && previous === "extern") {
			const isRenamed = tokens.text(i + 2) === "as";
			this.item(isRenamed ? i + 2 : i);
			return isRenamed ? i + 2 : i;
		}
		if (ITEMS.has(text)) this.item(i);
		if (tokens.text(i + 1) !== "!" || KEYWORDS.has(text)) return i;
		if (text === "macro_rules") {
			const open = tokens.isVariable(i + 2) ? i + 4 : i + 3;
			return tokens.closers.get(open) ?? i;
		}
		return tokens.givenBehind(i + 1) ? this.macro(i) : i;
	}

	/** Reads the pattern of a `let`. */
	private pattern(at: number): number {
		const { tokens, to } = this.part;
		let end = at + 1;
		while (end < to && !/^(?:[=;:)\]}]|else)$/u.test(tokens.text(end)))
			end = (tokens.closers.get(end) ?? end) + 1;
		end = Math.min(end, to);
		if (this.holdNames(at, end)) this.bind("any");
		if (this.part.isNested)
			for (let i = at; i < end; i++)
				if (tokens.isVariable(i) && this.isReplaced(i)) this.bind("every");
		return end - 1;
	}

	/** Takes the names that a `use` line brings. */
	private useLine(at: number, to = this.part.to): number {
		const { found, part } = this;
		const { tokens } = part;
		// `impl Trait + use<'a>` is no import.
		if (tokens.text(at + 1) === "<") return at;
		const root = tokens.text(tokens.text(at + 1) === "::" ? at + 2 : at + 1);
		// The traits of std are in camel case, so `use std::mem::size_of` brings none.
		let mayBeTrait = !STD_CRATES.has(root);
		// What stands in front of the braces that are open.
		const heads: string[] = [];
		let last = "";
		let i = at + 1;
		for (; i < to; i++) {
			const text = tokens.text(i);
			if (text === ";" || text === ")" || text === "]") break;
			if (text === "{") heads.push(last);
			else if (text === "}" && heads.pop() === undefined) break;
			else if (text === "*") found.any = mayBeTrait = true;
			else if (tokens.isVariable(i)) {
				mayBeTrait = true;
				// It brings the last name of the path that it stands for.
				found.splits ||= this.matchedAt(i)?.kind !== "ident";
				this.defineGiven(i++);
			} else if (tokens.isWord(i) && text !== "as") {
				last = text === "self" ? (heads.at(-1) ?? "") : plain(text);
				if (!["::", "as"].includes(tokens.text(i + 1))) found.names.add(last);
				mayBeTrait ||= /^\p{Lu}/u.test(last);
			}
		}
		found.imports ||= mayBeTrait;
		return i - 1;
	}

	/** Takes the name of the item whose keyword stands at `at`. */
	private item(at: number): void {
		const { tokens } = this.part;
		// `*const T` is a type, and `<const N: usize>` a parameter.
		if (["*", "<"].includes(tokens.text(at - 1))) return;
		let next = at + 1;
		while (MODIFIERS.has(tokens.text(next))) next++;
		while (tokens.text(next) === "$" && tokens.text(next + 1) === "(")
			next += 2;
		const name = tokens.name(next);
		if (tokens.isVariable(next)) this.defineGiven(next);
		else if (name !== undefined) this.found.names.add(name);
		// `paste!` puts a name together.
		else if (tokens.text(next) === "[" && tokens.text(next + 1) === "<")
			this.found.any = true;
	}

	/** Reads the call of the macro whose name is at `at`, and gives the place from which to read on. */
	private macro(at: number): number {
		const { part, known, found } = this;
		const { tokens } = part;
		const { from, to: end, last } = tokens.givenBehind(at + 1)!;
		if (end > part.to) return this.giveUp();
		const { path, start } = pathTo(tokens, at);
		if (BEFORE_EXPRESSION.has(tokens.text(start - 1))) return last;
		const { own, isUnread, isThreadLocal } = meaningsOf(known, path);
		if (isThreadLocal) {
			this.openUntil = Math.max(this.openUntil, end);
			return from - 1;
		}
		if (own.length === 0 && !isUnread) return last;
		const holdsNames = this.holdNames(from, end);
		if (part.isExpanded) this.words = NO_WORDS;
		else if (own.length > 0) this.enter(from, end);
		for (const macro of own)
			found.calls.push({
				macro,
				words: this.words,
				holdsNames,
				isForeign: this.isForeign,
				from,
				to: end,
			});
		if (!isUnread) return part.isExpanded ? last : from - 1;
		found.unseen ||= mayInclude(known, path);
		// Those of a call in the arguments of another one are known.
		if (end > this.mentionedUntil) {
			let hasVariable = false;
			for (let i = from; i < end; i++) hasVariable ||= tokens.isVariable(i);
			found.unseen ||= hasVariable;
			// A path that a metavariable stands for does not show.
			const start = hasVariable ? "" : startOf(path);
			this.mentioned.push({ from, to: end, start });
		}
		this.mentionedUntil = Math.max(this.mentionedUntil, end);
		// `cfg_if!` takes the braces off that it is given. In `(...)` a macro is given expressions, and what is in the braces
		// of those stays there.
		if (tokens.text(at + 2) === "{")
			this.openUntil = Math.max(this.openUntil, end);
		if (holdsNames) {
			this.bind("any");
			found.mentions.add(startOf(path));
		}
		return from - 1;
	}

	/** Reads the call of a macro that the metavariable at `at` names, and gives the place from which to read on. */
	private givenMacro(at: number): number {
		const { part, found } = this;
		const { from, to: end, last } = part.tokens.givenBehind(at + 2)!;
		if (end > part.to) return this.giveUp();
		if (BEFORE_EXPRESSION.has(part.tokens.text(at - 1))) return last;
		this.enter(from, end);
		found.runsGiven = true;
		addNames(found, this.words);
		if (this.holdNames(from, end)) {
			this.bind("any");
			this.defineGiven(at);
		}
		return from - 1;
	}

	/** Reads on in the arguments of a macro of the repo, which may write them as they are. */
	private enter(from: number, to: number): void {
		this.openUntil = Math.max(this.openUntil, to);
		// A call in the arguments of another one shares its words, or nested calls would take each word once for each.
		if (from < this.wordsUntil) return;
		this.wordsUntil = to;
		this.words = wordsAt(this.part.tokens, from, to, this.known);
	}

	/** Reads a metavariable that is no part of a `let` or an item of the macro itself. */
	private fragment(i: number): void {
		// What another macro has put there may be any item.
		if (this.isReplaced(i)) {
			this.bind("any");
			this.defineGiven(i);
			this.found.imports = true;
			return;
		}
		const { kind, isRun } = this.matchedAt(i) ?? { kind: "tt", isRun: false };
		if ((kind === "ident" || kind === "tt") && this.mayBeKeyword(i, isRun)) {
			this.bind("any");
			this.defineGiven(i);
		} else if (!PATTERNS.has(kind) && (kind !== "ident" || isRun)) {
			this.bind("written");
		}
	}

	/** Whether the metavariable at `i` may be `let`, `fn` or the like: what stands behind it can follow no value. */
	private mayBeKeyword(i: number, isRun: boolean): boolean {
		const { tokens, to } = this.part;
		if (NO_START.has(tokens.text(i - 1))) return false;
		const places = new Set<number>();
		let at = i + 2;
		for (let steps = 0; ; steps++) {
			const open = tokens.repetitionTo(at);
			if (open === undefined) break;
			if (steps > MOST_STEPS) return true;
			const operator = tokens.text(at + 1);
			const isInOrder = isRun && steps === 0;
			if (REPEATS.has(operator) && operator !== "?" && !isInOrder)
				places.add(open + 1);
			at += REPEATS.has(operator) ? 2 : 3;
		}
		places.add(at);
		// The set grows while it is read.
		for (const place of places) {
			if (places.size > MOST_STEPS) return true;
			if (tokens.text(place) === "$" && tokens.text(place + 1) === "(") {
				places.add(place + 2);
				const close = tokens.closers.get(place + 1) ?? to;
				// The repetition may write nothing.
				places.add(close + (REPEATS.has(tokens.text(close + 1)) ? 2 : 3));
			} else if (place < to && this.canFollowKeyword(place)) return true;
		}
		return false;
	}

	/** Whether what stands at `at` can follow a keyword but no value. Takes the names that it writes. */
	private canFollowKeyword(at: number): boolean {
		const { tokens, to } = this.part;
		const isBound = (i: number): boolean => ["=", ":"].includes(tokens.text(i));
		if (tokens.isVariable(at)) {
			if (this.matchedAt(at)?.kind !== "path") return this.holdsName(at);
			// `use` in front of a path brings its last name.
			this.found.splits = true;
			return [";", "as"].includes(tokens.text(at + 2));
		}
		if (tokens.isWord(at)) {
			// `let _` names nothing.
			if (BETWEEN.has(tokens.text(at)) || tokens.text(at) === "_") return false;
			if (!["::", "as", ";"].includes(tokens.text(at + 1))) {
				this.item(at - 1);
				return true;
			}
			// The keyword may be `use`, whose line holds many names.
			const most = at + MOST_STEPS;
			if (this.useLine(at - 1, Math.min(to, most)) === most - 1)
				this.found.any = true;
			return true;
		}
		const close = tokens.closers.get(at);
		if (close !== undefined)
			return tokens.text(at) !== "{" && isBound(close + 1);
		if (tokens.text(at) !== "&") return false;
		const next = tokens.text(at + 1) === "mut" ? at + 2 : at + 1;
		return tokens.isVariable(next) && isBound(next + 2);
	}
}

export const readStatements = (part: Part, known: Known): Statements =>
	new StatementReader(part, known).read();
