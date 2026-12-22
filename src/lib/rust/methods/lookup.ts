import { type Decl, traitAround } from "../declarations.js";
import type { CallScope, Scope, TraitName } from "../modules.js";
import { BLANKET_TRAITS, STD_TRAITS } from "../std-names.js";
import { hasStdMethod } from "../std-table.js";
import type { Ty } from "../types.js";
import {
	type Candidate,
	candidatesAt,
	deepCandidates,
	inScope,
	type Query,
} from "./candidates.js";
import { type MethodIndex, UNKNOWN } from "./method-index.js";
import { derefOf } from "./steps.js";
import { stdRef } from "./trait-refs.js";
import { chainsOf, envOf, newLookup, ref } from "./traits.js";

export type Outcome =
	// candidates: the definitions that may run, one when the source decides it
	| {
			kind: "linked";
			key: string;
			candidates: Decl[];
			traitDispatch: boolean;
	  }
	| { kind: "local" }
	| { kind: "outside" }
	| { kind: "unproved"; name: string }; // original name, not the alias

export type Found = {
	outcome: Outcome;
	// For an outside method: the types whose method was chosen, one for each number of references that was tried.
	chosen: Ty[];
	// For a linked method: the type that has it.
	owner: Ty | null;
};

/** What a call is in, besides its scope. */
export type Surroundings = {
	conditions?: ReadonlySet<string>; // the `cfg` predicates that the call is under
	around?: readonly TraitName[]; // the traits of the `impl` and traits around the call
	asked?: ReadonlySet<string>; // what a `where` clause around asks of anything but a plain parameter
};

export function queryOf(
	index: MethodIndex,
	name: string,
	scope: Scope,
	{ conditions = new Set(), around = [], asked = new Set() }: Surroundings,
): Query {
	const held: CallScope = { ...scope, conditions };
	newLookup(index);
	return { env: envOf(index, conditions, asked), name, scope: held, around };
}

const MAX_STEPS = 16;

export const found = (
	outcome: Outcome,
	chosen: Ty[] = [],
	owner: Ty | null = null,
): Found => ({ outcome, chosen, owner });

export const unproved = (name: string): Found =>
	found({ kind: "unproved", name });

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
	passed.proof ||= here.some((c) => c.std);
	const inherent = here.filter((c) => c.inherent && c.known === "yes");
	if (inherent.length > 0) return settle(query, passed, inherent, passed.maybe);
	const sure = here.filter((c) => !c.inherent && c.known === "yes");
	if (sure.length > 0) {
		if (here.some((c) => c.inherent)) return unproved(query.name);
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

/** The candidates of each step and place in turn, for a receiver whose references are known. */
function walk(
	query: Query,
	receiver: Ty,
	candidates: Set<Candidate["target"]>,
): Found {
	const passed = passedNothing();
	let step: Ty | null = receiver;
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
		passed.repoReceiver ||= isRepo(step);
		for (const place of [step, ref(step, false), ref(step, true)]) {
			const here = candidatesAt(query, place);
			for (const c of here) candidates.add(c.target);
			const decided = decide(query, passed, here);
			if (decided) return decided;
		}
		step = derefOf(query.env, step);
	}
	return conclude(query, passed);
}

const sameOutcome = (a: Outcome, b: Outcome): boolean =>
	a.kind === b.kind && (a.kind !== "linked" || a.key === (b as typeof a).key);

/** The source does not show how many references there are, so the answer has to hold for any number. */
function anyReferences(query: Query, to: Ty): Found {
	let base = to;
	while (base.k === "ref" || base.k === "maybeRef") base = base.to;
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
	if (!deepCandidates(query, base).every(agrees)) return unproved(query.name);
	const chosen = all.flatMap((f) =>
		f.chosen.length > 0 ? f.chosen : [UNKNOWN],
	);
	if (outcome.kind !== "linked") return found(outcome, chosen, first.owner);
	// `Self` in a method that a trait declares is the receiver with its references, which are not known here.
	const declared =
		first.outcome.kind === "linked" &&
		first.outcome.candidates.some(traitAround);
	const decls = all.flatMap((f) =>
		f.outcome.kind === "linked" ? f.outcome.candidates : [],
	);
	return found(
		{ ...outcome, candidates: [...new Set(decls)] },
		chosen,
		declared ? null : first.owner,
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
	return receiver.k === "maybeRef"
		? anyReferences(query, receiver.to)
		: walk(query, receiver, new Set());
}

export const lookupMethod = (
	index: MethodIndex,
	receiver: Ty,
	name: string,
	scope: Scope,
): Outcome => findMethod(index, receiver, name, scope).outcome;
