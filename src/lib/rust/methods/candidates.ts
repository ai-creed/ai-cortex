import type { Decl } from "../declarations.js";
import { DEP_TRAITS } from "../dep-traits.js";
import {
	canSee,
	type ModuleGraph,
	outsideImports,
	placeOf,
	type Scope,
	type TraitName,
	traitScope,
} from "../modules.js";
import { STD_CRATES } from "../prelude.js";
import {
	BLANKET_TRAITS,
	OWN_TRAITS,
	STD_DYN_METHODS,
	STD_SELF_METHODS,
	STD_TRAIT_MODULES,
	STD_TRAITS,
	STD_UNSTABLE,
} from "../std-names.js";
import { POINTERS } from "../std-table.js";
import { dependencyFits, type SelfForm, type Ty } from "../types.js";
import {
	formIn,
	implsWith,
	type LooseImpl,
	type Method,
	type MethodIndex,
	outsideImpls,
	PARAMETER,
	UNKNOWN,
} from "./method-index.js";

export type Candidate = {
	target: Decl[] | "outside" | "unknown";
	sure: boolean;
	inherent: boolean;
	unseen?: "dependency" | "std";
	receiver: Ty; // the type that has the method
};

export type Fit = "yes" | "maybe" | "no";

export type Query = {
	index: MethodIndex;
	name: string;
	scope: Scope;
	conditions: ReadonlySet<string>;
	around?: readonly TraitName[]; // of the `impl` and the traits around the call
};

const isParameter = (t: Ty): boolean =>
	t.k === "std" && t.name.startsWith(PARAMETER);

const isPointer = (t: Ty): t is Ty & { k: "std" } =>
	t.k === "std" && POINTERS.has(t.name);

export const ref = (to: Ty, mut: boolean): Ty => ({ k: "ref", mut, to });

export const peel = (t: Ty): Ty => (t.k === "ref" ? peel(t.to) : t);

// What a blanket implementation of std needs, by the trait that it gives.
export const BLANKET_PREMISES: [string, string | null][] = [
	...BLANKET_TRAITS.get("*")!.map((given): [string, null] => [given, null]),
	...[...BLANKET_TRAITS]
		.filter(([premise]) => premise !== "*")
		.flatMap(([premise, given]) =>
			given.map((name): [string, string] => [name, premise]),
		),
];

const DEREF_TARGETS: Record<string, string> = {
	String: "str",
	PathBuf: "Path",
	OsString: "OsStr",
	CString: "CStr",
};

/** Whether an `impl` for `pattern` covers the type `actual`. */
export function fit(pattern: Ty, actual: Ty): Fit {
	if (isParameter(pattern)) return "yes";
	if (pattern.k === "unknown" || actual.k === "unknown") return "maybe";
	if (actual.k === "maybeRef" || pattern.k === "maybeRef") return "maybe";
	const all = (a: Ty[], b: Ty[]): Fit => {
		const fits = a.map((t, i) => fit(t, b[i] ?? UNKNOWN));
		if (fits.includes("no")) return "no";
		return fits.includes("maybe") ? "maybe" : "yes";
	};
	switch (pattern.k) {
		case "repo":
			return actual.k === "repo" && actual.decl === pattern.decl
				? all(pattern.args, actual.args)
				: "no";
		case "std":
			return actual.k === "std" && actual.name === pattern.name
				? all(pattern.args, actual.args)
				: "no";
		case "ref":
			return actual.k === "ref" && actual.mut === pattern.mut
				? fit(pattern.to, actual.to)
				: "no";
		case "outside":
			return actual.k === "outside" ? "maybe" : "no";
		case "bound":
			return actual.k === "bound" ? "maybe" : "no";
	}
}

/** Whether two names stand for the same trait of the repo or of std. */
function isSameTrait(a: TraitName, b: TraitName): boolean {
	if ("decl" in a) return "decl" in b && a.decl.key === b.decl.key;
	return (
		"path" in b &&
		STD_CRATES.has(a.path[0]) &&
		STD_CRATES.has(b.path[0]) &&
		a.path.slice(-2).join("::") === b.path.slice(-2).join("::")
	);
}

export function inScope(
	query: Query,
	trait: TraitName,
): "in" | "out" | "unknown" {
	const { index, scope, around } = query;
	// rustc has the trait of the `impl` or trait around in scope there.
	if (around?.some((other) => isSameTrait(other, trait))) return "in";
	const key = `${placeOf(scope)}\0${"decl" in trait ? trait.decl.key : trait.path.join("::")}`;
	let answer = index.scopes.get(key);
	if (!answer) {
		answer = traitScope(index.graph, scope, trait);
		index.scopes.set(key, answer);
	}
	return answer as "in" | "out" | "unknown";
}

