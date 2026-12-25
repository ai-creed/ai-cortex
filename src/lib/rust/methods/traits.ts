import type { Ways } from "../cfg.js";
import {
	type Held,
	heldIn,
	heldWith,
	oneHolds,
	type Verdict,
	waysOf,
	whether,
} from "../conditions.js";
import type { Decl } from "../declarations.js";
import { entriesOf, genericsIn } from "../lists.js";
import { scopeAt } from "../module-graph.js";
import type { Scope, TraitName } from "../modules.js";
import { nameIn } from "../nodes.js";
import {
	BLANKET_TRAITS,
	OWN_TRAITS,
	STD_TRAITS,
	SUPERTRAITS,
} from "../std-names.js";
import { PRIMITIVES, STD_CRATES } from "../prelude.js";
import { mayBeAlias } from "../std-items.js";
import { POINTERS, words } from "../std-table.js";
import {
	isTooLarge,
	limited,
	type OwnTraits,
	type Ty,
	tyKey,
	typeOf,
} from "../types.js";
import {
	type ImplHeader,
	type ImplsOfTrait,
	isParameter,
	type LooseImpl,
	type MethodIndex,
	OUTSIDE,
	targetKey,
	type TraitImpl,
	UNKNOWN,
} from "./method-index.js";
import { isOpen, mayGetTrait } from "./open.js";
import {
	isStdMethodTrait,
	refOfPath,
	repoTrait,
	stdRef,
	type BoundRef,
	type TraitRef,
} from "./trait-refs.js";

/** "unread": it rests on a type that is too large to read, so that even a single candidate is no proof. */
export type Known = Verdict | "unread";

/** What a question about a type and a trait depends on, besides the two. */
export type Env = {
	index: MethodIndex;
	held: readonly Held[]; // what holds for the call, in each module that its file is
	// The traits that a `where` clause around asks of anything but a plain parameter.
	asked: ReadonlySet<string>;
	key: string; // what tells the two apart from others
};

export const envOf = (
	index: MethodIndex,
	held: readonly Held[],
	asked: ReadonlySet<string>,
): Env => ({
	index,
	held,
	asked,
	key: `${held.map(({ key }) => key).join("\0\0")}\0\0\0${[...asked].sort()}`,
});

/** Whether what one of `ways` has to hold for is there for the call. */
export const under = (env: Env, ways: Ways): Known => whether(env.held, ways);

function declsIn(t: Ty, into: Decl[] = []): readonly Decl[] {
	switch (t.k) {
		case "repo":
			into.push(t.decl);
			for (const arg of t.args) declsIn(arg, into);
			break;
		case "std":
		case "outside":
			for (const arg of t.args) declsIn(arg, into);
			break;
		case "ref":
		case "maybeRef":
			declsIn(t.to, into);
			break;
		case "bound":
			into.push(...t.traits);
	}
	return into;
}

/** `env` for a question about code that can only be there where `decls` are. */
export function given(env: Env, decls: readonly Decl[]): Env {
	const { graph } = env.index;
	const held = decls.reduce(
		(all, { file, modPath, node }) =>
			heldWith(all, waysOf(graph, graph.files.get(file)!, modPath, node)),
		env.held,
	);
	return held === env.held ? env : envOf(env.index, held, env.asked);
}

/** `given` for the types that `type` names. */
export const givenType = (env: Env, type: Ty): Env => given(env, declsIn(type));

/**
 * Those of `list` of which one is certain to be there: each that is so by itself, or else all of them when no `cfg` leaves
 * out every one.
 */
export function certainOf<T extends { ways: Ways }>(
	env: Env,
	list: readonly T[],
): ReadonlySet<T> {
	const alone = list.filter(({ ways }) => under(env, ways) === "yes");
	if (alone.length > 0 || list.length < 2) return new Set(alone);
	const all = list.flatMap(({ ways }) => ways);
	const isCertain = env.held.every((held) => oneHolds(held, all));
	return new Set(isCertain ? list : []);
}

const RANK: Record<Known, number> = { no: 0, unread: 1, maybe: 2, yes: 3 };

export const least = (a: Known, b: Known): Known =>
	RANK[a] <= RANK[b] ? a : b;
