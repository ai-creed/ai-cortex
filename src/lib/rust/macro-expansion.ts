// What a call of a `macro_rules!` of the repo writes, where the tokens tell which rule it takes.
import { plain, type Token } from "./lexer.js";
import { Fragments, OPEN_KINDS } from "./macro-fragments.js";
import { LITERAL, type Opaque, Tokens } from "./macro-tokens.js";
import { words } from "./std-table.js";

/** What stands in braces of a rule. `isNeeded`: it holds what may define or call a macro. */
type Block = { end: number; names: Set<string>; isNeeded: boolean };

/** One `matcher => body` of a macro. */
export type Rule = {
	matcher: Tokens; // with the brackets around it
	body: Tokens;
	repeated: ReadonlyMap<number, ReadonlySet<string>>; // the metavariables in each repetition of the body
	blocks: ReadonlyMap<number, Block>; // the braces of the body, without those that are nested too deeply
};

/** The text of a rule: its matcher with the brackets around it, and where its body stands. */
export type RuleText = {
	matcher: Tokens;
	body: readonly [from: number, to: number];
};

/** The rules of the macro whose bracket opens at `open`; null when they cannot be read. */
export function textsOf(tokens: Tokens, open: number): RuleText[] | null {
	const end = tokens.closers.get(open);
	if (end === undefined) return null;
	const found: RuleText[] = [];
	for (let i = open + 1; i < end; i++) {
		if (tokens.text(i) === ";") continue;
		const arrow = (tokens.closers.get(i) ?? end) + 1;
		const to = tokens.closers.get(arrow + 1);
		if (to === undefined || tokens.text(arrow) !== "=>") return null;
		const matcher = tokens.withoutComments(i, arrow);
		found.push({ matcher, body: [arrow + 2, to] });
		i = to;
	}
	return found;
}

/** What is left to spend on the calls that one call leads to. */
export type Budget = { left: number };

// What one call may cost beside its own size, which is enough for the rules of real macros.
const LEAST_BUDGET = 8192;
const BUDGET_PER_TOKEN = 16;

export const budgetFor = (size: number): Budget => ({
	left: LEAST_BUDGET + BUDGET_PER_TOKEN * size,
});

/** What a metavariable stands for: a part of the arguments, or one for each time that the repetition around it ran. */
type Part = { from: number; to: number; kind: string };
type Bound = Part | Bound[];
type Bindings = Map<string, Bound>;

/** The place behind the arguments that were read, "no" where rustc would try the next rule, or "maybe". */
type Read = number | "no" | "maybe";

type Repetition = {
	from: number;
	to: number;
	separator: number | null;
	operator: string;
	next: number; // the place behind it
};

/** What a matcher expects from `at` on, and behind that what `up` does. */
type Expected = {
	at: number;
	to: number;
	repeats: Repetition | null; // `at` to `to` is what this one holds
	up: Expected | null;
};

const REPEATS = words("* + ?");
const MOST_NESTED = 32;

export const spend = (budget: Budget, cost = 1): boolean => {
	budget.left -= cost;
	return budget.left >= 0;
};

// The offsets of each rule are moved by a number of its own, or its tokens could seem to touch those of another file.
const BASE = 2 ** 31;
const MOST_BASES = 2 ** 20;
let bases = 0;

