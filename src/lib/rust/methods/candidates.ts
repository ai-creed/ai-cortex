import { eitherOf, opposite, type Ways } from "../cfg.js";
import { ALWAYS } from "../conditions.js";
import type { Decl } from "../declarations.js";
import { bothOf, isLikelyAbsent } from "../module-lookup.js";
import {
	canSee,
	meaningsOf,
	repoTraitsIn,
	type Scope,
	traitScope,
} from "../modules.js";
import { placeOf, type TraitName } from "../module-graph.js";
import {
	OWN_TRAITS,
	STD_DYN_METHODS,
	STD_SELF_METHODS,
	STD_TRAITS,
	STD_UNSTABLE,
} from "../std-names.js";
import { words } from "../std-table.js";
import type { SelfForm, Ty } from "../types.js";
import { isDeclaredByMacro } from "./aliases.js";
import {
	type Dependencies,
	dependenciesOf,
	isListed,
	tableOf,
} from "./dependencies.js";
import {
	type Form,
	inherentKey,
	type LooseImpl,
	type Method,
	type MethodIndex,
	SELF_SHAPES,
	type TraitImpl,
	UNKNOWN,
} from "./method-index.js";
import {
	filledOutside,
	isGivenToMacro,
	mayBeFilled,
	mayGetMethod,
	mayObjectGetMethod,
} from "./open.js";
import {
	lastName,
	repoTrait,
	stdRef,
	traitNameOf,
	type TraitRef,
} from "./trait-refs.js";
import {
	certainOf,
	closureOf,
	core,
	covering,
	covers,
	type Env,
	fits,
	fitsDeep,
	given,
	hasTraitRef,
	implsAmong,
	implsFor,
	match,
	isPointer,
	isRead,
	isShown,
	type Known,
	least,
	mayBeLoose,
	substitute,
	under,
} from "./traits.js";

export type Candidate = {
	target: Decl[] | "outside" | "unknown";
	known: Exclude<Known, "no">;
	inherent: boolean;
	trait: string | null; // the id of the trait, for a trait method
	std: boolean; // std is the source of it
	shown: boolean; // the source shows that the type has the trait, as far as its bounds hold
	// A method that the source does not show, and what may have it.
	unseen?: "dependency" | "macro" | "std";
	receiver: Ty; // the type that has the method
	dispatch: boolean; // the source does not say which type runs
};

export type Query = {
	env: Env;
	name: string;
	scope: Scope;
	around: readonly TraitName[]; // of the `impl` and the traits around the call
	traits?: InScope[];
	dependencies?: Dependencies;
};

type InScope = { ref: TraitRef; in: "in" | "unknown" };

/** Whether two names stand for the same trait of the repo or of std. */
function isSameTrait(a: TraitName, b: TraitName): boolean {
	if ("decl" in a) return "decl" in b && a.decl.key === b.decl.key;
	return (
		"path" in b &&
		a.path.at(-1) === b.path.at(-1) &&
		a.path.at(-2) === b.path.at(-2)
	);
}

export function inScope(
	query: Query,
	trait: TraitRef,
): "in" | "out" | "unknown" {
	// A path that does not resolve may be any trait.
	if (trait.k === "unknown") return "unknown";
	const { env, scope, around } = query;
	const name = traitNameOf(trait);
	// rustc has the trait of the `impl` or trait around in scope there.
	if (around.some((other) => isSameTrait(other, name))) return "in";
	const { cache, graph } = env.index;
	const key = `scope\0${placeOf(scope)}\0${env.key}\0${trait.id}`;
	let answer = cache.get(key) as "in" | "out" | "unknown" | undefined;
	if (!answer) {
		answer = traitScope(graph, scope, name);
		cache.set(key, answer);
	}
	return answer;
}

export function dependencies(query: Query): Dependencies {
	query.dependencies ??= dependenciesOf(
		query.env.index,
		query.scope,
		query.name,
	);
	return query.dependencies;
}

/** The repo traits that a macro may add any method to. */
function openTraits(index: MethodIndex): TraitRef[] {
	let found = index.cache.get("openTraits") as TraitRef[] | undefined;
	if (!found) {
		found = [...index.traits.values()]
			.filter((info) => info.anyMethod)
			.map(({ decls: [decl] }) => ({
				k: "repo" as const,
				id: `r:${decl.key}`,
				decl,
			}));
		index.cache.set("openTraits", found);
	}
	return found;
}