export const most = (a: Known, b: Known): Known => (RANK[a] >= RANK[b] ? a : b);

export const isPointer = (
	t: Ty,
): t is Ty & { k: "std" } & { readonly pointer: true } =>
	t.k === "std" && POINTERS.has(t.name);

export const ref = (to: Ty, mut: boolean): Ty => ({ k: "ref", mut, to });

const DEEP = "&*";

/** Stands for `t` behind any number and kind of references. */
export const deepRef = (t: Ty): Ty => ({ k: "std", name: DEEP, args: [t] });

export const deepBase = (t: Ty): Ty | null =>
	t.k === "std" && t.name === DEEP ? t.args[0] : null;

// The source does not show how many references stand around the type, so these numbers and kinds are all tried.
const CHAINS: boolean[][] = [
	[],
	[false],
	[true],
	[false, false],
	[false, true],
	[true, false],
	[true, true],
];

export const chainsOf = (t: Ty): Ty[] =>
	CHAINS.map((muts) => muts.reduceRight<Ty>((to, mut) => ref(to, mut), t));

// A blanket impl can lead to ever larger types, and the answer for one of these depends only on the question.
const MAX_DEPTH = 16;
// Bounds that ask for several larger types each give ever more questions; only code that rustc rejects gets this far.
const BUDGET = 2000;

export function newLookup(index: MethodIndex): void {
	askingOf(index).spent = 0;
}

function depth(t: Ty): number {
	switch (t.k) {
		case "repo":
		case "std":
		case "outside":
			return 1 + Math.max(0, ...t.args.map(depth));
		case "ref":
		case "maybeRef":
			return 1 + depth(t.to);
		default:
			return 1;
	}
}

export type Closure = {
	repo: ReadonlySet<string>; // the keys of the traits
	std: ReadonlySet<string>; // the names, supertraits included
	dep: readonly TraitRef[];
	unknown: boolean; // a supertrait does not resolve
};

/** The bounds of a `dyn` type or bounded parameter, with what they bring. */
export function closureOf(
	index: MethodIndex,
	type: Ty & { k: "bound" },
): Closure {
	const repo = new Set<string>();
	const std = new Set<string>();
	const dep = new Map<string, TraitRef>();
	let unknown = false;
	const addStd = (name: string): void => {
		if (std.has(name)) return;
		std.add(name);
		for (const above of SUPERTRAITS.get(name) ?? []) addStd(above);
	};
	const add = (trait: TraitRef | null): void => {
		if (trait?.k === "std") addStd(trait.name);
		else if (trait?.k === "dep") dep.set(trait.id, trait);
		else if (trait?.k !== "repo") unknown = true;
		else if (!repo.has(trait.decl.key)) {
			repo.add(trait.decl.key);
			for (const bound of index.traits.get(trait.decl.key)?.supers ?? [])
				add(bound.trait);
		}
	};
	for (const decl of type.traits) add({ k: "repo", id: "", decl });
	for (const path of type.outside) add(refOfPath(path));
	return { repo, std, dep: [...dep.values()], unknown };
}

const UNSIZED_STD = words("str slice Path OsStr CStr");

/** Whether a type has no size. */
export function unsized(env: Env, t: Ty, seen = new Set<string>()): Known {
	switch (t.k) {
		case "std":
			return UNSIZED_STD.has(t.name) ? "yes" : "no";
		case "maybeRef":
			return unsized(env, t.to, seen) === "no" ? "no" : "maybe";
		case "bound": {
			if (t.dyn) return "yes";
			if (t.sized) return "no";
			const { dep, unknown } = closureOf(env.index, t);
			return dep.length > 0 || unknown ? "maybe" : "yes";
		}
		case "repo":
			return lastFieldUnsized(env, t, seen);
		case "unknown":
			return "maybe";
		default:
			return "no";
	}
}

