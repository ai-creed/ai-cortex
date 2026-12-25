import { DEP_TRAITS } from "./dep-traits.js";
import {
	locksTo,
	type Module,
	type Namespace,
	type Target,
} from "./module-graph.js";
import { PRELUDE_TRAIT_MODULES, STD_CRATES, STD_MODULES } from "./prelude.js";
import { LISTED_MACROS } from "./source.js";
import {
	STD_LOWER_NAMES,
	STD_TRAIT_MODULES,
	STD_VARIANTS,
} from "./std-names.js";

type Outside = Target & { kind: "outside" };

/** An outside path that is certainly a type or a module: a crate, or a module at the root of a std crate. */
export const isOutsideModule = (path: readonly string[]): boolean =>
	path.length === 1 ||
	(path.length === 2 && STD_CRATES.has(path[0]) && STD_MODULES.has(path[1]));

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

/** Whether the lists have a function of std at the path. In `ffi` they are all types of C, and in `os` some of them. */
const isFunctionOfStd = ([
	crate,
	module,
	...rest
]: readonly string[]): boolean =>
	STD_CRATES.has(crate) &&
	rest.length > 0 &&
	rest.at(-1) !== "consts" &&
	STD_LOWER_NAMES.get(module)?.includes(rest.at(-1)!) === true;

/**
 * Whether an outside path certainly names something in the namespace. The source of `use dep::parse;` does not show
 * whether that is a function or a module, and what stands behind the name in the other namespace may be meant.
 */
export function isCertain({ path, isTrait }: Outside, ns: Namespace): boolean {
	const last = path.at(-1)!;
	const isListed = isFunctionOfStd(path);
	const isVariant =
		STD_CRATES.has(path[0]) &&
		STD_VARIANTS.get(path.at(-2)!)?.includes(last) === true;
	if (ns === "value") return isVariant || (path[1] !== "ffi" && isListed);
	if (ns !== "type") return false;
	if (isTrait || isVariant || isOutsideModule(path)) return true;
	if (!STD_CRATES.has(path[0])) return false;
	return isListed
		? path[1] === "ffi"
		: // Constants have no lower case.
			STD_MODULES.has(last) || /^_*[A-Z].*[a-z]/u.test(last);
}

/** Whether an outside path certainly names nothing in the namespace, as a function is no type and a trait no value. */
function isNothingIn({ path, isTrait }: Outside, ns: Namespace): boolean {
	if (ns === "macro") return false;
	const last = path.at(-1)!;
	const isListed = LISTED_MACROS.has(last) && !STD_MODULES.has(last);
	if (path.length === 2 && STD_CRATES.has(path[0]) && isListed) return true;
	return ns === "value"
		? isTrait === true || isOutsideModule(path)
		: isFunctionOfStd(path) &&
				!["ffi", "os"].includes(path[1]) &&
				!STD_MODULES.has(last);
}

/** What the path of a `use` line in `module` means, or null where it certainly means nothing in the namespace. */
export function outsideIn(
	target: Outside,
	ns: Namespace,
	module: Module,
): Outside | null {
	const { path } = target;
	const isTrait = !!(keyInStd(path) ?? keyInDependency(module, path));
	const known = isTrait ? { ...target, isTrait } : target;
	return isNothingIn(known, ns) ? null : known;
}
