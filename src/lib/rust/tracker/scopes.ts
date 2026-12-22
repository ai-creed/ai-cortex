import type { Node } from "web-tree-sitter";
import { rangeFromNode } from "../../adapters/_range.js";
import type { CallEdge } from "../../models.js";
import { isIdentifier, lexRust, type Token } from "../lexer.js";
import { genericsIn } from "../lists.js";
import type { Outcome } from "../methods.js";
import {
	globMayBring,
	type Resolution,
	resolvePath,
	type Scope,
} from "../modules.js";
import { words } from "../std-table.js";
import { type Ty, typeOf } from "../types.js";
import type { BodyItem, Context, Frame, Walk } from "./state.js";
import { join, thaw, UNKNOWN } from "./types.js";

// What may stand around a name that a macro takes as a pattern.
const BEFORE_PATTERN = words("let mut ref");
const AFTER_PATTERN = words("= => -> @ in |");
const SEPARATORS = words("( [ { ) ] } , ; : =>");
// The keywords that can stand beside a name in an expression.
const EXPRESSION_WORDS = words(
	"as async await break do dyn else if in loop match move return unsafe while yield",
);

export const childrenOf = (node: Node | null | undefined): Node[] =>
	(node?.namedChildren ?? []).filter(
		(child): child is Node => child !== null && !child.type.includes("comment"),
	);

/** The sub-patterns in their places: `_` is a token without a name. */
export const positions = (node: Node): Node[] =>
	node.children.filter(
		(c): c is Node =>
			c !== null &&
			(c.isNamed || c.type === "_") &&
			!c.type.includes("comment") &&
			c.type !== "mutable_specifier",
	);

export const textOf = (walk: Walk, node: Node): string =>
	walk.file.source.slice(node.startIndex, node.endIndex);

