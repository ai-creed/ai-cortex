import { behind, words } from "../std-table.js";
import { common, HOLE, peel, type Ty } from "../types.js";

export { behind, peel };

export const UNKNOWN: Ty = { k: "unknown" };
// The type of an expression that does not return. A branch of this type leaves the others to decide.
export const NEVER: Ty = { k: "unknown" };
// A type argument that the expression leaves open, such as the `T` of `None`. Another branch may decide it.
export const FREE: Ty = { k: "unknown" };

export const std = (name: string, ...args: Ty[]): Ty => ({
	k: "std",
	name,
	args,
});

export const UNIT = std("tuple");
export const BOOL = std("bool");
export const STR: Ty = { k: "ref", mut: false, to: std("str") };

const CONTAINERS = words("Option Vec VecDeque array HashSet BTreeSet");
export const SLICES = words("Vec array slice");
const INTEGERS = words("u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize");
const COUNTING = words("Range RangeInclusive RangeFrom"); // the ranges that a loop can go through
const RANGES = words(
	"Range RangeInclusive RangeFrom RangeTo RangeToInclusive RangeFull",
);

const CLOSURE = "closure@";

/** The type of the closure that starts at `start`, which no other closure has. The last of `signature` is its result. */
export const closureType = (start: number, signature: Ty[]): Ty =>
	std(`${CLOSURE}${start}`, ...signature);

const isCallable = (t: Ty): t is Ty & { k: "std" } =>
	t.k === "std" && (t.name === "fn" || t.name.startsWith(CLOSURE));

/** What a function pointer or a closure takes, and behind that what it gives; empty for any other type. */
export const fnParts = (t: Ty): Ty[] => (isCallable(t) ? t.args : []);

export const argOf = (t: Ty, at = 0): Ty =>
	t.k === "std" || t.k === "repo" ? (t.args[at] ?? UNKNOWN) : UNKNOWN;

export const settled = (t: Ty): Ty => (t === NEVER ? UNKNOWN : t);

/** `t` with what was left open now simply not known. */
export function thaw(t: Ty): Ty {
	if (t === FREE) return UNKNOWN;
	if (t.k === "ref" || t.k === "maybeRef") return { ...t, to: thaw(t.to) };
	return t.k === "std" || t.k === "repo" ? { ...t, args: t.args.map(thaw) } : t;
}

/** Two branches: what one leaves open, the other decides. */
function merge(a: Ty, b: Ty): Ty {
	if (a === NEVER || a === FREE) return b;
	if (b === NEVER || b === FREE) return a;
	const both = (args: Ty[], other: Ty[]) =>
		args.map((arg, i) => merge(arg, other[i]));
	if (a.k === "ref" && b.k === "ref" && a.mut === b.mut)
		return { ...a, to: merge(a.to, b.to) };
	if (a.k === "std" && b.k === "std" && a.name === b.name)
		if (a.args.length === b.args.length)
			return { ...a, args: both(a.args, b.args) };
	if (a.k === "repo" && b.k === "repo" && a.decl === b.decl)
		return { ...a, args: both(a.args, b.args) };
	return join([a, b]);
}

/** `merge` for whole values: two closures can only be one value as function pointers. */
function mergeValues(a: Ty, b: Ty): Ty {
	const differ = isCallable(a) && isCallable(b) && a.name !== b.name;
	return differ
		? merge(std("fn", ...a.args), std("fn", ...b.args))
		: merge(a, b);
}

export const mergeAll = (types: Ty[]): Ty =>
	types.length === 0 ? UNKNOWN : types.reduce(mergeValues);

/** What is certain of a value that has one of `types`. */
export function join(types: Ty[]): Ty {
	if (types.length === 0) return UNKNOWN;
	const live = types.filter((t) => t !== NEVER);
	return live.length === 0 ? NEVER : live.reduce(common);
}

/** The type of a value for which `cfg` picks one of `types`. */
export const oneOf = (types: Ty[]): Ty =>
	types.length === 1 ? types[0] : thaw(join(types));

/** `mergeAll` for branches or elements that `cfg` may leave out. */
export function mergeGated(entries: { gated: boolean }[], types: Ty[]): Ty {
	const always = types.filter((_, i) => !entries[i].gated);
	if (always.length === types.length) return mergeAll(types);
	const gated = types.filter((_, i) => entries[i].gated);
	if (always.length === 0) return oneOf(gated);
	const whole = mergeAll(always);
	return oneOf([whole, ...gated.map((type) => mergeValues(whole, type))]);
}

/**
 * The written type, with what the value shows for the parts written as `_`. Only those are taken from the value: a type
 * that is not known may convert the value into another one.
 */
export function fill(written: Ty, value: Ty): Ty {
	if (written === HOLE) return value;
	if (written.k === "ref" && value.k === "ref")
		return { ...written, to: fill(written.to, value.to) };
	if (
		(written.k === "std" && value.k === "std" && written.name === value.name) ||
		(written.k === "repo" && value.k === "repo" && written.decl === value.decl)
	)
		return {
			...written,
			args: written.args.map((a, i) => fill(a, value.args[i] ?? UNKNOWN)),
		};
	return written;
}

/** What a `for` loop over `t` gives. */
export function itemOf(t: Ty): Ty {
	if (t.k === "std") {
		if (CONTAINERS.has(t.name) || t.name === "Iterator" || COUNTING.has(t.name))
			return argOf(t);
		if (t.name === "HashMap" || t.name === "BTreeMap")
			return behind(std("tuple", behind(argOf(t)), behind(argOf(t, 1))));
		return UNKNOWN;
	}
	if (
		t.k === "ref" &&
		t.to.k === "std" &&
		(CONTAINERS.has(t.to.name) || t.to.name === "slice")
	) {
		const item = argOf(t.to);
		return item.k === "unknown" ? item : { k: "ref", mut: t.mut, to: item };
	}
	return t.k === "ref" || t.k === "maybeRef" ? behind(itemOf(t.to)) : UNKNOWN;
}

export const resultOfTry = (t: Ty): Ty =>
	t.k === "std" && (t.name === "Option" || t.name === "Result")
		? argOf(t)
		: UNKNOWN;

export function awaited(t: Ty): Ty {
	const future = peel(t);
	return future.k === "std" && future.name === "Future"
		? argOf(future)
		: UNKNOWN;
}

export const isInteger = (t: Ty): boolean => {
	const base = peel(t);
	return base.k === "std" && INTEGERS.has(base.name);
};

/** The type of `start..end`, or of `start..=end`, where one or both may be missing. */
export function rangeOf(
	start: Ty | undefined,
	end: Ty | undefined,
	inclusive: boolean,
): Ty {
	const ends = [start, end].filter((t) => t !== undefined).map(settled);
	if (ends.length === 0) return std("RangeFull");
	const side = ends.length === 2 ? "" : start ? "From" : "To";
	const known = ends.find((t) => t.k !== "unknown") ?? UNKNOWN;
	return std(`Range${side}${inclusive ? "Inclusive" : ""}`, known);
}

export const isRange = (t: Ty): boolean => t.k === "std" && RANGES.has(t.name);