/** The traits that are or may be in scope and may have the method. */
export function traitsFor(query: Query): InScope[] {
	if (query.traits) return query.traits;
	const { env, scope, around, name } = query;
	const { index } = env;
	const named = index.named.get(name) ?? new Map<string, TraitRef>();
	const found = new Map<string, TraitRef>();
	const brought = repoTraitsIn(index.graph, scope);
	const repo = [
		...brought.decls,
		...around.flatMap((t) => ("decl" in t ? [t.decl] : [])),
	];
	for (const decl of repo) {
		const trait = named.get(`r:${decl.key}`);
		if (trait) found.set(trait.id, trait);
	}
	// The repo may have thousands of traits, so they are listed only when an import may bring any of them.
	for (const trait of named.values())
		if (trait.k !== "repo" || brought.any) found.set(trait.id, trait);
	for (const { trait } of dependencies(query).traits)
		found.set(trait.id, trait);
	for (const trait of openTraits(index)) found.set(trait.id, trait);
	query.traits = [...found.values()].flatMap((trait) => {
		const where = inScope(query, trait);
		return where === "out" ? [] : [{ ref: trait, in: where }];
	});
	return query.traits;
}

/** The types whose methods are looked at in a place, each with how `self` then has to be written. */
export function views(place: Ty): [Ty, string][] {
	const found: [Ty, string][] = [[place, "Self"]];
	let type = place;
	let before = "";
	let after = "";
	while (type.k === "ref" || isPointer(type)) {
		if (type.k === "ref") {
			before += type.mut ? "&mut " : "&";
			type = type.to;
		} else {
			before += `${type.name}<`;
			after = `>${after}`;
			type = type.args[0] ?? UNKNOWN;
		}
		found.push([type, `${before}Self${after}`]);
	}
	return found;
}

const isWrapped = (shape: string): boolean => shape.includes("<");

/** Whether a method with this `self` is one that the view asks for. */
function formFits(form: Form, shape: string): Known {
	if (form === shape) return "yes";
	// What is not one of the plain forms may be any wrapper.
	return form === "other" && isWrapped(shape) ? "maybe" : "no";
}

const tableFits = (form: SelfForm | undefined, shape: string): Known =>
	form ? formFits(SELF_SHAPES[form], shape) : "no";

const knownOf = (sure: boolean, fit?: Known): Candidate["known"] =>
	sure ? "yes" : fit === "unread" ? fit : "maybe";

type Found = Pick<Candidate, "target" | "inherent" | "unseen"> & {
	sure?: boolean;
	fit?: Known; // of the type to what gives the method
	dispatch?: boolean;
	std?: boolean;
	shown?: boolean;
	trait?: string;
};

const candidate = (
	receiver: Ty,
	{
		sure = false,
		fit,
		dispatch = false,
		std = false,
		shown = true,
		trait,
		...found
	}: Found,
): Candidate => ({
	...found,
	known: knownOf(sure, fit),
	dispatch,
	std,
	shown,
	trait: trait ?? null,
	receiver,
});

/** The methods of an inherent `impl`, of a repo type or of `dyn Port`. */
export function implMethods(
	query: Query,
	type: Ty,
	shape: string | null,
): { method: Method; known: Known }[] {
	const { env, name } = query;
	const { index } = env;
	const impls =
		type.k === "repo"
			? (index.inherent.get(inherentKey(type.decl, name)) ?? [])
			: type.k === "bound" && type.dyn && type.traits.length === 1
				? (index.dynInherent.get(`r:${type.traits[0].key}`) ?? [])
				: [];
	const found = impls.flatMap((impl) => {
		const methods = impl.methods.get(name);
		if (!methods) return [];
		// `dyn Port` and `dyn Port + Send` are two types, each with its own impls.
		const isDyn = match(impl.target, type, new Map());
		const fit =
			type.k === "repo"
				? covers(env, impl, type)
				: least(isDyn, impl.fixed ? "maybe" : "yes");
		if (fit === "no") return [];
		return methods.flatMap((method) => {
			const form = shape === null ? "yes" : formFits(method.form, shape);
			// rustc passes over a method that the call cannot see.
			if (
				form === "no" ||
				under(env, method.ways) === "no" ||
				!canSee(index.graph, query.scope, method.decl)
			)
				return [];
			return [{ method, known: least(fit, form) }];
		});
	});
	const whole = found.filter(({ known }) => known === "yes");
	const sure = certainOf(
		env,
		whole.map(({ method }) => method),
	);
	return found.map(({ method, known }) => ({
		method,
		known: knownOf(sure.has(method), known),
	}));
}

