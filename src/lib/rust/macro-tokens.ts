import {
	isIdentifier,
	KEYWORDS,
	lexRust,
	matchingBrackets,
	plain,
	type Token,
} from "./lexer.js";

export const LITERAL = '"'; // starts the text of a string or a char
// What the lexer gives as several tokens and rustc as one.
const GLUED =
	/^(?:<<=|>>=|&&|\|\||[=!<>]=|<<|>>|<-|[-+*/%^&|]=|[-+*/%^&|=!<>])/u;
const SIGN = /^[-+*/%^&|=!<>]$/u;

const OPENERS = new Set(["(", "[", "{"]);

/** A part that a macro took from its arguments as one, which another macro cannot take apart. */
export type Opaque = { end: number; kind: string };

type Given = { from: number; to: number; last: number };

const NONE: ReadonlyMap<number, Opaque> = new Map();

// `///`, `//!`, `/**` and `/*!`, but no line of slashes and no `/**/`.
const DOCUMENTATION = /^(?:\/\/(?:\/(?!\/)|!)|\/\*(?:\*(?![*/])|!))/u;

/** The attribute that a macro sees in place of a comment, `#[doc = "..."]`; nothing for one without documentation. */
function attributeOf({ start, end, text }: Token): Token[] {
	if (!DOCUMENTATION.test(text)) return [];
	const behind = start + "doc".length;
	const mark = (at: number, sign: string): Token => ({
		start: at,
		end: at,
		text: sign,
	});
	return [
		mark(start, "#"),
		...(text[2] === "!" ? [mark(start, "!")] : []),
		mark(start, "["),
		{ start, end: behind, text: "doc" },
		mark(behind, "="),
		{ start: behind, end, text: LITERAL + text },
		mark(end, "]"),
	];
}

/** The `>` of each `<` that may start type arguments. */
function matchingAngles(tokens: Tokens): Map<number, number> {
	const found = new Map<number, number>();
	const open: number[] = []; // the brackets and `<` around `i`
	const leaveAngles = (): void => {
		while (tokens.text(open.at(-1) ?? -1) === "<") open.pop();
	};
	for (let i = 0; i < tokens.list.length; i++) {
		const text = tokens.text(i);
		if (text === "<" || tokens.closers.has(i)) {
			open.push(i);
		} else if (tokens.openerOf(i) !== undefined) {
			leaveAngles();
			open.pop();
		} else if (text === ";") {
			leaveAngles();
		} else if (text === ">") {
			const isArrow =
				/^[-=]$/u.test(tokens.text(i - 1)) &&
				tokens.list[i - 1].end === tokens.list[i].start;
			if (isArrow || tokens.text(open.at(-1) ?? -1) !== "<") continue;
			found.set(open.pop()!, i);
		}
	}
	return found;
}

/**
 * The tokens of a text that macros read, literals and documentation among them, and the bracket that belongs to each.
 */
export class Tokens {
	readonly closers: ReadonlyMap<number, number>;
	private openersByEnd: ReadonlyMap<number, number> | null = null;
	private angles: ReadonlyMap<number, number> | null = null;
	private making: Int32Array | null = null; // how many places before each one make macros

	constructor(
		readonly list: readonly Token[],
		readonly opaque: ReadonlyMap<number, Opaque> = NONE,
	) {
		this.closers = matchingBrackets(list);
	}

	static of(source: string): Tokens {
		const literals: Token[] = [];
		const comments: Token[] = [];
		const tokens = lexRust(source, literals, undefined, comments);
		const others = literals.map((literal) => ({
			...literal,
			text: LITERAL + literal.text,
		}));
		// The attributes come first, since what follows can start where a comment ends.
		const all = [...comments.flatMap(attributeOf), ...tokens, ...others];
		return new Tokens(all.sort((a, b) => a.start - b.start));
	}

	/** The tokens from `from` to `to` without documentation, which rustc leaves out of the matcher of a rule. */
	withoutComments(from: number, to: number): Tokens {
		const list: Token[] = [];
		for (let i = from; i < to; i++) {
			const { start, end, text } = this.list[i];
			if (text !== "#" || start < end) list.push(this.list[i]);
			else i = this.closers.get(this.text(i + 1) === "!" ? i + 2 : i + 1) ?? to;
		}
		return new Tokens(list);
	}

	text(i: number): string {
		return this.list[i]?.text ?? "";
	}

	/** Whether a word stands at `i`, and no lifetime. */
	isWord(i: number): boolean {
		const token = this.list[i];
		return token !== undefined && isIdentifier(token);
	}

	isLiteral(i: number): boolean {
		const text = this.text(i);
		return text.startsWith(LITERAL) || /^\d/u.test(text);
	}

