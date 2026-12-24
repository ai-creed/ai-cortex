import { plain } from "./macro-bindings.js";
import {
	type Budget,
	budgetFor,
	partsOf,
	ruleTaken,
	spend,
	textsOf,
} from "./macro-expansion.js";
import {
	MOST_STEPS,
	type Names,
	namesBehind,
	OPENERS,
	UNNAMED,
} from "./macro-statements.js";
import { Tokens } from "./macro-tokens.js";

type Definition = {
	name: string;
	file: string;
	tokens: Tokens;
	open: number;
	isNested: boolean;
};
type Definitions = ReadonlyMap<string, readonly Definition[]>;

/** A rule, and those of its metavariables that may hold the name of a macro which it defines. */
type Naming = { matcher: Tokens; names: ReadonlySet<string> };

/** The macros that may define another one under a name that they are given: `macro_rules! $name`. */
function makersIn(definitions: Definitions, aliases: Names): Set<string> {
	const makers = new Set<string>();
	if (!definitions.has(UNNAMED)) return makers;
	const naming = new Map<string, Set<string>>();
	const byFile = new Map<Tokens, Map<number, string>>();
	for (const { name, tokens, open } of [...definitions.values()].flat())
		byFile.set(tokens, (byFile.get(tokens) ?? new Map()).set(open, name));
	for (const [tokens, names] of byFile) {
		const around: { name: string; end: number }[] = []; // the macros around `i`
		for (let i = 0; i < tokens.list.length; i++) {
			while (around.length > 0 && around.at(-1)!.end <= i) around.pop();
			const by = around.at(-1)?.name;
			const word = by === undefined ? undefined : tokens.name(i);
			if (word !== undefined)
				for (const named of namesBehind(aliases, word))
					if (definitions.has(named))
						naming.set(named, (naming.get(named) ?? new Set()).add(by!));
			const name = names.get(i);
			if (name === undefined) continue;
			if (name === UNNAMED && by !== undefined) makers.add(by);
			around.push({ name, end: tokens.closers.get(i) ?? tokens.list.length });
		}
	}
	// The set grows while it is read.
	for (const maker of makers)
		for (const by of naming.get(maker) ?? []) makers.add(by);
	return makers;
}

/** The rules of a macro as `Naming`s; null where they do not tell which metavariables these are. */
function namingsOf(
	{ tokens, open, isNested }: Definition,
	isMaker: (name: string) => boolean,
): Naming[] | null {
	const rules = isNested ? null : textsOf(tokens, open);
	if (!rules) return null;
	const found: Naming[] = [];
	for (const { matcher, body } of rules) {
		const names = new Set<string>();
		const all = new Set<string>();
		let isHandedOn = false;
		let givenTo = 0; // up to here a maker is given what stands there
		for (let i = body[0]; i < body[1]; i++) {
			const isNamed =
				tokens.text(i - 1) === "!" && tokens.text(i - 2) === "macro_rules";
			if (tokens.isVariable(i)) {
				const name = plain(tokens.text(i + 1));
				all.add(name);
				// `use made::$name as $other;` names it once more.
				if (isNamed || i < givenTo || tokens.text(i - 1) === "as")
					names.add(name);
				continue;
			}
			if (isNamed && tokens.text(i) === "$") return null;
			const name = tokens.name(i);
			if (name === undefined || !isMaker(name)) continue;
			const end = tokens.closers.get(i + 2);
			if (tokens.text(i + 1) === "!" && end !== undefined)
				givenTo = Math.max(givenTo, end);
			else if (tokens.text(i - 1) !== "!") isHandedOn = true;
		}
		found.push({ matcher, names: isHandedOn ? all : names });
	}
	return found;
}

/** Adds the words from `from` to `to`, but none in front of a `!`: there a macro is called. */
function addWords(
	found: Set<string>,
	tokens: Tokens,
	from: number,
	to: number,
): void {
	for (let i = from; i < to; i++) {
		const name = tokens.name(i);
		if (name !== undefined && (i + 1 === to || tokens.text(i + 1) !== "!"))
			found.add(name);
	}
}

/**
 * Adds the names that a call of one of `makers` gives to the macros which it defines. Tells whether its tokens show them.
 */
function addGiven(
	found: Set<string>,
	makers: readonly (readonly Naming[] | null)[],
	args: Tokens,
	from: number,
	to: number,
	budget: Budget,
): boolean {
	if (!spend(budget, to - from)) return false;
	// What a metavariable stands for may lead to another rule.
	for (let i = from; i < to; i++)
		if (args.text(i) === "$" && args.text(i + 1) !== "crate") return false;
	let isTaken = false;
	for (const rules of makers) {
		const taken = rules && ruleTaken(rules, args, from, to, budget);
		if (!taken) return false;
		if (taken === "no") continue;
		isTaken = true;
		for (const name of taken.rule.names)
			for (const part of partsOf(taken.bound.get(name)))
				addWords(found, args, part.from, part.to);
	}
	return isTaken;
}

