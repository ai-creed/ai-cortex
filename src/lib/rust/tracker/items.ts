import type { Node } from "web-tree-sitter";
import type { Decl } from "../declarations.js";
import { boundsOf, entriesOf, genericsIn, isReceiver } from "../lists.js";
import { conditionsOf } from "../module-tree.js";
import { resolvePath, type Scope, type TraitName } from "../modules.js";
import { boundOf, bringsSized, type Ty } from "../types.js";
import { block, expression } from "./expressions.js";
import { bindPattern } from "./patterns.js";
import {
	bindGated,
	childrenOf,
	hoist,
	lookupName,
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
	const { source } = walk.file;
	const generics = new Map(around);
	const parameters = genericsIn(
		node.childForFieldName("type_parameters"),
		source,
	).map((parameter) => ({
		type: parameter.node.type,
		name: nameOf(
			walk,
			parameter.node.childForFieldName("name") ?? parameter.node,
		),
	}));
	for (const { name } of parameters) generics.set(name, UNKNOWN);
	for (const { type, name } of parameters) {
		if (type !== "type_parameter") continue;
		const bounds = boundsOf(node, name, source);
		generics.set(
			name,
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
	for (const { node: parameter, gated } of entriesOf(
		node.childForFieldName("parameters"),
		walk.file.source,
		inner.conditions,
	)) {
		const annotation = parameter.childForFieldName("type");
		if (isReceiver(parameter)) {
			const text = textOf(walk, parameter);
			const type: Ty = text.startsWith("&")
				? { k: "ref", mut: /\bmut\b/u.test(text), to: inner.self }
				: inner.self;
			frame.vars.set(
				"self",
				annotation ? written(walk, annotation, frame, inner) : type,
			);
			continue;
		}
		const pattern = parameter.childForFieldName("pattern");
		if (!pattern || !annotation) continue;
		const type = written(walk, annotation, frame, inner);
		const bind = (into: Frame) =>
			bindPattern(walk, pattern, type, true, into, inner);
		if (gated) bindGated(frame, bind);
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
	let self: Ty = UNKNOWN;
	let generics: Map<string, Ty>;
	let traits: readonly TraitName[] = [];
	if (node.type === "impl_item") {
		generics = genericsOf(walk, node, new Map(), UNKNOWN, scope);
		const type = node.childForFieldName("type");
		if (type)
			self = written(walk, type, newFrame(around, true), {
				...context,
				self,
				generics,
			});
		const path = node.childForFieldName("trait");
		const segments = path && segmentsOf(walk, path);
		const found =
			segments && !lookupName(around, segments[0], "type")
				? resolvePath(walk.graph, scope, segments, "type")
				: null;
		if (found?.kind === "decls") traits = [{ decl: found.decls[0] }];
		else if (found?.kind === "outside") traits = [{ path: found.path }];
	} else {
		traits = context.traits;
		const own = walk.decls.get(node.startIndex);
		if (own) {
			traits = [...traits, { decl: own }];
			self = {
				k: "bound",
				traits: [own],
				outside: [],
				dyn: false,
				sized: bringsSized(own, walk.graph),
				target: null,
			};
		}
		generics = genericsOf(walk, node, new Map(), self, scope);
	}
	for (const member of childrenOf(node.childForFieldName("body"))) {
		const inner = {
			...context,
			self,
			generics,
			traits,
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
	const own = { ...context, self: UNKNOWN, generics: new Map<string, Ty>() };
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
			traits: [],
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
