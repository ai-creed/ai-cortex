import { NOTHING_HELD } from "../conditions.js";
import type { Ty } from "../types.js";
import { type MethodIndex, UNKNOWN } from "./method-index.js";
import { isOpen } from "./open.js";
import { stdRef } from "./trait-refs.js";
import {
	closureOf,
	covering,
	deepBase,
	type Env,
	envOf,
	givenType,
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
	const { impls, sure } = covering(
		env,
		implsFor(env, stdRef("Deref"), type),
		type,
	);
	if (impls.length > 0 && sure.size === 0) return UNKNOWN;
	for (const impl of sure) {
		if (!impl.derefTarget) return UNKNOWN;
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
	const env = envOf(index, NOTHING_HELD, new Set());
	return derefOf(givenType(env, step), step);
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
