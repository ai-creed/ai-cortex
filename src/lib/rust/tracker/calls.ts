import type { Node } from "web-tree-sitter";
import { rangeFromNode } from "../../adapters/_range.js";
import type { CallEdge, RefEdge } from "../../models.js";
import { type Decl, type FileDecls, isFunction } from "../declarations.js";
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
	unwrapped,
} from "../methods.js";
import { mayCall, type Resolution, type Scope } from "../modules.js";
import { PRIMITIVES, STD_CRATES } from "../prelude.js";
import { STD_TRAIT_MODULES, STD_TRAITS } from "../std-names.js";
import { kindInStd, mayBeTypeOutside } from "../std-items.js";
import { stdMethod, words, writtenResult } from "../std-table.js";
import { HOLE, namedType, type Ty } from "../types.js";
import { repoNamesOf, unresolvedRows } from "../values.js";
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
	macroAt,
	nameOf,
	namesOf,
	originalNames,
	record,
	resolve,
	scopeOf,
	segmentsOf,
	typeNames,
	written,
	writtenBy,
} from "./scopes.js";
import type { Context, Frame, Walk } from "./state.js";
import { functionResult, parametersOfAll } from "./signatures.js";
import { valuesInTypes } from "./type-values.js";
import {
	argOf,
	behind,
	fill,
	fnParts,
	FREE,
	isInteger,
	isRange,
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
const WRAPPING = words("Some Ok Err");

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
			const path = callee && segmentsOf(walk, callee);
			if (path && HANDS_ON.has(path.join("::")))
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
	valuesInTypes(walk, path, frame, context);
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
	const outcome: Outcome =
		constructor && "decl" in constructor
			? {
					kind: "linked",
					key: constructor.decl.key,
					candidates: variantsOf(walk, constructor.decl),
					traitDispatch: false,
				}
			: (madeAs(walk, path, frame, context) ?? {
					kind: "unproved",
					names: [nameOf(walk, name)],
				});
	record(walk, name, node, "new", outcome, context);
	if (constructor && "decl" in constructor) return made(walk, constructor.decl);
	return path.type === "type_identifier" && nameOf(walk, path) === "Self"
		? context.self
		: UNKNOWN;
}

/** What is known of a struct or a variant whose declaration is not certain; null for a type without a path. */
function madeAs(
	walk: Walk,
	type: Node,
	frame: Frame,
	context: Context,
): Outcome | null {
	const segments = segmentsOf(walk, type);
	if (!segments) return null;
	const [head] = segments;
	if (head === "Self" && segments.length === 1)
		return madeBySelf(walk, context);
	const local = lookupName(walk, frame, head, "type", context, type);
	const isReadable = !local || (local.k === "item" && !isAlias(local));
	const found =
		head !== "Self" && isReadable
			? resolve(walk, segments, "type", frame, context, type)
			: null;
	if (found?.kind === "outside") return { kind: "outside" };
	if (found?.kind === "body") return { kind: "local" };
	return {
		kind: "unproved",
		names: originalNames(walk, segments, "type", found, frame, context),
	};
}