/** Reads the rule whose body is between the given places of `tokens`; null where it is nested too deeply. */
export function ruleOf(
	matcher: Tokens,
	tokens: Tokens,
	[from, to]: readonly [number, number],
): Rule | null {
	bases = (bases % MOST_BASES) + 1;
	const base = bases * BASE;
	const list: Token[] = [];
	const opaque = new Map<number, Opaque>();
	const repeated = new Map<number, Set<string>>();
	const blocks = new Map<number, Block>();
	const repetitionsAround: { end: number; names: Set<string> }[] = [];
	const blocksAround: Block[] = [];
	for (let i = from; i < to; i++) {
		const at = i - from;
		for (const around of [repetitionsAround, blocksAround])
			while (around.length > 0 && around.at(-1)!.end < at) around.pop();
		if (tokens.isVariable(i))
			for (const around of [repetitionsAround, blocksAround])
				for (const { names } of around) names.add(plain(tokens.text(i + 1)));
		if (tokens.makesMacros(i))
			for (const block of blocksAround) block.isNeeded = true;
		const token = tokens.list[i];
		list.push({ ...token, start: token.start + base, end: token.end + base });
		const mark = tokens.opaque.get(i);
		if (mark) opaque.set(at, { ...mark, end: mark.end - from });
		if (tokens.text(i) === "$" && tokens.text(i + 1) === "(") {
			const close = tokens.closers.get(i + 1);
			if (close === undefined || repetitionsAround.length >= MOST_NESTED)
				return null;
			const names = new Set<string>();
			repeated.set(at, names);
			repetitionsAround.push({ end: close - from, names });
		}
		const close = tokens.text(i) === "{" ? tokens.closers.get(i) : undefined;
		if (close === undefined || blocksAround.length >= MOST_NESTED) continue;
		const names = new Set<string>();
		const block = { end: close - from, names, isNeeded: false };
		blocks.set(at, block);
		blocksAround.push(block);
	}
	return { matcher, body: new Tokens(list, opaque), repeated, blocks };
}

/** The repetition whose `$` is at `i`. */
function repetitionAt(tokens: Tokens, i: number): Repetition | null {
	const close = tokens.closers.get(i + 1);
	if (close === undefined) return null;
	const part = { from: i + 2, to: close };
	if (REPEATS.has(tokens.text(close + 1)))
		return {
			...part,
			separator: null,
			operator: tokens.text(close + 1),
			next: close + 2,
		};
	const end = tokens.treeEnd(close + 1);
	if (end === null || !REPEATS.has(tokens.text(end))) return null;
	return {
		...part,
		separator: close + 1,
		operator: tokens.text(end),
		next: end + 1,
	};
}

/** Fits the arguments of a call to the matcher of a rule, without ever going back. */
class Matcher {
	private readonly fragments: Fragments;
	private nested = 0;

	constructor(
		private readonly rule: Tokens,
		private readonly args: Tokens,
		private readonly to: number,
		private readonly budget: Budget,
	) {
		this.fragments = new Fragments(args, to);
	}

	/** Reads the arguments from `at` to `to` as `expected` says. */
	read(expected: Expected, start: number, to: number, into: Bindings): Read {
		if (this.nested >= MOST_NESTED) return "maybe";
		this.nested++;
		const end = this.readAll(expected, start, to, into);
		this.nested--;
		return end;
	}

	private readAll(
		expected: Expected,
		start: number,
		to: number,
		into: Bindings,
	): Read {
		const { rule } = this;
		let at = start;
		for (let i = expected.at; i < expected.to; ) {
			if (!spend(this.budget)) return "maybe";
			if (rule.text(i) === "$" && rule.text(i + 1) === "(") {
				const repetition = repetitionAt(rule, i);
				if (!repetition) return "maybe";
				const behind = { ...expected, at: repetition.next };
				const end = this.repeat(repetition, behind, at, to, into);
				if (typeof end === "string") return end;
				at = end;
				i = repetition.next;
			} else if (rule.isVariable(i)) {
				if (rule.text(i + 2) !== ":") return "maybe";
				const kind = rule.text(i + 3);
				const end = this.fragment(kind, at, to);
				if (typeof end === "string") return end;
				into.set(plain(rule.text(i + 1)), { from: at, to: end, kind });
				at = end;
				i += 4;
			} else {
				if (rule.text(i) === "$") return "maybe";
				if (at >= to || !this.isSame(i, at)) return "no";
				const close = rule.closers.get(i);
				if (close === undefined) {
					i++;
					at++;
					continue;
				}
				const end = this.args.closers.get(at);
				if (end === undefined) return "maybe";
				const inner = { at: i + 1, to: close, repeats: null, up: null };
				const read = this.read(inner, at + 1, end, into);
				if (typeof read === "string") return read;
				if (read !== end) return "no";
				i = close + 1;
				at = end + 1;
			}
		}
		return at;
	}