export const inherentOf = (
	query: Query,
	type: Ty,
	shape: string | null,
): Candidate[] =>
	implMethods(query, type, shape).map(({ method, known }) =>
		candidate(type, {
			target: [method.decl],
			sure: known === "yes",
			fit: known,
			inherent: true,
		}),
	);

/**
 * Whether a repo `impl` of the std trait writes the method for a type that may have the other bounds too: then it may run
 * in place of std's.
 */
function writesStd(
	env: Env,
	trait: string,
	name: string,
	bounds: ReadonlySet<string>,
): boolean {
	const impls = env.index.written.byTrait.get(`s:${trait}`) ?? [];
	return impls.some(
		({ written, target }) =>
			written.has(name) &&
			(target.k !== "repo" ||
				[...bounds].every((key) => {
					const [decl] = env.index.traits.get(key)?.decls ?? [];
					// The parameters of the `impl` stand for any type.
					const any = substitute(target, new Map());
					return !decl || hasTraitRef(env, any, repoTrait(decl)) !== "no";
				})),
	);
}

// The methods without a body of the traits of std that have others with one.
const STD_REQUIRED = words(
	"BufRead.fill_buf BufRead.consume BuildHasher.build_hasher Clone.clone DoubleEndedIterator.next_back Drop.drop Extend.extend GlobalAlloc.alloc GlobalAlloc.dealloc Hasher.finish Hasher.write Iterator.next Ord.cmp PartialEq.eq PartialOrd.partial_cmp RangeBounds.start_bound RangeBounds.end_bound Read.read Seek.seek ToOwned.to_owned Wake.wake fmt::Write.write_str io::Write.write io::Write.flush",
);

/** Whether every impl of a trait of std writes the method. The only method of a trait has no body in std. */
const isRequired = (trait: string, name: string): boolean =>
	STD_REQUIRED.has(`${trait}.${name}`) || STD_TRAITS.get(trait)?.size === 1;

/**
 * A method that the trait itself gives: of its `repo` declaration, else outside. `isThere`: whether one that takes `self`
 * as asked is there whatever `cfg` decides.
 */
function traitMethod(
	{ env, name }: Query,
	trait: TraitRef,
	shape: string | null,
	needsBody: boolean,
): { target: Candidate["target"]; isThere: boolean } {
	if (trait.k !== "repo") return { target: "outside", isThere: true };
	const methods = (
		env.index.traits.get(trait.decl.key)?.methods.get(name) ?? []
	).filter(
		({ decl, ways }) =>
			(!needsBody || decl.node.type === "function_item") &&
			under(env, ways) !== "no",
	);
	// Without a body the method that runs is in an `impl` that the source does not show.
	if (methods.length === 0) return { target: "unknown", isThere: false };
	const asked = methods.filter(
		({ form }) => shape === null || formFits(form, shape) === "yes",
	);
	return {
		target: methods.map((m) => m.decl),
		isThere: certainOf(env, asked).size > 0,
	};
}

