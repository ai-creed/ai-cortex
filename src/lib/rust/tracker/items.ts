import type { Node } from "web-tree-sitter";
import type { Decl } from "../declarations.js";
import { boundsOf, entriesOf, genericsIn, isReceiver } from "../lists.js";
import { conditionsOf } from "../module-tree.js";
import type { TraitName } from "../modules.js";
import { boundOf, bringsSized, type Ty } from "../types.js";
import { block, expression } from "./expressions.js";
import { bindPattern } from "./patterns.js";
import {
	bindGated,
	blockFrame,
	childrenOf,
	lookupName,
	nameOf,
	newFrame,
	NO_GENERICS,
	resolve,
	scopeOf,
	segmentsOf,
	textOf,
	typeNames,
	written,
} from "./scopes.js";
import type { Context, Frame, Walk } from "./state.js";
import { UNKNOWN } from "./types.js";

/** The frame of a function, `impl` or trait, with its generic parameters as far as their bounds tell. */
function itemFrame(
	walk: Walk,
	node: Node,
	around: Frame,
	context: Context,
): Frame {
	const { source } = walk.file;
	const types = new Map<string, Ty>();
	const consts = new Set<string>();
	const frame = newFrame(around, { types, consts });
	for (const { node: parameter } of genericsIn(
		node.childForFieldName("type_parameters"),
		source,
	)) {
		const name = nameOf(walk, parameter.childForFieldName("name") ?? parameter);
		if (parameter.type === "const_parameter") consts.add(name);
		else types.set(name, UNKNOWN);
	}
	const scope = scopeOf(walk, frame, context);
	const names = typeNames(walk, frame, context);
	for (const name of types.keys()) {
		const bounds = boundsOf(node, name, source);
		types.set(
			name,
			boundOf(bounds, false, scope, context.self, names, walk.graph),
		);
	}
	return frame;
}

function fn(walk: Walk, node: Node, around: Frame, context: Context): void {
	const body = node.childForFieldName("body");
	if (!body) return;
	const inner = {
		...context,
		poisoned: context.poisoned || node.hasError,
	};
	const frame = itemFrame(walk, node, around, context);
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
		if (gated) bindGated(walk, frame, inner, bind);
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
	let self: Ty = UNKNOWN;
	let frame: Frame;
	let traits: readonly TraitName[] = [];
	if (node.type === "impl_item") {
		frame = itemFrame(walk, node, around, { ...context, self });
		const type = node.childForFieldName("type");
		if (type) self = written(walk, type, frame, { ...context, self });
		const path = node.childForFieldName("trait");
		const segments = path && segmentsOf(walk, path);
		const found =
			segments && !lookupName(walk, around, segments[0], "type", context)
				? resolve(walk, segments, "type", around, context)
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
		frame = itemFrame(walk, node, around, { ...context, self });
	}
	for (const member of childrenOf(node.childForFieldName("body"))) {
		const inner = { ...context, self, traits, from: callerOf(member) };
		if (member.type === "function_item") fn(walk, member, frame, inner);
		else if (member.type === "const_item")
			expression(walk, member.childForFieldName("value"), frame, inner);
	}
}

/** An item inside a function body; its calls belong to that function. */
export function bodyItem(
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): void {
	const own = { ...context, self: UNKNOWN };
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
				newFrame(frame, NO_GENERICS),
				own,
			);
			return;
		case "foreign_mod_item":
			return;
		case "mod_item": {
			// Module paths do not reach into a module of a body.
			const hidden = { ...own, poisoned: true };
			const body = node.childForFieldName("body");
			if (!body) return;
			const around = newFrame(frame, NO_GENERICS);
			const inner = blockFrame(walk, body, around);
			for (const child of childrenOf(body))
				bodyItem(walk, child, inner, hidden);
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
