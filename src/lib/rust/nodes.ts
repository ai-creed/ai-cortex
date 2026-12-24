import type { Node, Tree } from "web-tree-sitter";

/** The types that `nodesOf` can be asked for. A search for `ERROR` drops all others, so it is not one of them. */
export const NODE_TYPES = [
	"array_type",
	"associated_type",
	"attribute_item",
	"block",
	"declaration_list",
	"enum_item",
	"function_item",
	"function_signature_item",
	"impl_item",
	"inner_attribute_item",
	"macro_definition",
	"macro_invocation",
	"mod_item",
	"scoped_type_identifier",
	"struct_item",
	"trait_item",
	"type_arguments",
	"type_identifier",
	"type_item",
	"union_item",
	"use_declaration",
] as const;

export type NodeType = (typeof NODE_TYPES)[number];

type Listed = {
	all: readonly Node[];
	parts: Map<string, readonly Node[]>; // by the types that were asked for
};

const listed = new WeakMap<Tree, Listed>();

/**
 * The nodes of a tree that have one of `types`, in the order of the code, an outer one in front of those inside it. A
 * search visits every node of the tree, so there is one for all that ask.
 */
export function nodesOf(tree: Tree, ...types: NodeType[]): readonly Node[] {
	let found = listed.get(tree);
	if (!found) {
		const all = tree.rootNode.descendantsOfType([...NODE_TYPES]);
		found = { all: all.filter((node) => node !== null), parts: new Map() };
		listed.set(tree, found);
	}
	const key = types.join();
	let part = found.parts.get(key);
	if (!part) {
		const wanted = new Set<string>(types);
		part = found.all.filter((node) => wanted.has(node.type));
		found.parts.set(key, part);
	}
	return part;
}

/** Frees the memory of the nodes of a tree that is not expected to be asked again. */
export const dropNodes = (tree: Tree): boolean => listed.delete(tree);
