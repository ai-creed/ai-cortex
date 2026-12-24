import {
	MOST_STEPS,
	type Names,
	namesBehind,
	OPENERS,
	UNNAMED,
} from "./macro-statements.js";
import { Tokens } from "./macro-tokens.js";

type Definition = { name: string; file: string; tokens: Tokens; open: number };
type Definitions = ReadonlyMap<string, readonly Definition[]>;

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

/** The ends of the brackets of `tokens` in which a maker may find a name for a macro, by their starts. */
type Marked = Map<Tokens, Map<number, number>>;

function mark(marked: Marked, tokens: Tokens, open: number): void {
	const ends = marked.get(tokens) ?? new Map<number, number>();
	marked.set(tokens, ends);
	ends.set(open, tokens.closers.get(open) ?? tokens.list.length);
}

/** Marks the arguments of the makers and of each macro that is given one, and adds the latter to `given`. */
function markCalls(
	tokens: Tokens,
	isMaker: (name: string) => boolean,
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
				mark(marked, tokens, i + 2);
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
	for (let round = 0; round < MOST_STEPS; round++) {
		const found = namesGiven(definitions, all, aliases, makers, read);
		const before = makers.size;
		// Where a macro that got its name so makes others, each that got one so may be it.
		if (makers.has(UNNAMED)) for (const name of found) makers.add(name);
		if (makers.size === before) return (name) => found.has(name);
	}
	return () => true;
}

/** The names in the arguments of `makers` and of the macros that are given one, and in the rules of the latter. */
function namesGiven(
	definitions: Definitions,
	files: readonly { file: string; source: string }[],
	aliases: Names,
	makers: ReadonlySet<string>,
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
	for (const { file, source } of files) {
		let tokens = read.get(file);
		if (!tokens && names.some((name) => source.includes(name)))
			read.set(file, (tokens = Tokens.of(source)));
		if (tokens) markCalls(tokens, isMaker, marked, given);
	}
	for (const macro of given)
		for (const name of namesBehind(aliases, macro))
			for (const { tokens, open } of definitions.get(name) ?? [])
				mark(marked, tokens, open);
	const found = new Set<string>();
	for (const [tokens, ends] of marked) {
		let end = 0;
		for (let i = 0; i < tokens.list.length; i++) {
			end = Math.max(end, ends.get(i) ?? 0);
			const name = i < end ? tokens.name(i) : undefined;
			if (name !== undefined) found.add(name);
		}
	}
	return found;
}
