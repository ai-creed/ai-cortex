import type { Node } from "web-tree-sitter";
import type { CallEdge } from "../../models.js";
import type { Decl } from "../declarations.js";
import {
	findFunction,
	findMethod,
	type Found,
	type Outcome,
	parameterNames,
} from "../methods.js";
import type { Resolution } from "../modules.js";
import { PRIMITIVES, STD_CRATES } from "../prelude.js";
import { stdMethod, words } from "../std-table.js";
import { namedType, type Ty, typeOf } from "../types.js";
import {
	constructorOf,
	declaredResult,
	fieldCount,
	fieldOf,
	implNames,
	made,
	resultOfAll,
} from "./repo-decls.js";
import {
	childrenOf,
	lookupName,
	nameOf,
	originalName,
	record,
	resolve,
	scopeOf,
	segmentsOf,
	textOf,
	typeNames,
	written,
} from "./scopes.js";
import type { Context, Frame, Walk } from "./state.js";
import {
	argOf,
	behind,
	FREE,
	isInteger,
	join,
	NEVER,
	peel,
	settled,
	SLICES,
	std,
	UNIT,
	UNKNOWN,
} from "./types.js";

const WRAPPERS = words("Box Rc Arc Mutex RwLock RefCell Cell");
const BUILDERS = words(
	"Vec VecDeque HashMap HashSet BTreeMap BTreeSet String PathBuf",
);
const BUILDS = words("new with_capacity default from");
const NEVER_MACROS = words("panic todo unimplemented unreachable bail");
const UNIT_MACROS = words(
	"assert assert_eq assert_ne debug_assert debug_assert_eq debug_assert_ne print println eprint eprintln ensure",
);
const COLLECTIONS = words("Vec VecDeque HashSet BTreeSet");
// The functions of std that return `!`.
const DIVERGING = words(
	"process::exit process::abort panic::panic_any panic::resume_unwind hint::unreachable_unchecked alloc::handle_alloc_error",
);
// The calls that hand on to their argument the type that is expected of them.
const HANDS_ON = words("Box::new Rc::new Arc::new Some");

/** Tells the closures in `node` what type is written where they stand. */
export function expect(walk: Walk, node: Node | null, type: Ty): void {
	if (!node || type.k === "unknown") return;
	switch (node.type) {
		case "closure_expression":
			walk.expected.set(node.startIndex, type);
			return;
		case "reference_expression":
			expect(walk, node.childForFieldName("value"), peel(type));
			return;
		case "tuple_expression": {
			const { k, args } = type as { k: Ty["k"]; args?: Ty[] };
			if (k === "std")
				childrenOf(node).forEach((c, i) =>
					expect(walk, c, args![i] ?? UNKNOWN),
				);
			return;
		}
		case "array_expression":
			for (const child of childrenOf(node))
				expect(walk, child, argOf(peel(type)));
			return;
		case "call_expression": {
			const callee = node.childForFieldName("function");
			const [inner] = childrenOf(node.childForFieldName("arguments"));
			if (callee && inner && HANDS_ON.has(textOf(walk, callee)))
				expect(
					walk,
					inner,
					type.k === "std" && type.name === "Option" ? argOf(type) : type,
				);
		}
	}
}

export function structLiteral(
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): Ty {
	const path = node.childForFieldName("name");
	const constructor = path && constructorOf(walk, path, frame, context);
	for (const field of childrenOf(node.childForFieldName("body"))) {
		const value =
			field.type === "field_initializer"
				? field.childForFieldName("value")
				: childrenOf(field)[0];
		const name = field.childForFieldName("field");
		if (name && value && constructor && "decl" in constructor)
			expect(
				walk,
				value,
				fieldOf(
					walk,
					constructor.decl,
					nameOf(walk, name),
					[],
					scopeOf(walk, frame, context),
				) ?? UNKNOWN,
			);
		walk.expression(walk, value, frame, context);
	}
	if (!path) return UNKNOWN;
	const scoped =
		path.type === "generic_type_with_turbofish" || path.type === "generic_type"
			? path.childForFieldName("type")!
			: path;
	const name = scoped.childForFieldName("name") ?? scoped;
	const segments = segmentsOf(walk, path);
	let outcome: Outcome;
	if (constructor && "decl" in constructor) {
		outcome = {
			kind: "linked",
			key: constructor.decl.key,
			candidates: [constructor.decl],
			traitDispatch: false,
		};
	} else {
		const [head] = segments ?? [""];
		const local = lookupName(frame, head, "type");
		const found =
			segments && !local && head !== "Self"
				? resolve(walk, segments, "type", frame, context)
				: null;
		outcome =
			found?.kind === "outside"
				? { kind: "outside" }
				: local && segments!.length === 1
					? { kind: "local" }
					: {
							kind: "unproved",
							name: originalName(
								walk,
								nameOf(walk, name),
								found,
								frame,
								context,
							),
						};
	}
	record(walk, name, node, "new", outcome, context);
	if (constructor && "decl" in constructor) return made(walk, constructor.decl);
	return path.type === "type_identifier" && nameOf(walk, path) === "Self"
		? context.self
		: UNKNOWN;
}

