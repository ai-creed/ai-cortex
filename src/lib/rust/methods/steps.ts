import type { Ty } from "../types.js";
import { type MethodIndex, UNKNOWN } from "./method-index.js";
import { isOpen } from "./open.js";
import { stdRef } from "./trait-refs.js";
import {
	closureOf,
	deepBase,
	type Env,
	envOf,
	fits,
	implsFor,
	isPointer,
	match,
	mayBeLoose,
	newLookup,
	substitute,
	tyKey,
} from "./traits.js";

/** The type that a repo type dereferences to; null when it does not. */
function derefTarget(env: Env, type: Ty & { k: "repo" }): Ty | null {
	const { index } = env;
	let target: Ty | null = null;
	const all = implsFor(env, stdRef("Deref"), type)
		.map((impl) => ({ impl, fit: fits(env, impl, type) }))
		.filter(({ fit }) => fit !== "no");
	// Impls of one trait do not overlap, so beside one that is certain an uncertain one cannot hold.
	const sure = all.filter(({ fit }) => fit === "yes");
	for (const { impl, fit } of sure.length > 0 ? sure : all) {
		if (fit === "maybe" || !impl.derefTarget) return UNKNOWN;
		const bound = new Map<string, Ty>();
		match(impl.target, type, bound);
		const next = substitute(impl.derefTarget, bound);
		if (target && tyKey(target) !== tyKey(next)) return UNKNOWN;
		target = next;
	}
	if (target) return target;
	const loose = (index.looseTraits.get("Deref") ?? []).some((impl) =>
		mayBeLoose(impl, type),
	);
	return loose || isOpen(index, type.decl) ? UNKNOWN : null;
}

const DEREF_TARGETS: Record<string, string> = {
	String: "str",
	PathBuf: "Path",
	OsString: "OsStr",
	CString: "CStr",
};

/** What the generic names of `pattern`, the type of an `impl`, stand for in `actual`. */
export function bindings(pattern: Ty, actual: Ty): Map<string, Ty> {
	const into = new Map<string, Ty>();
	match(pattern, actual, into);
	return into;
}

/** `derefOf` for a type outside any call. */
export function nextStep(index: MethodIndex, step: Ty): Ty | null {
	newLookup(index);
	return derefOf(envOf(index, new Set(), new Set()), step);
}

/** Where rustc looks after `step`; null when it looks no further. */
export function derefOf(env: Env, step: Ty): Ty | null {
	switch (step.k) {
		case "ref":
			return step.to;
		case "std": {
			const [first = UNKNOWN] = step.args;
			if (step.name === "Pin") {
				if (first.k === "std" && first.name === "Pin") return UNKNOWN;
				return derefOf(env, first) ?? UNKNOWN;
			}
			if (isPointer(step)) return first;
			if (step.name === "Vec" || step.name === "array")
				return { k: "std", name: "slice", args: [first] };
			return Object.hasOwn(DEREF_TARGETS, step.name)
				? { k: "std", name: DEREF_TARGETS[step.name], args: [] }
				: null;
		}
		case "repo":
			return derefTarget(env, step);
		case "bound": {
			const closure = closureOf(env.index, step);
			const isDeref =
				step.target !== null ||
				closure.std.has("Deref") ||
				closure.std.has("DerefMut");
			if (isDeref) {
				// A condition on `P::Target` may say more about the target than the bound does.
				return step.target && !env.asked.has("::Target")
					? step.target
					: UNKNOWN;
			}
			return closure.dep.length > 0 || closure.unknown ? UNKNOWN : null;
		}
		default:
			return deepBase(step) ? null : UNKNOWN;
	}
}