export const nameOf = (walk: Walk, node: Node): string =>
	textOf(walk, node).replace(/^r#/u, "");

/** Whether `node` stands where the arguments of the listed macro `name!` stood. */
export function followsMacro(walk: Walk, node: Node, name: string): boolean {
	const { source } = walk.file;
	let end = node.startIndex;
	const back = () => {
		while (/\s/u.test(source[end - 1] ?? "")) end--;
	};
	back();
	if (source[end - 1] !== "!") return false;
	end--;
	back();
	return source.slice(end - name.length, end) === name;
}

/** The segments of a path without generic arguments; null for `<T>::name` and the like. */
export function segmentsOf(walk: Walk, node: Node): string[] | null {
	switch (node.type) {
		case "generic_type":
		case "generic_type_with_turbofish":
		case "generic_function": {
			const inner =
				node.childForFieldName("type") ?? node.childForFieldName("function");
			return inner && segmentsOf(walk, inner);
		}
		case "identifier":
		case "type_identifier":
		case "primitive_type":
		case "self":
		case "super":
		case "crate":
		case "metavariable":
			return [nameOf(walk, node)];
		case "scoped_identifier":
		case "scoped_type_identifier": {
			const head = node.childForFieldName("path");
			const name = node.childForFieldName("name");
			const before = head ? segmentsOf(walk, head) : [""];
			return before && name ? [...before, nameOf(walk, name)] : null;
		}
		default:
			return null;
	}
}

export const scopeOf = (walk: Walk, frame: Frame, context: Context): Scope => ({
	file: walk.file.file,
	modPath: context.modPath,
	locals: frame.locals,
});

/**
 * `context.generics` and the types that the bodies around declare, which module paths do not see: an alias stands for
 * its target, any other is not known. A name that an inner `use` line binds is left to the module paths.
 */
export function typeNames(
	walk: Walk,
	frame: Frame,
	context: Context,
): ReadonlyMap<string, Ty> {
	const { generics } = context;
	const names = new Map<string, Ty>();
	const imported = new Set<string>();
	let outside = false; // of the function that has the generics, which hide what stands around it
	for (let at: Frame | null = frame; at; at = at.parent) {
		const isFree = (name: string) =>
			!names.has(name) &&
			!imported.has(name) &&
			!(outside && generics.has(name));
		for (const name of at.uses) if (isFree(name)) imported.add(name);
		for (const [name, { type }] of at.items)
			if (type.length > 0 && isFree(name))
				names.set(
					name,
					join(type.map((item) => aliasType(walk, item, at, context))),
				);
		outside ||= at.boundary;
	}
	if (names.size === 0 && ![...imported].some((name) => generics.has(name)))
		return generics;
	return new Map([
		...[...generics].filter(([name]) => !imported.has(name)),
		...names,
	]);
}

function aliasType(walk: Walk, item: Node, frame: Frame, context: Context): Ty {
	const known = walk.aliases.get(item.startIndex);
	if (known) return known;
	walk.aliases.set(item.startIndex, UNKNOWN);
	const target =
		item.type === "type_item" && !item.childForFieldName("type_parameters")
			? item.childForFieldName("type")
			: null;
	const type = target ? writtenBy(walk, item, target, frame, context) : UNKNOWN;
	walk.aliases.set(item.startIndex, type);
	return type;
}

export const written = (
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): Ty =>
	typeOf(
		node,
		scopeOf(walk, frame, context),
		context.self,
		typeNames(walk, frame, context),
		walk.graph,
	);

export const newFrame = (parent: Frame | null, boundary = false): Frame => ({
	parent,
	boundary,
	vars: new Map(),
	items: new Map(),
	uses: new Set(),
	globs: [],
	locals: parent?.locals ?? [],
});

/** A type that `item`, a function or constant of the block of `frame`, writes. Of the generics it sees only its own. */
export function writtenBy(
	walk: Walk,
	item: Node,
	type: Node,
	frame: Frame,
	context: Context,
): Ty {
	const own = genericsIn(
		item.childForFieldName("type_parameters"),
		walk.file.source,
	);
	const generics = new Map(
		own.map(({ node }): [string, Ty] => [
			nameOf(walk, node.childForFieldName("name") ?? node),
			UNKNOWN,
		]),
	);
	const inside = { ...context, self: UNKNOWN, generics };
	return written(walk, type, newFrame(frame, true), inside);
}

/** Binds through `bind` something that may or may not take the place of what the names were before. */
export function bindGated(frame: Frame, bind: (into: Frame) => void): void {
	const into = newFrame(frame);
	bind(into);
	for (const [name, type] of into.vars) {
		const before = lookupName(frame, name, "value");
		frame.vars.set(
			name,
			before?.k === "variable" ? thaw(join([before.type, type])) : type,
		);
	}
}

/** Whether a name is a generic parameter, which module paths do not see. */
export function isGeneric(
	frame: Frame,
	name: string,
	context: Context,
): boolean {
	if (!context.generics.has(name)) return false;
	for (let at: Frame | null = frame; at; at = at.parent) {
		if (at.uses.has(name) || at.items.get(name)?.type.length) return false;
		if (at.boundary) break;
	}
	return true;
}

type Named =
	| { k: "variable"; type: Ty }
	| { k: "item"; item: BodyItem; frame: Frame } // of the block that declares it
	| { k: "doubt" }
	| null; // the module decides

/** What a name means inside the function, as a value or as the head of a path. */
export function lookupName(
	frame: Frame,
	name: string,
	ns: "value" | "type",
): Named {
	let outside = false;
	const globs: Frame["globs"] = [];
	for (let at: Frame | null = frame; at; at = at.parent) {
		if (ns === "value" && !outside) {
			const type = at.vars.get(name);
			// A glob of an inner block ranks above the variable. None brings `self`.
			if (type)
				return name !== "self" && globs.some((brings) => brings(name))
					? { k: "doubt" }
					: { k: "variable", type };
		}
		const item = at.items.get(name);
		if (item && item[ns].length > 0) return { k: "item", item, frame: at };
		if (at.uses.has(name)) return null;
		globs.push(...at.globs);
		outside ||= at.boundary;
	}
	return null;
}

export function resolve(
	walk: Walk,
	segments: string[],
	ns: "value" | "type",
	frame: Frame,
	context: Context,
): Resolution {
	return resolvePath(walk.graph, scopeOf(walk, frame, context), segments, ns);
}

/** The name that a call through an alias calls. */
export function originalName(
	walk: Walk,
	name: string,
	found: Resolution | null,
	frame: Frame,
	context: Context,
): string {
	if (found?.kind === "decls") {
		const [first] = found.decls;
		return found.decls.every((d) => d.name === first.name) ? first.name : name;
	}
	const here = context.modPath.join(".");
	const originals = new Set(
		[
			...frame.locals,
			...walk.file.uses.filter((u) => u.modPath.join(".") === here),
		]
			.filter((u) => u.alias === name)
			.map((u) => u.path.at(-1)!),
	);
	const [original] = originals;
	return originals.size === 1 ? original : name;
}

export function record(
	walk: Walk,
	name: Node,
	site: Node,
	kind: CallEdge["kind"],
	outcome: Outcome,
	context: Context,
): void {
	walk.visited.add(name.startIndex);
	const writtenName = nameOf(walk, name);
	walk.calls.push({
		file: walk.file.file,
		from: context.from,
		writtenName,
		nameStart: name.startIndex,
		nameRange: rangeFromNode(name),
		site: rangeFromNode(site),
		kind,
		outcome: context.poisoned
			? {
					kind: "unproved",
					name: outcome.kind === "unproved" ? outcome.name : writtenName,
				}
			: outcome,
	});
}

/** The items and `use` lines of a block, which hold in all of it, also above their line. */
export function hoist(
	walk: Walk,
	statements: Node[],
	frame: Frame,
	modPath: readonly string[],
): void {
	const add = (name: Node, item: Partial<BodyItem>) => {
		const key = nameOf(walk, name);
		const known = frame.items.get(key);
		frame.items.set(key, {
			value: [...(known?.value ?? []), ...(item.value ?? [])],
			type: [...(known?.type ?? []), ...(item.type ?? [])],
		});
	};
	for (const node of statements) {
		if (node.type === "use_declaration") {
			const uses = walk.uses.get(node.startIndex) ?? [];
			frame.locals = [...frame.locals, ...uses];
			for (const use of uses) {
				if (!use.glob) frame.uses.add(use.alias ?? use.path.at(-1)!);
				else {
					const scope = {
						file: walk.file.file,
						modPath,
						locals: frame.locals,
					};
					frame.globs.push((name) =>
						globMayBring(walk.graph, scope, use, name),
					);
				}
			}
			continue;
		}
		if (node.type === "foreign_mod_item") {
			hoist(walk, childrenOf(node.childForFieldName("body")), frame, modPath);
			continue;
		}
		const name = node.childForFieldName("name");
		if (!name) continue;
		switch (node.type) {
			case "function_item":
			case "function_signature_item":
			case "const_item":
			case "static_item":
				add(name, { value: [node] });
				break;
			case "struct_item": {
				const body = node.childForFieldName("body");
				const constructs = body?.type !== "field_declaration_list";
				add(name, { type: [node], value: constructs ? [node] : [] });
				break;
			}
			case "enum_item":
			case "union_item":
			case "trait_item":
			case "type_item":
			case "mod_item":
				add(name, { type: [node] });
		}
	}
}

/**
 * A macro that is a statement may bind a name that stands in its arguments where a pattern can stand, so for the rest of
 * the block what the name was before no longer holds. Hygiene keeps every other name.
 */
export function hideByMacro(walk: Walk, node: Node, frame: Frame): void {
	const tree = childrenOf(node).find((c) => c.type === "token_tree");
	if (!tree) return;
	const tokens = lexRust(textOf(walk, tree));
	// Two words side by side are no expression, so one of them is syntax of the macro.
	const isSyntax = (token: Token | undefined): boolean =>
		token !== undefined &&
		isIdentifier(token) &&
		!EXPRESSION_WORDS.has(token.text);
	tokens.forEach((token, i) => {
		const [before, after] = [tokens[i - 1], tokens[i + 1]];
		const isPattern =
			BEFORE_PATTERN.has(before?.text) ||
			AFTER_PATTERN.has(after?.text) ||
			(SEPARATORS.has(before?.text) && SEPARATORS.has(after?.text)) ||
			isSyntax(before) ||
			isSyntax(after) ||
			(after?.text === "<" && tokens[i + 2]?.text === "-");
		// A receiver, a callee and the start of a path are not patterns, and neither is a field.
		const used = before?.text === "." || [".", "(", "::"].includes(after?.text);
		if (!isPattern || used || token.text === "self") return;
		const named = lookupName(frame, token.text, "value");
		if (named?.k === "variable") frame.vars.set(token.text, UNKNOWN);
	});
}