type Target = {
	outcome: Outcome;
	takes: () => Ty[]; // what is written for the arguments
	type: (args: Ty[]) => Ty;
	kind: CallEdge["kind"];
};

const unprovedTarget = (name: string): Target => ({
	outcome: { kind: "unproved", name },
	takes: () => [],
	type: () => UNKNOWN,
	kind: "call",
});

/** What a path that the module tree resolves calls. */
function resolved(
	walk: Walk,
	found: Resolution,
	name: string,
	explicit: Ty[],
	frame: Frame,
	context: Context,
): Target {
	const unproved = () =>
		unprovedTarget(originalName(walk, name, found, frame, context));
	if (found.kind === "outside") {
		const last = found.path.at(-1)!;
		const wrap = ["Some", "Ok", "Err"].includes(last) ? last : null;
		return {
			outcome: { kind: "outside" },
			kind: /^[A-Z]/u.test(last) ? "new" : "call",
			takes: () => [],
			type: ([arg = UNKNOWN]) => {
				if (!STD_CRATES.has(found.path[0])) return UNKNOWN;
				if (DIVERGING.has(found.path.slice(-2).join("::"))) return NEVER;
				if (!wrap) return UNKNOWN;
				if (wrap === "Some") return std("Option", arg);
				return wrap === "Ok"
					? std("Result", arg, FREE)
					: std("Result", FREE, arg);
			},
		};
	}
	if (found.kind !== "decls") return unproved();
	const { decls } = found;
	const [first] = decls;
	if (!decls.every((d) => d.key === first.key)) return unproved();
	const link: Outcome = {
		kind: "linked",
		key: first.key,
		candidates: decls,
		traitDispatch: false,
	};
	if (first.kind === "function" || first.kind === "method")
		return {
			outcome: link,
			kind: "call",
			takes: () => parametersOfAll(walk, decls, null, false),
			type: () => resultOfAll(walk, decls, null, explicit),
		};
	if (first.kind === "struct" || first.kind === "enum_member")
		return {
			outcome: link,
			kind: "new",
			takes: () => {
				const count = fieldCount(walk, first);
				const scope = scopeOf(walk, frame, context);
				return Array.from(
					{ length: count || 0 },
					(_, i) => fieldOf(walk, first, i, [], scope) ?? UNKNOWN,
				);
			},
			type: () => made(walk, first),
		};
	// A `const` or `static` holds a function.
	return first.kind === "variable"
		? {
				outcome: { kind: "local" },
				kind: "call",
				takes: () => [],
				type: () => UNKNOWN,
			}
		: unproved();
}

/** The `Fn` signature that a parameter or one of its bounds writes, as a function type. */
function signatureOf(node: Node): Node | null {
	switch (node.type) {
		case "function_type":
			return node.childForFieldName("trait") ? node : null;
		case "reference_type":
		case "higher_ranked_trait_bound": {
			const inner = node.childForFieldName("type");
			return inner && signatureOf(inner);
		}
		case "abstract_type":
		case "dynamic_type": {
			const inner = node.childForFieldName("trait");
			return inner && signatureOf(inner);
		}
		case "generic_type": {
			const [inner] = childrenOf(node.childForFieldName("type_arguments"));
			return inner?.type === "dynamic_type" || inner?.type === "bounded_type"
				? signatureOf(inner)
				: null;
		}
		case "bounded_type": {
			const [inner] = childrenOf(node);
			return inner ? signatureOf(inner) : null;
		}
		default:
			return null;
	}
}

