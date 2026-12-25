import type { Node } from "web-tree-sitter";
import type { Scope } from "../modules.js";
import type { Ty } from "../types.js";
import {
	constructorOf,
	fieldCount,
	fieldOf,
	typeDeclOf,
} from "./repo-decls.js";
import {
	childrenOf,
	hideByPattern,
	isConstant,
	joinBound,
	nameOf,
	newFrame,
	positions,
	scopeOf,
} from "./scopes.js";
import type { Constructor, Context, Frame, Walk } from "./state.js";
import { valuesInTypes } from "./type-values.js";
import {
	argOf,
	behind,
	peel,
	settled,
	SLICES,
	std,
	thaw,
	UNKNOWN,
} from "./types.js";

/** The name that a pattern of a list gives to the rest, as in `ref rest @ ..`. */
function restName(pattern: Node): Node | undefined {
	const [first, second] = positions(pattern);
	if (pattern.type === "ref_pattern" || pattern.type === "mut_pattern")
		return first && restName(first);
	return pattern.type === "captured_pattern" &&
		second?.type === "remaining_field_pattern"
		? first
		: undefined;
}

/** The type of a field of the constructor in a pattern, given the value that is matched. */
function partOf(
	walk: Walk,
	constructor: Constructor | null,
	field: string | number,
	value: Ty,
	scope: Scope,
): Ty {
	if (!constructor) return UNKNOWN;
	const base = peel(value);
	if ("std" in constructor) {
		const name = constructor.std === "Some" ? "Option" : "Result";
		return base.k === "std" && base.name === name
			? argOf(base, constructor.std === "Err" ? 1 : 0)
			: UNKNOWN;
	}
	const { decl } = constructor;
	const args =
		base.k === "repo" && base.decl === typeDeclOf(walk, decl) ? base.args : [];
	return fieldOf(walk, decl, field, args, scope)?.type ?? UNKNOWN;
}

/** Adds what a pattern binds. `whole`: the pattern is all there is, so a name has the type of the value. */
export function bindPattern(
	walk: Walk,
	node: Node,
	type: Ty,
	whole: boolean,
	frame: Frame,
	context: Context,
): void {
	const value = settled(type);
	const inner = (child: Node, t: Ty) =>
		bindPattern(walk, child, t, false, frame, context);
	const bindName = (name: Node, t: Ty) =>
		frame.vars.set(nameOf(walk, name), thaw(t));
	const scope = scopeOf(walk, frame, context);
	switch (node.type) {
		case "identifier":
		case "shorthand_field_identifier":
			if (!isConstant(walk, nameOf(walk, node), node, frame, context))
				bindName(node, whole ? value : behind(value));
			return;
		case "mut_pattern": {
			const [pattern] = positions(node);
			if (pattern) bindPattern(walk, pattern, value, whole, frame, context);
			return;
		}
		case "ref_pattern": {
			const [pattern] = positions(node);
			if (pattern) inner(pattern, behind(value));
			return;
		}
		case "captured_pattern": {
			const [name, pattern] = positions(node);
			bindName(name, whole ? value : behind(value));
			if (pattern) inner(pattern, value);
			return;
		}
		case "reference_pattern": {
			const [pattern] = positions(node);
			const target =
				value.k === "ref" ? value.to : value.k === "maybeRef" ? value : UNKNOWN;
			if (pattern) inner(pattern, target);
			return;
		}
		case "tuple_pattern": {
			const items = positions(node);
			if (items.length === 1 && !node.children.some((c) => c?.type === ",")) {
				bindPattern(walk, items[0], value, whole, frame, context);
				return;
			}
			const base = peel(value);
			const parts = base.k === "std" && base.name === "tuple" ? base.args : [];
			bindList(items, (i, fromEnd) =>
				fromEnd ? (parts[parts.length - i] ?? UNKNOWN) : (parts[i] ?? UNKNOWN),
			);
			return;
		}
		case "slice_pattern": {
			const base = peel(value);
			const list = base.k === "std" && SLICES.has(base.name) ? base : null;
			const item = list ? argOf(list) : UNKNOWN;
			// The rest of an array is a shorter array.
			const rest = list
				? behind(std(list.name === "array" ? "array" : "slice", item))
				: UNKNOWN;
			for (const pattern of positions(node)) {
				const name = restName(pattern);
				if (name) bindName(name, rest);
				else inner(pattern, item);
			}
			return;
		}
		case "tuple_struct_pattern": {
			const path = node.childForFieldName("type")!;
			valuesInTypes(walk, path, frame, context);
			const constructor = constructorOf(walk, path, "value", frame, context);
			const last =
				path.type === "scoped_identifier"
					? path.childForFieldName("name")!
					: path;
			// Where the source did not parse, the grammar can read a call as a pattern.
			if (!context.poisoned || constructor) walk.visited.add(last.startIndex);
			const items = positions(node).filter(
				(c) => c.startIndex !== path.startIndex,
			);
			const count =
				constructor && "decl" in constructor
					? fieldCount(walk, constructor.decl)
					: 1;
			bindList(items, (i, fromEnd) =>
				partOf(walk, constructor, fromEnd ? count - i : i, value, scope),
			);
			return;
		}
		case "struct_pattern": {
			const path = node.childForFieldName("type")!;
			valuesInTypes(walk, path, frame, context);
			const constructor = constructorOf(walk, path, "type", frame, context);
			for (const field of childrenOf(node)) {
				if (field.type !== "field_pattern") continue;
				const name = field.childForFieldName("name");
				const pattern = field.childForFieldName("pattern");
				if (!name) continue;
				const part = partOf(
					walk,
					constructor,
					nameOf(walk, name),
					value,
					scope,
				);
				if (pattern) inner(pattern, part);
				else if (name.type === "shorthand_field_identifier")
					bindName(name, behind(part));
			}
			return;
		}
		case "or_pattern": {
			const alternatives = positions(node).map((pattern) => {
				const local = newFrame(frame);
				bindPattern(walk, pattern, value, whole, local, context);
				return local.vars;
			});
			const names = new Set(alternatives.flatMap((vars) => [...vars.keys()]));
			for (const name of names) {
				const type = joinBound(alternatives.map((vars) => vars.get(name)));
				if (type) frame.vars.set(name, type);
			}
			return;
		}
		case "macro_invocation": {
			const given = childrenOf(node).find((c) => c.type === "token_tree");
			if (given) hideByPattern(walk, given, frame, context);
			return;
		}
		case "ERROR":
			hideByPattern(walk, node, frame, context);
			return;
		default:
			// Such as a constant with type arguments, or a range that ends in one.
			valuesInTypes(walk, node, frame, context);
	}

	/** Binds the patterns of a list, where `..` may leave out any number in the middle. */
	function bindList(
		items: Node[],
		typeAt: (i: number, fromEnd: boolean) => Ty,
	): void {
		const rest = items.findIndex((c) => c.type === "remaining_field_pattern");
		items.forEach((pattern, i) => {
			if (i === rest) return;
			const fromEnd = rest >= 0 && i > rest;
			inner(pattern, typeAt(fromEnd ? items.length - i : i, fromEnd));
		});
	}
}
