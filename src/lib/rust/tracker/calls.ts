import type { Node } from "web-tree-sitter";
import { rangeFromNode } from "../../adapters/_range.js";
import type { CallEdge } from "../../models.js";
import type { Decl, FileDecls } from "../declarations.js";
import { byEntry, byPlace, entriesOf, type Entry } from "../lists.js";
import {
	findFunction,
	findMethod,
	findTraitFunction,
	type Outcome,
	repoTrait,
	stdRefAt,
	type Surroundings,
	type TraitRef,
} from "../methods.js";
import type { Resolution } from "../modules.js";
import { PRIMITIVES, STD_CRATES } from "../prelude.js";
import { STD_TRAIT_MODULES, STD_TRAITS } from "../std-names.js";
import { stdMethod, words } from "../std-table.js";
import { namedType, type Ty } from "../types.js";
import { isFunction, repoNamesOf } from "../values.js";
import {
	constructorOf,
	declaredResult,
	fieldOf,
	isAlias,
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
	writtenBy,
} from "./scopes.js";
import type { Context, Frame, Walk } from "./state.js";
import { functionResult, parametersOfAll } from "./signatures.js";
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

const NEVER_MACROS = words("panic todo unimplemented unreachable bail");
const UNIT_MACROS = words(
	"assert assert_eq assert_ne debug_assert debug_assert_eq debug_assert_ne print println eprint eprintln ensure",
);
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
	const constructor = path && constructorOf(walk, path, "type", frame, context);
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
			candidates: variantsOf(walk, constructor.decl),
			traitDispatch: false,
		};
	} else {
		const head = segments?.[0] ?? "Self";
		const local = lookupName(walk, frame, head, "type", context);
		const isReadable = !local || (local.k === "item" && !isAlias(local));
		const found =
			segments && head !== "Self" && isReadable
				? resolve(walk, segments, "type", frame, context)
				: null;
		const written = nameOf(walk, name);
		outcome =
			found?.kind === "outside"
				? { kind: "outside" }
				: found?.kind === "body"
					? { kind: "local" }
					: {
							kind: "unproved",
							name: originalName(
								walk,
								written,
								found,
								frame,
								context,
								segments?.length === 1,
							),
						};
	}
	record(walk, name, node, "new", outcome, context);
	if (constructor && "decl" in constructor) return made(walk, constructor.decl);
	return path.type === "type_identifier" && nameOf(walk, path) === "Self"
		? context.self
		: UNKNOWN;
}

const constructors = new WeakMap<FileDecls, Map<string, Decl[]>>();

/** The structs or variants that a constructor may make: more than one where `cfg` picks between them. */
function variantsOf(walk: Walk, decl: Decl): Decl[] {
	const file = walk.graph.files.get(decl.file)!;
	let byKey = constructors.get(file);
	if (!byKey) {
		byKey = new Map();
		for (const own of file.decls)
			if (own.kind === "struct" || own.kind === "enum_member")
				byKey.set(own.key, [...(byKey.get(own.key) ?? []), own]);
		constructors.set(file, byKey);
	}
	return byKey.get(decl.key)!;
}

/** What a call calls. Both lists of types are by place, not by argument: `cfg` may leave an argument out. */
type Target = {
	outcome: Outcome;
	takes: () => Ty[]; // what is written for the arguments
	type: (args: Ty[]) => Ty;
	kind: CallEdge["kind"];
	// For a call that its arguments decide.
	decide?: (types: Ty[]) => Target;
};

const unprovedTarget = (name: string): Target => ({
	outcome: { kind: "unproved", name },
	takes: () => [],
	type: () => UNKNOWN,
	kind: "call",
});

const localTarget: Target = {
	outcome: { kind: "local" },
	takes: () => [],
	type: () => UNKNOWN,
	kind: "call",
};

/** What a path that the module tree resolves calls. */
function resolved(
	walk: Walk,
	found: Resolution,
	name: string,
	explicit: Ty[],
	frame: Frame,
	context: Context,
	isBare = false, // the path is the one name
): Target {
	const unproved = () =>
		unprovedTarget(originalName(walk, name, found, frame, context, isBare));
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
	if (found.kind === "body") return localTarget;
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
	return first.kind === "variable" ? localTarget : unproved();
}

const surroundings = (context: Context): Surroundings => ({
	conditions: context.conditions,
	around: context.traits,
	asked: context.asked,
});