	isLifetime(i: number): boolean {
		return /^[_\p{XID_Start}]/u.test(this.text(i)) && !this.isWord(i);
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

	/** Whether an attribute opens with the bracket at `i`. */
	opensAttribute(i: number): boolean {
		if (this.text(i) !== "[") return false;
		return this.text(this.text(i - 1) === "!" ? i - 2 : i - 1) === "#";
	}

	/** The bracket that the one at `i` closes, if it closes one. */
	openerOf(i: number): number | undefined {
		this.openersByEnd ??= new Map([...this.closers].map(([a, b]) => [b, a]));
		return this.openersByEnd.get(i);
	}

	/** The `(` of the repetition that ends at `i`, if one does. */
	repetitionTo(i: number): number | undefined {
		const open = this.openerOf(i);
		return open !== undefined && this.text(open - 1) === "$" ? open : undefined;
	}

	/** Whether the metavariable at `i` of a matcher is all that a repetition holds: `$($t:tt)*`. */
	isRun(i: number): boolean {
		return (
			this.repetitionTo(i + 4) === i - 1 && /^[*+]$/u.test(this.text(i + 5))
		);
	}

	/**
	 * What a call is given whose `!` stands at `i`. In the rules of a macro a metavariable or a repetition may stand for the
	 * brackets, as in `def!$t` and `def!$($t)*`. `last`: the last token of the call.
	 */
	givenBehind(i: number): Given | undefined {
		if (this.text(i) !== "!") return undefined;
		const close = this.closers.get(i + 1) ?? Infinity;
		if (OPENERS.has(this.text(i + 1)))
			return { from: i + 2, to: close, last: close };
		if (this.text(i + 1) !== "$" || this.text(i + 2) === "crate")
			return undefined;
		// `!$x` may also be a negation. `$($part)::+` is a path.
		const isNamed =
			this.isVariable(i - 2) ||
			(this.isWord(i - 1) && !KEYWORDS.has(this.text(i - 1))) ||
			[i - 2, i - 3].some((at) => this.repetitionTo(at) !== undefined);
		const last = this.closers.get(i + 2) ?? i + 2;
		return isNamed ? { from: i + 1, to: last + 1, last } : undefined;
	}

	/** Whether what stands at `i` defines, renames or calls a macro. */
	makesMacros(i: number): boolean {
		const text = this.text(i);
		if (text === "!") return this.givenBehind(i) !== undefined;
		return text === "macro_rules" || text === "use";
	}

	/** Whether the tokens from `from` to `to` may do so, on their own or with what a macro writes behind them. */
	mayMakeMacros(from: number, to: number): boolean {
		if (this.text(to - 1) === "!") return true;
		if (!this.making) {
			this.making = new Int32Array(this.list.length + 1);
			for (let i = 0; i < this.list.length; i++)
				this.making[i + 1] = this.making[i] + (this.makesMacros(i) ? 1 : 0);
		}
		return this.making[to] > this.making[from];
	}

	/** The place behind the type arguments that start at `i`, or `i` where none do. */
	behindArguments(i: number): number {
		const start = this.text(i) === "::" ? i + 1 : i;
		if (this.text(start) !== "<") return i;
		this.angles ??= matchingAngles(this);
		const end = this.angles.get(start);
		return end === undefined ? i : end + 1;
	}

	/** The place behind the token at `i`, or behind the brackets or type arguments that it opens. */
	behindGroup(i: number): number {
		const behind = this.behindArguments(i);
		return behind > i ? behind : (this.closers.get(i) ?? i) + 1;
	}

	/** Whether the bracket at `i` opens an `extern` block. What is in there is an item of the module around it. */
	opensExtern(i: number): boolean {
		if (this.text(i) !== "{") return false;
		// `extern "C" {`, `extern $abi {` and `extern $($abi)? {`
		let at = i - 1;
		const open = this.repetitionTo(at - 1);
		if (open !== undefined) at = open - 2;
		else if (this.isVariable(at - 1)) at -= 2;
		else if (this.isLiteral(at)) at--;
		return this.text(at) === "extern";
	}

	/**
	 * The module whose `mod` stands at `i`. `name`: where it is written. `open`: the brace of an inline one. `isFile`: it
	 * may read a file, which in the rules of a macro is also so where a metavariable follows. `mayBeFile`: it may do so
	 * once another macro has written what is missing.
	 */
	moduleAt(i: number):
		| {
				name?: string;
				open?: number;
				isFile: boolean;
				mayBeFile: boolean;
		  }
		| undefined {
		if (this.text(i) !== "mod" || !this.isWord(i)) return undefined;
		const name = this.name(i + 1);
		const isVariable = this.isVariable(i + 1);
		const close = this.closers.get(i + 1); // of `[<a _b>]`
		const last = isVariable ? i + 2 : (close ?? i + 1);
		const behind = this.text(last + 1);
		const isNamed = last > i + 1 || name !== undefined;
		// `mod $name:ident` stands in a matcher.
		const isMatcher = isVariable && behind === ":";
		return {
			name,
			open: behind === "{" ? last + 1 : undefined,
			isFile: isNamed && (behind === ";" || behind === "$"),
			mayBeFile: isNamed && behind !== "{" && !isMatcher,
		};
	}

	/** The operator at `i` as rustc reads it; "" for what is none. */
	operatorAt(i: number): string {
		let text = "";
		for (let at = i; at < i + 3 && SIGN.test(this.text(at)); at++) {
			if (at > i && this.list[at - 1].end !== this.list[at].start) break;
			text += this.text(at);
		}
		return GLUED.exec(text)?.[0] ?? "";
	}

	/** All that tells how macros read the tokens from `from` to `to`, to compare them with others. */
	keyOf(from: number, to: number): string {
		const parts: string[] = [];
		for (let i = from; i < to; i++) {
			const mark = this.opaque.get(i);
			if (mark) parts.push(mark.kind, String(mark.end - i));
			if (this.isLifetime(i)) parts.push("'");
			if (this.list[i]?.isRaw) parts.push("r#");
			parts.push(this.text(i), this.operatorAt(i));
		}
		return parts.join("\0");
	}

	/** The place behind what rustc takes as one at `i`: a token, or brackets with all that is in them. */
	treeEnd(i: number): number | null {
		const text = this.text(i);
		if (text === "$") return this.text(i + 1) === "crate" ? i + 2 : i + 1;
		if (text === "(" || text === "[" || text === "{") {
			const close = this.closers.get(i);
			return close === undefined ? null : close + 1;
		}
		return i + Math.max(1, this.operatorAt(i).length);
	}
}
