export { unwrapped } from "./methods/aliases.js";
export { outsideCandidates } from "./methods/dependencies.js";
export {
	type Found,
	findMethod,
	lookupMethod,
	type Outcome,
	type Surroundings,
} from "./methods/lookup.js";
export {
	buildMethodIndex,
	type MethodIndex,
	parameterNames,
	parameterType,
} from "./methods/method-index.js";
export { isOpen } from "./methods/open.js";
export { findFunction, findTraitFunction } from "./methods/paths.js";
export { traitImplRows } from "./methods/rows.js";
export { bindings, nextStep } from "./methods/steps.js";
export {
	readBounds,
	repoTrait,
	stdRefAt,
	type TraitRef,
} from "./methods/trait-refs.js";
export { envOf, hasTrait, type Known } from "./methods/traits.js";
