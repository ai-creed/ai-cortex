// Where the fragments end that a macro takes from its arguments, such as `$e:expr`, as far as tokens can tell.
import { isIdentifier, KEYWORDS, type Token } from "./lexer.js";
import type { Tokens } from "./macro-tokens.js";
import { words } from "./std-table.js";

// The words that rustc reads as such in an expression though they are no keywords in each edition.
const SOFT_KEYWORDS = words("async await box builtin do gen try yield");
// Reserved in each edition, though none has a use for most of them.
const RESERVED = words(
	"abstract become box do final macro override priv typeof unsized virtual yield",
);
const PATH_WORDS = words("self Self super crate");
const IN_USE_PATH = words("self super crate");
const EXPRESSION_KEYWORDS = words(
	"box break const continue do false for if let loop match move return static true unsafe while yield self Self super crate",
);
const TYPE_KEYWORDS = words(
	"dyn extern fn for impl typeof unsafe self Self super crate",
);
const BEFORE_EXPRESSION = words("( [ { ! - * | & .. ... ..= < :: #");
const BEFORE_TYPE = words("( [ ! * & ? < ::");
const BEFORE_PATTERN = words("( [ & - | .. ... ..= < ::");

// `!` has only one operand.
const BINARY = /^(?!!$|<-$)/u;
const RANGES = words(".. ..= ...");
const BEHIND_RANGE = words(", ; =>");

const EXPRESSIONS = words("expr expr_2021");
const OPERANDS = words("expr expr_2021 literal block path");
const BEHIND_PATH = words("{ ! ::");

const FUNCTIONS = words("fn unsafe extern async");
const UP_TO_SEMICOLON = words("static type use");
const UP_TO_BODY = words(
	"fn struct enum union trait impl mod unsafe async auto const extern",
);

/** The kinds of what a macro takes from its arguments and another one can still take apart. */
export const OPEN_KINDS = words("ident tt lifetime");

// Far more than real code has.
const MOST_NESTED = 32;

// Those of one edition count too: a line that holds one may be no import.
const NO_NAMES = new Set([...KEYWORDS, ...RESERVED, ...SOFT_KEYWORDS, "_"]);

const isName = (token: Token | undefined): boolean =>
	token !== undefined && isIdentifier(token) && !NO_NAMES.has(token.text);

/** The place behind what a `use` line can bring from `start` on, all of `a::{b as c, d::*}`; null where rustc reads none. */
export function useTreeEnd(
	tokens: readonly Token[],
	start: number,
	depth = 0,
): number | null {
	const textAt = (i: number): string | undefined => tokens[i]?.text;
	let i = start;
	for (;;) {
		// In front of the first part a `::` may be missing.
		if (textAt(i) === "::") i++;
		else if (i > start) break;
		if (textAt(i) === "*") return i + 1;
		if (textAt(i) === "{") {
			if (depth > MOST_NESTED) return null;
			for (i++; textAt(i) !== "}"; i++) {
				const end = useTreeEnd(tokens, i, depth + 1);
				if (end === null) return null;
				i = end;
				if (textAt(i) === "}") break;
				if (textAt(i) !== ",") return null;
			}
			return i + 1;
		}
		if (textAt(i) === "$" && textAt(i + 1) === "crate") i++;
		else if (!isName(tokens[i]) && !IN_USE_PATH.has(textAt(i) ?? ""))
			return null;
		i++;
	}
	if (textAt(i) !== "as") return i;
	return textAt(i + 1) === "_" || isName(tokens[i + 1]) ? i + 2 : null;
}

/**
 * Reads fragments from tokens that end at `to`. Each method gives the place behind what it reads, or null where these
 * rules do not tell it.
 */
export class Fragments {
	private nested = 0;

	constructor(
		private readonly tokens: Tokens,
		private readonly to: number,
	) {}

	private text(i: number): string {
		return i < this.to ? this.tokens.text(i) : "";
	}

	private isWord(i: number): boolean {
		return i < this.to && this.tokens.isWord(i);
	}

	private isLiteral(i: number): boolean {
		const text = this.text(i);
		return (
			(i < this.to && this.tokens.isLiteral(i)) ||
			(this.isWord(i) && (text === "true" || text === "false"))
		);
	}