export const stdTrait = (name: string): TraitName => ({
	path: ["std", STD_TRAIT_MODULES.get(name)!, name.replace(/^.*::/u, "")],
});

export const under = (query: Query, conditions: readonly string[]): boolean =>
	conditions.every((c) => query.conditions.has(c));

/** The methods that the traits of dependencies which are imported in a scope may have; null when any may be there. */
function importedMethods(
	graph: ModuleGraph,
	scope: Scope,
): ReadonlySet<string> | null {
	const names = new Set<string>();
	for (const brought of outsideImports(graph, scope)) {
		if (!brought) return null;
		const [crate] = brought.path;
		if (STD_CRATES.has(crate)) continue;
		const table = DEP_TRAITS.get(crate);
		if (!table || !dependencyFits({ graph, scope }, crate, table.version))
			return null;
		const isForeign = brought.glob
			? table.foreign.size > 0
			: table.foreign.has(brought.path.at(-1)!);
		if (isForeign) return null;
		for (const methods of table.traits.values())
			for (const name of methods.keys()) names.add(name);
	}
	return names;
}

/** Whether an import may bring a trait of a dependency that has the method. */
function mayImport({ index, scope, name }: Query): boolean {
	const key = placeOf(scope);
	let methods = index.imports.get(key);
	if (methods === undefined) {
		methods = importedMethods(index.graph, scope);
		index.imports.set(key, methods);
	}
	return methods === null || methods.has(name);
}

/** Whether a type has a std trait. */
function hasStd(index: MethodIndex, type: Ty, trait: string): Fit {
	if (type.k === "ref" || isPointer(type)) {
		const own = OWN_TRAITS.get(
			type.k === "ref" ? (type.mut ? "&mut" : "&") : type.name,
		)!;
		if (own.always.includes(trait)) return "yes";
		if (own.whenInner.includes(trait))
			return hasStd(
				index,
				type.k === "ref" ? type.to : (type.args[0] ?? UNKNOWN),
				trait,
			);
		if (own.maybe.includes(trait)) return "maybe";
		return index.stdTraits.has(trait) ? "maybe" : "no";
	}
	if (type.k !== "repo") return "maybe";
	const derives = index.derives.get(type.decl) ?? [];
	if (
		derives.some(
			(d) => d.name === trait || (trait === "Clone" && d.name === "Copy"),
		)
	)
		return "yes";
	const fits = outsideImpls(index, trait, type.decl).map((impl) =>
		fit(impl.target, type),
	);
	if (fits.includes("yes")) return "yes";
	return fits.includes("maybe") ? "maybe" : "no";
}

export const inherentOf = (query: Query, type: Ty): [Method, Fit][] => {
	if (type.k !== "repo") return [];
	return (query.index.inherent.get(type.decl) ?? []).flatMap((impl) => {
		const fits = fit(impl.target, type);
		if (fits === "no") return [];
		return (impl.methods.get(query.name) ?? [])
			.filter((m) => canSee(query.index.graph, query.scope, m.decl))
			.map((method): [Method, Fit] => [
				method,
				impl.bounded || !under(query, method.conditions) ? "maybe" : fits,
			]);
	});
};

/** The methods of `type` itself whose `self` is written as `form`. */
function inherentCandidates(
	query: Query,
	type: Ty,
	form: SelfForm,
): Candidate[] {
	const { name, index } = query;
	const outside = (sure: boolean): Candidate => ({
		target: "outside",
		sure,
		inherent: true,
		receiver: type,
	});
	if (isPointer(type)) {
		const own = OWN_TRAITS.get(type.name)!;
		if (own.methods.get(name) === form) return [outside(true)];
		const maybe = own.maybeMethods.get(name);
		return maybe === form || maybe === "other" ? [outside(false)] : [];
	}
	if (type.k === "bound") {
		const unsure = (target: "outside" | "unknown"): Candidate => ({
			...outside(false),
			target,
		});
		return [
			...type.traits
				.filter((t) => index.traits.get(t)?.get(name) === form)
				.map(() => unsure("unknown")),
			...type.outside.flatMap((path) => {
				if (!STD_CRATES.has(path[0])) return [unsure("unknown")];
				const trait = path.at(-1)!;
				if (STD_TRAITS.get(trait)?.get(name) !== form) return [];
				// What stands behind the bound may be a type of the repo, and then its `impl` runs.
				const repo = implsWith(index, name).some(
					(impl) => impl.trait.k === "std" && impl.trait.name === trait,
				);
				return [unsure(repo ? "unknown" : "outside")];
			}),
		];
	}
	return inherentOf(query, type)
		.filter(([method]) => method.form === form)
		.map(([method, fits]) => ({
			target: [method.decl],
			sure: fits === "yes",
			inherent: true,
			receiver: type,
		}));
}

