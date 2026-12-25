import type { Scope } from "../modules.js";
import { STD_TRAITS } from "../std-names.js";
import type { Ty } from "../types.js";
import {
	boundMethods,
	type Candidate,
	dependencies,
	filledCandidates,
	fromImport,
	inherentOf,
	looseCandidates,
	mayBeMacro,
	openTraitCandidates,
	type Query,
	traitCandidates,
	traitsFor,
	unnamedCandidates,
} from "./candidates.js";
import { isWritten } from "./dependencies.js";
import type { MethodIndex } from "./method-index.js";
import { nameOf } from "./rows.js";
import {
	about,
	conclude,
	decide,
	type Found,
	found,
	markSelfForms,
	passedNothing,
	queryOf,
	type Surroundings,
	unproved,
} from "./lookup.js";
import { stdRef, type TraitRef } from "./trait-refs.js";
import { certainOf, closureOf, fits, implsFor, under } from "./traits.js";

const pathCandidate = (
	receiver: Ty,
	rest: Pick<Candidate, "target" | "inherent"> & Partial<Candidate>,
): Candidate => ({
	known: "maybe",
	trait: null,
	std: false,
	shown: true,
	dispatch: false,
	...rest,
	receiver,
});

/** `Default::default` of a derive, which no table lists because it takes no `self`. */
function derived(query: Query, type: Ty): Candidate[] {
	if (type.k !== "repo" || query.name !== "default") return [];
	const { env } = query;
	const derives = (env.index.derives.get(type.decl.key) ?? []).filter(
		(d) => d.name === "Default" && under(env, d.ways) !== "no",
	);
	if (derives.length === 0) return [];
	return [
		pathCandidate(type, {
			target: "outside",
			inherent: false,
			std: true,
			known: certainOf(env, derives).size > 0 ? "yes" : "maybe",
			trait: "s:Default",
		}),
	];
}

/** Whether an `impl` that the source does not show as a candidate may be the one that `Type::name` runs. */
function mayRunAnother(query: Query, type: Ty): boolean {
	const { env, name } = query;
	// The caller of the function picks a type parameter, which may be any type with an `impl` that writes the function.
	if (type.k === "bound")
		return env.index.written.all.some(
			({ trait, written }) =>
				trait.k === "std" &&
				written.get(name)?.some((method) => method.form === null),
		);
	// std gives `try_from` for every `From`, and then the `impl` of `From` runs.
	return (
		name === "try_from" &&
		implsFor(env, stdRef("From"), type).some(
			(impl) => fits(env, impl, type) !== "no",
		)
	);
}

/** Every candidate of `Type::name`, whatever its form, as if they were in one place. */
function candidatesOf(query: Query, type: Ty): Candidate[] {
	const list: Candidate[] = [];
	if (type.k === "bound") list.push(...boundMethods(query, type, null));
	if (type.k === "repo" || type.k === "bound")
		list.push(...inherentOf(query, type, null));
	if (mayRunAnother(query, type))
		list.push(pathCandidate(type, { target: "unknown", inherent: true }));
	if (mayBeMacro(query, type))
		list.push(
			pathCandidate(type, {
				target: "unknown",
				inherent: true,
				unseen: "macro",
			}),
		);
	const traits = traitsFor(query).flatMap((trait) =>
		traitCandidates(query, trait, type, null),
	);
	// std's functions without `self` are not listed, so a type of std may have any of them. A method that a std trait
	// gives it is the one, such as `Rc::clone`.
	if (
		(type.k === "std" || type.k === "outside") &&
		!traits.some((c) => c.std && c.known === "yes")
	)
		list.push(
			pathCandidate(type, {
				target: "outside",
				inherent: true,
				std: true,
				unseen: "std",
			}),
		);
	list.push(
		...traits,
		...derived(query, type),
		...unnamedCandidates(query, type),
		...filledCandidates(query, type, true),
		...openTraitCandidates(query, type),
		...looseCandidates(query, type),
	);
	if (dependencies(query).open) list.push(fromImport(type));
	return list;
}

function fromOnePlace(query: Query, type: Ty, candidates: Candidate[]): Found {
	const passed = passedNothing();
	passed.repoReceiver =
		type.k === "repo" || (type.k === "bound" && type.traits.length > 0);
	const result = decide(query, passed, candidates) ?? conclude(query, passed);
	return result.outcome.kind === "outside"
		? found(result.outcome, [type])
		: result;
}