/** The methods that the bounds of a `dyn` type or bounded parameter give it, which need no import. */
export function boundMethods(
	query: Query,
	type: Ty & { k: "bound" },
	shape: string | null,
): Candidate[] {
	const { env, name, scope } = query;
	const { index } = env;
	const closure = closureOf(index, type);
	const found: Candidate[] = [];
	const formOf = (form: Form): Known =>
		shape === null ? "yes" : formFits(form, shape);
	for (const key of closure.repo) {
		const info = index.traits.get(key);
		if (!info) continue;
		const where = type.opaque ? inScope(query, repoTrait(info.decls[0])) : "in";
		if (where === "out") continue;
		const methods = (info.methods.get(name) ?? []).filter(
			({ form, ways }) => formOf(form) !== "no" && under(env, ways) !== "no",
		);
		const sure = certainOf(
			env,
			methods.filter(({ form }) => formOf(form) === "yes"),
		);
		for (const method of methods)
			found.push(
				candidate(type, {
					target: [method.decl],
					sure: where === "in" && sure.has(method),
					inherent: true,
					trait: `r:${info.decls[0].key}`,
					dispatch: true,
				}),
			);
	}
	for (const trait of closure.std) {
		const table = STD_TRAITS.get(trait)?.get(name);
		const form =
			shape === null ? (table ? "yes" : "no") : tableFits(table, shape);
		const where = type.opaque ? inScope(query, stdRef(trait)) : "in";
		if (form === "no" || where === "out") continue;
		// A call on a type parameter is one of the trait's method, whatever `impl` runs. Behind a `dyn` or `impl` type that
		// the repo makes, or a supertrait of a repo trait, a repo `impl` may be the one that runs. Every method of `Error`
		// has a body in std, and that is what such a call is taken to name.
		const written =
			(closure.repo.size > 0 || (!type.generic && trait !== "Error")) &&
			writesStd(env, trait, name, closure.repo);
		found.push(
			candidate(type, {
				target: written ? "unknown" : "outside",
				sure:
					where === "in" &&
					form === "yes" &&
					(written || !STD_UNSTABLE.has(`${trait}.${name}`)),
				inherent: true,
				std: true,
				trait: `s:${trait}`,
			}),
		);
	}
	let hidden = closure.unknown;
	for (const dep of closure.dep) {
		if (dep.k !== "dep") continue;
		const [crate] = dep.path;
		const table = tableOf(index, scope, crate)?.traits.get(dep.path.at(-1)!);
		if (!table) hidden = true;
		const impls = index.written.byTrait.get(dep.id) ?? [];
		const written = impls.flatMap((impl) => impl.written.get(name) ?? []);
		const forms = [
			...(table?.get(name) ? [tableFits(table.get(name), shape ?? "")] : []),
			...written.map((m) => formOf(m.form)),
		];
		if (shape === null ? forms.length === 0 : !forms.includes("yes")) continue;
		found.push(
			candidate(type, {
				target: written.length > 0 ? "unknown" : "outside",
				sure: true,
				inherent: true,
				trait: dep.id,
			}),
		);
	}
	if (hidden)
		found.push(
			candidate(type, {
				target: "outside",
				inherent: true,
				unseen: "dependency",
			}),
		);
	return found;
}

/** The methods of `type` itself: of its inherent impls, its bounds, or of a pointer. */
function inherentCandidates(
	query: Query,
	type: Ty,
	shape: string,
): Candidate[] {
	const { name } = query;
	if (type.k === "repo") return inherentOf(query, type, shape);
	if (type.k === "bound")
		return [
			...boundMethods(query, type, shape),
			...inherentOf(query, type, shape),
		];
	if (!isPointer(type)) return [];
	const own = OWN_TRAITS.get(type.name)!;
	const outside = (sure: boolean) =>
		candidate(type, {
			target: "outside",
			sure,
			inherent: true,
			std: true,
		});
	if (tableFits(own.methods.get(name), shape) === "yes") return [outside(true)];
	return tableFits(own.maybeMethods.get(name), shape) === "no"
		? []
		: [outside(false)];
}

/** What the trait declares for `self` of the method, or null when it does not declare it. */
export function declaredForms(
	query: Query,
	trait: TraitRef,
): { form: Form; ways: Ways }[] | null {
	const { env, name } = query;
	const table = (form: SelfForm | undefined) =>
		form ? [{ form: SELF_SHAPES[form], ways: ALWAYS }] : null;
	if (trait.k === "repo")
		return env.index.traits.get(trait.decl.key)?.methods.get(name) ?? null;
	if (trait.k === "std") return table(STD_TRAITS.get(trait.name)?.get(name));
	// A trait of a dependency that was not read declares at least what an `impl` of it writes.
	const read = dependencies(query).traits.find((t) => t.trait.id === trait.id);
	const forms = [
		...(read ? [SELF_SHAPES[read.form]] : []),
		...writtenForms(env.index, trait, name),
	];
	return forms.length > 0
		? [...new Set(forms)].map((form) => ({ form, ways: ALWAYS }))
		: null;
}