/** The trait that the owner of a path names, if it names one. */
function traitNamed(found: Resolution): TraitRef | null {
	if (found.kind === "decls") {
		const [first] = found.decls;
		return first.kind === "interface" &&
			found.decls.every((d) => d.key === first.key)
			? repoTrait(first)
			: null;
	}
	if (found.kind !== "outside" || !STD_CRATES.has(found.path[0])) return null;
	const trait = stdRefAt(found.path);
	return trait.k === "std" &&
		(STD_TRAITS.has(trait.name) || STD_TRAIT_MODULES.has(trait.name))
		? trait
		: null;
}

/** `Trait::name(...)`, whose `impl` the written type or the first argument picks. */
function traitCall(
	walk: Walk,
	trait: TraitRef,
	name: string,
	self: Ty | undefined,
	explicit: Ty[],
	frame: Frame,
	context: Context,
): Target {
	const scope = scopeOf(walk, frame, context);
	const around = surroundings(context);
	const find = (arg?: Ty) =>
		findTraitFunction(walk.index, trait, name, { self, arg }, scope, around);
	const first = find();
	return {
		outcome: first.outcome,
		kind: "call",
		takes: () =>
			first.outcome.kind === "linked"
				? parametersOfAll(walk, first.outcome.candidates, first.owner, false)
				: [],
		type: () => UNKNOWN,
		decide: ([arg]) => {
			const found = find(arg);
			const type = self ?? (arg?.k === "ref" ? arg.to : (arg ?? UNKNOWN));
			return {
				outcome: found.outcome,
				kind: "call",
				takes: () => [],
				type: (args) => functionResult(walk, found, type, name, explicit, args),
			};
		},
	};
}

/** What a call of a name or path calls. */
export function pathCall(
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
	const onType = (type: Ty, owner?: string): Target => {
		const found = findFunction(
			walk.index,
			type,
			name,
			scope,
			surroundings(context),
			owner,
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

	if (prefix?.type === "bracketed_type") {
		const [inner] = childrenOf(prefix);
		if (!inner) return unprovedTarget(name);
		if (inner.type !== "qualified_type")
			return onType(written(walk, inner, frame, context));
		const type = inner.childForFieldName("type");
		const alias = inner.childForFieldName("alias");
		const segments = alias && segmentsOf(walk, alias);
		const trait =
			segments && traitNamed(resolve(walk, segments, "type", frame, context));
		return type && trait
			? traitCall(
					walk,
					trait,
					name,
					written(walk, type, frame, context),
					explicit,
					frame,
					context,
				)
			: unprovedTarget(name);
	}
	const segments = segmentsOf(walk, callee);
	if (!segments) return unprovedTarget(name);
	const [head] = segments;

	if (segments.length === 1) {
		const named = lookupName(walk, frame, head, "value", context);
		if (named?.k === "item")
			return {
				...localTarget,
				type: () =>
					join(
						named.nodes
							.filter((item) => item.type === "function_item")
							.map((fn) =>
								declaredResult(fn, (type) =>
									writtenBy(walk, fn, type, named.frame, context),
								),
							),
					),
			};
		if (named?.k === "variable") {
			const signature =
				named.type.k === "std" && named.type.name === "fn"
					? named.type.args
					: [];
			return {
				...localTarget,
				takes: () => signature.slice(0, -1),
				type: () => signature.at(-1) ?? UNKNOWN,
			};
		}
		if (named) return unprovedTarget(name);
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
			true,
		);
	}

	const names = typeNames(walk, frame, context);
	const local = lookupName(walk, frame, head, "type", context);
	const alias = isAlias(local) ? names.get(head) : undefined;
	const type = head === "Self" ? context.self : alias;
	if (type) {
		const constructor = constructorOf(walk, callee, "value", frame, context);
		if (constructor && "decl" in constructor)
			return resolved(
				walk,
				{ kind: "decls", decls: variantsOf(walk, constructor.decl) },
				name,
				explicit,
				frame,
				context,
			);
		return segments.length === 2 ? onType(type) : unprovedTarget(name);
	}
	// The bounds of a type parameter say which functions it has.
	if (local?.k === "generic" && local.type.k === "bound")
		return segments.length === 2 ? onType(local.type) : unprovedTarget(name);
	if (local && local.k !== "item") return unprovedTarget(name);
	const found = resolve(walk, segments, "value", frame, context);
	const whole = () =>
		resolved(
			walk,
			found,
			name,
			explicit,
			frame,
			context,
			segments.length === 1,
		);
	if (found.kind === "body") return whole();
	if (found.kind === "decls" && found.decls[0].kind === "enum_member")
		return whole();
	if (!prefix) return whole();
	const trait = traitNamed(
		resolve(walk, segments.slice(0, -1), "type", frame, context),
	);
	if (trait)
		return traitCall(walk, trait, name, undefined, explicit, frame, context);

	const named = namedType(prefix, scope, context.self, names, walk.graph);
	if (named.k !== "unknown") return onType(named, segments.at(-2));
	const owner = resolve(walk, segments.slice(0, -1), "type", frame, context);
	if (owner.kind === "decls") return unprovedTarget(name);
	// A trait's method named under an owner that is not known may run as the method of an `impl`.
	if (found.kind === "decls" && found.decls.some((d) => d.kind === "method"))
		return unprovedTarget(name);
	// By convention a module is lower case and a type is not.
	if (
		owner.kind === "outside" &&
		(/^[A-Z]/u.test(segments.at(-2)!) || PRIMITIVES.has(segments.at(-2)!))
	)
		return onType(
			{ k: "outside", name: owner.path.join("::") },
			segments.at(-2),
		);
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

const OWNING = words("into_owned to_mut to_owned");

/** A `Cow` owns what `ToOwned` says, which is the type itself only when `Clone` says so. */
function hasOwnToOwned(walk: Walk, chosen: Ty, name: string): boolean {
	if (chosen.k !== "std" || chosen.name !== "Cow" || !OWNING.has(name))
		return false;
	const [held] = chosen.args;
	return (
		held?.k === "repo" &&
		(walk.index.traitImpls.byTrait.get("s:ToOwned")?.all ?? []).some(
			({ target }) => target.k !== "repo" || target.decl.key === held.decl.key,
		)
	);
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
		surroundings(context),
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
			hasOwnToOwned(walk, chosen, name)
				? UNKNOWN
				: outsideResult(chosen, name, closureResult, index, type ?? UNKNOWN),
		),
	);
}