	/** Whether the token of the rule at `i` stands at `at`, and is not half of an operator in one of both. */
	private isSame(i: number, at: number): boolean {
		return (
			this.rule.text(i) === this.args.text(at) &&
			// Here `r#go` and `go` are two words.
			this.rule.list[i]?.isRaw === this.args.list[at]?.isRaw &&
			!this.args.opaque.has(at) &&
			this.rule.isWord(i) === this.args.isWord(at) &&
			this.rule.operatorAt(i) === this.args.operatorAt(at)
		);
	}

	private fragment(kind: string, at: number, to: number): Read {
		if (kind === "vis" && at >= to) return "maybe";
		if (at >= to || !this.fragments.starts(kind, at)) return "no";
		const end = this.fragments.end(kind, at);
		return end === null || end > to ? "maybe" : end;
	}

	/** Whether what is expected can start with what stands at `at`; null where that is not told. */
	private canStart(
		expected: Expected,
		at: number,
		to: number,
		nested = 0,
	): boolean | null {
		if (at >= to) return false;
		if (nested > MOST_NESTED || !spend(this.budget)) return null;
		const { rule } = this;
		const i = expected.at;
		const next = (from: Expected): boolean | null =>
			this.canStart(from, at, to, nested + 1);
		const either = (
			a: boolean | null,
			b: () => boolean | null,
		): boolean | null => {
			if (a) return a;
			const other = b();
			return other ? other : a === null ? a : other;
		};
		if (i >= expected.to) {
			const { repeats, up } = expected;
			const behind = (): boolean | null => (up ? next(up) : false);
			if (!repeats || repeats.operator === "?") return behind();
			const again =
				repeats.separator === null
					? next({ ...expected, at: repeats.from })
					: this.isSame(repeats.separator, at);
			return either(again, behind);
		}
		if (rule.text(i) === "$" && rule.text(i + 1) === "(") {
			const repetition = repetitionAt(rule, i);
			if (!repetition) return null;
			const behind = { ...expected, at: repetition.next };
			const inner = this.inside(repetition, behind);
			return repetition.operator === "+"
				? next(inner)
				: either(next(inner), () => next(behind));
		}
		if (!rule.isVariable(i)) return rule.text(i) !== "$" && this.isSame(i, at);
		const kind = rule.text(i + 3);
		// A visibility may be empty.
		const isGiven = this.args.opaque.has(at) || this.args.text(at) === "pub";
		if (kind === "vis" && !isGiven) return next({ ...expected, at: i + 4 });
		return this.fragments.starts(kind, at);
	}

	private inside(repetition: Repetition, up: Expected): Expected {
		const { from, to } = repetition;
		return { at: from, to, repeats: repetition, up };
	}

	/**
	 * Reads a repetition as often as it can stand there. rustc rejects a call for which a fragment could go on with it as
	 * well as what follows, so where both can start the answer is open.
	 */
	private repeat(
		repetition: Repetition,
		behind: Expected,
		start: number,
		to: number,
		into: Bindings,
	): Read {
		const { separator, operator } = repetition;
		const inner = this.inside(repetition, behind);
		const lists = new Map<string, Bound[]>();
		for (let i = repetition.from; i < repetition.to; i++)
			if (this.rule.isVariable(i) && this.rule.text(i + 2) === ":")
				lists.set(plain(this.rule.text(i + 1)), []);
		if (!spend(this.budget, repetition.to - repetition.from)) return "maybe";
		for (const [name, list] of lists) into.set(name, list);
		let at = start;
		for (let count = 0; ; count++) {
			if (count > 0 && operator === "?") return at;
			let from = at;
			if (count > 0 && separator !== null) {
				if (at >= to || !this.isSame(separator, at)) return at;
				from = at + this.widthOf(separator);
			}
			const enters = this.canStart(inner, from, to);
			if (enters === null) return "maybe";
			if (!enters) return count === 0 && operator === "+" ? "no" : at;
			const isForced = count === 0 && operator === "+";
			if (!isForced && !this.isLast(behind, from !== at)) {
				if (this.canStart(behind, at, to) !== false) return "maybe";
			}
			const own: Bindings = new Map();
			const end = this.read(inner, from, to, own);
			if (typeof end === "string") return end;
			if (end === from) return "maybe";
			for (const [name, list] of lists) {
				const bound = own.get(name);
				if (!bound) return "maybe";
				list.push(bound);
			}
			at = end;
		}
	}

