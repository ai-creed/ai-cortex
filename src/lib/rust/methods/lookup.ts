import { heldIn } from "../conditions.js";
import { type Decl, traitAround } from "../declarations.js";
import type { Scope, TraitName } from "../modules.js";
import { BLANKET_TRAITS, STD_TRAITS } from "../std-names.js";
import { hasStdMethod } from "../std-table.js";
import type { Ty } from "../types.js";
import {
	type Candidate,
	candidatesAt,
	deepCandidates,
	implMethods,
	inScope,
	type Query,
	traitsFor,
} from "./candidates.js";
import {
	type Form,
	type Method,
	type MethodIndex,
	type TraitImpl,
	UNKNOWN,
} from "./method-index.js";
import { derefOf } from "./steps.js";
import { stdRef, type TraitRef } from "./trait-refs.js";
import {
	chainsOf,
	closureOf,
	core,
	deepBase,
	type Env,
	envOf,
	fits,
	givenType,
	implsFor,
	isPointer,
	newLookup,
	ref,
} from "./traits.js";

export type Outcome =
	// candidates: the definitions that may run, one when the source decides it
	| {
			kind: "linked";
			key: string;
			candidates: Decl[];
			traitDispatch: boolean;
			// An inherent method and a trait's that share the key take `self` differently.
			mixedSelf?: true;
	  }
	| { kind: "local" }
	| { kind: "outside" }
	// The original names, not the alias: more than one where `cfg` picks between renames.
	| { kind: "unproved"; names: readonly string[] };

export type Found = {
	outcome: Outcome;
	// For an outside method: the types whose method was chosen, one for each number of references that was tried.
	chosen: Ty[];
	// For a linked method: the type that has it.
	owner: Ty | null;
};

/** What a call is in, besides its scope. */
export type Surroundings = {
	around?: readonly TraitName[]; // the traits of the `impl` and traits around the call
	asked?: ReadonlySet<string>; // what a `where` clause around asks of anything but a plain parameter
};

export function queryOf(
	index: MethodIndex,
	name: string,
	scope: Scope,
	{ around = [], asked = new Set() }: Surroundings,
): Query {
	newLookup(index);
	const held = heldIn(index.graph, scope);
	return { env: envOf(index, held, asked), name, scope, around };
}

const MAX_STEPS = 16;

export const found = (
	outcome: Outcome,
	chosen: Ty[] = [],
	owner: Ty | null = null,
): Found => ({ outcome, chosen, owner });

export const unproved = (name: string): Found =>
	found({ kind: "unproved", names: [name] });

/** What is known of a walk over the places so far. */
export type Passed = {
	maybe: Candidate[]; // the candidates that did not decide
	proof: boolean; // std has the method somewhere
	repoReceiver: boolean;
};

export const passedNothing = (): Passed => ({
	maybe: [],
	proof: false,
	repoReceiver: false,
});

const targetOf = ({ target }: Candidate): string =>
	typeof target === "string"
		? target
		: target.every((d) => d.key === target[0].key)
			? target[0].key
			: "unknown";

/** The outcome when all of `candidates` have to lead to the target of the winners. */
function settle(
	query: Query,
	passed: Passed,
	winners: Candidate[],
	others: Candidate[],
): Found {
	const all = [...winners, ...others];
	const target = targetOf(all[0]);
	if (target === "unknown" || !all.every((c) => targetOf(c) === target))
		return unproved(query.name);
	const [first] = all;
	if (first.target === "outside") {
		// A type or trait of the repo has a method from outside only if std is seen to give it.
		if (passed.repoReceiver && !passed.proof) return unproved(query.name);
		const chosen = all
			.map((c) => c.receiver)
			.find((t) => hasStdMethod(t, query.name));
		return found({ kind: "outside" }, [chosen ?? first.receiver]);
	}
	const candidates = [...new Set(all.flatMap((c) => c.target as Decl[]))];
	// `Self` in a method that a trait declares is known only when every candidate takes the same type for it.
	const isOneType =
		!candidates.some(traitAround) ||
		all.every((c) => c.receiver === first.receiver);
	return found(
		{
			kind: "linked",
			key: target,
			candidates,
			traitDispatch: (winners.length > 0 ? winners : all).some(
				(c) => c.dispatch,
			),
		},
		[],
		isOneType ? first.receiver : null,
	);
}