/** The bounds of the generic parameter `name` of a function, inline and after `where`. */
function boundsOf(walk: Walk, decl: Decl, name: string): Node[] {
	const { source } = walk.graph.files.get(decl.file)!;
	const text = (node: Node | null) =>
		node ? source.slice(node.startIndex, node.endIndex) : "";
	return [
		...childrenOf(decl.node.childForFieldName("type_parameters")).filter(
			(p) => text(p.childForFieldName("name")) === name,
		),
		...childrenOf(decl.node)
			.filter((c) => c.type === "where_clause")
			.flatMap(childrenOf)
			.filter((p) => text(p.childForFieldName("left")) === name),
	].flatMap((bounded) => childrenOf(bounded.childForFieldName("bounds")));
}

/**
 * The types that a function writes for its parameters. A generic of its own is not known here, because the call decides
 * it. `method`: `self` is passed outside the argument list, so it has no place.
 */
function parameterTypes(
	walk: Walk,
	decl: Decl,
	owner: Ty | null,
	method: boolean,
): Ty[] {
	const { scope, self, generics } = implNames(walk, decl, owner);
	const file = walk.graph.files.get(decl.file)!;
	const own = parameterNames(
		file,
		decl.node.childForFieldName("type_parameters"),
	);
	for (const name of own) generics.set(name, UNKNOWN);
	const read = (node: Node) => typeOf(node, scope, self, generics, walk.graph);
	const types: Ty[] = [];
	for (const parameter of childrenOf(
		decl.node.childForFieldName("parameters"),
	)) {
		if (parameter.type === "self_parameter") {
			if (!method) types.push(UNKNOWN);
			continue;
		}
		const type =
			parameter.type === "parameter"
				? parameter.childForFieldName("type")
				: null;
		if (!type) continue;
		const name = file.source.slice(type.startIndex, type.endIndex);
		const signature = own.includes(name)
			? boundsOf(walk, decl, name).map(signatureOf).find(Boolean)
			: signatureOf(type);
		if (!signature) types.push(read(type));
		else {
			const inputs = childrenOf(
				signature.childForFieldName("parameters"),
			).filter((c) => c.type !== "attribute_item");
			const output = signature.childForFieldName("return_type");
			types.push(std("fn", ...inputs.map(read), output ? read(output) : UNIT));
		}
	}
	return types;
}

function parametersOfAll(
	walk: Walk,
	decls: Decl[],
	owner: Ty | null,
	method: boolean,
): Ty[] {
	const all = decls.map((d) => parameterTypes(walk, d, owner, method));
	return (all[0] ?? []).map((_, i) =>
		join(all.map((list) => list[i] ?? UNKNOWN)),
	);
}

/** What the result of a call to a function on a std or repo type is. */
function functionResult(
	walk: Walk,
	found: Found,
	type: Ty,
	name: string,
	explicit: Ty[],
	args: Ty[],
): Ty {
	const { outcome } = found;
	if (outcome.kind === "linked")
		return resultOfAll(walk, outcome.candidates, found.owner, explicit);
	if (outcome.kind !== "outside") return UNKNOWN;
	const [first] = args;
	if (name === "clone" && args.length === 1 && first.k === "ref") {
		const to = first.to;
		const same =
			(type.k === "repo" && to.k === "repo" && to.decl === type.decl) ||
			(type.k === "std" && to.k === "std" && to.name === type.name);
		return same ? to : UNKNOWN;
	}
	if (type.k === "repo") return name === "default" ? type : UNKNOWN;
	if (type.k !== "std") return UNKNOWN;
	if (WRAPPERS.has(type.name) && name === "new")
		return std(type.name, first ?? UNKNOWN);
	if (!BUILDERS.has(type.name) || !BUILDS.has(name)) return UNKNOWN;
	// What goes into a new collection is for what happens to it later to show.
	const slots = type.name.endsWith("Map")
		? 2
		: COLLECTIONS.has(type.name)
			? 1
			: 0;
	return slots > 0 &&
		name !== "from" &&
		type.args.every((a) => a.k === "unknown")
		? std(type.name, ...Array<Ty>(slots).fill(FREE))
		: type;
}

