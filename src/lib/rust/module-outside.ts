import { DEP_TRAITS } from "./dep-traits.js";
import {
	locksTo,
	type Module,
	type Namespace,
	type Target,
} from "./module-graph.js";
import { PRELUDE_TRAIT_MODULES, STD_CRATES } from "./prelude.js";
import { isInStd, kindInStd } from "./std-items.js";
import { STD_TRAIT_MODULES } from "./std-names.js";

type Outside = Target & { kind: "outside" };

/** An outside path that is certainly a module: a crate, or a module of std. */
export const isOutsideModule = (path: readonly string[]): boolean =>
	path.length === 1 ||
	(STD_CRATES.has(path[0]) && kindInStd(path) === "module");

/** What tells the trait of std at a path from others; undefined when there is none. */
export function keyInStd(path: readonly string[]): string | undefined {
	const name = path.at(-1)!;
	const module =
		path[1] === "prelude" ? PRELUDE_TRAIT_MODULES.get(name) : path[1];
	const key = `${module}::${name}`;
	const isTrait =
		STD_CRATES.has(path[0]) &&
		module !== undefined &&
		(STD_TRAIT_MODULES.get(name) === module || STD_TRAIT_MODULES.has(key));
	return isTrait ? key : undefined;
}

/** The same for a trait of a dependency whose source was read. */
export function keyInDependency(
	module: Module,
	path: readonly string[],
): string | undefined {
	const [crate] = path;
	const name = path.at(-1)!;
	const table = DEP_TRAITS.get(crate);
	return table?.traits.has(name) && locksTo(module, crate, table.version)
		? `${crate}::${name}`
		: undefined;
}

/**
 * Whether an outside path names something in the namespace, as a function is no type and a trait no value; null where
 * nothing tells. The source of `use dep::parse;` does not show whether that is a function or a module, and a trait or a
 * module of a dependency may have a macro of its name beside it.
 */
function isIn({ path, isTrait }: Outside, ns: Namespace): boolean | null {
	if (STD_CRATES.has(path[0])) return isInStd(path, ns);
	if (ns === "macro") return null;
	return isTrait || isOutsideModule(path) ? ns === "type" : null;
}

/** Whether an outside path certainly names something in the namespace, or else what stands behind it may be meant. */
export const isCertain = (target: Outside, ns: Namespace): boolean =>
	isIn(target, ns) === true;

/** What the path of a `use` line in `module` means, or null where it certainly means nothing in the namespace. */
export function outsideIn(
	target: Outside,
	ns: Namespace,
	module: Module,
): Outside | null {
	const isTrait = keyInDependency(module, target.path) !== undefined;
	const known = isTrait ? { ...target, isTrait } : target;
	return isIn(known, ns) === false ? null : known;
}