const argumentsOf = (walk: Walk, node: Node, context: Context): Entry[] =>
	entriesOf(
		node.childForFieldName("arguments"),
		walk.file.source,
		context.conditions,
	);

/** Whether a name is what a value is assigned to, or what a field is read from, which no function has. */
function isNoValue(node: Node): boolean {
	const { parent } = node;
	if (
		parent?.type === "assignment_expression" ||
		parent?.type === "compound_assignment_expr"
	)
		return parent.childForFieldName("left")?.id === node.id;
	return (
		parent?.type === "field_expression" &&
		parent.parent?.childForFieldName("function")?.id !== parent.id
	);
}

/** Whether a `(` follows the name at `end`, behind its generic arguments if it has them. */
function isBeforeParen(source: string, end: number): boolean {
	const skip = /\s*/uy;
	const past = (from: number): number => {
		skip.lastIndex = from;
		skip.exec(source);
		return skip.lastIndex;
	};
	let at = past(end);
	if (source.startsWith("::", at)) at = past(at + 2);
	if (source[at] === "<") {
		for (let depth = 0; at < source.length; at++) {
			if (source[at] === "<") depth++;
			else if (source[at] === ">" && source[at - 1] !== "-" && --depth === 0)
				break;
		}
		at = past(at + 1);
	}
	return source[at] === "(";
}

/** Takes the `value` row of a name or path that stands as a value, if it can mean a repo function. */
export function passedByName(
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): void {
	const path =
		node.type === "generic_function"
			? node.childForFieldName("function")
			: node;
	if (
		!path ||
		(path.type !== "identifier" && path.type !== "scoped_identifier") ||
		node.parent?.type === "attribute"
	)
		return;
	const nameNode = path.childForFieldName("name") ?? path;
	// Before a `(` it is a call that the grammar read as something else, which the sweep takes.
	if (isBeforeParen(walk.file.source, nameNode.endIndex)) return;
	walk.visited.add(nameNode.startIndex);
	if (isNoValue(node)) return;
	// A const parameter is a variable, also where a function has its name.
	const isConst =
		path.type === "identifier" &&
		lookupName(walk, frame, nameOf(walk, nameNode), "value", context)?.k ===
			"generic";
	if (isConst) return;
	const { outcome } = pathCall(walk, path, [], frame, context);
	let to: string | undefined;
	if (outcome.kind === "linked") {
		if (!outcome.candidates.every(isFunction)) return;
		// Where the source did not parse, a variable of the name may be missing.
		to = context.poisoned ? undefined : outcome.key;
	} else if (outcome.kind === "unproved") {
		const { any, free } = repoNamesOf(walk.graph);
		if (!(path.type === "identifier" ? free : any).has(outcome.name)) return;
	} else return;
	const from = context.from?.key;
	walk.values.push({
		file: walk.file.file,
		name: nameOf(walk, nameNode),
		kind: "value",
		range: rangeFromNode(nameNode),
		...(to === undefined ? {} : { to }),
		...(from ? { from } : {}),
	});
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
	const decided = target.decide?.(types) ?? target;
	record(walk, nameNode, node, decided.kind, decided.outcome, context);
	return decided.type(types);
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