	/**
	 * Whether what stands at `i` makes rustc read a fragment of the kind. If it cannot, that is an error, and no other
	 * rule of the macro is tried.
	 */
	starts(kind: string, i: number): boolean {
		if (i >= this.to) return false;
		if (this.tokens.opaque.has(i))
			return !OPEN_KINDS.has(kind) || kind === "tt";
		const text = this.text(i);
		const isWord = this.isWord(i) || text === "$";
		const isLifetime = this.tokens.isLifetime(i);
		const canBe = (keywords: ReadonlySet<string>): boolean =>
			keywords.has(text) || !(KEYWORDS.has(text) || RESERVED.has(text));
		switch (kind) {
			case "ident":
				return isWord && text !== "_";
			case "lifetime":
				return isLifetime;
			case "literal":
				return this.isLiteral(i) || text === "-";
			case "block":
				return text === "{";
			case "path":
			case "meta":
				return isWord || text === "::";
			case "expr":
			case "expr_2021":
				if (text === "_") return kind === "expr";
				if (isWord) return canBe(EXPRESSION_KEYWORDS);
				return BEFORE_EXPRESSION.has(text) || this.isLiteral(i) || isLifetime;
			case "ty":
				if (isWord) return canBe(TYPE_KEYWORDS);
				return BEFORE_TYPE.has(text) || isLifetime;
			case "pat":
			case "pat_param":
				return isWord || BEFORE_PATTERN.has(text) || this.isLiteral(i);
			default:
				return true;
		}
	}

	/** The place behind the fragment of the kind that starts at `i`. */
	end(kind: string, i: number): number | null {
		const opaque = this.tokens.opaque.get(i);
		const isOfItem = kind === "item" && opaque?.kind === "vis";
		// What stands behind an expression may go on with it.
		if (opaque && !EXPRESSIONS.has(kind) && !isOfItem)
			return kind === "tt" || kind === opaque.kind ? opaque.end : null;
		switch (kind) {
			case "tt":
				return this.tokens.treeEnd(i);
			case "ident":
				return this.text(i) === "$" ? i + 2 : i + 1;
			case "lifetime":
				return i + 1;
			case "literal": {
				const at = this.text(i) === "-" ? i + 1 : i;
				return this.isLiteral(at) ? at + 1 : null;
			}
			case "block":
				return this.group(i);
			case "vis":
				return this.visibility(i);
			case "expr":
			case "expr_2021":
				// Up to the edition 2021 the next rule is tried for `_`.
				return this.text(i) === "_" ? null : this.expression(i);
			case "ty":
				return this.type(i);
			case "path":
				return this.path(i, true);
			case "pat_param":
				return this.pattern(i);
			case "pat": {
				const end = this.pattern(i);
				// The edition of the macro decides whether it takes the next one too.
				return end !== null && this.text(end) === "|" ? null : end;
			}
			case "meta":
				return this.meta(i);
			case "item":
				return this.item(i);
			default:
				return null;
		}
	}

	private group(i: number): number | null {
		const close = this.tokens.closers.get(i);
		return close === undefined || close >= this.to ? null : close + 1;
	}

	/** Behind a visibility, which may be empty. */
	private visibility(i: number): number | null {
		const opaque = this.tokens.opaque.get(i);
		if (opaque?.kind === "vis") return opaque.end;
		if (this.text(i) !== "pub") return i;
		if (this.text(i + 1) !== "(") return i + 1;
		const isLimit =
			this.text(i + 2) === "in" ||
			(PATH_WORDS.has(this.text(i + 2)) && this.text(i + 3) === ")");
		return isLimit ? this.group(i + 1) : i + 1;
	}

	/** Behind the type arguments that open at `i`. */
	private typeArguments(i: number): number | null {
		let depth = 0;
		for (let at = i; at < this.to; at++) {
			const text = this.text(at);
			if (text === "<") depth++;
			else if (text === ">" && --depth === 0) return at + 1;
			else if (text === ";" || text === "=>") return null;
			else at = this.tokens.closers.get(at) ?? at;
		}
		return null;
	}