/** `madeAs` for `Self`, by what the `impl` is written for. */
function madeBySelf(
	walk: Walk,
	{ header, ...context }: Context,
): Outcome | null {
	return header
		? madeAs(walk, unwrapped(header.type), header.frame, context)
		: null;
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

const unprovedTarget = (...names: string[]): Target => ({
	outcome: { kind: "unproved", names },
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

/** What `Some`, `Ok` or `Err` makes of a value. `explicit`: the type arguments that the call writes. */
function wrapped(constructor: string, value: Ty, explicit: Ty[]): Ty {
	const isErr = constructor === "Err";
	const own = isErr ? 1 : 0;
	const args = constructor === "Some" ? [value] : [FREE, FREE];
	args[own] = value;
	return std(
		constructor === "Some" ? "Option" : "Result",
		...args.map((arg, i) => fill(explicit[i] ?? HOLE, arg)),
	);
}

/** What a path that the module tree resolves calls. */
function resolved(
	walk: Walk,
	found: Resolution,
	segments: readonly string[],
	explicit: Ty[],
	frame: Frame,
	context: Context,
): Target {
	const unproved = () =>
		unprovedTarget(
			...originalNames(walk, segments, "value", found, frame, context),
		);
	if (found.kind === "outside") {
		const last = found.path.at(-1)!;
		return {
			outcome: { kind: "outside" },
			kind: /^[A-Z]/u.test(last) ? "new" : "call",
			takes: () => [],
			type: ([arg = UNKNOWN]) => {
				if (!STD_CRATES.has(found.path[0])) return UNKNOWN;
				if (DIVERGING.has(found.path.slice(-2).join("::"))) return NEVER;
				return WRAPPING.has(last) ? wrapped(last, arg, explicit) : UNKNOWN;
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
	if (isFunction(first))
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
	// `io::Error` is a type.
	if (kindInStd(found.path) !== "trait") return null;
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
	scope: Scope,
	context: Context,
): Target {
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

/** The last name of a path. */
const lastOf = (path: Node): Node => path.childForFieldName("name") ?? path;

/** Whether a path that starts with `::` belongs to a `<Type>` in front of it whose brackets the grammar took for operators. */
function isBehindType({ file: { source } }: Walk, path: Node): boolean {
	let at = path.startIndex - 1;
	while (/\s/u.test(source[at] ?? "")) at--;
	return source[at] === ">" && source[at - 1] !== "=";
}

/** What a call of a name or path calls. `explicit`: the type arguments that it writes. */
export function pathCall(
	walk: Walk,
	callee: Node,
	explicit: Ty[],
	frame: Frame,
	context: Context,
): Target {
	const isName = callee.type === "identifier";
	const name = nameOf(walk, isName ? callee : lastOf(callee));
	const prefix = isName ? null : callee.childForFieldName("path");
	const scope = scopeOf(walk, frame, context, callee);
	const meantBy = (path: readonly string[], ns: "value" | "type") =>
		resolve(walk, path, ns, frame, context, callee);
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
		const trait = segments && traitNamed(meantBy(segments, "type"));
		return type && trait
			? traitCall(
					walk,
					trait,
					name,
					written(walk, type, frame, context),
					explicit,
					scope,
					context,
				)
			: unprovedTarget(name);
	}
	const segments = isName ? [name] : segmentsOf(walk, callee);
	if (!segments || (!isName && !prefix && isBehindType(walk, callee)))
		return unprovedTarget(name);
	const [head] = segments;
	/** The target where something of the function may take the place of what the path means in the module. */
	const doubted = (): Target => {
		const found = meantBy(segments, "value");
		return found.kind === "outside"
			? unprovedTarget(name)
			: unprovedTarget(
					...originalNames(walk, segments, "value", found, frame, context),
				);
	};

	if (segments.length === 1) {
		const named = lookupName(walk, frame, head, "value", context, callee);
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
			const signature = fnParts(named.type);
			return {
				...localTarget,
				takes: () => signature.slice(0, -1),
				type: () => signature.at(-1) ?? UNKNOWN,
			};
		}
		if (named) return named.k === "doubt" ? doubted() : unprovedTarget(name);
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
				: {
						...unprovedTarget(name),
						outcome: madeBySelf(walk, context) ?? unprovedTarget(name).outcome,
					};
		return resolved(
			walk,
			meantBy(segments, "value"),
			segments,
			explicit,
			frame,
			context,
		);
	}

	const names = typeNames(walk, frame, context);
	const local = lookupName(walk, frame, head, "type", context, callee);
	const alias = isAlias(local) ? names.get(head) : undefined;
	const type = head === "Self" ? context.self : alias;
	if (type) {
		const constructor = constructorOf(walk, callee, "value", frame, context);
		if (constructor && "decl" in constructor)
			return resolved(
				walk,
				{ kind: "decls", decls: variantsOf(walk, constructor.decl) },
				segments,
				explicit,
				frame,
				context,
			);
		return segments.length === 2 ? onType(type) : unprovedTarget(name);
	}
	// The bounds of a type parameter say which functions it has.
	if (local?.k === "generic" && local.type.k === "bound")
		return segments.length === 2 ? onType(local.type) : unprovedTarget(name);
	if (local?.k === "doubt") return doubted();
	if (local && local.k !== "item") return unprovedTarget(name);
	const found = meantBy(segments, "value");
	const whole = () => {
		// `Option::<T>::Some` and `Option::Some::<T>` are the same.
		const ofType = prefix?.childForFieldName("type_arguments") ?? null;
		const given = ofType
			? typeArguments(walk, ofType, frame, context)
			: explicit;
		return resolved(walk, found, segments, given, frame, context);
	};
	if (found.kind === "body") return whole();
	if (found.kind === "decls" && found.decls[0].kind === "enum_member")
		return whole();
	if (!prefix || (found.kind === "outside" && WRAPPING.has(name)))
		return whole();
	const owner = meantBy(segments.slice(0, -1), "type");
	const trait = traitNamed(owner);
	if (trait)
		return traitCall(walk, trait, name, undefined, explicit, scope, context);

	// A module with the name of a primitive type wins over the type where it has the function.
	if (PRIMITIVES.has(segments.at(-2)!)) {
		if (owner.kind === "module" && found.kind === "decls") return whole();
		// What a glob of the body may hide counts as well.
		const mayBeInRepo = (): boolean =>
			[scope, { ...scope, locals: [] }].some(
				(at) => mayCall(walk.graph, at, segments).length > 0,
			);
		if (found.kind === "unknown" && (found.mayBeOurs || mayBeInRepo()))
			return unprovedTarget(name);
	}

	const named = namedType(prefix, scope, context.self, names, walk.graph);
	if (named.k !== "unknown") return onType(named, segments.at(-2));
	if (owner.kind === "decls") return unprovedTarget(name);
	// A trait's method named under an owner that is not known may run as the method of an `impl`.
	if (found.kind === "decls" && found.decls.some((d) => d.kind === "method"))
		return unprovedTarget(name);
	if (owner.kind === "outside" && mayBeTypeOutside(owner.path))
		return onType(
			{ k: "outside", name: owner.path.join("::"), args: [] },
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
		if (index?.type === "integer_literal" || isInteger(type))
			return std("Option", behind(argOf(receiver)));
		return isRange(type)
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
		(walk.index.written.byTrait.get("s:ToOwned") ?? []).some(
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
		scopeOf(walk, frame, context, nameNode),
		surroundings(context),
	);
	const params = found.chosen.map(
		(chosen) => stdMethod(chosen, name, UNKNOWN).params,
	);
	const hints = (params[0] ?? []).map((_, i) =>
		join(params.map((list) => list[i] ?? UNKNOWN)),
	);
	const list = node.childForFieldName("arguments");
	const args = argumentsIn(walk, list, context);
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
	const explicit = typeArguments(walk, turbofish, frame, context);
	if (outcome.kind === "linked")
		return resultOfAll(walk, outcome.candidates, found.owner, explicit);
	if (outcome.kind !== "outside") return UNKNOWN;
	const [index, type] = certain ? [args[0]?.node, types[0]] : [];
	return join(
		found.chosen.map((chosen) => {
			if (hasOwnToOwned(walk, chosen, name)) return UNKNOWN;
			// The value that the closure gives is converted to the type that is written.
			const result = turbofish
				? fill(writtenResult(chosen, name, explicit), closureResult)
				: closureResult;
			return outsideResult(chosen, name, result, index, type ?? UNKNOWN);
		}),
	);
}

const argumentsIn = (
	walk: Walk,
	list: Node | null,
	context: Context,
): Entry[] => entriesOf(list, walk.file.source, context.conditions);

/** Whether a name is what a value is assigned to, or what a field is read from, which no function has. */
function isNoValue(node: Node): boolean {
	const { parent } = node;
	switch (parent?.type) {
		case "assignment_expression":
		case "compound_assignment_expr":
			return parent.childForFieldName("left")?.id === node.id;
		case "field_expression":
			return parent.parent?.childForFieldName("function")?.id !== parent.id;
		default:
			return false;
	}
}

/** Takes the `value` row of a name or path that stands as a value, if it can mean a repo function. */
export function passedByName(
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): void {
	const { type } = node;
	const path =
		type === "generic_function" ? node.childForFieldName("function") : node;
	const kind = path === node ? type : path?.type;
	if (!path || (kind !== "identifier" && kind !== "scoped_identifier")) return;
	const isName = kind === "identifier";
	const nameNode = isName ? path : lastOf(path);
	// A call that the grammar read as something else is left to the sweep.
	if (walk.called.has(nameNode.startIndex)) return;
	walk.visited.add(nameNode.startIndex);
	const name = nameOf(walk, nameNode);
	if (isName) {
		// What the function itself has under the name is none of the repo, also where a function has it too.
		const named = lookupName(walk, frame, name, "value", context, path);
		if (named && named.k !== "doubt") return;
	}
	if (isNoValue(node)) return;
	const { outcome } = pathCall(walk, path, [], frame, context);
	const from = context.from?.key;
	const row: RefEdge = {
		file: walk.file.file,
		name,
		kind: "value",
		range: rangeFromNode(nameNode),
		...(from ? { from } : {}),
	};
	const isLinked = outcome.kind === "linked";
	if (isLinked && !outcome.candidates.every(isFunction)) return;
	// Where the source did not parse, a variable of the name may be missing.
	if (isLinked && !context.poisoned) {
		walk.values.push({ ...row, to: outcome.key });
		return;
	}
	const { any, free } = repoNamesOf(walk.graph);
	const reachable = isName ? free : any;
	const names = (namesOf(outcome) ?? []).filter(
		(own) => isLinked || reachable.has(own),
	);
	walk.values.push(...unresolvedRows(row, names));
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
	let kind = callee?.type;
	let turbofish: Node | null = null;
	if (kind === "generic_function") {
		turbofish = callee!.childForFieldName("type_arguments");
		callee = callee!.childForFieldName("function");
		kind = callee?.type;
	}
	valuesInTypes(walk, turbofish, frame, context);
	if (kind === "scoped_identifier") valuesInTypes(walk, callee, frame, context);
	if (
		callee &&
		kind === "field_expression" &&
		callee.childForFieldName("field")?.type === "field_identifier"
	)
		return methodCall(walk, node, callee, turbofish, first, frame, context);

	const list = node.childForFieldName("arguments");
	const args = argumentsIn(walk, list, context);
	const walkArgs = (takes: () => Ty[]): Ty[] => {
		expectEach(walk, args, takes);
		const types = args.map((arg) =>
			settled(walk.expression(walk, arg.node, frame, context)),
		);
		return byPlace(args, types).map(oneOf);
	};
	if (!callee || (kind !== "identifier" && kind !== "scoped_identifier")) {
		const signature = fnParts(first);
		walkArgs(() => signature.slice(0, -1));
		return signature.at(-1) ?? UNKNOWN;
	}

	const nameNode = kind === "identifier" ? callee : lastOf(callee);
	const macro = macroAt(walk, list);
	if (macro) {
		const types = walkArgs(() => []);
		walk.visited.add(nameNode.startIndex);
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
