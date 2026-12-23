import type { Node } from "web-tree-sitter";
import { childrenOf, newFrame, NO_GENERICS, textOf } from "./scopes.js";
import type { Context, Frame, Walk } from "./state.js";

/** Whether a node may have an array, a block or a discriminant. Most types have none, and are not worth a walk. */
const mayHoldCode = (walk: Walk, node: Node): boolean =>
	/[;{=]/u.test(textOf(walk, node));

/** The part of a node of a type that is code, if it is not a block. */
function codeIn(node: Node): Node | null {
	if (node.type === "array_type") return node.childForFieldName("length");
	return node.type === "enum_variant" ? node.childForFieldName("value") : null;
}

/**
 * Walks the code inside a type, or inside a node that writes types: the length of an array, a discriminant, and a const
 * argument or default in braces.
 */
export function valuesInTypes(
	walk: Walk,
	node: Node | null | undefined,
	frame: Frame,
	context: Context,
): void {
	if (!node || !mayHoldCode(walk, node)) return;
	// Such code sees the items around it and the const parameters, but no variable.
	const inside = newFrame(frame, NO_GENERICS);
	const visit = (at: Node, around: Context): void => {
		// A field or variant makes the calls in its own type.
		const own = walk.decls.get(at.startIndex);
		const held = own?.node.id === at.id ? { ...around, from: own } : around;
		const code = codeIn(at);
		// The code in the pattern of a parameter is walked where that is bound.
		const pattern =
			at.type === "parameter" ? at.childForFieldName("pattern") : null;
		for (const child of childrenOf(at)) {
			if (child.id === pattern?.id) continue;
			if (child.type === "block" || child.id === code?.id)
				walk.expression(walk, child, inside, held);
			else if (mayHoldCode(walk, child)) visit(child, held);
		}
	};
	if (node.type === "block") walk.expression(walk, node, inside, context);
	else visit(node, context);
}

/** `valuesInTypes` for all of an item but its body and its value, which are walked as code. */
export function valuesInHeader(
	walk: Walk,
	item: Node,
	frame: Frame,
	context: Context,
): void {
	const code = ["body", "value"].map((f) => item.childForFieldName(f)?.id);
	for (const child of childrenOf(item))
		if (!code.includes(child.id)) valuesInTypes(walk, child, frame, context);
}

/** Whether a function without a body has anything to walk. */
export const hasCodeInHeader = (walk: Walk, item: Node): boolean =>
	childrenOf(item).some((child) => mayHoldCode(walk, child));
