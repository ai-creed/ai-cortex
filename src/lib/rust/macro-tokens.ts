import {
	isIdentifier,
	KEYWORDS,
	lexRust,
	matchingBrackets,
	type Token,
} from "./lexer.js";
import { plain } from "./macro-bindings.js";

const LITERAL = '"'; // starts the text of a string or a char
// What the lexer gives as several tokens and rustc as one.
const GLUED =
	/^(?:<<=|>>=|&&|\|\||[=!<>]=|<<|>>|<-|[-+*/%^&|]=|[-+*/%^&|=!<>])/u;
const SIGN = /^[-+*/%^&|=!<>]$/u;

/** A part that a macro took from its arguments as one, which another macro cannot take apart. */
export type Opaque = { end: number; kind: string };

const NONE: ReadonlyMap<number, Opaque> = new Map();

/** The tokens of a text that macros read, literals among them, and the bracket that belongs to each. */
export class Tokens {
	readonly closers: ReadonlyMap<number, number>;
	private openersByEnd: ReadonlyMap<number, number> | null = null;

	constructor(
		readonly list: readonly Token[],
		readonly opaque: ReadonlyMap<number, Opaque> = NONE,
	) {
		this.closers = matchingBrackets(list);
	}

	static of(source: string): Tokens {
		const literals: Token[] = [];
		const tokens = lexRust(source, literals);
		const others = literals.map((literal) => ({
			...literal,
			text: LITERAL + literal.text,
		}));
		return new Tokens([...tokens, ...others].sort((a, b) => a.start - b.start));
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

	/** The `(` of the repetition that ends at `i`, if one does. */
	repetitionTo(i: number): number | undefined {
		this.openersByEnd ??= new Map([...this.closers].map(([a, b]) => [b, a]));
		const open = this.openersByEnd.get(i);
		return open !== undefined && this.text(open - 1) === "$" ? open : undefined;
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
