// The trait objects in the text of a macro. `D` in `dyn D` names an object there, which is another type than the trait.
import { isIdentifier, type Token } from "./lexer.js";
import { words } from "./std-table.js";

export const objectOf = (trait: string): string => `dyn ${trait}`;
export const isObject = (name: string): boolean => name.startsWith("dyn ");
export const traitOf = (object: string): string => object.slice("dyn ".length);

const BEHIND_OBJECT = words(") ] } { , ; = =>");
const POINTERS = words(
	"Box Rc Arc Weak NonNull Cell RefCell UnsafeCell Mutex RwLock ManuallyDrop PhantomData",
);

/** The names of types that only point to what they are given. */
export type Pointers = ReadonlySet<string>;

/** Those of std, without the names that stand for something else in the repo: an alias may be what it is given. */
export const pointersBeside = (isAlias: (name: string) => boolean): Pointers =>
	new Set([...POINTERS].filter((name) => !isAlias(name)));

/** Whether the type at `i` is only what a reference or another type points to, and so not the type of an `impl`. */
function isPointedTo(
	tokens: readonly Token[],
	i: number,
	pointers: Pointers,
): boolean {
	const textAt = (at: number): string => tokens[at]?.text ?? "";
	const isLifetime = (at: number): boolean => {
		const token = tokens[at];
		return !!token && token.end - token.start > token.text.length;
	};
	let start = i;
	while (textAt(start - 1) === "(") start--;
	const last = textAt(start - 1);
	if (last === "<")
		return pointers.has(
			textAt(textAt(start - 2) === "::" ? start - 3 : start - 2),
		);
	if (["const", "mut"].includes(last) && textAt(start - 2) === "*") return true;
	const at = last === "mut" ? start - 2 : start - 1;
	return textAt(isLifetime(at) ? at - 1 : at) === "&";
}

const plain = (token: Token): string => token.text.replace(/^r#/u, "");

/** The names in some tokens, without those of trait objects. */
export const plainNamesOf = (tokens: readonly Token[]): string[] =>
	tokens.filter(isIdentifier).map(plain);

/** The trait objects in some tokens that may be the type of an `impl`. */
export function objectsOf(
	tokens: readonly Token[],
	pointers: Pointers,
): string[] {
	const found: string[] = [];
	let isInObject = false;
	for (const [i, token] of tokens.entries())
		if (token.text === "dyn") isInObject = !isPointedTo(tokens, i, pointers);
		else if (BEHIND_OBJECT.has(token.text)) isInObject = false;
		else if (isInObject && isIdentifier(token))
			found.push(objectOf(plain(token)));
	return found;
}

/** The names in some tokens. A trait object that may be the type of an `impl` has two, as `D` and `dyn D`. */
export const namesOf = (
	tokens: readonly Token[],
	pointers: Pointers,
): string[] => [...plainNamesOf(tokens), ...objectsOf(tokens, pointers)];

/** Whether a `dyn` stands alone, for a macro to put it in front of something else. */
export const hasLoneDyn = (tokens: readonly Token[]): boolean =>
	tokens.some(
		({ text }, i) =>
			text === "dyn" && BEHIND_OBJECT.has(tokens[i + 1]?.text ?? ")"),
	);