/** What a call of a name or path calls. */
function pathCall(
	walk: Walk,
	callee: Node,
	explicit: Ty[],
	frame: Frame,
	context: Context,
): Target {
	const nameNode = callee.childForFieldName("name") ?? callee;
	const name = nameOf(walk, nameNode);
	const prefix = callee.childForFieldName("path");
	const scope = scopeOf(walk, frame, context);
	const onType = (type: Ty, trait: string | null): Target => {
		const found = findFunction(
			walk.index,
			type,
			name,
			scope,
			context.conditions,
			trait,
		);
		const { outcome } = found;
		return {
			outcome,
			kind: "call",
			takes: () =>
				outcome.kind === "linked"
					? parametersOfAll(walk, outcome.candidates, found.owner, false)
					: [],
			type: (args) => functionResult(walk, found, type, name, explicit, args),
		};
	};
	const namedPrefix = () =>
		namedType(
			prefix!,
			scope,
			context.self,
			typeNames(walk, frame, context),
			walk.graph,
		);

	if (prefix?.type === "bracketed_type") {
		const [inner] = childrenOf(prefix);
		if (!inner || inner.type === "qualified_type") return unprovedTarget(name);
		return onType(written(walk, inner, frame, context), null);
	}
	const segments = segmentsOf(walk, callee);
	if (!segments) return unprovedTarget(name);
	const [head] = segments;

	if (segments.length === 1) {
		const named = lookupName(frame, head, "value");
		if (named) {
			if (named.k === "doubt") return unprovedTarget(name);
			const signature =
				named.k === "variable" &&
				named.type.k === "std" &&
				named.type.name === "fn"
					? named.type.args
					: [];
			const declared =
				named.k === "item"
					? named.item.value.filter((n) => n.type === "function_item")
					: [];
			return {
				outcome: { kind: "local" },
				kind: "call",
				takes: () => signature.slice(0, -1),
				type: () =>
					declared.length === 0
						? (signature.at(-1) ?? UNKNOWN)
						: join(
								declared.map((fn) =>
									declaredResult(fn, (t) => written(walk, t, frame, context)),
								),
							),
			};
		}
		if (head === "Self")
			return context.self.k === "repo"
				? {
						outcome: {
							kind: "linked",
							key: context.self.decl.key,
							candidates: [context.self.decl],
							traitDispatch: false,
						},
						kind: "new",
						takes: () => [],
						type: () => context.self,
					}
				: unprovedTarget(name);
		return resolved(
			walk,
			resolve(walk, segments, "value", frame, context),
			name,
			explicit,
			frame,
			context,
		);
	}

	if (head === "Self") {
		const constructor = constructorOf(walk, callee, frame, context);
		if (constructor && "decl" in constructor)
			return resolved(
				walk,
				{ kind: "decls", decls: [constructor.decl] },
				name,
				explicit,
				frame,
				context,
			);
		return segments.length === 2
			? onType(context.self, null)
			: unprovedTarget(name);
	}
	// What a body declares, module paths do not see.
	if (context.generics.has(head)) return unprovedTarget(name);
	const local = lookupName(frame, head, "type");
	if (local) {
		const alias =
			local.k === "item" &&
			segments.length === 2 &&
			local.item.type.every((n) => n.type === "type_item");
		return alias
			? onType(typeNames(walk, frame, context).get(head) ?? UNKNOWN, null)
			: unprovedTarget(name);
	}
	const found = resolve(walk, segments, "value", frame, context);
	const whole = () => resolved(walk, found, name, explicit, frame, context);
	if (found.kind === "decls" && found.decls[0].kind === "enum_member")
		return whole();
	if (!prefix) return whole();

	const type = namedPrefix();
	const last = segments.at(-2)!;
	if (type.k !== "unknown") return onType(type, last);
	const owner = resolve(walk, segments.slice(0, -1), "type", frame, context);
	if (owner.kind === "decls") return unprovedTarget(name);
	// A trait's method named under an owner that is not known may run as the method of an `impl`.
	if (found.kind === "decls" && found.decls.some((d) => d.kind === "method"))
		return unprovedTarget(name);
	// By convention a module is lower case and a type is not.
	if (
		owner.kind === "outside" &&
		(/^[A-Z]/u.test(last) || PRIMITIVES.has(last))
	)
		return onType({ k: "outside", name: owner.path.join("::") }, last);
	return whole();
}

/** The result of an outside method on a value of type `receiver`. */
function outsideResult(
	receiver: Ty,
	name: string,
	closureResult: Ty,
	args: Node[],
	types: Ty[],
): Ty {
	if (receiver.k === "repo" || receiver.k === "ref")
		return name === "clone" || name === "to_owned" ? receiver : UNKNOWN;
	if (
		receiver.k === "std" &&
		SLICES.has(receiver.name) &&
		(name === "get" || name === "get_mut")
	) {
		const isRange =
			args[0]?.type === "range_expression" ||
			(types[0]?.k === "std" && types[0].name === "Range");
		if (args[0]?.type === "integer_literal" || isInteger(types[0] ?? UNKNOWN))
			return std("Option", behind(argOf(receiver)));
		return isRange
			? std("Option", behind(std("slice", argOf(receiver))))
			: UNKNOWN;
	}
	return stdMethod(receiver, name, closureResult).result;
}