/** A struct with a last field that has no size has none either. */
function lastFieldUnsized(
	env: Env,
	t: Ty & { k: "repo" },
	seen: Set<string>,
): Known {
	const { decl, args } = t;
	if (decl.kind !== "struct" || seen.has(decl.key)) return "no";
	seen.add(decl.key);
	const { graph } = env.index;
	const { source } = graph.files.get(decl.file)!;
	const body = decl.node.childForFieldName("body");
	const last = entriesOf(body, source).at(-1)?.node;
	const type =
		body?.type === "field_declaration_list"
			? last?.childForFieldName("type")
			: last;
	if (!type) return "no";
	const names = genericsIn(
		decl.node.childForFieldName("type_parameters"),
		source,
	).map(({ node }) => {
		const name = node.childForFieldName("name");
		return name ? nameIn(source, name) : "";
	});
	const generics = new Map(names.map((n, i) => [n, args[i] ?? UNKNOWN]));
	const field = typeOf(type, scopeAt(decl), t, generics, graph);
	return field.k === "unknown" ? "no" : unsized(env, field, seen);
}

type Outside = Ty & { k: "outside" };
type Bound = Ty & { k: "bound" };

const NOT_READ = "?";
const TOO_LARGE = "??";

/** What in a type only the repo, or the function around a call, has a name for. */
function ownParts(t: Ty, into = new Set<string>()): ReadonlySet<string> {
	switch (t.k) {
		case "repo":
			into.add(t.decl.key);
			for (const arg of t.args) ownParts(arg, into);
			break;
		case "std":
			if (isParameter(t)) into.add(NOT_READ);
			for (const arg of t.args) ownParts(arg, into);
			break;
		case "outside":
			for (const arg of t.args) ownParts(arg, into);
			break;
		case "ref":
		case "maybeRef":
			ownParts(t.to, into);
			break;
		case "bound":
			if (!t.dyn) into.add(tyKey(t));
			for (const trait of t.traits) into.add(trait.key);
			break;
		case "unknown":
			into.add(isTooLarge(t) ? TOO_LARGE : NOT_READ);
	}
	return into;
}

/**
 * Whether a type of another crate may be another name for `other`. It can stand for something of the repo only when it is
 * given that, as the alias `type Id<T> = T` is.
 */
function mayStandFor(outside: Outside, other: Ty): Known {
	if (other.k !== "outside" && !mayBeAlias(outside.name.split("::")))
		return "no";
	const given = ownParts(outside);
	const asked = ownParts(other);
	const known =
		given.has(TOO_LARGE) || asked.has(TOO_LARGE) ? "unread" : "maybe";
	if (given.has(NOT_READ) || given.has(TOO_LARGE)) return known;
	const isGiven = [...asked].every(
		(part) => part === NOT_READ || part === TOO_LARGE || given.has(part),
	);
	return isGiven ? known : "no";
}

/** What is known of a comparison of these types, of which one is not known. */
const unlessTooLarge = (...types: Ty[]): Known =>
	types.some((t) => isTooLarge(t.k === "maybeRef" ? t.to : t))
		? "unread"
		: "maybe";

// What std puts where a type leaves out the hasher or the allocator.
const LEFT_OUT = words("RandomState Global");

/** Whether an argument that one of two std types writes may be the one that std puts there for the other. */
const mayBeLeftOut = (t: Ty): Known =>
	t.k === "unknown" ||
	t.k === "maybeRef" ||
	t.k === "outside" ||
	(t.k === "std" && LEFT_OUT.has(t.name))
		? unlessTooLarge(t)
		: "no";

/** Whether the arguments of two types of one name are the same. */
function allOf(
	name: string | null, // of a std type
	a: readonly Ty[],
	b: readonly Ty[],
	compare: (a: Ty, b: Ty) => Known,
	gated?: ReadonlySet<number>, // the places of those that may not be there
): Known {
	if (a.length !== b.length && (name === "tuple" || name === "fn")) return "no";
	let known: Known = "yes";
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if (a[i] && b[i]) {
			const here = compare(a[i], b[i]);
			known = least(known, here === "no" && gated?.has(i) ? "maybe" : here);
		} else if (a[i] && isParameter(a[i])) compare(a[i], UNKNOWN);
		else {
			const [written, rest] = a[i] ? [a[i], b] : [b[i], a];
			// rustc infers the hasher of `HashMap::default()`, which names no argument at all.
			const isInferred = rest.some((t) => t.k === "unknown");
			known = least(
				known,
				isInferred ? unlessTooLarge(written) : mayBeLeftOut(written),
			);
		}
	}
	return known;
}

