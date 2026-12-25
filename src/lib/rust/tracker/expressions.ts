import type { Node } from "web-tree-sitter";
import { entriesOf } from "../lists.js";
import { nextStep } from "../methods.js";
import { scopeAt } from "../module-graph.js";
import { resolvePath } from "../modules.js";
import { STD_CRATES } from "../prelude.js";
import { replacedAt } from "../source.js";
import { words } from "../std-table.js";
import { limited, type Ty, typeOf } from "../types.js";
import { call, expect, passedByName, structLiteral } from "./calls.js";
import { bindPattern } from "./patterns.js";
import { constructorOf, fieldAccess, implNames, made } from "./repo-decls.js";
import {
	bindGated,
	blockFrame,
	childrenOf,
	hideByMacro,
	lookupName,
	macroAt,
	nameOf,
	newFrame,
	positions,
	resolve,
	scopeOf,
	segmentsOf,
	textOf,
	written,
	writtenBy,
} from "./scopes.js";
import type { Context, Frame, Walk } from "./state.js";
import { valuesInTypes } from "./type-values.js";
import {
	argOf,
	awaited,
	behind,
	BOOL,
	closureType,
	fill,
	fnParts,
	FREE,
	isInteger,
	isRange,
	itemOf,
	join,
	mergeAll,
	mergeGated,
	NEVER,
	oneOf,
	peel,
	rangeOf,
	resultOfTry,
	settled,
	SLICES,
	std,
	STR,
	thaw,
	UNIT,
	UNKNOWN,
} from "./types.js";

const COMPARISONS = words("== != < > <= >= && ||");

const PATHS = new Set(["identifier", "scoped_identifier", "generic_function"]);

/** The part of a node of the type that is evaluated first. Following these without recursion keeps long chains off the stack. */
function firstPart(node: Node, type: string): Node | null {
	switch (type) {
		case "field_expression":
			return node.childForFieldName("value");
		case "call_expression": {
			let callee = node.childForFieldName("function");
			let kind = callee?.type;
			if (kind === "generic_function") {
				callee = callee!.childForFieldName("function");
				kind = callee?.type;
			}
			if (!callee) return null;
			if (kind === "field_expression")
				return callee.childForFieldName("field")?.type === "field_identifier"
					? callee.childForFieldName("value")
					: callee;
			return kind === "identifier" || kind === "scoped_identifier"
				? null
				: callee;
		}
		case "try_expression":
		case "await_expression":
		case "index_expression":
		case "parenthesized_expression":
		case "unary_expression":
			return childrenOf(node)[0] ?? null;
		case "reference_expression":
		case "type_cast_expression":
			return node.childForFieldName("value");
		case "binary_expression":
			return node.childForFieldName("left");
		default:
			return null;
	}
}

export function expression(
	walk: Walk,
	node: Node | null | undefined,
	frame: Frame,
	context: Context,
): Ty {
	if (!node) return UNKNOWN;
	const chain: Part[] = [];
	for (let part: Node | null = node; part; ) {
		const { type } = part;
		chain.push({ node: part, type });
		part = firstPart(part, type);
	}
	let value = limited(leaf(walk, chain.pop()!, frame, context));
	while (chain.length > 0)
		value = limited(combine(walk, chain.pop()!, value, frame, context));
	return value;
}

/** A node with its type, for which each question goes to the parser. */
type Part = { node: Node; type: string };

/** A node whose first part has the type `first`. */
function combine(
	walk: Walk,
	{ node, type: kind }: Part,
	first: Ty,
	frame: Frame,
	context: Context,
): Ty {
	const value = settled(first);
	const scope = () => scopeOf(walk, frame, context);
	switch (kind) {
		case "field_expression": {
			const field = node.childForFieldName("field");
			if (!field) return UNKNOWN;
			const name = nameOf(walk, field);
			return fieldAccess(
				walk,
				value,
				field.type === "integer_literal" ? Number(name) : name,
				scope(),
			);
		}
		case "call_expression":
			return call(walk, node, value, frame, context);
		case "try_expression":
			return resultOfTry(value);
		case "await_expression":
			return awaited(value);
		case "index_expression": {
			const index = childrenOf(node)[1];
			const type = expression(walk, index, frame, context);
			return indexed(value, index, type);
		}
		case "parenthesized_expression":
			return macroAt(walk, node) === "matches" ? BOOL : first;
		case "unary_expression": {
			const operator = node.child(0)!;
			if (operator.type === "*") return dereferenced(walk, value);
			if (operator.type === "-")
				return replaced(walk, operator, undefined, value);
			return value.k === "std" && value.name === "bool" ? value : UNKNOWN;
		}
		case "reference_expression":
			if (node.children.some((c) => c?.type === "raw"))
				return std("pointer", value);
			if (value.k === "maybeRef") return value;
			return {
				k: "ref",
				mut: node.children.some((c) => c?.type === "mutable_specifier"),
				to: value,
			};
		case "type_cast_expression": {
			const type = node.childForFieldName("type");
			valuesInTypes(walk, type, frame, context);
			return type ? written(walk, type, frame, context) : UNKNOWN;
		}
		case "binary_expression": {
			const right = node.childForFieldName("right");
			const type = settled(expression(walk, right, frame, context));
			const operator = node.childForFieldName("operator");
			if (operator && replacedAt(walk.file.source, operator))
				return replaced(walk, operator, value, type);
			return COMPARISONS.has(operator?.type ?? "") ? BOOL : UNKNOWN;
		}
		default:
			return UNKNOWN;
	}
}