	private widthOf(i: number): number {
		return Math.max(1, this.rule.operatorAt(i).length);
	}

	/** Whether all that follows is `$(,)?` or the like, which takes no separator that something stands behind. */
	private isLast(behind: Expected, isSeparated: boolean): boolean {
		if (!isSeparated || behind.up || behind.repeats) return false;
		if (this.rule.text(behind.at) !== "$") return false;
		const rest = repetitionAt(this.rule, behind.at);
		return (
			rest !== null &&
			rest.next === behind.to &&
			rest.separator === null &&
			rest.operator === "?" &&
			!this.rule.isVariable(rest.from) &&
			rest.from + this.widthOf(rest.from) === rest.to
		);
	}

	fit(from: number): Bindings | "no" | "maybe" {
		const found: Bindings = new Map();
		const to = this.rule.list.length - 1;
		const expected = { at: 1, to, repeats: null, up: null };
		const end = this.read(expected, from, this.to, found);
		if (typeof end === "string") return end;
		return end === this.to ? found : "no";
	}
}

const NOTHING: Token = { start: 0, end: 0, text: "" };

/** What a call is written out for: the items beside it, also each macro that it leads to, or all of its text. */
export type Wanted = "items" | "macros" | "all";

/**
 * Writes the body of a rule with what its metavariables stand for. Unless all is wanted, braces come out empty if nothing
 * in them matters. A macro may leave the body in which it is defined, and an item does not.
 */
class Transcriber {
	readonly list: Token[] = [];
	readonly opaque = new Map<number, Opaque>();

	private readonly body: Tokens;
	private wholeUntil = 0; // up to here the body is what a macro is given, or a fragment that was taken as one
	private readonly making = new Map<Bound, boolean>();

	constructor(
		private readonly rule: Rule,
		private readonly args: Tokens,
		private readonly budget: Budget,
		private readonly wanted: Wanted,
	) {
		this.body = rule.body;
	}

	private copy({ from, to, kind }: Exclude<Bound, Bound[]>): boolean {
		if (!spend(this.budget, to - from)) return false;
		const start = this.list.length;
		if (to === from) {
			// rustc hands an empty visibility on as something that only a `vis` and a `tt` take.
			this.opaque.set(start, { end: start + 1, kind });
			this.list.push(NOTHING);
			return true;
		}
		if (!OPEN_KINDS.has(kind))
			this.opaque.set(start, { end: start + to - from, kind });
		for (let i = from; i < to; i++) {
			const inner = this.args.opaque.get(i);
			const at = this.list.length;
			if (inner && !this.opaque.has(at))
				this.opaque.set(at, { ...inner, end: at + inner.end - i });
			this.list.push(this.args.list[i]);
		}
		return true;
	}

	/** Whether something that a metavariable stands for may define or call a macro. */
	private makesMacros(value: Bound): boolean {
		const known = this.making.get(value);
		if (known !== undefined) return known;
		const found = Array.isArray(value)
			? value.some((each) => this.makesMacros(each))
			: this.args.mayMakeMacros(value.from, value.to);
		this.making.set(value, found);
		return found;
	}

	/** The text that was written last but `back`. */
	private last(back: number): string {
		return this.list.at(-1 - back)?.text ?? "";
	}

	/** Whether the bracket that was written last opens the arguments or the rules of a macro. */
	private opensMacro(): boolean {
		if (this.last(1) === "!") return true;
		return this.last(2) === "!" && this.last(3) === "macro_rules";
	}

	/** Whether what is in the brace that was written last belongs to the code around it: `use a::{b}`, `extern "C" {}`. */
	private isOpen(): boolean {
		const before = this.last(1);
		const word = before.startsWith(LITERAL) ? this.last(2) : before;
		return before === "::" || before === "use" || word === "extern";
	}