/** Whether two types of other crates are written the same way. Else one may still be another name of the other. */
const areAlike = (
	a: Outside,
	b: Outside,
	compare: (a: Ty, b: Ty) => Known,
): boolean =>
	a.name === b.name &&
	a.args.length === b.args.length &&
	allOf(null, a.args, b.args, compare) === "yes";

const isOfStd = (path: readonly string[]): boolean => STD_CRATES.has(path[0]);

/** Whether two `dyn` types name the same traits: `dyn A` and `dyn A + Send` are two types. */
function haveSameTraits(a: Bound, b: Bound): Known {
	const keys = (t: Bound): string => `${t.traits.map((d) => d.key).sort()}`;
	if (keys(a) !== keys(b)) return "no";
	const paths = (t: Bound): string =>
		`${t.outside.map((p) => (isOfStd(p) ? p.at(-1) : p.join("::"))).sort()}`;
	if (paths(a) === paths(b)) return a.lossy || b.lossy ? "maybe" : "yes";
	// Another crate may have one trait under two names.
	return [...a.outside, ...b.outside].every(isOfStd) ? "no" : "maybe";
}

// The length of an array and the kind of a pointer are not kept, and `Iterator` and `Future` stand for any type that has
// the trait.
const NOT_WHOLE = words("array pointer Iterator Future");

/** Whether two types that stand in one program are the same, as far as `Ty` tells. */
function isSame(a: Ty, b: Ty): Known {
	if (a.k === "unknown" || b.k === "unknown") return unlessTooLarge(a, b);
	if (a.k === "maybeRef" || b.k === "maybeRef") return unlessTooLarge(a, b);
	if (a.k === "outside" && b.k === "outside" && areAlike(a, b, isSame))
		return "yes";
	if (a.k === "outside") return mayStandFor(a, b);
	if (b.k === "outside") return mayStandFor(b, a);
	switch (a.k) {
		case "repo":
			return b.k === "repo" && a.decl.key === b.decl.key
				? allOf(null, a.args, b.args, isSame, a.decl.gated)
				: "no";
		case "std": {
			if (b.k !== "std" || a.name !== b.name) return "no";
			const known = allOf(a.name, a.args, b.args, isSame);
			return NOT_WHOLE.has(a.name) ? least(known, "maybe") : known;
		}
		case "ref":
			return b.k === "ref" && a.mut === b.mut ? isSame(a.to, b.to) : "no";
		case "bound":
			if (b.k !== "bound" || a.dyn !== b.dyn) return "no";
			if (a.dyn) return haveSameTraits(a, b);
			if (a.opaque !== b.opaque) return "no";
			// Two functions may return one type, and one function two.
			if (a.opaque) return tyKey(a) === tyKey(b) ? "maybe" : "no";
			// One without either is the `Self` of the trait around.
			return a.generic === b.generic && a.place === b.place ? "yes" : "no";
	}
}

export type Bindings = Map<string, Ty>;

/** Whether `pattern`, the target of an `impl`, has the shape of `actual`, and what its parameters then stand for. */
export function match(pattern: Ty, actual: Ty, into: Bindings): Known {
	if (isParameter(pattern)) {
		const name = pattern.name.slice(1);
		const before = into.get(name);
		if (before) return isSame(before, actual);
		into.set(name, actual);
		return actual.k === "maybeRef" ? "maybe" : "yes";
	}
	if (pattern.k === "unknown" || actual.k === "unknown")
		return unlessTooLarge(pattern, actual);
	if (actual.k === "maybeRef" || pattern.k === "maybeRef")
		return unlessTooLarge(pattern, actual);
	if (pattern.k === "outside" && actual.k === "outside") {
		const found = new Map(into);
		if (areAlike(pattern, actual, (a, b) => match(a, b, found))) {
			for (const [name, type] of found) into.set(name, type);
			return "yes";
		}
	}
	if (pattern.k === "outside") return mayStandFor(pattern, actual);
	if (actual.k === "outside") return mayStandFor(actual, pattern);
	const all = (
		name: string | null,
		a: Ty[],
		b: Ty[],
		gated?: ReadonlySet<number>,
	): Known => allOf(name, a, b, (one, other) => match(one, other, into), gated);
	switch (pattern.k) {
		case "repo":
			return actual.k === "repo" && actual.decl.key === pattern.decl.key
				? all(null, pattern.args, actual.args, pattern.decl.gated)
				: "no";
		case "std":
			return actual.k === "std" && actual.name === pattern.name
				? all(pattern.name, pattern.args, actual.args)
				: "no";
		case "ref":
			return actual.k === "ref" && actual.mut === pattern.mut
				? match(pattern.to, actual.to, into)
				: "no";
		case "bound":
			return actual.k === "bound" && actual.dyn && pattern.dyn
				? haveSameTraits(pattern, actual)
				: "no";
	}
}

