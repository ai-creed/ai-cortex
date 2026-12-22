import type { Decl } from "../declarations.js";
import type { Scope, TraitName } from "../modules.js";
import { STD_TRAITS } from "../std-names.js";
import { hasStdMethod, words } from "../std-table.js";
import type { Ty } from "../types.js";
import {
	BLANKET_PREMISES,
	type Candidate,
	candidatesAt,
	derefOf,
	fit,
	inherentOf,
	inScope,
	looseImpls,
	peel,
	type Query,
	ref,
	stdTrait,
	under,
	unseen,
} from "./candidates.js";
import { implsWith, type MethodIndex, UNKNOWN } from "./method-index.js";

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

// The functions without `self` that a derive gives.
const DERIVED_FUNCTIONS = words("Default.default Clone.clone");

const MAX_STEPS = 16;

const sameTarget = (
	a: Candidate["target"],
	b: Candidate["target"],
): boolean => {
	if (typeof a === "string" || typeof b === "string")
		return a === b && a === "outside";
	return a[0].key === b[0].key && a.every((d) => d.key === a[0].key);
};

const found = (
	outcome: Outcome,
	chosen: Ty[] = [],
	owner: Ty | null = null,
): Found => ({ outcome, chosen, owner });

const unproved = (name: string): Found => found({ kind: "unproved", name });

/** The one outcome that all the candidates lead to; `deciding` are those of the place that decided. */
function agreed(query: Query, all: Candidate[], deciding: Candidate[]): Found {
	const { name } = query;
	const [first] = deciding.length > 0 ? deciding : all;
	const { target } = first;
	if (![...all, ...deciding].every((c) => sameTarget(c.target, target)))
		return unproved(name);
	if (target === "unknown") return unproved(name);
	if (target === "outside") {
		const chosen = [...all, ...deciding]
			.map((c) => c.receiver)
			.find((t) => hasStdMethod(t, name));
		return found({ kind: "outside" }, [chosen ?? first.receiver]);
	}
	const decls = [
		...new Set([...deciding, ...all].flatMap((c) => c.target as Decl[])),
	];
	return found(
		{
			kind: "linked",
			key: target[0].key,
			candidates: decls,
			traitDispatch: false,
		},
		[],
		first.receiver,
	);
}

/** Whether std gives the method to whatever has no other one of the name, such as `into`. */
const fromBlanket = (query: Query): boolean =>
	BLANKET_PREMISES.some(
		([given]) =>
			STD_TRAITS.get(given)?.has(query.name) &&
			inScope(query, stdTrait(given)) === "in",
	);

function chain(query: Query, receiver: Ty): Found {
	const { index, name } = query;
	const passed: Candidate[] = [];
	let repoReceiver = false;
	let incomplete = false;
	const elsewhere = (): Found =>
		!repoReceiver && !index.methodNames.has(name)
			? found({ kind: "outside" })
			: unproved(name);
	let step: Ty | null = receiver;
	for (let i = 0; step; i++) {
		if (i === MAX_STEPS || step.k === "unknown" || step.k === "outside")
			return elsewhere();
		repoReceiver ||=
			step.k === "repo" || (step.k === "bound" && step.traits.length > 0);
		incomplete ||= step.k !== "ref" && looseImpls(index, step).length > 0;
		const hidden = step.k === "ref" ? [] : unseen(query, step);
		for (const place of [step, ref(step, false), ref(step, true)]) {
			const here = [...candidatesAt(query, place), ...hidden];
			// The `&self` methods of a std type fit the reference to it.
			if (place === step && step.k === "ref" && step.to.k !== "ref")
				here.push(...unseen(query, step.to).filter((c) => c.unseen === "std"));
			const inherent = here.filter((c) => c.inherent && c.sure);
			const traits = here.filter((c) => !c.inherent && c.sure);
			if (inherent.length > 0) return agreed(query, passed, inherent);
			if (traits.length > 0) {
				// A method of the type itself would win over the trait's, and one that may not be there could be a second
				// candidate, so none of them may differ.
				const beside = here.filter((c) => !traits.includes(c));
				return agreed(query, [...passed, ...beside], traits);
			}
			passed.push(...here);
		}
		step = derefOf(query, step);
	}
	const seen = passed.filter((c) => !c.unseen);
	const hidden = passed.filter((c) => c.unseen);
	if (hidden.length === 0 && seen.length > 0) return agreed(query, seen, []);
	if (hidden.length > 0) {
		if (seen.some((c) => c.target !== "outside")) return unproved(name);
		const std = [...seen, ...hidden].filter((c) => c.target === "outside");
		if (std.length > 0) return agreed(query, std, []);
	}
	if (!incomplete && fromBlanket(query)) return found({ kind: "outside" });
	return elsewhere();
}