/** The forms in which impls of a trait write the method. */
function writtenForms(
	index: MethodIndex,
	trait: TraitRef,
	name: string,
): ReadonlySet<Form> {
	const key = `written\0${trait.id}\0${name}`;
	let forms = index.cache.get(key) as Set<Form> | undefined;
	if (!forms) {
		forms = new Set(
			index.written.byTrait
				.get(trait.id)
				?.flatMap((impl) => (impl.written.get(name) ?? []).map((m) => m.form)),
		);
		index.cache.set(key, forms);
	}
	return forms;
}

const best = (all: Known[]): Known =>
	all.includes("yes") ? "yes" : all.includes("maybe") ? "maybe" : "no";

/** How well `self` of one of these methods fits the view. */
const bestForm = (
	methods: readonly { form: Form }[],
	shape: string | null,
): Known =>
	shape === null
		? methods.length > 0
			? "yes"
			: "no"
		: best(methods.map(({ form }) => formFits(form, shape)));

/** Whether an impl of the trait may leave the method out, because the trait has a body for it. */
function hasDefault(
	index: MethodIndex,
	trait: TraitRef,
	name: string,
): boolean {
	if (trait.k === "repo")
		return index.traits.get(trait.decl.key)?.defaults.has(name) ?? false;
	return trait.k !== "std" || !isRequired(trait.name, name);
}

/** The methods of the name that an impl of a trait writes, but for those that cannot be there with the call. */
const writtenIn = ({ env, name }: Query, impl: TraitImpl): Method[] =>
	(impl.written.get(name) ?? []).filter(
		({ ways }) => under(env, ways) !== "no",
	);

/** What an impl may run for a method. `isSure`: it does so wherever one of `ways` holds. */
type Run = {
	target: Candidate["target"];
	isDefault: boolean;
	isSure: boolean;
	ways: Ways;
};

/**
 * What an impl of a trait may run for the method: its own, and where `cfg` may leave its own out, that of a macro in it
 * or the default.
 */
function runsOf(
	query: Query,
	trait: TraitRef,
	impl: TraitImpl,
	shape: string | null,
): Run[] {
	const { env, name } = query;
	const methods = writtenIn(query, impl);
	const asked = methods.filter(
		({ form }) => shape === null || formFits(form, shape) === "yes",
	);
	const written = asked.flatMap(({ ways }) => ways);
	const own: Run = {
		target: methods.map((m) => m.decl),
		isDefault: false,
		isSure: asked.length > 0,
		// The method may be there where the path of the `impl` names another trait.
		ways: impl.ways === impl.writtenWays ? written : bothOf(written, impl.ways),
	};
	const isWhole = methods.some(({ ways }) => ways === impl.writtenWays);
	if (isWhole) return [own];
	const isFilled = mayBeFilled(env.index, impl, name);
	if (methods.length > 0) {
		if (!isFilled && !hasDefault(env.index, trait, name)) return [own];
		const noImpl = [opposite(eitherOf(impl.ways))];
		const all = [...methods.flatMap(({ ways }) => ways), noImpl];
		if (under(env, all) === "yes") return [own];
	}
	const { target, isThere } = isFilled
		? { target: "unknown" as const, isThere: false }
		: traitMethod(query, trait, shape, true);
	const left: Run = {
		target,
		isDefault: !isFilled,
		isSure: isThere && methods.length === 0,
		ways: impl.ways,
	};
	return methods.length > 0 ? [own, left] : [left];
}

/**
 * The candidates that a trait gives to `type`, for `self` as `shape`; null for a path call, which takes every form and
 * the functions without `self`.
 */