	/** Reads a path. In a type its arguments stand behind the names, and in an expression behind `::`. */
	private path(start: number, isType: boolean): number | null {
		let i: number | null = start;
		if (this.text(i) === "<") {
			i = this.typeArguments(i);
			if (i === null || this.text(i) !== "::") return null;
		}
		if (this.text(i) === "::") i++;
		for (;;) {
			const text = this.text(i);
			if (text === "$" && this.text(i + 1) === "crate") i += 2;
			else if (this.isWord(i) && (PATH_WORDS.has(text) || !KEYWORDS.has(text)))
				i++;
			else return null;
			const isTurbofish = this.text(i) === "::" && this.text(i + 1) === "<";
			if (isTurbofish || (isType && this.text(i) === "<")) {
				i = this.typeArguments(isTurbofish ? i + 1 : i);
				if (i === null) return null;
			} else if (isType && this.text(i) === "(") {
				i = this.group(i);
				return i !== null && this.text(i) === "->" ? this.type(i + 1) : i;
			}
			if (this.text(i) !== "::") return i;
			i++;
		}
	}

	/** Behind the call of the macro whose path ends at `i`; `i` itself when it is none. */
	private macroCall(i: number): number | null {
		const isCall = this.text(i) === "!" && this.tokens.closers.has(i + 1);
		return isCall ? this.group(i + 1) : i;
	}

	private type(start: number): number | null {
		if (this.nested > MOST_NESTED) return null;
		this.nested++;
		const end = this.typeAt(start);
		this.nested--;
		// More bounds may follow.
		return end !== null && this.text(end) === "+" ? null : end;
	}

	private typeAt(start: number): number | null {
		let i = start;
		for (;;) {
			const text = this.text(i);
			if (text === "&") {
				i++;
				if (i < this.to && this.tokens.isLifetime(i)) i++;
				if (this.text(i) === "mut") i++;
			} else if (text === "*") {
				if (!["const", "mut"].includes(this.text(i + 1))) return null;
				i += 2;
			} else break;
		}
		const opaque = this.tokens.opaque.get(i);
		if (opaque) return ["ty", "path"].includes(opaque.kind) ? opaque.end : null;
		switch (this.text(i)) {
			case "dyn":
			case "impl":
				return this.bounds(i + 1);
			case "for": {
				const end = this.typeArguments(i + 1);
				return end === null ? null : this.type(end);
			}
			case "(":
			case "[":
				return this.group(i);
			case "!":
			case "_":
				return i + 1;
			case "fn": {
				const end = this.text(i + 1) === "(" ? this.group(i + 1) : null;
				return end !== null && this.text(end) === "->"
					? this.type(end + 1)
					: end;
			}
			default: {
				if (SOFT_KEYWORDS.has(this.text(i))) return null;
				const end = this.path(i, true);
				return end === null ? null : this.macroCall(end);
			}
		}
	}

	private bounds(start: number): number | null {
		let i = start;
		for (;;) {
			if (i >= this.to) return null;
			if (this.text(i) === "for") {
				const names = this.typeArguments(i + 1);
				if (names === null) return null;
				i = names;
			}
			if (this.text(i) === "?") i++;
			let end: number | null = i + 1;
			if (this.text(i) === "(") end = this.group(i);
			else if (!this.tokens.isLifetime(i)) end = this.path(i, true);
			if (end === null || this.text(end) !== "+") return end;
			i = end + 1;
		}
	}

	private expression(start: number): number | null {
		let i = start;
		for (;;) {
			const operand = this.operand(i);
			const end = operand === null ? null : this.postfix(operand);
			if (end === null) return null;
			i = end;
			while (this.text(i) === "as") {
				const type = this.type(i + 1);
				if (type === null) return null;
				i = type;
			}
			if (RANGES.has(this.text(i))) {
				i++;
				if (this.isRangeEnd(i)) return i;
				continue;
			}
			const operator = i < this.to ? this.tokens.operatorAt(i) : "";
			// `<-` was an operator once.
			if (operator === "<-") return null;
			if (!operator || !BINARY.test(operator)) return i;
			i += operator.length;
		}
	}

	private isRangeEnd(i: number): boolean {
		return i >= this.to || BEHIND_RANGE.has(this.text(i));
	}