/** What one place decides; null when the search goes on. */
export function decide(
	query: Query,
	passed: Passed,
	here: Candidate[],
): Found | null {
	passed.proof ||= here.some((c) => c.std && c.shown);
	const inherent = here.filter((c) => c.inherent && c.known === "yes");
	if (inherent.length > 0) return settle(query, passed, inherent, passed.maybe);
	const sure = here.filter((c) => !c.inherent && c.known === "yes");
	if (sure.length > 0) {
		const others = here.filter((c) => c.inherent);
		// The result of a method from outside would be read from the wrong one of the two.
		if (others.length > 0 && sure.some((c) => c.target === "outside"))
			return unproved(query.name);
		passed.maybe.push(...others);
		// Another impl of the same trait still counts; another trait would not compile. A trait of the same name that did
		// not resolve may be the same one.
		const winners = here.filter((c) =>
			sure.some(
				(s) =>
					s.trait === c.trait ||
					c.trait === `u:${s.trait?.replace(/^.*:/u, "")}`,
			),
		);
		return settle(query, passed, winners, passed.maybe);
	}
	passed.maybe.push(...here);
	return null;
}

const BLANKET_GIVEN = [...BLANKET_TRAITS.values()].flat();

/** Whether std gives the method to whatever has no other one of the name, such as `into`. */
const fromBlanket = (query: Query): boolean =>
	BLANKET_GIVEN.some(
		(given) =>
			STD_TRAITS.get(given)?.has(query.name) &&
			inScope(query, stdRef(given)) === "in",
	);

const isNameless = (query: Query, passed: Passed): boolean =>
	!passed.repoReceiver && !query.env.index.methodNames.has(query.name);

/** The outcome when no place decided. */
export function conclude(query: Query, passed: Passed): Found {
	const list = passed.maybe;
	if (list.some((c) => c.known === "unread" && c.target !== "outside"))
		return unproved(query.name);
	const hasUnseen = list.some((c) => c.unseen);
	if (!hasUnseen && list.length > 0) return settle(query, passed, [], list);
	if (hasUnseen) {
		if (list.some((c) => c.target !== "outside" || c.unseen === "macro"))
			return unproved(query.name);
		const std = list.filter((c) => c.std);
		if (std.length > 0) return settle(query, passed, [], std);
	}
	return fromBlanket(query) || isNameless(query, passed)
		? found({ kind: "outside" })
		: unproved(query.name);
}

const isRepo = (t: Ty): boolean =>
	t.k === "repo" || (t.k === "bound" && t.traits.length > 0);

/** `query` for a type that the call names or reaches: it compiles only where that is there. */
export function about(query: Query, type: Ty): Query {
	const env = givenType(query.env, type);
	if (env === query.env) return query;
	const { name, scope, around } = query;
	return { env, name, scope, around };
}

/** The candidates of each step and place in turn, for a receiver whose references are known. */
function walk(
	start: Query,
	receiver: Ty,
	candidates: Set<Candidate["target"]>,
): Found {
	let query = start;
	const passed = passedNothing();
	let step: Ty | null = receiver;
	// rustc does not take by value what only unsizing gives: an array as its slice.
	let isUnsized = false;
	for (let i = 0; step; i++) {
		if (
			i === MAX_STEPS ||
			step.k === "unknown" ||
			step.k === "outside" ||
			step.k === "maybeRef"
		)
			return isNameless(query, passed) &&
				passed.maybe.every((c) => c.target === "outside")
				? found({ kind: "outside" })
				: unproved(query.name);
		query = about(query, step);
		passed.repoReceiver ||= isRepo(step);
		const borrowed = [ref(step, false), ref(step, true)];
		for (const place of isUnsized ? borrowed : [step, ...borrowed]) {
			const here = candidatesAt(query, place);
			for (const c of here) candidates.add(c.target);
			const decided = decide(query, passed, here);
			if (decided) return decided;
		}
		isUnsized = step.k === "std" && step.name === "array";
		step = derefOf(query.env, step);
	}
	return conclude(query, passed);
}

const sameOutcome = (a: Outcome, b: Outcome): boolean =>
	a.kind === b.kind && (a.kind !== "linked" || a.key === (b as typeof a).key);

/** The source does not show how many references there are, so the answer has to hold for any number. */
function anyReferences(start: Query, to: Ty): Found {
	let base = to;
	while (base.k === "ref" || base.k === "maybeRef") base = base.to;
	const query = about(start, base);
	const targets = new Set<Candidate["target"]>();
	const all = chainsOf(base).map((t) => walk(query, t, targets));
	const [first] = all;
	const { outcome } = first;
	if (
		outcome.kind === "unproved" ||
		!all.every((f) => sameOutcome(f.outcome, outcome))
	)
		return unproved(query.name);
	const agrees = (target: Candidate["target"]): boolean =>
		outcome.kind === "linked"
			? typeof target !== "string" && target.every((d) => d.key === outcome.key)
			: target === "outside";
	const deep = deepCandidates(query, base);
	if (!deep.every(agrees)) return unproved(query.name);
	const chosen = all.flatMap((f) =>
		f.chosen.length > 0 ? f.chosen : [UNKNOWN],
	);
	if (outcome.kind !== "linked") return found(outcome, chosen, first.owner);
	// `Self` in a method that a trait declares is the receiver with its references, which are not known here.
	const declared =
		first.outcome.kind === "linked" &&
		first.outcome.candidates.some(traitAround);
	const decls = [
		...all.flatMap((f) =>
			f.outcome.kind === "linked" ? f.outcome.candidates : [],
		),
		// An `impl` behind more references than are tried may be the one that runs.
		...deep.flatMap((target) => (typeof target === "string" ? [] : target)),
	];
	const traitDispatch = all.some(
		(f) => f.outcome.kind === "linked" && f.outcome.traitDispatch,
	);
	return found(
		{ ...outcome, traitDispatch, candidates: [...new Set(decls)] },
		chosen,
		declared ? null : first.owner,
	);
}

