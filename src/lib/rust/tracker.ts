import type { RefEdge } from "../models.js";
import type { FileDecls } from "./declarations.js";
import type { MethodIndex } from "./methods.js";
import type { ModuleGraph } from "./modules.js";
import { closure, expression } from "./tracker/expressions.js";
import { bodyItem, items } from "./tracker/items.js";
import { childrenOf } from "./tracker/scopes.js";
import type { TrackedCall, Walk } from "./tracker/state.js";

export type { Outcome } from "./methods.js";
export type { TrackedCall } from "./tracker/state.js";

/**
 * Walks every body of a file and tells what each call in it calls. `visited` gets the position of every name that was
 * looked at as a call, a constructor or a value, and `values` the `value` rows. `called` holds the positions of the
 * names that the tokens show as called.
 */
export function trackFile(
	file: FileDecls,
	graph: ModuleGraph,
	index: MethodIndex,
	visited: Set<number> = new Set(),
	values: RefEdge[] = [],
	called: ReadonlySet<number> = new Set(),
): TrackedCall[] {
	const walk: Walk = {
		file,
		graph,
		index,
		called,
		visited,
		calls: [],
		values,
		decls: new Map(file.decls.map((d) => [d.node.startIndex, d])),
		aliases: new Map(),
		expected: new Map(),
		expression,
		closure,
		bodyItem,
	};
	const root = file.tree.rootNode;
	items(walk, root.type === "ERROR" ? [root] : childrenOf(root), []);
	return walk.calls;
}
