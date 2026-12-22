import type { Node } from "web-tree-sitter";
import type { CallEdge } from "../../models.js";
import type { Decl } from "../declarations.js";
import {
	boundsOf,
	byEntry,
	byPlace,
	entriesOf,
	type Entry,
	isReceiver,
} from "../lists.js";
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
	fieldOf,
	made,
	keptFor,
	resultOfAll,
	signatureNames,
} from "./repo-decls.js";
import {
	childrenOf,
	isGeneric,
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
	writtenBy,
} from "./scopes.js";
import type { Context, Frame, Walk } from "./state.js";
import {
	argOf,
	behind,
	FREE,
	isInteger,
	join,
	NEVER,
	oneOf,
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

/** Tells the closures in `node` what type is written where they stand. `read` gives that type; few calls need it. */
export function expect(walk: Walk, node: Node | null, read: () => Ty): void {
	const each = (list: Node | null, places: () => Ty[]) =>
		expectEach(walk, entriesOf(list, walk.file.source), places);
	switch (node?.type) {
		case "closure_expression": {
			const type = read();
			if (type.k !== "unknown") walk.expected.set(node.startIndex, type);
			return;
		}
		case "reference_expression":
			expect(walk, node.childForFieldName("value"), () => peel(read()));
			return;
		case "tuple_expression":
			each(node, () => {
				const type = read();
				return type.k === "std" ? type.args : [];
			});
			return;
		case "array_expression":
			for (const child of childrenOf(node))
				expect(walk, child, () => argOf(peel(read())));
			return;
		case "call_expression": {
			const callee = node.childForFieldName("function");
			if (callee && HANDS_ON.has(textOf(walk, callee)))
				each(node.childForFieldName("arguments"), () => {
					const type = read();
					return [
						type.k === "std" && type.name === "Option" ? argOf(type) : type,
					];
				});
		}
	}
}

/** `expect` for the entries of a list. `places`: what is written for each place in it. */
function expectEach(walk: Walk, entries: Entry[], places: () => Ty[]): void {
	entries.forEach(({ node }, i) =>
		expect(walk, node, () => join(byEntry(entries, places())[i])),
	);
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
				: childrenOf(field).at(-1);
		const name = field.childForFieldName("field");
		if (name && value && constructor && "decl" in constructor)
			expect(
				walk,
				value,
				() =>
					fieldOf(
						walk,
						constructor.decl,
						nameOf(walk, name),
						[],
						scopeOf(walk, frame, context),
					)?.type ?? UNKNOWN,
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

/** What a call calls. Both lists of types are by place, not by argument: `cfg` may leave an argument out. */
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
				const scope = scopeOf(walk, frame, context);
				const types: Ty[] = [];
				for (;;) {
					const field = fieldOf(walk, first, types.length, [], scope);
					if (!field) return types;
					types.push(field.type);
				}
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

/**
 * The types that a function writes for the places of its arguments. A generic of its own is not known here, because the
 * call decides it. `method`: the receiver is passed outside the argument list, so it has no place.
 */
function parameterTypes(
	walk: Walk,
	decl: Decl,
	owner: Ty | null,
	method: boolean,
): Ty[] {
	const { scope, self, generics } = signatureNames(walk, decl, owner, []);
	const file = walk.graph.files.get(decl.file)!;
	const own = parameterNames(
		file,
		decl.node.childForFieldName("type_parameters"),
	);
	const read = (node: Node) => typeOf(node, scope, self, generics, walk.graph);
	const parameters = entriesOf(
		decl.node.childForFieldName("parameters"),
		file.source,
	).filter(({ node }) => !method || !isReceiver(node));
	const types = parameters.map(({ node }) => {
		const type =
			node.type === "parameter" ? node.childForFieldName("type") : null;
		if (!type || isReceiver(node)) return UNKNOWN;
		const name = file.source.slice(type.startIndex, type.endIndex);
		const signatures = (
			own.includes(name) ? boundsOf(decl.node, name, file.source) : [type]
		).flatMap((bound) => signatureOf(bound) ?? []);
		if (signatures.length === 0) return read(type);
		return join(
			signatures.map((signature) => {
				const inputs = entriesOf(
					signature.childForFieldName("parameters"),
					file.source,
				);
				const output = signature.childForFieldName("return_type");
				return std(
					"fn",
					...inputs.map((input) => read(input.node)),
					output ? read(output) : UNIT,
				);
			}),
		);
	});
	return byPlace(parameters, types).map(join);
}

const methodTakes = new WeakMap<Decl, Ty[]>();
const pathTakes = new WeakMap<Decl, Ty[]>();

function parametersOfAll(
	walk: Walk,
	decls: Decl[],
	owner: Ty | null,
	method: boolean,
): Ty[] {
	const all = decls.map((decl) =>
		keptFor(walk, decl, method ? methodTakes : pathTakes, () =>
			parameterTypes(walk, decl, owner, method),
		),
	);
	const length = Math.max(0, ...all.map((list) => list.length));
	return Array.from({ length }, (_, i) =>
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
	if (name === "clone" && first?.k === "ref") {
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
			const local = { outcome: { kind: "local" }, kind: "call" } as const;
			if (named.k === "item")
				return {
					...local,
					takes: () => [],
					type: () =>
						join(
							named.item.value
								.filter((item) => item.type === "function_item")
								.map((fn) =>
									declaredResult(fn, (type) =>
										writtenBy(walk, fn, type, named.frame, context),
									),
								),
						),
				};
			const signature =
				named.type.k === "std" && named.type.name === "fn"
					? named.type.args
					: [];
			return {
				...local,
				takes: () => signature.slice(0, -1),
				type: () => signature.at(-1) ?? UNKNOWN,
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
	if (isGeneric(frame, head, context)) return unprovedTarget(name);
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

/** The result of an outside method on a value of type `receiver`. `index`: the first argument, `type`: its type. */
function outsideResult(
	receiver: Ty,
	name: string,
	closureResult: Ty,
	index: Node | undefined,
	type: Ty,
): Ty {
	if (receiver.k === "repo" || receiver.k === "ref")
		return name === "clone" || name === "to_owned" ? receiver : UNKNOWN;
	if (
		receiver.k === "std" &&
		SLICES.has(receiver.name) &&
		(name === "get" || name === "get_mut")
	) {
		const isRange =
			index?.type === "range_expression" ||
			(type.k === "std" && type.name === "Range");
		if (index?.type === "integer_literal" || isInteger(type))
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
		context.traits,
	);
	const params = found.chosen.map(
		(chosen) => stdMethod(chosen, name, UNKNOWN).params,
	);
	const hints = (params[0] ?? []).map((_, i) =>
		join(params.map((list) => list[i] ?? UNKNOWN)),
	);
	const args = argumentsOf(walk, node, context);
	const certain = !args.some((arg) => arg.gated);
	if (found.outcome.kind === "linked") {
		const { candidates } = found.outcome;
		expectEach(walk, args, () =>
			parametersOfAll(walk, candidates, found.owner, true),
		);
	}
	let closureResult = UNKNOWN;
	const types = args.map(({ node: arg }) => {
		if (arg.type !== "closure_expression")
			return settled(walk.expression(walk, arg, frame, context));
		const type = walk.closure(walk, arg, hints, frame, context);
		if (certain && type.k === "std")
			closureResult = type.args.at(-1) ?? UNKNOWN;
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
	const [index, type] = certain ? [args[0]?.node, types[0]] : [];
	return join(
		found.chosen.map((chosen) =>
			outsideResult(chosen, name, closureResult, index, type ?? UNKNOWN),
		),
	);
}

const argumentsOf = (walk: Walk, node: Node, context: Context): Entry[] =>
	entriesOf(
		node.childForFieldName("arguments"),
		walk.file.source,
		context.conditions,
	);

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

	const args = argumentsOf(walk, node, context);
	const walkArgs = (takes: () => Ty[]): Ty[] => {
		expectEach(walk, args, takes);
		const types = args.map((arg) =>
			settled(walk.expression(walk, arg.node, frame, context)),
		);
		return byPlace(args, types).map(oneOf);
	};
	if (
		!callee ||
		(callee.type !== "identifier" && callee.type !== "scoped_identifier")
	) {
		const signature =
			first.k === "std" && first.name === "fn" ? first.args : [];
		walkArgs(() => signature.slice(0, -1));
		return signature.at(-1) ?? UNKNOWN;
	}

	const nameNode = callee.childForFieldName("name") ?? callee;
	const name = textOf(walk, nameNode);
	// A listed macro, whose `!` the masking took into the name.
	if (name.endsWith("!")) {
		const types = walkArgs(() => []);
		walk.visited.add(nameNode.startIndex);
		const macro = name.slice(0, -1).trim();
		if (NEVER_MACROS.has(macro)) return NEVER;
		if (UNIT_MACROS.has(macro)) return UNIT;
		if (macro === "format") return std("String");
		return macro === "dbg" && types.length === 1 ? types[0] : UNKNOWN;
	}
	const explicit = typeArguments(walk, turbofish, frame, context);
	const target = pathCall(walk, callee, explicit, frame, context);
	const types = walkArgs(target.takes);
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