export function traitCandidates(
	asked: Query,
	{ ref: trait, in: where }: InScope,
	type: Ty,
	shape: string | null,
): Candidate[] {
	const { name } = asked;
	// An import that is certain, and a path, compile only where the trait is there.
	const env =
		where === "in" && trait.k === "repo"
			? given(asked.env, [trait.decl])
			: asked.env;
	const query = env === asked.env ? asked : { ...asked, env };
	const { index } = env;
	const declared = declaredForms(query, trait);
	const matches = (form: Form) =>
		shape === null || formFits(form, shape) !== "no";
	const isDeclared = declared?.some((m) => matches(m.form)) ?? false;
	if (!isDeclared && ![...writtenForms(index, trait, name)].some(matches))
		return [];
	const std = trait.k === "std";
	// rustc passes over an unstable method of std when anything else fits.
	const unstable = std && STD_UNSTABLE.has(`${trait.name}.${name}`);
	const { impls, sure } = covering(
		env,
		implsFor(env, trait, type).filter((impl) => {
			const own = writtenIn(query, impl);
			return bestForm(own.length > 0 ? own : (declared ?? []), shape) !== "no";
		}),
		type,
	);
	const isSettled = [...sure].some((impl) => impl.plain);
	const runs = impls
		.filter(
			({ impl }) =>
				!isSettled ||
				!impl.plain ||
				// Two traits that did not resolve may share a name.
				trait.k === "unknown" ||
				sure.has(impl),
		)
		.flatMap(({ impl, fit }) =>
			runsOf(query, trait, impl, shape).map((run) => ({
				...run,
				fit,
				isSure:
					run.isSure &&
					where === "in" &&
					fit === "yes" &&
					!(unstable && run.isDefault),
				isRead: isRead(impl),
			})),
		);
	const certain = certainOf(
		env,
		runs.filter((run) => run.isSure),
	);
	const found = runs.map((run) =>
		candidate(type, {
			target: run.target,
			sure: certain.has(run),
			fit: run.fit,
			inherent: false,
			trait: trait.id,
			std: std && run.isDefault,
			shown: run.isRead,
		}),
	);
	if (isSettled || !isDeclared) return found;
	const has = hasTraitRef(env, type, trait, false, true);
	if (has === "no") return found;
	const { target, isThere } = traitMethod(
		query,
		trait,
		shape,
		type.k !== "bound",
	);
	found.push(
		candidate(type, {
			target,
			sure:
				!unstable &&
				where === "in" &&
				has === "yes" &&
				bestForm(declared!, shape) === "yes" &&
				isThere,
			fit: has,
			inherent: false,
			trait: trait.id,
			std,
			shown: has === "yes" || isShown(env, type, trait),
			dispatch: trait.k === "repo" && type.k === "bound",
		}),
	);
	return found;
}

/**
 * Whether std may have an inherent method of the name for the type, or for what a pointer holds. `depth`: the references
 * and pointers that the method takes the type behind.
 */
function mayBeStd(type: Ty, depth: number, name: string): boolean {
	if (depth > 1) return false;
	if (!STD_SELF_METHODS.has(name) && !STD_DYN_METHODS.has(name)) return false;
	const isPlain = (t: Ty) => t.k === "std" && !isPointer(t);
	const behind = (t: Ty): Ty =>
		isPointer(t)
			? t.name === "Pin"
				? behindPin(t.args[0] ?? UNKNOWN)
				: (t.args[0] ?? UNKNOWN)
			: t;
	const behindPin = (p: Ty): Ty =>
		p.k === "ref" ? p.to : isPointer(p) ? (p.args[0] ?? UNKNOWN) : p;
	const inner = behind(type);
	if (STD_SELF_METHODS.has(name) && isPlain(inner)) return true;
	return (
		STD_DYN_METHODS.has(name) &&
		inner.k === "bound" &&
		inner.dyn &&
		inner.outside.some((p) => ["Any", "Error"].includes(p.at(-1)!))
	);
}

/** Whether an inherent method of the name is certain. A type cannot have two of them. */
function hasOwn({ env, name }: Query, type: Ty & { k: "repo" }): boolean {
	const impls = env.index.inherent.get(inherentKey(type.decl, name)) ?? [];
	const own = impls
		.filter((impl) => covers(env, impl, type) === "yes")
		.flatMap((impl) => impl.methods.get(name) ?? []);
	return certainOf(env, own).size > 0;
}