const refDepth = (t: Ty): number => (t.k === "ref" ? 1 + refDepth(t.to) : 0);

/** Whether an `impl` for two or more references around the type may have the method. */
function deeperImpl(query: Query, type: Ty): boolean {
	return implsWith(query.index, query.name).some(
		(impl) =>
			refDepth(impl.target) >= 2 && fit(peel(impl.target), peel(type)) !== "no",
	);
}

const same = (a: Outcome, b: Outcome): boolean =>
	a.kind === b.kind && (a.kind !== "linked" || a.key === (b as typeof a).key);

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

/** What `receiver.name(...)` calls. `conditions`: the `cfg` predicates that the call is under. */
export function findMethod(
	index: MethodIndex,
	receiver: Ty,
	name: string,
	scope: Scope,
	conditions: ReadonlySet<string> = new Set(),
	around: readonly TraitName[] = [],
): Found {
	const query = { index, name, scope, conditions, around };
	if (receiver.k !== "maybeRef") return chain(query, receiver);
	if (deeperImpl(query, receiver.to)) return unproved(name);
	const all = CHAINS.map((refs) =>
		chain(
			query,
			refs.reduceRight<Ty>((to, mut) => ref(to, mut), receiver.to),
		),
	);
	const [first] = all;
	if (!all.every((f) => same(f.outcome, first.outcome))) return unproved(name);
	return found(
		first.outcome,
		all.flatMap((f) => (f.chosen.length > 0 ? f.chosen : [UNKNOWN])),
		first.owner,
	);
}

export const lookupMethod = (
	index: MethodIndex,
	receiver: Ty,
	name: string,
	scope: Scope,
): Outcome => findMethod(index, receiver, name, scope).outcome;

const linked = (decls: Decl[], name: string): Outcome =>
	decls.every((d) => d.key === decls[0].key)
		? {
				kind: "linked",
				key: decls[0].key,
				candidates: decls,
				traitDispatch: false,
			}
		: { kind: "unproved", name };

/** Whether a repo `impl` of a trait may put a function of this name on the type, or writes it for the trait. */
function repoMayHave(query: Query, type: Ty, trait: string | null): boolean {
	const { index, name } = query;
	return (
		looseImpls(index, type).some((i) => i.methods.has(name)) ||
		implsWith(index, name).some(
			(impl) =>
				impl.trait.k !== "std" &&
				(impl.traitName === trait || fit(impl.target, type) !== "no"),
		) ||
		implsWith(index, name).some(
			(impl) =>
				impl.trait.k === "std" &&
				impl.written.has(name) &&
				(impl.traitName === trait || fit(impl.target, type) !== "no"),
		)
	);
}

/**
 * What `Type::name(...)` calls. `trait`: the name of a std trait or type from the path, whose repo impls may be meant.
 */
export function findFunction(
	index: MethodIndex,
	type: Ty,
	name: string,
	scope: Scope,
	conditions: ReadonlySet<string>,
	trait: string | null = null,
): Found {
	const query = { index, name, scope, conditions };
	if (type.k === "repo") {
		const inherent = inherentOf(query, type).map(([method]) => method.decl);
		if (inherent.length > 0) return found(linked(inherent, name), [], type);
		if (repoMayHave(query, type, null)) return unproved(name);
		const derived = (index.derives.get(type.decl) ?? []).some(
			(d) =>
				DERIVED_FUNCTIONS.has(`${d.name}.${name}`) &&
				under(query, d.conditions),
		);
		return derived ? found({ kind: "outside" }, [type]) : unproved(name);
	}
	if (type.k === "std" || type.k === "outside")
		return repoMayHave(query, type, trait)
			? unproved(name)
			: found({ kind: "outside" }, [type]);
	if (type.k === "ref")
		return findFunction(index, type.to, name, scope, conditions);
	return unproved(name);
}
