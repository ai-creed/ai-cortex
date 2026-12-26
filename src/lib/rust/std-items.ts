import type { Namespace } from "./module-graph.js";
import { PRIMITIVES, STD_CRATES } from "./prelude.js";
import { STD_ITEMS } from "./std-names.js";
import { ALL_ELSE, type StdKind, type StdModule } from "./std-table.js";

const moduleOfStd = ([, ...path]: readonly string[]): StdModule | undefined =>
	STD_ITEMS.get(path.join("::"));

/** What std has at a path. The table is of one version, so what it lacks may still be there. */
export function kindInStd(path: readonly string[]): StdKind {
	if (path.length === 1) return "module";
	return moduleOfStd(path.slice(0, -1))?.kinds.get(path.at(-1)!) ?? "untold";
}

/** Whether what std has at a path is in the namespace; null where the table does not tell. */
export function isInStd(
	path: readonly string[],
	ns: Namespace,
): boolean | null {
	const kind = kindInStd(path);
	if (kind === "untold") return null;
	if (ns === "macro")
		return moduleOfStd(path.slice(0, -1))?.macros.has(path.at(-1)!) ?? false;
	if (kind === "macro" || kind === "both") return kind === "both";
	return (kind === "value") === (ns === "value");
}

/**
 * Whether a glob of what `path`, in std, names may bring `name`. Where a module was read as a whole, it has nothing but
 * what is listed.
 */
export function globOfStdBrings(
	path: readonly string[],
	name: string,
	ns: Namespace,
): boolean {
	const listed = isInStd([...path, name], ns);
	if (listed !== null) return listed;
	const kinds = moduleOfStd(path)?.kinds;
	return !kinds || kinds.has(name) || kinds.has(ALL_ELSE);
}

/** Whether a path from outside the repo may be another name for a type that has a name in std-table.ts. */
export function mayBeAlias(path: readonly string[]): boolean {
	if (path.length === 1) return false; // a crate
	return (
		!STD_CRATES.has(path[0]) || ["alias", "untold"].includes(kindInStd(path))
	);
}

// The types of C are the ones of other crates that are written in lower case.
const C_TYPE = /^(?:c_[a-z]+|[a-z][a-z0-9_]*_t)$/u;

/** Whether a path from outside the repo may name a type or a trait. */
export function mayBeTypeOutside(path: readonly string[]): boolean {
	const name = path.at(-1)!;
	if (STD_CRATES.has(path[0]))
		return kindInStd(path) !== "module" && isInStd(path, "type") !== false;
	// By convention a module is lower case and a type is not.
	return /^[A-Z]/u.test(name) || PRIMITIVES.has(name) || C_TYPE.test(name);
}
