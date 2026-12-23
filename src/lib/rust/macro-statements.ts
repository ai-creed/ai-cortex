// What a macro does to the names of the block in which it is a statement, read from the statements that it writes.
import {
	isIdentifier,
	KEYWORDS,
	matchingBrackets,
	type Token,
} from "./lexer.js";
import { LOGGING, plain } from "./macro-bindings.js";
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
	impls: boolean; // it may write an `impl`
	given: boolean; // it may define items under the names that its arguments write
	runsGiven: boolean; // it calls a macro that its arguments name
	splits: boolean; // it, or a macro that it calls, may take a path in its arguments apart
};

export const newOutcome = (): Outcome => ({
	effect: "none",
	names: new Set(),
	inPaths: new Set(),
	any: false,
	imports: false,
	impls: false,
	given: false,
	runsGiven: false,
	splits: false,
});

// A macro that defines more names than that is taken to define any, or each would be handed on by every macro that calls
// it, one after the other.
const MOST_NAMES = 64;

/** The names in the arguments of a macro. `inPaths`: those that stand in a path, such as `a` and `b` in `a::b`. */
export type Words = Readonly<{
	names: ReadonlySet<string>;
	inPaths: ReadonlySet<string>;
}>;

export const NO_WORDS: Words = { names: new Set(), inPaths: new Set() };

export function wordsAt(tokens: Tokens, from: number, to: number): Words {
	const names = new Set<string>();
	const inPaths = new Set<string>();
	for (let i = from; i < to; i++) {
		const name = tokens.name(i);
		if (name === undefined) continue;
		const isInPath = tokens.text(i - 1) === "::" || tokens.text(i + 1) === "::";
		(isInPath ? inPaths : names).add(name);
	}
	return { names, inPaths };
}

function addNames(into: Outcome, { names, inPaths }: Words): void {
	if (into.any) return;
	for (const name of names) into.names.add(name);
	for (const name of inPaths) into.inPaths.add(name);
}

/** The call of a macro of the repo. `words`: those in its arguments, or in those of a call around it. */
export type Call = {
	macro: string;
	words: Words;
	holdsNames: boolean; // its arguments hold metavariables that may be names
};

/** Adds what a call of the macro that does `from` does to the macro that does `into`. Tells whether that changed it. */
export function handOn(into: Outcome, from: Outcome, call: Call): boolean {
	const isChanged = addCall(into, from, call);
	into.any ||= into.names.size + into.inPaths.size > MOST_NAMES;
	return isChanged;
}

/** Adds what a call of the macro that does `from` does. Tells whether that changed `into`. */
export function addCall(into: Outcome, from: Outcome, call: Call): boolean {
	const { names, inPaths, ...flags } = into;
	const size = names.size + inPaths.size;
	into.any ||= from.any;
	into.imports ||= from.imports;
	into.impls ||= from.impls;
	into.splits ||= from.splits;
	addNames(into, from);
	if (from.given) addNames(into, call.words);
	if (from.effect === "every") into.effect = "every";
	if (call.holdsNames) {
		into.effect = stronger(into.effect, from.effect);
		into.given ||= from.given;
		into.runsGiven ||= from.runsGiven;
	}
	return (
		names.size + inPaths.size > size ||
		Object.entries(flags).some(([key, value]) => into[key as "any"] !== value)
	);
}

/** What the text of a macro does on its own, and the macros of the repo that it calls. */
export type Statements = Outcome & { calls: Call[] };

type Names = ReadonlyMap<string, ReadonlySet<string>>;

/** `own`: the macros of the repo. `aliases`: what is behind the names that `use` lines give. */
export type Known = { own: ReadonlySet<string>; aliases: Names };

/** Stands for the macros of the repo whose name is made by another macro. */
export const UNNAMED = "$";

/** The names that a macro may have been defined by: `name`, and what it is an alias of. */
export function namesBehind({ aliases }: Known, name: string): Set<string> {
	const found = new Set([name]);
	// The set grows while it is read.
	for (const at of found)
		for (const original of aliases.get(at) ?? []) found.add(original);
	return found;
}

const OPENERS = words("( [ {");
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
const BEFORE_TYPE = words(": -> & ( , < + = dyn as");
const BETWEEN = words("as in if else for where");

// Far more than what stands between a word and the name behind it in real rules.
export const MOST_STEPS = 32;

// Macros of std that bind nothing, beside those whose arguments are read as code.
const READING_MACROS = words(
	"concat stringify env option_env include_str include_bytes compile_error format_args line column file module_path cfg",
);

/**
 * Whether a macro of another crate that is called with `bracket` may take off the brackets in its arguments, as
 * `cfg_if!` does. In `(...)` it is given expressions, and what is in the braces of those stays there.
 */
export const mayOpen = (bracket: string): boolean => bracket === "{";

/** Whether a macro that is not of the repo only reads its arguments. */
export const isReading = (macro: string): boolean =>
	LISTED_MACROS.has(macro) || READING_MACROS.has(macro) || LOGGING.has(macro);

/** Tokens, and the bracket that belongs to each. */
export class Tokens {
	readonly closers: ReadonlyMap<number, number>;
	private readonly openers: ReadonlyMap<number, number>;

	constructor(readonly list: Token[]) {
		this.closers = matchingBrackets(list);
		this.openers = new Map([...this.closers].map(([from, to]) => [to, from]));
	}