/** The methods that traits give to `type` with `self` written as `form`. */
function traitCandidates(query: Query, type: Ty, form: SelfForm): Candidate[] {
	const { index, name } = query;
	const found: Candidate[] = [];
	const add = (
		target: "outside" | "unknown",
		trait: TraitName,
		sure: boolean,
	): void => {
		const scope = inScope(query, trait);
		if (scope === "out") return;
		found.push({
			target,
			sure: sure && scope === "in",
			inherent: false,
			receiver: type,
		});
	};
	// A std method that std marks unstable is passed over when anything else fits.
	const addStd = (trait: string, sure: boolean): void => {
		if (STD_TRAITS.get(trait)?.get(name) === form)
			add(
				"outside",
				stdTrait(trait),
				sure && !STD_UNSTABLE.has(`${trait}.${name}`),
			);
	};

	for (const impl of implsWith(index, name)) {
		const written = impl.written.get(name);
		const { trait } = impl;
		if (formIn(index, impl, name) !== form) continue;
		const fits = fit(impl.target, type);
		if (fits === "no") continue;
		if (trait.k === "repo") add("unknown", { decl: trait.decl }, false);
		else if (trait.k === "other") found.push(unknownCandidate(type));
		else if (written !== undefined) add("unknown", stdTrait(trait.name), false);
		else
			addStd(
				trait.name,
				fits === "yes" && !impl.bounded && under(query, impl.conditions),
			);
	}
	if (type.k === "repo") {
		for (const derive of index.derives.get(type.decl) ?? [])
			addStd(derive.name, !derive.generic && under(query, derive.conditions));
	}
	if (type.k === "repo" || type.k === "ref" || isPointer(type)) {
		for (const [given, premise] of BLANKET_PREMISES) {
			if (STD_TRAITS.get(given)?.get(name) !== form) continue;
			const has = premise ? hasStd(index, type, premise) : "yes";
			if (has !== "no") addStd(given, has === "yes");
		}
	}
	if (type.k === "ref" || isPointer(type)) {
		const own = OWN_TRAITS.get(
			type.k === "ref" ? (type.mut ? "&mut" : "&") : type.name,
		)!;
		const inner = type.k === "ref" ? type.to : (type.args[0] ?? UNKNOWN);
		for (const trait of own.always) addStd(trait, true);
		for (const trait of own.whenInner) {
			if (STD_TRAITS.get(trait)?.get(name) !== form) continue;
			const has = hasStd(index, inner, trait);
			if (has !== "no") addStd(trait, has === "yes");
		}
		for (const trait of own.maybe) addStd(trait, false);
	}
	return found;
}

const unknownCandidate = (receiver: Ty): Candidate => ({
	target: "unknown",
	sure: false,
	inherent: false,
	receiver,
});

const namesOf = (type: Ty): string | null =>
	type.k === "repo" ? type.decl.name : type.k === "std" ? type.name : null;

/** Whether an `impl` that the index could not read may add to `type`. */
export const looseImpls = (index: MethodIndex, type: Ty): LooseImpl[] => {
	const name = namesOf(peel(type));
	return index.loose.filter(
		(impl) => impl.blanket || (name !== null && impl.words.has(name)),
	);
};

/** What may be in every place of a step, without the source showing it. */
export function unseen(query: Query, step: Ty): Candidate[] {
	const { name } = query;
	const found: Candidate[] = [];
	if (mayImport(query))
		found.push({ ...unknownCandidate(step), unseen: "dependency" });
	if (looseImpls(query.index, step).some((i) => i.methods.has(name)))
		found.push(unknownCandidate(step));
	const inner = isPointer(step) ? peel(step.args[0] ?? UNKNOWN) : step;
	const fromStd =
		(inner.k === "std" && !isPointer(inner) && STD_SELF_METHODS.has(name)) ||
		(inner.k === "bound" &&
			inner.dyn &&
			inner.outside.some((p) => ["Any", "Error"].includes(p.at(-1)!)) &&
			STD_DYN_METHODS.has(name));
	if (fromStd)
		found.push({
			target: "outside",
			sure: false,
			inherent: true,
			unseen: "std",
			receiver: step,
		});
	return found;
}