	/** Reads the bracket at `i`, which was written last, and gives the place from which to write on. */
	private enter(i: number, close: number, bound: Bindings): number {
		if (this.opensMacro()) this.wholeUntil = Math.max(this.wholeUntil, close);
		const block = this.rule.blocks.get(i);
		if (!block || i < this.wholeUntil || this.isOpen()) return i;
		if (this.wanted === "all") return i;
		if (this.wanted === "items") return close - 1;
		if (block.isNeeded) return i;
		for (const name of block.names) {
			const value = bound.get(name);
			if (value && this.makesMacros(value)) return i;
		}
		return close - 1;
	}

	/** Tells whether it could write all of it. */
	write(from: number, to: number, bound: Bindings, nested = 0): boolean {
		const { body, budget } = this;
		if (nested > MOST_NESTED) return false;
		for (let i = from; i < to; i++) {
			if (!spend(budget)) return false;
			if (body.text(i) !== "$" || body.text(i + 1) === "crate") {
				const mark = body.opaque.get(i);
				const at = this.list.length;
				if (mark) {
					this.opaque.set(at, { ...mark, end: at + mark.end - i });
					this.wholeUntil = Math.max(this.wholeUntil, mark.end);
				}
				this.list.push(body.list[i]);
				const close = body.closers.get(i);
				if (close !== undefined) i = this.enter(i, close, bound);
				continue;
			}
			if (body.isVariable(i)) {
				const value = bound.get(plain(body.text(i + 1)));
				if (Array.isArray(value)) return false;
				if (value) {
					if (!this.copy(value)) return false;
				} else this.list.push(body.list[i], body.list[i + 1]);
				i++;
				continue;
			}
			const repetition = repetitionAt(body, i);
			if (!repetition) return false;
			const lists = new Map<string, Bound[]>();
			const names = this.rule.repeated.get(i) ?? [];
			for (const name of names) {
				const value = bound.get(name);
				if (Array.isArray(value)) lists.set(name, value);
			}
			const sizes = new Set([...lists.values()].map((list) => list.length));
			if (sizes.size !== 1) return false;
			const [size] = sizes;
			for (let round = 0; round < size; round++) {
				if (!spend(budget, bound.size)) return false;
				if (round > 0 && repetition.separator !== null)
					for (let at = repetition.separator; at < repetition.next - 1; at++)
						this.list.push(body.list[at]);
				const own = new Map(bound);
				for (const [name, list] of lists) own.set(name, list[round]);
				if (!this.write(repetition.from, repetition.to, own, nested + 1))
					return false;
			}
			i = repetition.next - 1;
		}
		return true;
	}
}

/**
 * The rule that a call with the arguments from `from` to `to` takes; "no" where it takes none, and null where the tokens
 * do not tell which one. The first one that fits counts, and one that may fit leaves it open.
 */
export function ruleTaken<R extends { matcher: Tokens }>(
	rules: readonly R[],
	args: Tokens,
	from: number,
	to: number,
	budget: Budget,
): { rule: R; bound: Bindings } | "no" | null {
	for (const rule of rules) {
		const bound = new Matcher(rule.matcher, args, to, budget).fit(from);
		if (bound === "maybe") return null;
		if (bound !== "no") return { rule, bound };
	}
	return "no";
}

/** Every part of the arguments that a metavariable stands for. */
export function* partsOf(bound: Bound | undefined): Generator<Part, void> {
	if (Array.isArray(bound)) for (const each of bound) yield* partsOf(each);
	else if (bound) yield bound;
}

/** What a call with the arguments from `from` to `to` becomes; "no" and null as in `ruleTaken`. */
export function expand(
	rules: readonly Rule[],
	args: Tokens,
	from: number,
	to: number,
	budget: Budget,
	wanted: Wanted,
): Tokens | "no" | null {
	const taken = ruleTaken(rules, args, from, to, budget);
	if (!taken || taken === "no") return taken;
	const text = new Transcriber(taken.rule, args, budget, wanted);
	return text.write(0, taken.rule.body.list.length, taken.bound)
		? new Tokens(text.list, text.opaque)
		: null;
}