/** `type` with each parameter replaced by what `bound` has for it. */
export function substitute(type: Ty, bound: ReadonlyMap<string, Ty>): Ty {
	const replace = (t: Ty): Ty => {
		if (isParameter(t)) return bound.get(t.name.slice(1)) ?? UNKNOWN;
		if (t.k === "ref") return ref(replace(t.to), t.mut);
		return t.k === "repo" || t.k === "std" || t.k === "outside"
			? { ...t, args: t.args.map(replace) }
			: t;
	};
	return limited(replace(type));
}

/** Whether what an `impl` writes as its target cannot name the type at all. */
function isNotNamed({ words }: Pick<ImplHeader, "words">, type: Ty): boolean {
	// For a type parameter rustc looks at the bounds alone.
	if (type.k === "bound" && !type.dyn) return true;
	if (words === null) return false;
	switch (type.k) {
		case "repo":
			return !words.has(type.decl.name);
		case "std":
			return !words.has(type.name);
		case "ref":
			return !words.has("&");
		case "bound":
			return !words.has("dyn");
		default:
			return false;
	}
}

const holds = (env: Env, type: Ty, bound: BoundRef): Known =>
	bound.trait ? hasTraitRef(env, type, bound.trait, bound.args) : "maybe";

/** Whether no type parameter can stand in the type. */
const isPlain = (t: Ty): boolean =>
	t.k === "std" && (t.name === "String" || PRIMITIVES.has(t.name));

/** Whether an `impl` that is there covers a type. */
export function covers(env: Env, impl: ImplHeader, type: Ty): Known {
	const bound: Bindings = new Map();
	if (impl.target.k === "unknown" && isNotNamed(impl, type)) return "no";
	if (impl.generic && isPlain(type)) return "no";
	let known = match(impl.target, type, bound);
	if (known === "no") return known;
	if (impl.fixed) known = least(known, "maybe");
	for (const [name, param] of impl.params) {
		const stands = bound.get(name);
		if (!stands) {
			if (param.bounds.length > 0) known = least(known, "maybe");
			continue;
		}
		if (param.sized) {
			const none = unsized(env, stands);
			if (none === "yes") return "no";
			// A type that is not known is taken to have a size, or the `impl` would fit nothing for sure.
			if (none === "maybe" && stands.k !== "unknown")
				known = least(known, "maybe");
		}
		for (const needed of param.bounds) {
			known = least(known, holds(env, stands, needed));
			if (known === "no") return known;
		}
	}
	for (const { subject, bounds } of impl.predicates) {
		const stands = substitute(subject, bound);
		for (const needed of bounds) {
			known = least(
				known,
				stands.k === "unknown"
					? unlessTooLarge(stands)
					: holds(env, stands, needed),
			);
			if (known === "no") return known;
		}
	}
	return known;
}

/** Whether an `impl` is there and covers a type. */
export function fits(env: Env, impl: ImplHeader, type: Ty): Known {
	const isThere = under(env, impl.ways);
	return isThere === "no" ? "no" : least(isThere, covers(env, impl, type));
}

/**
 * The impls of `list` that may cover a type. `sure`: those of which one is certain to do so. Impls of one trait do not
 * overlap, so where each has the trait to itself, no other one can then hold.
 */
export function covering<T extends ImplHeader>(
	env: Env,
	list: readonly T[],
	type: Ty,
): { impls: { impl: T; fit: Known }[]; sure: ReadonlySet<T> } {
	const impls = list.flatMap((impl) => {
		if (under(env, impl.ways) === "no") return [];
		const fit = covers(env, impl, type);
		return fit === "no" ? [] : [{ impl, fit }];
	});
	const whole = impls.filter(({ fit }) => fit === "yes");
	return {
		impls,
		sure: certainOf(
			env,
			whole.map(({ impl }) => impl),
		),
	};
}