const isInclusive = (walk: Walk, operator: Node | null): boolean =>
	walk.file.source.startsWith("..=", operator?.startIndex);

/** The type of what `parseRust` wrote an operator into, between `start` and `end`. */
function replaced(
	walk: Walk,
	operator: Node,
	start: Ty | undefined,
	end: Ty,
): Ty {
	const what = replacedAt(walk.file.source, operator);
	if (what === "range") return rangeOf(start, end, isInclusive(walk, operator));
	return what === "jump" ? NEVER : UNKNOWN;
}

function indexed(value: Ty, index: Node | undefined, type: Ty): Ty {
	const isPosition = index?.type === "integer_literal" || isInteger(type);
	let base = peel(value);
	while (base.k === "std" && ["Box", "Rc", "Arc"].includes(base.name))
		base = peel(argOf(base));
	if (base.k !== "std") return UNKNOWN;
	if (SLICES.has(base.name)) {
		if (isPosition) return argOf(base);
		return isRange(type) ? std("slice", argOf(base)) : UNKNOWN;
	}
	if (base.name === "VecDeque") return isPosition ? argOf(base) : UNKNOWN;
	if (base.name === "str" || base.name === "String")
		return isRange(type) ? std("str") : UNKNOWN;
	return base.name === "HashMap" || base.name === "BTreeMap"
		? argOf(base, 1)
		: UNKNOWN;
}

function dereferenced(walk: Walk, value: Ty): Ty {
	if (value.k === "ref") return value.to;
	if (value.k === "maybeRef")
		return nextStep(walk.index, value.to) ? UNKNOWN : value;
	if (value.k === "std" && value.name === "pointer") return argOf(value);
	return nextStep(walk.index, value) ?? UNKNOWN;
}

function literal(walk: Walk, node: Node): Ty {
	const text = textOf(walk, node);
	switch (node.type) {
		case "string_literal":
		case "raw_string_literal":
			if (text.startsWith("c"))
				return { k: "ref", mut: false, to: std("CStr") };
			return text.startsWith("b")
				? { k: "ref", mut: false, to: std("array", std("u8")) }
				: STR;
		case "char_literal":
			return std(text.startsWith("b") ? "u8" : "char");
		case "boolean_literal":
			return BOOL;
		default: {
			// A number without a suffix takes its type from what happens to it later.
			const digits = text.startsWith("0x")
				? /[iu](8|16|32|64|128|size)$/u
				: /([iu](8|16|32|64|128|size)|f(32|64))$/u;
			const suffix = digits.exec(text)?.[0];
			return suffix ? std(suffix) : UNKNOWN;
		}
	}
}

/** The type of `Self::NAME`, looked up where the type itself is declared. */
function selfConstant(walk: Walk, segments: string[], context: Context): Ty {
	if (context.self.k !== "repo" || segments.length !== 2) return UNKNOWN;
	const { decl: self } = context.self;
	const found = resolvePath(
		walk.graph,
		scopeAt(self),
		[self.name, segments[1]],
		"value",
	);
	if (found.kind !== "decls") return UNKNOWN;
	return join(
		found.decls.map((decl) => {
			const type =
				decl.kind === "variable" && decl.node.childForFieldName("type");
			if (!type) return UNKNOWN;
			const names = implNames(walk, decl, context.self);
			return typeOf(type, names.scope, names.self, names.generics, walk.graph);
		}),
	);
}