const writtenKey = (trait: string, method: string): string =>
	`${trait}\0${method}`;

/** What the impls of traits from outside the repo write, by the last name of the trait and that of the method. */
function writtenOutside(index: MethodIndex): ReadonlySet<string> {
	const known = index.cache.get("writtenOutside");
	if (known) return known as Set<string>;
	const found = new Set(
		index.written.all.flatMap(({ trait, written }) =>
			trait.k === "repo"
				? []
				: [...written.keys()].map((name) => writtenKey(nameOf(trait), name)),
		),
	);
	index.cache.set("writtenOutside", found);
	return found;
}

/** What `Type::name(...)` calls. */
export function findFunction(
	index: MethodIndex,
	type: Ty,
	name: string,
	scope: Scope,
	surroundings: Surroundings = {},
	owner?: string, // the last name of the path to a type from outside
): Found {
	if (type.k === "unknown" || type.k === "maybeRef") return unproved(name);
	// What a path from outside names may be a trait, and then an `impl` of it in the repo may run.
	if (owner !== undefined && writtenOutside(index).has(writtenKey(owner, name)))
		return unproved(name);
	const query = about(queryOf(index, name, scope, surroundings), type);
	const result = fromOnePlace(query, type, candidatesOf(query, type));
	return markSelfForms(query, type, result, true);
}

/** The type that `self` stands for when `arg` is passed to a method with `form`. */
function selfOf(form: string | null, arg: Ty | undefined): Ty | null {
	if (!arg || arg.k === "maybeRef" || arg.k === "unknown") return null;
	if (form === "Self") return arg;
	if (form !== "&Self" && form !== "&mut Self") return null;
	return arg.k === "ref" && arg.mut === (form === "&mut Self") ? arg.to : null;
}

/**
 * What `Trait::name(...)` calls. `self`: the type that `<Type as Trait>` writes; without it the first argument, of type
 * `arg`, decides.
 */
export function findTraitFunction(
	index: MethodIndex,
	trait: TraitRef,
	name: string,
	{ self, arg }: { self?: Ty; arg?: Ty },
	scope: Scope,
	surroundings: Surroundings = {},
): Found {
	const query = queryOf(index, name, scope, surroundings);
	const declared =
		trait.k === "repo"
			? index.traits.get(trait.decl.key)?.methods.get(name)
			: undefined;
	const form =
		trait.k === "std" ? (STD_TRAITS.get(trait.name)?.get(name) ?? null) : null;
	const shape =
		declared?.[0].form ??
		(form &&
			{ value: "Self", ref: "&Self", mut: "&mut Self", other: null }[form]);
	const type = self ?? selfOf(shape ?? null, arg);
	const isBound =
		type?.k === "bound" &&
		(trait.k === "repo"
			? closureOf(index, type).repo.has(trait.decl.key)
			: trait.k === "std" && closureOf(index, type).std.has(trait.name));
	// An `impl` whose trait did not resolve may be one of this trait.
	const last = trait.k === "std" ? trait.name.replace(/^.*::/u, "") : null;
	const unresolved: TraitRef[] =
		last === null ? [] : [{ k: "unknown", id: `u:${last}`, name: last }];
	if (!type || type.k === "unknown" || type.k === "maybeRef" || isBound) {
		if (trait.k !== "repo")
			return [trait, ...unresolved].some((t) => isWritten(index, t, name))
				? unproved(name)
				: found({ kind: "outside" });
		if (!declared) return unproved(name);
		const decls = declared.map((m) => m.decl);
		return found(
			{
				kind: "linked",
				key: decls[0].key,
				candidates: decls,
				traitDispatch: true,
			},
			[],
			isBound ? type : null,
		);
	}
	const own = about(query, type);
	const list = [
		...traitCandidates(own, { ref: trait, in: "in" }, type, null),
		...unresolved.flatMap((ref) =>
			traitCandidates(own, { ref, in: "unknown" }, type, null),
		),
		...looseCandidates(own, type),
		...openTraitCandidates(own, type),
	];
	return fromOnePlace(own, type, list);
}