/** Whether an `impl` may cover `base` behind more references than are tried one by one. */
export function fitsDeep(env: Env, impl: ImplHeader, base: Ty): Known {
	let target = impl.target;
	let refs = 0;
	while (target.k === "ref") {
		target = target.to;
		refs++;
	}
	if (target.k === "unknown") return isNotNamed(impl, base) ? "no" : "maybe";
	if (target.k === "outside") return mayStandFor(target, base);
	if (isParameter(target)) {
		const needed = impl.params.get(target.name.slice(1))?.bounds ?? [];
		const mayHold = (bound: BoundRef) =>
			[...chainsOf(base), deepRef(base)].some(
				(t) => holds(env, t, bound) !== "no",
			);
		return needed.every(mayHold) ? "maybe" : "no";
	}
	return refs > 1 && fits(env, { ...impl, target }, base) !== "no"
		? "maybe"
		: "no";
}

/** The impls of a trait that may cover the type, or all that may cover anything. */
export function implsFor(
	env: Env,
	trait: TraitRef,
	type: Ty,
): readonly TraitImpl[] {
	const own = env.index.traitImpls.byTrait.get(trait.id);
	return own ? implsAmong(own, type) : [];
}

/** Those of a list of impls that may cover the type. */
export function implsAmong(
	{ all, byTarget }: ImplsOfTrait,
	type: Ty,
): readonly TraitImpl[] {
	if (all.length === 0) return all;
	const key = targetKey(type);
	if (key === null || key === OUTSIDE || deepBase(type)) return all;
	return [key, OUTSIDE, "*"].flatMap((k) => byTarget.get(k) ?? []);
}

/** The type that is left without the references and pointers around it. */
export function core(t: Ty): Ty {
	if (t.k === "ref" || t.k === "maybeRef") return core(t.to);
	const base = deepBase(t);
	if (base) return core(base);
	return isPointer(t) ? core(t.args[0] ?? UNKNOWN) : t;
}

/** Whether the source shows what an `impl` is for. Else its header may be another name of the type. */
export function isRead({ target }: ImplHeader): boolean {
	const { k } = core(target);
	return k !== "unknown" && k !== "outside";
}

/** Whether the source shows that the type does not have the trait, when nothing shows that it does. */
function isRuledOut(env: Env, type: Ty, trait: TraitRef): boolean {
	const { index } = env;
	const base = core(type);
	if (base.k === "unknown") return false;
	if (trait.k !== "repo" && trait.k !== "std") return false;
	const name = trait.k === "repo" ? trait.decl.name : trait.name;
	const isOpenType = base.k === "repo" && mayGetTrait(index, base.decl, name);
	if (trait.k === "repo") return !isOpen(index, trait.decl) && !isOpenType;
	if (trait.name === "Copy" || trait.name === "Default")
		return (type.k === "repo" || deepBase(type)?.k === "repo") && !isOpenType;
	if (!isStdMethodTrait(trait)) return false;
	if (base.k === "repo") return !isOpenType;
	if (base.k !== "bound") return false;
	const closure = closureOf(index, base);
	return (
		closure.dep.length === 0 &&
		!closure.unknown &&
		!(
			base.dyn &&
			[...closure.std].some((name) => (STD_TRAITS.get(name)?.size ?? 0) > 0)
		)
	);
}

/** Whether a loose `impl` of the trait may cover the type. */
function hasLoose(env: Env, type: Ty, trait: TraitRef): boolean {
	const name =
		trait.k === "repo"
			? trait.decl.name
			: trait.k === "std"
				? trait.name
				: null;
	if (name === null) return false;
	return (env.index.looseTraits.get(name) ?? []).some((impl) =>
		[type, core(type)].some((t) => mayBeLoose(impl, t)),
	);
}

export function mayBeLoose(
	impl: Omit<LooseImpl, "methods">,
	type: Ty,
): boolean {
	// Only a type of the repo has impls without a trait.
	if (impl.traits.size === 0 && type.k !== "repo" && type.k !== "bound")
		return false;
	return impl.target.k === "unknown"
		? !isNotNamed(impl, type)
		: match(impl.target, type, new Map()) !== "no";
}