/** A name or path used as a value. */
function pathValue(walk: Walk, node: Node, frame: Frame, context: Context): Ty {
	const segments = segmentsOf(walk, node);
	if (!segments) return UNKNOWN;
	const [head] = segments;
	if (head === "Self") {
		if (segments.length === 1) return context.self;
		const constructor = constructorOf(walk, node, "value", frame, context);
		return constructor && "decl" in constructor
			? made(walk, constructor.decl)
			: selfConstant(walk, segments, context);
	}
	const ns = segments.length === 1 ? "value" : "type";
	const named = lookupName(walk, frame, head, ns, context, node);
	if (named) {
		if (segments.length > 1) return UNKNOWN;
		if (named.k === "variable") return named.type;
		if (named.k !== "item") return UNKNOWN;
		return join(
			named.nodes.map((item) => {
				const type = item.childForFieldName("type");
				return ["const_item", "static_item"].includes(item.type) && type
					? writtenBy(walk, item, type, named.frame, context)
					: UNKNOWN;
			}),
		);
	}
	const found = resolve(walk, segments, "value", frame, context, node);
	if (found.kind === "outside")
		return found.path.at(-1) === "None" && STD_CRATES.has(found.path[0])
			? std("Option", FREE)
			: UNKNOWN;
	if (found.kind !== "decls") return UNKNOWN;
	return join(
		found.decls.map((decl) => {
			if (decl.kind === "variable") {
				const type = decl.node.childForFieldName("type");
				const { scope, self, generics } = implNames(walk, decl, null);
				return type ? typeOf(type, scope, self, generics, walk.graph) : UNKNOWN;
			}
			// A name alone is a value only for a unit struct or a unit variant; with fields it is a function.
			const isUnit =
				(decl.kind === "struct" || decl.kind === "enum_member") &&
				!decl.node.childForFieldName("body");
			return isUnit ? made(walk, decl) : UNKNOWN;
		}),
	);
}

/** A node that does not start with a part that is evaluated first. */
function leaf(
	walk: Walk,
	{ node, type: kind }: Part,
	frame: Frame,
	context: Context,
): Ty {
	const each = (nodes: Node[]): Ty[] =>
		nodes.map((child) => expression(walk, child, frame, context));
	switch (kind) {
		case "scoped_identifier":
			valuesInTypes(walk, node, frame, context);
		// falls through
		case "identifier":
			passedByName(walk, node, frame, context);
			return pathValue(walk, node, frame, context);
		case "self": {
			const named = lookupName(walk, frame, "self", "value", context, node);
			return named?.k === "variable" ? named.type : UNKNOWN;
		}
		case "string_literal":
		case "raw_string_literal":
		case "char_literal":
		case "boolean_literal":
		case "integer_literal":
		case "float_literal":
			return literal(walk, node);
		case "unit_expression":
			return UNIT;
		case "tuple_expression": {
			const items = entriesOf(node, walk.file.source, context.conditions);
			const types = each(items.map((item) => item.node));
			return items.some((item) => item.gated)
				? UNKNOWN
				: std("tuple", ...types.map(settled));
		}
		case "array_expression": {
			const length = node.childForFieldName("length");
			const items = entriesOf(
				node,
				walk.file.source,
				context.conditions,
			).filter((item) => item.node.startIndex !== length?.startIndex);
			const types = each(items.map((item) => item.node));
			if (length) expression(walk, length, frame, context);
			return std(
				macroAt(walk, node) === "vec" ? "Vec" : "array",
				items.length === 0 ? FREE : settled(mergeGated(items, types)),
			);
		}
		case "struct_expression":
			return structLiteral(walk, node, frame, context);
		case "call_expression":
			return call(walk, node, UNKNOWN, frame, context);
		case "block":
			return block(walk, node, frame, context);
		case "unsafe_block":
		case "const_block":
		case "try_block":
		case "gen_block": {
			const body = childrenOf(node).find((c) => c.type === "block");
			const type = block(walk, body, frame, context);
			return node.type === "unsafe_block" || node.type === "const_block"
				? type
				: UNKNOWN;
		}
		case "async_block": {
			const body = childrenOf(node).find((c) => c.type === "block");
			const type = block(walk, body, frame, context);
			return std(
				"Future",
				/\breturn\b/u.test(textOf(walk, node)) ? UNKNOWN : settled(type),
			);
		}
		case "if_expression":
			return branches(walk, node, frame, context);
		case "match_expression":
			return match(walk, node, frame, context);
		case "while_expression": {
			const local = newFrame(frame);
			condition(walk, node.childForFieldName("condition"), local, context);
			block(walk, node.childForFieldName("body"), local, context);
			return UNIT;
		}
		case "loop_expression": {
			const body = node.childForFieldName("body");
			block(walk, body, frame, context);
			return /\bbreak\b/u.test(textOf(walk, node)) ? UNKNOWN : NEVER;
		}
		case "for_expression": {
			const value = expression(
				walk,
				node.childForFieldName("value"),
				frame,
				context,
			);
			const local = newFrame(frame);
			const pattern = node.childForFieldName("pattern");
			if (pattern)
				bindPattern(
					walk,
					pattern,
					itemOf(settled(value)),
					true,
					local,
					context,
				);
			block(walk, node.childForFieldName("body"), local, context);
			return UNIT;
		}
		case "closure_expression":
			return closure(walk, node, [], frame, context);
		case "range_expression": {
			const ends = each(childrenOf(node));
			const isOpen = node.firstChild?.isNamed === false;
			const operator = node.children.find((c) => c?.isNamed === false) ?? null;
			const [start, end] = isOpen ? [undefined, ends[0]] : ends;
			return rangeOf(start, end, isInclusive(walk, operator));
		}
		case "return_expression":
		case "break_expression":
		case "continue_expression":
			each(childrenOf(node).filter((c) => c.type !== "label"));
			return NEVER;
		case "assignment_expression":
		case "compound_assignment_expr": {
			const [, value] = each(childrenOf(node));
			// The grammar knows no `..=end` and reads `.. = end`, which Rust does not have.
			return isInclusive(walk, node) ? rangeOf(undefined, value, true) : UNIT;
		}
		case "let_condition":
		case "let_chain":
			condition(walk, node, frame, context);
			return BOOL;
		case "generic_function":
			valuesInTypes(walk, node, frame, context);
			passedByName(walk, node, frame, context);
			return UNKNOWN;
		case "attribute":
			// The names in it are left to the sweep.
			each(childrenOf(node).filter((c) => !PATHS.has(c.type)));
			return UNKNOWN;
		case "macro_invocation":
		case "metavariable":
			return UNKNOWN;
		default:
			// Also regions that did not parse.
			each(childrenOf(node));
			return UNKNOWN;
	}
}