/** Whether a macro may give the type an inherent method that the source does not show. */
export function mayBeMacro(query: Query, type: Ty): boolean {
	const { env, name } = query;
	if (type.k === "bound" && type.dyn)
		return type.traits.some((t) => mayObjectGetMethod(env.index, t, name));
	return (
		type.k === "repo" &&
		mayGetMethod(env.index, type.decl, name) &&
		!hasOwn(query, type)
	);
}

/** Whether the name may be that of a trait which a macro writes, with a body for the method, in the scope of the call. */
function isMadeHere({ env, scope, name }: Query, trait: string): boolean {
	const { index } = env;
	const key = `made here\0${placeOf(scope)}\0${env.key}\0${trait}\0${name}`;
	let answer = index.cache.get(key) as boolean | undefined;
	if (answer === undefined) {
		const mayDeclare =
			isDeclaredByMacro(index.aliases, trait, name) ||
			(isGivenToMacro(index, trait) &&
				isDeclaredByMacro(index.aliases, "$", name));
		answer =
			mayDeclare &&
			meaningsOf(index.graph, scope, [trait], "type").some(
				(target) => target.kind === "unknown" && !isLikelyAbsent(target),
			);
		index.cache.set(key, answer);
	}
	return answer;
}

/**
 * The method that an impl may leave to a trait that a macro writes. Where a macro may bring a trait from elsewhere, the
 * scope of the call has an import that does not resolve, and with it any trait.
 */
export function unnamedCandidates(query: Query, type: Ty): Candidate[] {
	const { env, name } = query;
	const impls = implsAmong(env.index.unnamed, type);
	if (impls.length === 0) return [];
	return impls
		.filter(
			(impl) =>
				!impl.written.has(name) &&
				isMadeHere(query, lastName(impl.trait)) &&
				fits(env, impl, type) !== "no",
		)
		.map(({ trait }) =>
			candidate(type, {
				target: "unknown",
				inherent: false,
				trait: trait.id,
				unseen: "macro",
			}),
		);
}

/**
 * The method that a macro in an impl may write for a trait which is not known to have it. For a type from outside it
 * matters only when a repo method has the name.
 */
export function filledCandidates(
	query: Query,
	type: Ty,
	isPath: boolean,
): Candidate[] {
	const { env, name } = query;
	const filled = filledOutside(env.index);
	if (filled.all.length === 0) return [];
	const { k } = core(type);
	if (k !== "repo" && k !== "bound" && !env.index.methodNames.has(name))
		return [];
	return implsAmong(filled, type)
		.filter(
			(impl) =>
				// The tables leave out the functions without `self`.
				(isPath || !isListed(env.index, impl.scope, impl.trait)) &&
				mayBeFilled(env.index, impl, name) &&
				declaredForms(query, impl.trait) === null &&
				inScope(query, impl.trait) !== "out" &&
				fits(env, impl, type) !== "no",
		)
		.map(({ trait }) =>
			candidate(type, {
				target: "unknown",
				inherent: false,
				trait: trait.id,
				unseen: "macro",
			}),
		);
}

/** What the impls of bodies and of types without a name may add to the type. */
export function looseCandidates(query: Query, type: Ty): Candidate[] {
	const { env, name } = query;
	const impls = env.index.loose.get(name);
	if (!impls) return [];
	const hasOne = (trait: TraitRef | null): boolean =>
		trait
			? covering(
					env,
					implsFor(env, trait, type).filter((impl) => impl.plain),
					type,
				).sure.size > 0
			: type.k === "repo" && hasOwn(query, type);
	const taken = new Map<string | undefined, boolean>();
	// Impls of one trait do not overlap.
	const isTaken = ({ traits, of }: LooseImpl): boolean => {
		if (traits.size > 0 && !of) return false;
		let answer = taken.get(of?.id);
		if (answer === undefined) {
			answer = hasOne(of);
			taken.set(of?.id, answer);
		}
		return answer;
	};
	// Thousands of impls may have the name, and all of a kind say the same.
	const kinds = new Set<boolean>();
	for (const impl of impls) {
		const inherent = impl.traits.size === 0;
		if (!kinds.has(inherent) && mayBeLoose(impl, type) && !isTaken(impl))
			kinds.add(inherent);
	}
	return [...kinds].map((inherent) =>
		candidate(type, { target: "unknown", inherent }),
	);
}