	text(i: number): string {
		return this.list[i]?.text ?? "";
	}

	/** Whether a word stands at `i`, and no lifetime. */
	isWord(i: number): boolean {
		const token = this.list[i];
		return token !== undefined && isIdentifier(token);
	}

	/** The word at `i`, unless it is a keyword or the name of a metavariable. */
	name(i: number): string | undefined {
		return this.isWord(i) &&
			!KEYWORDS.has(this.text(i)) &&
			this.text(i - 1) !== "$"
			? plain(this.text(i))
			: undefined;
	}

	isVariable(i: number): boolean {
		return (
			this.text(i) === "$" && this.isWord(i + 1) && this.text(i + 1) !== "crate"
		);
	}

	/** The `(` of the repetition that ends at `i`, if one does. */
	repetitionTo(i: number): number | undefined {
		const open = this.openers.get(i);
		return open !== undefined && this.text(open - 1) === "$" ? open : undefined;
	}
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
};

/** Reads one part of a text of statements. */
class StatementReader {
	readonly found: Statements = { ...newOutcome(), calls: [] };
	private openUntil = 0; // up to here the brackets lie that a macro may take off
	private words = NO_WORDS;
	private wordsUntil = 0; // the end of the arguments that hold `words`
	private readonly held: Int32Array; // how many metavariables that may hold names stand before each token

	constructor(
		private readonly part: Part,
		private readonly known: Known,
	) {
		const { from, to, isOpen } = part;
		this.held = new Int32Array(to - from + 1);
		for (let i = from; i < to; i++)
			this.held[i - from + 1] =
				this.held[i - from] + (this.holdsName(i) ? 1 : 0);
		if (isOpen) this.openUntil = to;
	}

	private bind(effect: Effect): void {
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
		const { from: start } = this.part;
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
			if (OPENERS.has(text)) {
				const end = tokens.closers.get(i) ?? this.giveUp();
				// A repetition writes what it holds as statements.
				if (tokens.text(i - 1) !== "$" && i >= this.openUntil) i = end;
			} else if (text === "$") {
				if (tokens.text(i + 2) === "!" && OPENERS.has(tokens.text(i + 3)))
					i = this.givenMacro(i);
				else if (this.holdsName(i)) this.fragment(i);
			} else if (tokens.isWord(i)) {
				i = this.word(i);
			} else if (text === "!" && OPENERS.has(tokens.text(i + 1))) {
				// `$($part)::+!(...)`
				if (tokens.repetitionTo(i - 3) !== undefined)
					i = this.givenMacro(i - 2);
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
		if (text === "impl") this.found.impls ||= !BEFORE_TYPE.has(previous);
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
		return OPENERS.has(tokens.text(i + 2)) ? this.macro(i) : i;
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
		const end = tokens.closers.get(at + 2) ?? Infinity;
		if (end > part.to) return this.giveUp();
		let start = at;
		while (tokens.text(start - 1) === "::")
			start -= tokens.text(start - 3) === "$" ? 3 : 2;
		if (BEFORE_EXPRESSION.has(tokens.text(start - 1))) return end;
		const name = plain(tokens.text(at));
		const behind = namesBehind(known, name);
		const own = ownAmong(known, behind, start === at);
		const isKnown = known.own.has(name) || behind.size > 1;
		if (!isKnown && isReading(name)) return end;
		if (own.length > 0) this.enter(at + 3, end);
		else if (mayOpen(tokens.text(at + 2)))
			this.openUntil = Math.max(this.openUntil, end);
		const holdsNames = this.holdNames(at + 3, end);
		for (const macro of own)
			found.calls.push({ macro, words: this.words, holdsNames });
		const isOutside =
			!isKnown ||
			[...behind].some((n) => !known.own.has(n) && !known.aliases.has(n));
		if (isOutside && holdsNames) this.bind("any");
		return at + 2;
	}

	/** Reads the call of a macro that the metavariable at `at` names, and gives the place from which to read on. */
	private givenMacro(at: number): number {
		const { part, found } = this;
		const end = part.tokens.closers.get(at + 3) ?? Infinity;
		if (end > part.to) return this.giveUp();
		if (BEFORE_EXPRESSION.has(part.tokens.text(at - 1))) return end;
		this.enter(at + 4, end);
		found.runsGiven = true;
		addNames(found, this.words);
		if (this.holdNames(at + 4, end)) {
			this.bind("any");
			this.defineGiven(at);
		}
		return at + 3;
	}

	/** Reads on in the arguments of a macro of the repo, which may write them as they are. */
	private enter(from: number, to: number): void {
		this.openUntil = Math.max(this.openUntil, to);
		// A call in the arguments of another one shares its words, or nested calls would take each word once for each.
		if (from < this.wordsUntil) return;
		this.wordsUntil = to;
		this.words = wordsAt(this.part.tokens, from, to);
	}

	/** Reads a metavariable that is no part of a `let` or an item of the macro itself. */
	private fragment(i: number): void {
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

/** Those of the repo among the names of a macro. `isAlone`: it is called without a path. */
export function ownAmong(
	{ own }: Known,
	names: ReadonlySet<string>,
	isAlone: boolean,
): string[] {
	const found = [...names].filter((name) => own.has(name));
	return found.length === 0 && isAlone && own.has(UNNAMED) ? [UNNAMED] : found;
}

export const readStatements = (part: Part, known: Known): Statements =>
	new StatementReader(part, known).read();