type Asking = {
	open: Map<string, number>; // the questions that are being asked, by their depth
	low: number; // the depth of the outermost question that an answer since has run into
	known: Map<string, Known>;
	spent: number; // the questions evaluated for the lookup at hand
};

function askingOf(index: MethodIndex): Asking {
	let asking = index.cache.get("asking") as Asking | undefined;
	if (!asking) {
		asking = { open: new Map(), low: Infinity, known: new Map(), spent: 0 };
		index.cache.set("asking", asking);
	}
	return asking;
}

/**
 * Whether a type has a trait. A question that is already being asked counts as no inside itself. `aside`: leave out the
 * repo's impls of this trait for the type itself.
 */
export function hasTraitRef(
	env: Env,
	type: Ty,
	trait: TraitRef,
	args = false,
	aside = false,
): Known {
	const asking = askingOf(env.index);
	const key = `${tyKey(type, true)}\0${trait.id}\0${aside}\0${env.key}`;
	let known = asking.known.get(key);
	if (known === undefined) {
		const above = asking.open.get(key);
		if (above !== undefined) {
			asking.low = Math.min(asking.low, above);
			return "no";
		}
		if (depth(type) > MAX_DEPTH) return "maybe";
		if (++asking.spent > BUDGET) {
			// Nothing that rests on this answer is kept, because another lookup may get further.
			asking.low = -1;
			return "maybe";
		}
		const at = asking.open.size;
		const outer = asking.low;
		asking.low = Infinity;
		asking.open.set(key, at);
		try {
			known = evaluate(env, type, trait, aside);
		} finally {
			asking.open.delete(key);
		}
		// An answer that rests on a question around it is only that question's to keep.
		if (asking.low >= at) asking.known.set(key, known);
		asking.low = Math.min(outer, asking.low < at ? asking.low : Infinity);
	}
	return args ? least(known, "maybe") : known;
}

const UNSIZED_GIVEN = words("Borrow BorrowMut Any ToString");

/** Whether a bound or a derive gives the type the trait. */
function byHeader(env: Env, type: Ty, trait: TraitRef): Known {
	let known: Known = "no";
	if (type.k === "bound") {
		const closure = closureOf(env.index, type);
		const isBound =
			trait.k === "repo"
				? closure.repo.has(trait.decl.key)
				: trait.k === "std"
					? closure.std.has(trait.name)
					: closure.dep.some((dep) => dep.id === trait.id);
		if (isBound) known = "yes";
	}
	if (trait.k !== "std") return known;
	const { name } = trait;
	if (type.k === "repo") {
		for (const derive of env.index.derives.get(type.decl.key) ?? []) {
			if (derive.name !== name && !(name === "Clone" && derive.name === "Copy"))
				continue;
			// A derive on a generic type needs the trait for each type argument.
			const each = (derive.generic ? type.args : []).reduce<Known>(
				(all, arg) => least(all, hasTraitRef(env, arg, trait)),
				under(env, derive.ways),
			);
			known = most(known, each);
		}
	}
	return known;
}

/** What std gives a reference or pointer, and what that leads to. */
function pointerTraits(type: Ty): { own?: OwnTraits; inner: Ty } {
	if (type.k === "ref")
		return { own: OWN_TRAITS.get(type.mut ? "&mut" : "&"), inner: type.to };
	return isPointer(type)
		? { own: OWN_TRAITS.get(type.name), inner: type.args[0] ?? UNKNOWN }
		: { inner: UNKNOWN };
}

/** Whether the source shows where a type gets the trait from, if the bounds there hold. */
export function isShown(env: Env, type: Ty, trait: TraitRef): boolean {
	if (byHeader(env, type, trait) !== "no") return true;
	const hasImpl = implsFor(env, trait, type).some(
		(impl) => isRead(impl) && fits(env, impl, type) !== "no",
	);
	if (hasImpl) return true;
	if (trait.k !== "std") return false;
	const { name } = trait;
	const { own, inner } = pointerTraits(type);
	if (own?.always.includes(name) || own?.maybe.includes(name)) return true;
	if (own?.whenInner.includes(name) && isShown(env, inner, trait)) return true;
	return [...BLANKET_TRAITS].some(
		([premise, given]) =>
			given.includes(name) &&
			(premise === "*" || isShown(env, type, stdRef(premise))),
	);
}

