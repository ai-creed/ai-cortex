import type { Node } from "web-tree-sitter";
import { conditionsOf } from "../conditions.js";
import type { Decl } from "../declarations.js";
import {
	boundsOf,
	entriesOf,
	genericsIn,
	isReceiver,
	subjectOf,
} from "../lists.js";
import { readBounds } from "../methods.js";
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
import {
	hasCodeInHeader,
	valuesInHeader,
	valuesInTypes,
} from "./type-values.js";
import { UNKNOWN } from "./types.js";

/**
 * The frame of a function, `impl` or trait, with its generic parameters as far as their bounds tell. `member`: a method
 * of the item, whose `where` clause may add to them.
 */
function itemFrame(
	walk: Walk,
	node: Node,
	around: Frame,
	context: Context,
	member?: Node,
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
	const scope = scopeOf(walk, frame, context, member ?? node);
	const names = typeNames(walk, frame, context);
	for (const name of types.keys()) {
		const bounds = [
			...boundsOf(node, name, source),
			...(member ? boundsOf(member, name, source) : []),
			// In a blanket `impl`, `Self` is the parameter itself.
			...(member && name === selfParameter(walk, node)
				? boundsOf(member, "Self", source)
				: []),
		];
		const bound = boundOf(
			bounds,
			false,
			scope,
			context.self,
			names,
			walk.graph,
		);
		types.set(name, bound.k === "bound" ? { ...bound, generic: name } : bound);
	}
	return frame;
}

/**
 * What the `where` clause of an item asks of anything but one of its parameters: the traits, and `::Target` for a
 * condition on what a type dereferences to.
 */
function askedBy(
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
	merged: readonly string[] = [], // the outer names whose bounds are already added
): ReadonlySet<string> {
	const { source } = walk.file;
	const own = new Set([...parametersOf(walk, node), ...merged]);
	const predicates = childrenOf(node)
		.filter((child) => child.type === "where_clause")
		.flatMap((clause) => entriesOf(clause, source))
		.filter(({ node: predicate }) => {
			const left = subjectOf(predicate);
			return left !== null && !own.has(nameOf(walk, left));
		});
	if (predicates.length === 0) return context.asked;
	const asked = new Set(context.asked);
	const scope = scopeOf(walk, frame, context, node);
	for (const { node: predicate } of predicates) {
		if (
			/::\s*Target$/u.test(textOf(walk, predicate.childForFieldName("left")!))
		)
			asked.add("::Target");
		const bounds = entriesOf(predicate.childForFieldName("bounds"), source).map(
			(b) => b.node,
		);
		for (const { trait } of readBounds(walk.graph, scope, bounds).bounds)
			if (trait) asked.add(trait.id);
	}
	return asked;
}

const parametersOf = (walk: Walk, node: Node): string[] =>
	genericsIn(node.childForFieldName("type_parameters"), walk.file.source).map(
		({ node: parameter }) =>
			nameOf(walk, parameter.childForFieldName("name") ?? parameter),
	);

/** The generic parameter that an `impl` is written for, if it is for one. */
function selfParameter(walk: Walk, node: Node): string | null {
	const type = node.childForFieldName("type");
	const name = type && nameOf(walk, type);
	return name && parametersOf(walk, node).includes(name) ? name : null;
}

/** The names of the `impl` or trait `node` that the `where` clause of one of its methods bounds. */
function boundByMember(walk: Walk, node: Node, member: Node): string[] {
	const outer = new Set(parametersOf(walk, node));
	if (node.type === "trait_item" || selfParameter(walk, node) !== null)
		outer.add("Self");
	return childrenOf(member)
		.filter((child) => child.type === "where_clause")
		.flatMap((clause) => entriesOf(clause, walk.file.source))
		.flatMap(({ node: predicate }) => {
			const left = subjectOf(predicate);
			const name = left && nameOf(walk, left);
			return name && outer.has(name) ? [name] : [];
		});
}

/** `Self` in a trait with what the `where` clause of the method adds to it. */
function withBounds(
	walk: Walk,
	self: Ty,
	member: Node,
	frame: Frame,
	context: Context,
): Ty {
	const bounds = boundsOf(member, "Self", walk.file.source);
	if (self.k !== "bound" || bounds.length === 0) return self;
	const added = boundOf(
		bounds,
		false,
		scopeOf(walk, frame, context, member),
		self,
		typeNames(walk, frame, context),
		walk.graph,
	);
	// A bound that is not known may have any method.
	if (added.k !== "bound") return added;
	return {
		...self,
		traits: [...self.traits, ...added.traits],
		outside: [...self.outside, ...added.outside],
		sized: self.sized || added.sized,
	};
}