/**
 * `found`, marked when an inherent method and a trait's that share its key take `self` differently for `type`. A path
 * call does not add references to the type.
 */
export function markSelfForms(
	query: Query,
	type: Ty,
	found: Found,
	byPath: boolean,
	refs = 0,
): Found {
	const { outcome } = found;
	if (outcome.kind !== "linked") return found;
	const inherent = implMethods(query, type, null)
		.filter(({ method }) => method.decl.key === outcome.key)
		.map(({ method }) => method.form);
	// Only two methods can differ: where one of the two takes no `self`, a call names one of them alone.
	const own = inherent.filter((form) => form !== null);
	if (own.length === 0) return found;
	const traits = traitForms(query, type, outcome.key, byPath, refs);
	const isMixed = own.some((mine) =>
		traits.some(
			(forms) =>
				forms[0] !== null && (mine === "other" || !forms.includes(mine)),
		),
	);
	return isMixed
		? { ...found, outcome: { ...outcome, mixedSelf: true } }
		: found;
}

/** The impls of a trait that may cover the type itself or a reference to it. */
const implsBehind = (env: Env, trait: TraitRef, type: Ty): TraitImpl[] => [
	...implsFor(env, trait, type),
	...(env.index.traitImpls.byTrait.get(trait.id)?.byTarget.get("&") ?? []),
];

/** The most references that a receiver of this type may stand behind, pointers around them passed over. */
function referencesOf(t: Ty): number {
	if (t.k === "maybeRef" || deepBase(t)) return Infinity;
	if (t.k === "ref") return 1 + referencesOf(t.to);
	return isPointer(t) ? referencesOf(t.args[0] ?? UNKNOWN) : 0;
}

/**
 * The ways in which each trait method under `key` can be said to take `self`: with the references of the target of its
 * `impl`, and as written when a receiver behind `refs` references cannot be the type that the `impl` is for.
 */
function traitForms(
	query: Query,
	type: Ty,
	key: string,
	byPath: boolean,
	refs: number,
): Form[][] {
	const { env, name } = query;
	const { index } = env;
	const own = (methods: Method[] = []) =>
		methods.filter((method) => method.decl.key === key);
	if (type.k === "bound")
		return [...closureOf(index, type).repo].flatMap((trait) =>
			own(index.traits.get(trait)?.methods.get(name)).map((m) => [m.form]),
		);
	return traitsFor(query).flatMap(({ ref: trait }) =>
		implsBehind(env, trait, type).flatMap((impl) => {
			const methods = own(impl.written.get(name));
			if (methods.length === 0) return [];
			let { target } = impl;
			let references = "";
			while (target.k === "ref") {
				references += target.mut ? "&mut " : "&";
				target = target.to;
			}
			if (
				(byPath && references) ||
				fits(env, { ...impl, target }, type) === "no"
			)
				return [];
			const count = references.split("&").length - 1;
			return methods.map(({ form }) => {
				if (form === null || form === "other") return [form];
				const whole = form.replace("Self", `${references}Self`) as Form;
				return count > 0 && refs <= count ? [whole, form] : [whole];
			});
		}),
	);
}

/** What `receiver.name(...)` calls. */
export function findMethod(
	index: MethodIndex,
	receiver: Ty,
	name: string,
	scope: Scope,
	surroundings: Surroundings = {},
): Found {
	const query = queryOf(index, name, scope, surroundings);
	const result =
		receiver.k === "maybeRef"
			? anyReferences(query, receiver.to)
			: walk(query, receiver, new Set());
	return markSelfForms(
		query,
		core(result.owner ?? receiver),
		result,
		false,
		referencesOf(receiver),
	);
}

export const lookupMethod = (
	index: MethodIndex,
	receiver: Ty,
	name: string,
	scope: Scope,
): Outcome => findMethod(index, receiver, name, scope).outcome;