function methodCall(
	walk: Walk,
	node: Node,
	callee: Node,
	turbofish: Node | null,
	receiver: Ty,
	frame: Frame,
	context: Context,
): Ty {
	const nameNode = callee.childForFieldName("field")!;
	const name = nameOf(walk, nameNode);
	const found = findMethod(
		walk.index,
		receiver,
		name,
		scopeOf(walk, frame, context),
		context.conditions,
		context.trait,
	);
	const params = found.chosen.map(
		(chosen) => stdMethod(chosen, name, UNKNOWN).params,
	);
	const hints = (params[0] ?? []).map((_, i) =>
		join(params.map((list) => list[i] ?? UNKNOWN)),
	);
	const args = childrenOf(node.childForFieldName("arguments")).filter(
		(c) => c.type !== "attribute_item",
	);
	if (found.outcome.kind === "linked") {
		const { candidates } = found.outcome;
		const takes = parametersOfAll(walk, candidates, found.owner, true);
		args.forEach((arg, i) => expect(walk, arg, takes[i] ?? UNKNOWN));
	}
	let closureResult = UNKNOWN;
	const types = args.map((arg) => {
		if (arg.type !== "closure_expression")
			return settled(walk.expression(walk, arg, frame, context));
		const type = walk.closure(walk, arg, hints, frame, context);
		closureResult = type.k === "std" ? (type.args.at(-1) ?? UNKNOWN) : UNKNOWN;
		return type;
	});
	record(walk, nameNode, node, "method", found.outcome, context);
	const { outcome } = found;
	if (outcome.kind === "linked")
		return resultOfAll(
			walk,
			outcome.candidates,
			found.owner,
			typeArguments(walk, turbofish, frame, context),
		);
	if (outcome.kind !== "outside") return UNKNOWN;
	return join(
		found.chosen.map((chosen) =>
			outsideResult(chosen, name, closureResult, args, types),
		),
	);
}

/** A call expression. `first`: the type of its receiver or of the callee that is evaluated first. */
export function call(
	walk: Walk,
	node: Node,
	first: Ty,
	frame: Frame,
	context: Context,
): Ty {
	let callee = node.childForFieldName("function");
	let turbofish: Node | null = null;
	if (callee?.type === "generic_function") {
		turbofish = callee.childForFieldName("type_arguments");
		callee = callee.childForFieldName("function");
	}
	if (
		callee?.type === "field_expression" &&
		callee.childForFieldName("field")?.type === "field_identifier"
	)
		return methodCall(walk, node, callee, turbofish, first, frame, context);

	const args = childrenOf(node.childForFieldName("arguments")).filter(
		(c) => c.type !== "attribute_item",
	);
	const walkArgs = (takes: Ty[]): Ty[] =>
		args.map((arg, i) => {
			expect(walk, arg, takes[i] ?? UNKNOWN);
			return settled(walk.expression(walk, arg, frame, context));
		});
	if (
		!callee ||
		(callee.type !== "identifier" && callee.type !== "scoped_identifier")
	) {
		const signature =
			first.k === "std" && first.name === "fn" ? first.args : [];
		walkArgs(signature.slice(0, -1));
		return signature.at(-1) ?? UNKNOWN;
	}

	const nameNode = callee.childForFieldName("name") ?? callee;
	const name = textOf(walk, nameNode);
	// A listed macro, whose `!` the masking took into the name.
	if (name.endsWith("!")) {
		const types = walkArgs([]);
		walk.visited.add(nameNode.startIndex);
		const macro = name.slice(0, -1).trim();
		if (NEVER_MACROS.has(macro)) return NEVER;
		if (UNIT_MACROS.has(macro)) return UNIT;
		if (macro === "format") return std("String");
		return macro === "dbg" && types.length === 1 ? types[0] : UNKNOWN;
	}
	const explicit = typeArguments(walk, turbofish, frame, context);
	const target = pathCall(walk, callee, explicit, frame, context);
	const types = walkArgs(target.takes());
	record(walk, nameNode, node, target.kind, target.outcome, context);
	return target.type(types);
}

/** The types written in a turbofish. A lifetime takes no place among the type parameters. */
const typeArguments = (
	walk: Walk,
	turbofish: Node | null,
	frame: Frame,
	context: Context,
): Ty[] =>
	childrenOf(turbofish)
		.filter((child) => !["lifetime", "type_binding"].includes(child.type))
		.map((child) => written(walk, child, frame, context));