const conditionsIn = (
	walk: Walk,
	node: Node,
	context: Context,
): ReadonlySet<string> => {
	const own = conditionsOf(node, walk.file.source);
	return own.length === 0
		? context.conditions
		: new Set([...context.conditions, ...own]);
};

function fn(
	walk: Walk,
	node: Node,
	around: Frame,
	context: Context,
	merged: readonly string[] = [],
): void {
	const body = node.childForFieldName("body");
	if (!body && !hasCodeInHeader(walk, node)) return;
	const held = { ...context, conditions: conditionsIn(walk, node, context) };
	const frame = itemFrame(walk, node, around, held);
	const inner = {
		...held,
		asked: askedBy(walk, node, frame, held, merged),
		poisoned: held.poisoned || node.hasError,
	};
	valuesInHeader(walk, node, frame, inner);
	if (!body) return;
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
		if (gated) bindGated(walk, pattern, frame, inner, bind);
		else bind(frame);
	}
	block(walk, body, frame, inner);
}

/** A struct, an enum, a union or a type alias, whose code is all inside of types and variants. */
function typeItem(
	walk: Walk,
	node: Node,
	around: Frame,
	context: Context,
): void {
	if (!hasCodeInHeader(walk, node)) return;
	const inner = { ...context, poisoned: context.poisoned || node.hasError };
	valuesInTypes(walk, node, itemFrame(walk, node, around, inner), inner);
}

/** The type and the value of a constant. */
function constant(
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): void {
	valuesInHeader(walk, node, frame, context);
	expression(walk, node.childForFieldName("value"), frame, context);
}

/** What an `extern` block declares. */
function foreign(
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
	callerOf: (member: Node) => Decl | null,
): void {
	for (const member of childrenOf(node.childForFieldName("body"))) {
		const inner = { ...context, from: callerOf(member) };
		if (member.type === "function_signature_item")
			fn(walk, member, frame, inner);
		else valuesInHeader(walk, member, frame, inner);
	}
}

/** The functions, constants and types of an `impl` or trait. */
function members(
	walk: Walk,
	node: Node,
	around: Frame,
	context: Context,
	callerOf: (member: Node) => Decl | null,
): void {
	let self: Ty = UNKNOWN;
	let header: Context["header"];
	let frame: Frame;
	let traits: readonly TraitName[] = [];
	if (node.type === "impl_item") {
		frame = itemFrame(walk, node, around, { ...context, self });
		const type = node.childForFieldName("type");
		if (type) {
			self = written(walk, type, frame, { ...context, self });
			header = { type, frame };
		}
		const path = node.childForFieldName("trait");
		const segments = path && segmentsOf(walk, path);
		const found =
			segments && !lookupName(walk, around, segments[0], "type", context, path)
				? resolve(walk, segments, "type", around, context, path)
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
	const asked = askedBy(walk, node, frame, context);
	const within = { ...context, self, header, traits, asked };
	valuesInHeader(walk, node, frame, within);
	for (const member of childrenOf(node.childForFieldName("body"))) {
		const inner = { ...within, from: callerOf(member) };
		if (member.type === "function_signature_item")
			fn(walk, member, frame, inner);
		else if (member.type === "function_item") {
			const merged = boundByMember(walk, node, member);
			if (merged.length === 0) {
				fn(walk, member, frame, inner);
				continue;
			}
			const own = itemFrame(walk, node, around, { ...context, self }, member);
			const type = node.childForFieldName("type");
			inner.self =
				node.type === "trait_item"
					? withBounds(walk, self, member, own, context)
					: type
						? written(walk, type, own, { ...context, self: UNKNOWN })
						: self;
			fn(walk, member, own, inner, merged);
		} else if (
			["const_item", "associated_type", "type_item"].includes(member.type)
		)
			constant(walk, member, frame, {
				...inner,
				conditions: conditionsIn(walk, member, inner),
			});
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
			constant(walk, node, newFrame(frame, NO_GENERICS), own);
			return;
		case "struct_item":
		case "enum_item":
		case "union_item":
		case "type_item":
			typeItem(walk, node, frame, own);
			return;
		case "foreign_mod_item":
			foreign(walk, node, frame, own, () => context.from);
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
			asked: new Set(),
			poisoned: false,
		};
		const frame = newFrame(null);
		const callerOf = (member: Node): Decl | null =>
			walk.decls.get(member.startIndex) ?? null;
		switch (node.type) {
			case "function_item":
				fn(walk, node, frame, context);
				break;
			case "const_item":
			case "static_item":
				constant(walk, node, frame, context);
				break;
			case "impl_item":
			case "trait_item":
				members(walk, node, frame, context, callerOf);
				break;
			case "struct_item":
			case "enum_item":
			case "union_item":
			case "type_item":
				typeItem(walk, node, frame, context);
				break;
			case "foreign_mod_item":
				foreign(walk, node, frame, context, callerOf);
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