/** What std gives the trait for without an `impl` in the repo: derives, bounds, pointers and blanket impls. */
function fromStd(env: Env, type: Ty, trait: TraitRef): Known {
	let known = byHeader(env, type, trait);
	if (trait.k !== "std") return known;
	const { name } = trait;
	const { own, inner } = pointerTraits(type);
	if (own) {
		if (own.always.includes(name)) known = "yes";
		else if (own.maybe.includes(name)) known = most(known, "maybe");
		else if (own.whenInner.includes(name)) {
			const has = hasTraitRef(env, inner, trait);
			const whole = type.k === "ref" || unsized(env, inner) === "no";
			known = most(known, whole ? has : least(has, "maybe"));
		}
	}
	const none = UNSIZED_GIVEN.has(name) ? "no" : unsized(env, type);
	if (none === "yes") return known;
	const cap: Known = none === "maybe" ? "maybe" : "yes";
	for (const [premise, given] of BLANKET_TRAITS) {
		if (!given.includes(name)) continue;
		const has =
			premise === "*" ? "yes" : hasTraitRef(env, type, stdRef(premise));
		known = most(known, least(has, cap));
	}
	return known;
}

/** `hasTraitRef` for `deep`, which never has a trait for sure. */
function mayHaveDeep(
	env: Env,
	base: Ty,
	trait: TraitRef,
	aside: boolean,
): boolean {
	const fitsOne =
		!aside &&
		implsFor(env, trait, deepRef(base)).some(
			(impl) => fitsDeep(env, impl, base) !== "no",
		);
	if (fitsOne) return true;
	if (trait.k !== "std") return false;
	const mayBe = (t: Ty, asked: TraitRef) => hasTraitRef(env, t, asked) !== "no";
	for (const own of [OWN_TRAITS.get("&")!, OWN_TRAITS.get("&mut")!]) {
		if (own.always.includes(trait.name) || own.maybe.includes(trait.name))
			return true;
		if (
			own.whenInner.includes(trait.name) &&
			chainsOf(base).some((t) => mayBe(t, trait))
		)
			return true;
	}
	return [...BLANKET_TRAITS].some(
		([premise, given]) =>
			given.includes(trait.name) &&
			(premise === "*" || mayBe(deepRef(base), stdRef(premise))),
	);
}

function evaluate(env: Env, type: Ty, trait: TraitRef, aside: boolean): Known {
	if (type.k === "unknown") return unlessTooLarge(type);
	if (trait.k === "std" && trait.name === "Sized") {
		const none = unsized(env, type);
		return none === "yes" ? "no" : none === "maybe" ? "maybe" : "yes";
	}
	const base = deepBase(type);
	let known: Known = "no";
	if (base) {
		if (mayHaveDeep(env, base, trait, aside)) known = "maybe";
	} else {
		if (!aside) {
			const some: TraitImpl[] = [];
			for (const impl of implsFor(env, trait, type)) {
				const isThere = under(env, impl.ways);
				if (isThere === "no") continue;
				const fit = covers(env, impl, type);
				if (fit === "yes") some.push(impl);
				known = most(known, least(isThere, fit));
				if (known === "yes") return known;
			}
			if (certainOf(env, some).size > 0) return "yes";
		}
		known = most(known, fromStd(env, type, trait));
	}
	if (known === "yes") return known;
	if (known === "no" && !isRuledOut(env, type, trait)) known = "maybe";
	if (env.asked.has(trait.id) || hasLoose(env, type, trait))
		known = most(known, "maybe");
	return known;
}

/** Whether a type has a trait, seen from a call in `scope`. `args`: the bound that asks has arguments. */
export function hasTrait(
	index: MethodIndex,
	type: Ty,
	{ trait, args }: { trait: TraitName; args: boolean },
	scope: Scope,
	aside = false,
): Known {
	const held = heldIn(index.graph, scope);
	const env = givenType(envOf(index, held, new Set()), type);
	newLookup(index);
	const ref = "decl" in trait ? repoTrait(trait.decl) : refOfPath(trait.path);
	return hasTraitRef(env, type, ref, args, aside);
}