/** The ends of the brackets of `tokens` in which each word may be the name of a macro, by their starts. */
type Marked = Map<Tokens, Map<number, number>>;

function mark(marked: Marked, tokens: Tokens, open: number): void {
	const ends = marked.get(tokens) ?? new Map<number, number>();
	marked.set(tokens, ends);
	ends.set(open, tokens.closers.get(open) ?? tokens.list.length);
}

/**
 * Marks the arguments of the makers that `isRead` does not take, and of each macro that is given one, and adds the latter
 * to `given`.
 */
function markCalls(
	tokens: Tokens,
	isMaker: (name: string) => boolean,
	isRead: (maker: string, open: number) => boolean,
	marked: Marked,
	given: Set<string>,
): void {
	const around: { open: number; end: number }[] = []; // the calls around `i`
	for (let i = 0; i < tokens.list.length; i++) {
		while (around.length > 0 && around.at(-1)!.end <= i) around.pop();
		const isCalled =
			tokens.text(i + 1) === "!" && OPENERS.has(tokens.text(i + 2));
		const name = tokens.name(i);
		if (name !== undefined && isMaker(name) && tokens.text(i - 1) !== "!") {
			const call = around.at(-1);
			if (isCalled) {
				if (!isRead(name, i + 2)) mark(marked, tokens, i + 2);
			} else if (call) {
				mark(marked, tokens, call.open);
				given.add(tokens.name(call.open - 2) ?? UNNAMED);
			}
		}
		if (isCalled)
			around.push({
				open: i + 2,
				end: tokens.closers.get(i + 2) ?? tokens.list.length,
			});
	}
}

/**
 * Tells of a name whether one macro of the repo may define another one under it. That takes the name from its arguments,
 * or from what a macro hands on to it.
 */
export function namesOfMacros(
	definitions: Definitions,
	files: Iterable<{ file: string; source: string }>,
	aliases: Names,
): (name: string) => boolean {
	const makers = makersIn(definitions, aliases);
	if (makers.size === 0) return () => false;
	const read = new Map<string, Tokens>();
	for (const list of definitions.values())
		for (const { file, tokens } of list) read.set(file, tokens);
	const all = [...files];
	let made: ReadonlySet<string> = new Set();
	for (let round = 0; round < MOST_STEPS; round++) {
		const found = namesGiven(definitions, all, aliases, makers, made, read);
		const before = makers.size;
		if (makers.has(UNNAMED)) made = found;
		// Where a macro that got its name so makes others, each that got one so may be it.
		if (makers.has(UNNAMED)) for (const name of found) makers.add(name);
		if (makers.size === before) return (name) => found.has(name);
	}
	return () => true;
}

/**
 * The names that `makers` are given for macros. Where that does not show, each word of their arguments may be one, and so
 * may those in the arguments and rules of a macro that is given a maker. `made`: the makers whose rules are not known.
 */
function namesGiven(
	definitions: Definitions,
	files: readonly { file: string; source: string }[],
	aliases: Names,
	makers: ReadonlySet<string>,
	made: ReadonlySet<string>,
	read: Map<string, Tokens>,
): Set<string> {
	const called = new Set(makers);
	for (const alias of aliases.keys())
		if ([...namesBehind(aliases, alias)].some((name) => makers.has(name)))
			called.add(alias);
	const names = [...called];
	const isMaker = (name: string): boolean => called.has(name);
	const marked: Marked = new Map();
	const given = new Set<string>();
	const found = new Set<string>();
	const rules = new Map<string, (Naming[] | null)[]>();
	const rulesOf = (maker: string): (Naming[] | null)[] => {
		let own = rules.get(maker);
		if (!own) {
			const behind = [...namesBehind(aliases, maker)];
			own = behind.some((name) => made.has(name))
				? [null]
				: behind.flatMap((name) =>
						(definitions.get(name) ?? []).map((d) => namingsOf(d, isMaker)),
					);
			rules.set(maker, own);
		}
		return own;
	};
	for (const { file, source } of files) {
		let tokens = read.get(file);
		if (!tokens && names.some((name) => source.includes(name)))
			read.set(file, (tokens = Tokens.of(source)));
		if (!tokens) continue;
		const args = tokens;
		const budget = budgetFor(args.list.length);
		const isRead = (maker: string, open: number): boolean => {
			const end = args.closers.get(open);
			return (
				end !== undefined &&
				addGiven(found, rulesOf(maker), args, open + 1, end, budget)
			);
		};
		markCalls(args, isMaker, isRead, marked, given);
	}
	for (const macro of given)
		for (const name of namesBehind(aliases, macro))
			for (const { tokens, open } of definitions.get(name) ?? [])
				mark(marked, tokens, open);
	for (const [tokens, ends] of marked) {
		let done = 0;
		for (const [open, end] of [...ends].sort(([a], [b]) => a - b)) {
			addWords(found, tokens, Math.max(open, done), end);
			done = Math.max(done, end);
		}
	}
	return found;
}
