// Type and const parameters that a `cfg` may leave out, such as the `T` of `struct W<#[cfg(x)] T = K>(T)`. Without the
// parameter its name means what it means in the module.
import type { Node, Tree } from "web-tree-sitter";
import { eitherOf, opposite } from "./cfg.js";
import { conditionsOf, heldIn, waysOf, whether } from "./conditions.js";
import { parentsOf } from "./declarations.js";
import { genericsIn } from "./lists.js";
import { type ModuleGraph, namesNothing, type Scope } from "./module-graph.js";
import { resolvePath } from "./modules.js";
import { nameIn } from "./nodes.js";

const gated = new WeakMap<Tree, boolean>();

function hasGated(tree: Tree): boolean {
	let found = gated.get(tree);
	if (found === undefined) {
		const parents = parentsOf(tree, "attribute_item");
		found = parents.some(({ type }) => type === "type_parameters");
		gated.set(tree, found);
	}
	return found;
}

/** The parameters called `name` of the innermost item around `node` that has one: several where `cfg` picks. */
function parametersNamed(source: string, node: Node, name: string): Node[] {
	for (let at: Node | null = node; at; at = at.parent) {
		const list = at.childForFieldName("type_parameters");
		const own = genericsIn(list, source)
			.map((entry) => entry.node)
			.filter((parameter) => {
				const written = parameter.childForFieldName("name") ?? parameter;
				return nameIn(source, written) === name;
			});
		if (own.length > 0) return own;
	}
	return [];
}

/**
 * The code at `node` in the builds in which its generic parameter `name` is there, and in those in which it is not. Null
 * where there are no such builds: also where the name would mean nothing without the parameter, which rustc rejects.
 */
export function parameterAt(
	graph: ModuleGraph,
	scope: Scope,
	node: Node,
	name: string,
): { present: Scope | null; absent: Scope | null } {
	const always = { present: scope, absent: null };
	const file = graph.files.get(scope.file)!;
	if (!hasGated(file.tree)) return always;
	const own = parametersNamed(file.source, node, name);
	if (own.length === 0) return always;
	// An item in a block behind the parameter hides it.
	const isHidden = scope.locals.some(
		({ start, items }) => start > own[0].startIndex && items.has(name),
	);
	if (isHidden) return always;
	const here = { ...scope, at: node.startIndex };
	const isThere = whether(
		heldIn(graph, here),
		own.flatMap((one) => waysOf(graph, file, scope.modPath, one)),
	);
	if (isThere === "yes") return always;
	if (isThere === "no") return { present: null, absent: scope };
	const conditions = eitherOf(own.map((one) => conditionsOf(one, file.source)));
	const under = (...more: string[]): Scope => ({
		...here,
		under: [...(scope.under ?? []), ...more],
	});
	const absent = under(opposite(conditions));
	const ns = own[0].type === "const_parameter" ? "value" : "type";
	return namesNothing(resolvePath(graph, absent, [name], ns))
		? always
		: { present: under(...conditions), absent };
}
