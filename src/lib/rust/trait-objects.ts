// The trait objects in the text of a macro. `D` in `dyn D` names an object there, which is another type than the trait.
import { isIdentifier, type Token } from "./lexer.js";
import type { RuleText } from "./macro-expansion.js";
import type { Tokens } from "./macro-tokens.js";
import { words } from "./std-table.js";

export const objectOf = (trait: string): string => `dyn ${trait}`;
export const isObject = (name: string): boolean => name.startsWith("dyn ");
export const traitOf = (object: string): string => object.slice("dyn ".length);

const BEHIND_OBJECT = words(") ] } { , ; = =>");
const POINTERS = words(
	"Box Rc Arc Weak NonNull Cell RefCell UnsafeCell Mutex RwLock ManuallyDrop PhantomData",
);

/** Whether the type at `i` is only what a reference or a type of std points to, and so not the type of an `impl`. */
function isPointedTo(tokens: readonly Token[], i: number): boolean {
	const textAt = (at: number): string => tokens[at]?.text ?? "";
	const isLifetime = (at: number): boolean => {
		const token = tokens[at];
		return !!token && token.end - token.start > token.text.length;
	};
	const last = textAt(i - 1);
	if (last === "<")
		return POINTERS.has(textAt(textAt(i - 2) === "::" ? i - 3 : i - 2));
	if (["const", "mut"].includes(last) && textAt(i - 2) === "*") return true;
	const at = last === "mut" ? i - 2 : i - 1;
	return textAt(isLifetime(at) ? at - 1 : at) === "&";
}

const plain = (token: Token): string => token.text.replace(/^r#/u, "");

/**
 * The names in some tokens. A trait object that may be the type of an `impl` has two, as `D` and `dyn D`. `isApart`: what
 * is read may be taken apart and put together again, so that each name may be the one of an object.
 */
export function namesOf(tokens: readonly Token[], isApart = false): string[] {
	const names = tokens.filter(isIdentifier).map(plain);
	if (isApart) return [...names, ...names.map(objectOf)];
	let isInObject = false;
	for (const [i, token] of tokens.entries())
		if (token.text === "dyn") isInObject = !isPointedTo(tokens, i);
		else if (BEHIND_OBJECT.has(token.text)) isInObject = false;
		else if (isInObject && isIdentifier(token))
			names.push(objectOf(plain(token)));
	return names;
}

/** Whether a `dyn` stands alone, for a macro to put it in front of something else. */
export const hasLoneDyn = (tokens: readonly Token[]): boolean =>
	tokens.some(
		({ text }, i) =>
			text === "dyn" && BEHIND_OBJECT.has(tokens[i + 1]?.text ?? ")"),
	);

// What takes none of the words in `Box<dyn D>`, or takes all of it.
const WHOLE = words("block item lifetime ty vis");

/** Whether a matcher may take the word in front of `i` alone, so that a type of std there lets go of what it holds. */
function isBehindWord(tokens: Tokens, i: number): boolean {
	const last = tokens.text(i - 1);
	if (["*", "+", "?"].includes(last)) {
		// `$(#[$a:meta])*` takes attributes only.
		return tokens.text(i - 2) === ")" && tokens.text(i - 3) !== "]";
	}
	if (tokens.text(i - 2) === ":" && tokens.text(i - 4) === "$")
		return !WHOLE.has(last);
	return POINTERS.has(last);
}

/**
 * Whether a matcher may take a type off the `&` or out of the `Box<..>` around it. What one metavariable takes stays
 * together, and so do the tokens of `$($t:tt)*`.
 */
function takesApart(tokens: Tokens): boolean {
	return tokens.list.some(({ text }, i) => {
		if (text === "*") return ["const", "mut"].includes(tokens.text(i + 1));
		if (text === "&" || text === "<") return true;
		if (text !== "$" || tokens.text(i + 2) !== ":") return false;
		if (tokens.text(i + 3) !== "tt") return false;
		const isRun =
			tokens.repetitionTo(i + 4) === i - 1 &&
			["*", "+"].includes(tokens.text(i + 5));
		return !isRun || isBehindWord(tokens, i - 2);
	});
}

/** Whether a rule may make an object of a trait that it is given in another way, as `D` or as `Box<dyn D>`. */
export function makesObject(
	{ matcher, body: [from, to] }: RuleText,
	tokens: Tokens,
): boolean {
	if (takesApart(matcher)) return true;
	let isInObject = false;
	for (let i = from; i < to; i++) {
		const text = tokens.text(i);
		// The rules of a macro that it is given do not show here.
		if (tokens.isVariable(i) && tokens.text(i + 2) === "!") return true;
		if (text === "dyn") isInObject = !isPointedTo(tokens.list, i);
		else if (BEHIND_OBJECT.has(text)) isInObject = false;
		else if (isInObject && text === "$" && tokens.text(i + 1) !== "crate")
			return true;
	}
	return false;
}
