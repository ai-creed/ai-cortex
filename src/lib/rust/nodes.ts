import type { Node, Tree } from "web-tree-sitter";
import { plain } from "./lexer.js";

/** The types that `nodesOf` can be asked for. A search for `ERROR` drops all others, so it is not one of them. */
export const NODE_TYPES = [
	"array_type",
	"associated_type",
	"attribute_item",
	"block",
	"declaration_list",
	"enum_item",
	"extern_crate_declaration",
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
	all: readonly { node: Node; type: string }[]; // a node asks the parser for its type each time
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
		const all = tree.rootNode
			.descendantsOfType([...NODE_TYPES])
			.flatMap((node) => (node ? [{ node, type: node.type }] : []));
		found = { all, parts: new Map() };
		listed.set(tree, found);
	}
	const key = types.join();
	let part = found.parts.get(key);
	if (!part) {
		const wanted = new Set<string>(types);
		part = found.all
			.filter(({ type }) => wanted.has(type))
			.map(({ node }) => node);
		found.parts.set(key, part);
	}
	return part;
}

/** Frees the memory of the nodes of a tree that is not expected to be asked again. */
export const dropNodes = (tree: Tree): boolean => listed.delete(tree);

/** The regions in a node that did not parse. */
export function unparsedIn(node: Node): Node[] {
	if (node.type === "ERROR") return [node];
	if (!node.hasError) return [];
	return node.children.flatMap((child) => (child ? unparsedIn(child) : []));
}

/** The name that a node writes. */
export const nameIn = (source: string, node: Node): string =>
	plain(source.slice(node.startIndex, node.endIndex));

const isError = (node: Node | null, token: string): boolean =>
	node?.type === "ERROR" &&
	node.childCount === 1 &&
	node.firstChild?.type === token;

// The grammar has no lifetime as the first bound of a trait object. In `dyn 'static + Tr` it leaves the `dyn` in front of
// the type as an error, and in `dyn 'a + Tr` it takes the `a` for a trait and only the quote for an error.
const isLoneDyn = (node: Node | null): boolean => isError(node, "dyn");

/** What a type or a list of types holds, without the comments. */
export const childrenOf = (node: Node | null): Node[] =>
	(node?.namedChildren ?? []).filter(
		(child): child is Node =>
			child !== null && !child.type.includes("comment") && !isLoneDyn(child),
	);

/** The bounds that a type with a `+` holds directly, without the lifetimes. */
export const boundsIn = (type: Node): Node[] =>
	childrenOf(type).filter(
		(bound) =>
			bound.type !== "lifetime" &&
			(bound.type !== "dynamic_type" ||
				!bound.children.some((child) => isError(child, "'"))),
	);

/** The `dyn` that is no part of the type which it stands in front of. */
export function dynBefore(type: Node): Node | null {
	if (type.type !== "bounded_type") return null;
	let before = type.previousSibling;
	while (before?.type.includes("comment")) before = before.previousSibling;
	return isLoneDyn(before) ? before : null;
}