/** What may be in the places of `type` without the source showing it. */
function unseen(query: Query, type: Ty, depth: number): Candidate[] {
	const found: Candidate[] = [];
	if (mayBeMacro(query, type))
		found.push(
			candidate(type, { target: "unknown", inherent: true, unseen: "macro" }),
		);
	if (mayBeStd(type, depth, query.name))
		found.push(
			candidate(type, {
				target: "outside",
				inherent: true,
				std: true,
				unseen: "std",
			}),
		);
	found.push(...looseCandidates(query, type));
	return found;
}

/** What a trait that a macro may add any method to may give the type. */
export function openTraitCandidates(query: Query, type: Ty): Candidate[] {
	const traits = openTraits(query.env.index);
	if (traits.length === 0) return [];
	const open = new Set(traits.map((t) => t.id));
	return traitsFor(query)
		.filter(
			({ ref: trait }) =>
				open.has(trait.id) && hasTraitRef(query.env, type, trait) !== "no",
		)
		.map(({ ref: trait }) =>
			candidate(type, {
				target: "unknown",
				inherent: false,
				trait: trait.id,
				unseen: "macro",
			}),
		);
}

/** A trait from a dependency that an import may bring, whose methods are not known. */
export const fromImport = (type: Ty): Candidate =>
	candidate(type, {
		target: "outside",
		inherent: false,
		unseen: "dependency",
	});

/**
 * A type that is not of the repo or std may have a method of its own, which a reference or a pointer to it reaches, such
 * as one that takes `self: Arc<Self>`. It matters only when a repo method has the name, because no other method can be linked.
 */
function ownUnseen(query: Query, type: Ty, shape: string): Candidate[] {
	const base = type.k === "maybeRef" ? type.to : type;
	return shape !== "Self" &&
		(base.k === "outside" || base.k === "unknown") &&
		query.env.index.methodNames.has(query.name)
		? [candidate(type, { target: "outside", inherent: true })]
		: [];
}

export function candidatesAt(query: Query, place: Ty): Candidate[] {
	const found: Candidate[] = [];
	// Most of these lists are empty, and there is one of each for every view of every place of a call.
	const add = (more: readonly Candidate[]): void => {
		for (const one of more) found.push(one);
	};
	const traits = traitsFor(query);
	views(place).forEach(([type, shape], depth) => {
		add(inherentCandidates(query, type, shape));
		for (const trait of traits) add(traitCandidates(query, trait, type, shape));
		add(unseen(query, type, depth));
		add(unnamedCandidates(query, type));
		add(filledCandidates(query, type, false));
		add(openTraitCandidates(query, type));
		add(ownUnseen(query, type, shape));
	});
	if (dependencies(query).open) found.push(fromImport(place));
	return found;
}

/** Every trait method that may be found behind more references than are tried one by one. */
export function deepCandidates(query: Query, base: Ty): Candidate["target"][] {
	const { env, name } = query;
	const targets: Candidate["target"][] = [];
	const deep: Ty = { k: "std", name: "&*", args: [base] };
	for (const { ref: trait } of traitsFor(query)) {
		const declared = declaredForms(query, trait);
		if (!declared && writtenForms(env.index, trait, name).size === 0) continue;
		for (const impl of implsFor(env, trait, deep)) {
			if (!declared && writtenIn(query, impl).length === 0) continue;
			if (fitsDeep(env, impl, base) === "no") continue;
			targets.push(...runsOf(query, trait, impl, null).map((r) => r.target));
		}
		if (declared && hasTraitRef(env, deep, trait, false, true) !== "no")
			targets.push(traitMethod(query, trait, null, true).target);
	}
	targets.push(...unnamedCandidates(query, deep).map((c) => c.target));
	targets.push(...filledCandidates(query, deep, false).map((c) => c.target));
	targets.push(...openTraitCandidates(query, deep).map((c) => c.target));
	targets.push(...looseCandidates(query, base).map((c) => c.target));
	if (dependencies(query).open) targets.push("outside");
	return targets;
}