/** Binds the parameters of a closure and walks it; the result is its type as a function. */
export function closure(
	walk: Walk,
	node: Node,
	hints: Ty[],
	frame: Frame,
	context: Context,
): Ty {
	const local = newFrame(frame);
	const parameters = positions(node.childForFieldName("parameters")!);
	const signature = walk.expected.get(node.startIndex) ?? UNKNOWN;
	const expected = fnParts(signature).slice(0, -1);
	const types = parameters.map((parameter, i) => {
		const annotation =
			parameter.type === "parameter"
				? parameter.childForFieldName("type")
				: null;
		const pattern =
			parameter.type === "parameter"
				? parameter.childForFieldName("pattern")
				: parameter;
		valuesInTypes(walk, annotation, frame, context);
		// A written signature gives the parameter exactly; a std method's table says less.
		const exact = expected[i] ?? UNKNOWN;
		const type = annotation
			? written(walk, annotation, frame, context)
			: exact.k !== "unknown"
				? exact
				: behind(hints[i] ?? UNKNOWN);
		if (pattern) bindPattern(walk, pattern, type, true, local, context);
		return type;
	});
	const body = node.childForFieldName("body");
	const inner = settled(expression(walk, body, local, context));
	const annotation = node.childForFieldName("return_type");
	valuesInTypes(walk, annotation, frame, context);
	let result = annotation
		? written(walk, annotation, frame, context)
		: body && /\breturn\b/u.test(textOf(walk, body))
			? UNKNOWN
			: inner;
	if (node.children.some((c) => c?.type === "async"))
		result = std("Future", result);
	return closureType(node.startIndex, [...types, result]);
}

/** Walks the condition of an `if`, `while` or guard, and binds what its `let` parts bind. */
function condition(
	walk: Walk,
	node: Node | null,
	frame: Frame,
	context: Context,
): void {
	if (!node) return;
	if (node.type === "let_chain") {
		for (const part of childrenOf(node)) condition(walk, part, frame, context);
		return;
	}
	if (node.type !== "let_condition") {
		expression(walk, node, frame, context);
		return;
	}
	const value = expression(
		walk,
		node.childForFieldName("value"),
		frame,
		context,
	);
	const pattern = node.childForFieldName("pattern");
	if (pattern) bindPattern(walk, pattern, value, true, frame, context);
}

function branches(walk: Walk, node: Node, frame: Frame, context: Context): Ty {
	const types: Ty[] = [];
	let at: Node | null = node;
	while (at?.type === "if_expression") {
		const local = newFrame(frame);
		condition(walk, at.childForFieldName("condition"), local, context);
		types.push(
			block(walk, at.childForFieldName("consequence"), local, context),
		);
		const alternative: Node | null = at.childForFieldName("alternative");
		at = alternative ? (childrenOf(alternative)[0] ?? null) : null;
	}
	if (!at) return UNIT;
	types.push(block(walk, at, frame, context));
	return mergeAll(types);
}

