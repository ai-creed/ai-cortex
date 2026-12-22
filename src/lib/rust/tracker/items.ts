import type { Node } from "web-tree-sitter";
import type { Decl } from "../declarations.js";
import { conditionsOf } from "../module-tree.js";
import { resolvePath, type Scope, type TraitName } from "../modules.js";
import { boundOf, bringsSized, type Ty, typeOf } from "../types.js";
import { block, expression } from "./expressions.js";
import { bindPattern } from "./patterns.js";
import {
	bindGated,
	childrenOf,
	hoist,
	isGated,
	nameOf,
	newFrame,
	scopeOf,
	segmentsOf,
	textOf,
	written,
} from "./scopes.js";
import type { Context, Frame, Walk } from "./state.js";
import { UNKNOWN } from "./types.js";

/** The bounds of the generic parameters of an item, on top of those around it. */
function genericsOf(
	walk: Walk,
	node: Node,
	around: ReadonlyMap<string, Ty>,
	self: Ty,
	scope: Scope,
): Map<string, Ty> {
	const generics = new Map(around);
	const parameters = childrenOf(node.childForFieldName("type_parameters"));
	for (const parameter of parameters) {
		const name = parameter.childForFieldName("name");
		if (name && !parameter.type.includes("lifetime"))
			generics.set(nameOf(walk, name), UNKNOWN);
	}
	const predicates = childrenOf(node)
		.filter((child) => child.type === "where_clause")
		.flatMap(childrenOf);
	for (const parameter of parameters) {
		const name = parameter.childForFieldName("name");
		if (!name || parameter.type !== "type_parameter") continue;
		const text = nameOf(walk, name);
		const bounds = [
			parameter,
			...predicates.filter((p) => {
				const left = p.childForFieldName("left");
				return left && textOf(walk, left) === text;
			}),
		].flatMap((bounded) => childrenOf(bounded.childForFieldName("bounds")));
		generics.set(
			text,
			boundOf(bounds, false, scope, self, generics, walk.graph),
		);
	}
	return generics;
}

function fn(walk: Walk, node: Node, around: Frame, context: Context): void {
	const body = node.childForFieldName("body");
	if (!body) return;
	const scope = scopeOf(walk, around, context);
	const inner = {
		...context,
		generics: genericsOf(walk, node, context.generics, context.self, scope),
		poisoned: context.poisoned || node.hasError,
	};
	const frame = newFrame(around, true);
	for (const parameter of childrenOf(node.childForFieldName("parameters"))) {
		if (parameter.type === "self_parameter") {
			const text = textOf(walk, parameter);
			frame.vars.set(
				"self",
				text.startsWith("&")
					? { k: "ref", mut: /\bmut\b/u.test(text), to: inner.self }
					: inner.self,
			);
			continue;
		}
		if (parameter.type !== "parameter") continue;
		const pattern = parameter.childForFieldName("pattern");
		const annotation = parameter.childForFieldName("type");
		if (!pattern || !annotation) continue;
		const type = written(walk, annotation, frame, inner);
		const bind = (into: Frame) => {
			if (pattern.type === "self") into.vars.set("self", type);
			else bindPattern(walk, pattern, type, true, into, inner);
		};
		if (isGated(walk, parameter, inner)) bindGated(frame, bind);
		else bind(frame);
	}
	block(walk, body, frame, inner);
}

/** The functions and constants of an `impl` or trait. */
function members(
	walk: Walk,
	node: Node,
	around: Frame,
	context: Context,
	callerOf: (member: Node) => Decl | null,
): void {
	const scope = scopeOf(walk, around, context);
	let self: Ty;
	let generics: Map<string, Ty>;
	let trait: TraitName | null = null;
	if (node.type === "impl_item") {
		generics = genericsOf(walk, node, new Map(), UNKNOWN, scope);
		const type = node.childForFieldName("type");
		self = type ? typeOf(type, scope, UNKNOWN, generics, walk.graph) : UNKNOWN;
		const path = node.childForFieldName("trait");
		const segments = path && segmentsOf(walk, path);
		const found = segments && resolvePath(walk.graph, scope, segments, "type");
		if (found?.kind === "decls") trait = { decl: found.decls[0] };
		else if (found?.kind === "outside") trait = { path: found.path };
	} else {
		const own = walk.decls.get(node.startIndex);
		if (own) trait = { decl: own };
		self = own
			? {
					k: "bound",
					traits: [own],
					outside: [],
					dyn: false,
					sized: bringsSized(own, walk.graph),
					target: null,
				}
			: UNKNOWN;
		generics = genericsOf(walk, node, new Map(), self, scope);
	}
	for (const member of childrenOf(node.childForFieldName("body"))) {
		const inner = {
			...context,
			self,
			generics,
			trait,
			from: callerOf(member),
		};
		if (member.type === "function_item") fn(walk, member, around, inner);
		else if (member.type === "const_item")
			expression(
				walk,
				member.childForFieldName("value"),
				newFrame(around, true),
				inner,
			);
	}
}

/** An item inside a function body; its calls belong to that function. */
export function bodyItem(
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): void {
	const own = {
		...context,
		self: UNKNOWN,
		trait: null,
		generics: new Map<string, Ty>(),
	};
	switch (node.type) {
		case "function_item":
			fn(walk, node, frame, own);
			return;
		case "impl_item":
		case "trait_item":
			members(walk, node, frame, own, () => context.from);
			return;
		case "const_item":
		case "static_item":
			expression(
				walk,
				node.childForFieldName("value"),
				newFrame(frame, true),
				own,
			);
			return;
		case "foreign_mod_item":
			return;
		case "mod_item": {
			// Module paths do not reach into a module of a body.
			const hidden = { ...own, poisoned: true };
			const inner = newFrame(frame, true);
			const statements = childrenOf(node.childForFieldName("body"));
			hoist(walk, statements, inner, own.modPath);
			for (const child of statements) bodyItem(walk, child, inner, hidden);
		}
	}
}

/** The items of a file or of an inline module. */
export function items(
	walk: Walk,
	nodes: Node[],
	modPath: readonly string[],
): void {
	for (const node of nodes) {
		const context: Context = {
			from: walk.decls.get(node.startIndex) ?? null,
			modPath,
			self: UNKNOWN,
			trait: null,
			generics: new Map(),
			conditions: new Set(conditionsOf(node, walk.file.source)),
			poisoned: false,
		};
		const frame = newFrame(null);
		switch (node.type) {
			case "function_item":
				fn(walk, node, frame, context);
				break;
			case "const_item":
			case "static_item":
				expression(walk, node.childForFieldName("value"), frame, context);
				break;
			case "impl_item":
			case "trait_item":
				members(
					walk,
					node,
					frame,
					context,
					(member) => walk.decls.get(member.startIndex) ?? null,
				);
				break;
			case "enum_item":
				for (const variant of childrenOf(node.childForFieldName("body")))
					expression(walk, variant.childForFieldName("value"), frame, context);
				break;
			case "mod_item": {
				const name = node.childForFieldName("name");
				const body = node.childForFieldName("body");
				if (name && body)
					items(walk, childrenOf(body), [...modPath, nameOf(walk, name)]);
				break;
			}
			case "ERROR":
				items(walk, childrenOf(node), modPath);
				break;
		}
	}
}