	/** Reads an operand with the operators in front of it. */
	private operand(start: number): number | null {
		let i = start;
		for (;;) {
			const text = this.text(i);
			const opaque = this.tokens.opaque.get(i);
			if (opaque) {
				const isRead =
					OPERANDS.has(opaque.kind) &&
					!(opaque.kind === "path" && BEHIND_PATH.has(this.text(opaque.end)));
				return isRead ? opaque.end : null;
			}
			if (text === "-" || text === "!" || text === "*") i++;
			else if (text === "&") {
				i++;
				if (this.text(i) === "raw") return null;
				if (this.text(i) === "mut") i++;
			} else if (
				text === "|" ||
				(text === "move" && this.text(i + 1) === "|")
			) {
				const body = this.closureBody(text === "|" ? i : i + 1);
				if (body === null) return null;
				i = body;
			} else break;
		}
		const text = this.text(i);
		if (this.isLiteral(i)) return i + 1;
		if (text === "(" || text === "[" || text === "{") return this.group(i);
		if (RANGES.has(text)) return this.isRangeEnd(i + 1) ? i + 1 : null;
		if (SOFT_KEYWORDS.has(text)) return null;
		const path = this.path(i, false);
		if (path === null) return null;
		const end = this.macroCall(path);
		// `A { x: 1 }`
		return end === path && this.text(path) === "{" ? this.group(path) : end;
	}

	/** Behind the parameters of the closure that starts at `i`. */
	private closureBody(i: number): number | null {
		let at = i + 1;
		while (at < this.to && this.text(at) !== "|")
			at = (this.tokens.closers.get(at) ?? at) + 1;
		// With a type for the result the body is a block.
		return at < this.to && this.text(at + 1) !== "->" ? at + 1 : null;
	}

	/** Behind the calls, fields and the like that follow an operand. */
	private postfix(start: number): number | null {
		let i: number | null = start;
		while (i !== null) {
			const text = this.text(i);
			if (text === "?") i++;
			else if (text === "(" || text === "[") i = this.group(i);
			else if (text === ".") {
				if (!this.isWord(i + 1) && !this.isLiteral(i + 1)) return null;
				i += 2;
				if (this.text(i) === "::") i = this.typeArguments(i + 1);
			} else return i;
		}
		return null;
	}

	private pattern(start: number): number | null {
		let i = start;
		while (this.text(i) === "&") i += this.text(i + 1) === "mut" ? 2 : 1;
		const text = this.text(i);
		let end: number | null;
		if (text === "ref" || text === "mut") {
			const name = this.text(i + 1) === "mut" ? i + 2 : i + 1;
			end = this.isWord(name) ? name + 1 : null;
		} else if (text === "_") end = i + 1;
		else if (this.tokens.opaque.has(i)) end = null;
		else if (this.starts("literal", i)) end = this.end("literal", i);
		else if (text === "(" || text === "[") end = this.group(i);
		else if (SOFT_KEYWORDS.has(text)) end = null;
		else {
			end = this.path(i, false);
			if (end !== null) end = this.macroCall(end);
			if (end !== null && ["(", "{"].includes(this.text(end)))
				end = this.group(end);
		}
		const next = end === null ? "" : this.text(end);
		return RANGES.has(next) || next === "@" ? null : end;
	}

	private meta(start: number): number | null {
		const end = this.path(start, false);
		if (end === null) return null;
		const text = this.text(end);
		if (text === "=") return this.expression(end + 1);
		return ["(", "[", "{"].includes(text) ? this.group(end) : end;
	}

	private item(start: number): number | null {
		let i: number | null = start;
		while (i !== null && this.text(i) === "#") i = this.group(i + 1);
		if (i !== null) i = this.visibility(i);
		if (i === null) return null;
		const text = this.text(i);
		const next = this.text(i + 1);
		if (text === "macro_rules" && next === "!") return this.macroItem(i + 3);
		const isUpToSemicolon =
			UP_TO_SEMICOLON.has(text) ||
			(text === "extern" && next === "crate") ||
			(text === "const" && !FUNCTIONS.has(next));
		if (!isUpToSemicolon && !UP_TO_BODY.has(text)) {
			const path = this.path(i, false);
			return path !== null && this.text(path) === "!"
				? this.macroItem(path + 1)
				: null;
		}
		for (let at = i; at < this.to; at = this.tokens.behindGroup(at)) {
			if (this.text(at) === ";") return at + 1;
			if (this.text(at) === "{" && !isUpToSemicolon) return this.group(at);
		}
		return null;
	}

	/** Behind the arguments of a macro that is an item, with their `;`. */
	private macroItem(open: number): number | null {
		const end = this.group(open);
		if (end === null || this.text(open) === "{") return end;
		return this.text(end) === ";" ? end + 1 : null;
	}
}