/** A method written as `self: Rc<Self>` and the like. */
function wrappedCandidates(query: Query, place: Ty): Candidate[] {
	const wrapper = peel(place);
	if (!isPointer(wrapper)) return [];
	const inner = peel(wrapper.args[0] ?? UNKNOWN);
	const { index, name } = query;
	const byTrait =
		implsWith(index, name).some(
			(impl) =>
				formIn(index, impl, name) === "other" &&
				fit(impl.target, inner) !== "no",
		) ||
		// A `dyn` or a bounded generic has the methods of its bounds.
		(inner.k === "bound" &&
			(inner.traits.some((t) => index.traits.get(t)?.get(name) === "other") ||
				inner.outside.some(
					(path) =>
						!STD_CRATES.has(path[0]) ||
						STD_TRAITS.get(path.at(-1)!)?.get(name) === "other",
				)));
	return [
		...(byTrait ? [unknownCandidate(inner)] : []),
		...inherentOf(query, inner)
			.filter(([method]) => method.form === "other")
			.map(([method]) => ({
				target: [method.decl],
				sure: false,
				inherent: true,
				receiver: inner,
			})),
	];
}

export function candidatesAt(query: Query, place: Ty): Candidate[] {
	const implementors: [Ty, SelfForm][] = [[place, "value"]];
	if (place.k === "ref")
		implementors.push([place.to, place.mut ? "mut" : "ref"]);
	return [
		...implementors.flatMap(([type, form]) => [
			...inherentCandidates(query, type, form),
			...traitCandidates(query, type, form),
		]),
		...wrappedCandidates(query, place),
	];
}

/** What the parameters in `pattern` stand for when it covers `actual`. */
export function bindings(pattern: Ty, actual: Ty): Map<string, Ty> {
	const into = new Map<string, Ty>();
	bind(pattern, actual, into);
	return into;
}

function bind(pattern: Ty, actual: Ty, into: Map<string, Ty>): void {
	if (isParameter(pattern))
		into.set((pattern as { name: string }).name.slice(1), actual);
	else if (pattern.k === "ref" && actual.k === "ref")
		bind(pattern.to, actual.to, into);
	else if (
		(pattern.k === "repo" || pattern.k === "std") &&
		(actual.k === "repo" || actual.k === "std")
	)
		pattern.args.forEach((arg, i) =>
			bind(arg, actual.args[i] ?? UNKNOWN, into),
		);
}

/** `type` with each parameter replaced by what `bound` has for it. */
function substitute(type: Ty, bound: ReadonlyMap<string, Ty>): Ty {
	if (isParameter(type))
		return bound.get((type as { name: string }).name.slice(1)) ?? UNKNOWN;
	if (type.k === "ref") return ref(substitute(type.to, bound), type.mut);
	return type.k === "repo" || type.k === "std"
		? { ...type, args: type.args.map((arg) => substitute(arg, bound)) }
		: type;
}

/** The type that a repo type dereferences to; null when it does not. */
function derefTarget(query: Query, type: Ty & { k: "repo" }): Ty | null {
	let target: Ty | null = null;
	for (const impl of outsideImpls(query.index, "Deref", type.decl)) {
		if (
			impl.target.k === "unknown" &&
			impl.words?.has(type.decl.name) === false
		)
			continue;
		const fits = fit(impl.target, type);
		if (fits === "no") continue;
		if (target || fits === "maybe" || impl.bounded || !impl.derefTarget)
			return UNKNOWN;
		if (!under(query, impl.conditions)) return UNKNOWN;
		target = substitute(impl.derefTarget, bindings(impl.target, type));
	}
	return target;
}

/** Where rustc looks after `step`; null when it looks no further. */
export const nextStep = (
	index: MethodIndex,
	step: Ty,
	scope: Scope,
): Ty | null =>
	derefOf({ index, scope, conditions: new Set(), name: "" }, step);

export function derefOf(query: Query, step: Ty): Ty | null {
	switch (step.k) {
		case "ref":
			return step.to;
		case "std": {
			if (step.name === "Pin") {
				const pointer = step.args[0] ?? UNKNOWN;
				return pointer.k === "std" && pointer.name === "Pin"
					? UNKNOWN
					: (derefOf(query, pointer) ?? UNKNOWN);
			}
			if (POINTERS.has(step.name)) return step.args[0] ?? UNKNOWN;
			if (step.name === "Vec")
				return { k: "std", name: "slice", args: [step.args[0] ?? UNKNOWN] };
			if (step.name === "array")
				return { k: "std", name: "slice", args: step.args };
			return Object.hasOwn(DEREF_TARGETS, step.name)
				? { k: "std", name: DEREF_TARGETS[step.name], args: [] }
				: null;
		}
		case "repo":
			return derefTarget(query, step);
		case "bound": {
			if (step.target) return step.target;
			const deref = step.outside.some(
				(path) =>
					!STD_CRATES.has(path[0]) ||
					["Deref", "DerefMut"].includes(path.at(-1)!),
			);
			return deref ? UNKNOWN : null;
		}
		default:
			return UNKNOWN;
	}
}