function match(walk: Walk, node: Node, frame: Frame, context: Context): Ty {
	const value = expression(
		walk,
		node.childForFieldName("value"),
		frame,
		context,
	);
	const arms = entriesOf(
		node.childForFieldName("body"),
		walk.file.source,
		context.conditions,
	).filter((arm) => arm.node.type === "match_arm");
	const types = arms.map(({ node: arm }) => {
		const local = newFrame(frame);
		const pattern = arm.childForFieldName("pattern");
		if (pattern) {
			const guard = pattern.childForFieldName("condition");
			const [matched] = positions(pattern);
			if (matched) bindPattern(walk, matched, value, true, local, context);
			condition(walk, guard, local, context);
		}
		return expression(walk, arm.childForFieldName("value"), local, context);
	});
	return mergeGated(arms, types);
}

function letStatement(
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): Ty {
	const valueNode = node.childForFieldName("value");
	const annotation = node.childForFieldName("type");
	valuesInTypes(walk, annotation, frame, context);
	const declared = annotation
		? written(walk, annotation, frame, context)
		: UNKNOWN;
	expect(walk, valueNode, () => declared);
	const value = valueNode
		? expression(walk, valueNode, frame, context)
		: UNKNOWN;
	const alternative = node.childForFieldName("alternative");
	if (alternative) block(walk, alternative, frame, context);
	let type = thaw(settled(value));
	if (annotation) type = fill(declared, type);
	const pattern = node.childForFieldName("pattern");
	if (pattern) bindPattern(walk, pattern, type, true, frame, context);
	return value === NEVER ? NEVER : UNIT;
}

function blockValue(
	tails: readonly { type: Ty; isValue: boolean; gated: boolean }[],
): Ty {
	const values: Ty[] = [];
	for (let i = tails.length - 1; i >= 0; i--) {
		const { type, isValue, gated } = tails[i];
		if (values.length > 0 && !isValue) break;
		values.push(isValue ? type : UNIT);
		if (!gated) break;
	}
	return values.length === 0 ? UNIT : oneOf(values);
}

/** A block, with its own frame. */
export function block(
	walk: Walk,
	node: Node | null | undefined,
	parent: Frame,
	context: Context,
): Ty {
	if (!node) return UNKNOWN;
	if (node.type !== "block") return expression(walk, node, parent, context);
	const frame = blockFrame(walk, node, parent);
	const statements = entriesOf(node, walk.file.source, context.conditions);
	// What may give the block its value: the last statement, and before one under `cfg` the one that may take its place.
	const tails: { type: Ty; isValue: boolean; gated: boolean }[] = [];
	let diverges = false;
	let labeled = false;
	for (const { node: statement, gated } of statements) {
		let type = UNIT;
		let isValue = false;
		switch (statement.type) {
			case "label":
				labeled = true;
				continue;
			case "let_declaration":
				if (gated)
					bindGated(walk, statement, frame, context, (into) =>
						letStatement(walk, statement, into, context),
					);
				else type = letStatement(walk, statement, frame, context);
				break;
			case "expression_statement": {
				const [inner] = childrenOf(statement);
				type = expression(walk, inner, frame, context);
				isValue = walk.file.source[statement.endIndex - 1] !== ";";
				if (inner?.type === "macro_invocation")
					hideByMacro(walk, inner, frame, context);
				break;
			}
			case "macro_invocation":
				hideByMacro(walk, statement, frame, context);
				isValue = true;
				type = UNKNOWN;
				break;
			case "empty_statement":
			case "inner_attribute_item":
			case "use_declaration":
				continue;
			case "macro_definition":
				continue;
			case "function_item":
			case "impl_item":
			case "trait_item":
			case "mod_item":
			case "const_item":
			case "static_item":
			case "foreign_mod_item":
			case "struct_item":
			case "enum_item":
			case "union_item":
			case "type_item":
				walk.bodyItem(walk, statement, frame, context);
				continue;
			default:
				type = expression(walk, statement, frame, context);
				isValue = true;
		}
		diverges ||= !gated && type === NEVER;
		tails.push({ type, isValue, gated });
	}
	let result = blockValue(tails);
	if (diverges) result = result === UNIT ? NEVER : result;
	// A `break` to the label of the block gives it another value.
	if (labeled && /\bbreak\s*'/u.test(textOf(walk, node))) return UNKNOWN;
	return result;
}
