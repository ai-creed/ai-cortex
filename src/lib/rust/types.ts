import type { Node } from "web-tree-sitter";
import { coversAll, opposite } from "./cfg.js";
import { conditionsOf } from "./conditions.js";
import type { Decl, FileDecls, UseDecl } from "./declarations.js";
import { parameterAt } from "./gated-parameters.js";
import { entriesOf, genericsIn, rangesOf, subjectOf } from "./lists.js";
import {
	locksTo,
	type ModuleGraph,
	modulesAt,
	scopeAt,
} from "./module-graph.js";
import { resolvePath, type Scope } from "./modules.js";
import { boundsIn, childrenOf, dynBefore } from "./nodes.js";
import { PRIMITIVES, STD_CRATES } from "./prelude.js";
import { aliased, behind, DEP_ALIASES, STD_TYPES, words } from "./std-table.js";

export type Ty =
	| { k: "repo"; decl: Decl; args: Ty[] }
	| { k: "std"; name: string; args: Ty[] } // "str", "Vec", "slice", "tuple", "Option", ...
	// The path of a type of another crate, which may be another name for any type that the crate can write.
	| { k: "outside"; name: string; args: Ty[] }
	| {
			k: "bound"; // dyn, impl or a bounded generic
			traits: Decl[];
			outside: (readonly string[])[]; // paths of its other bounds, `Send` included
			sized: boolean; // false for dyn, for `T: ?Sized` and for `Self` in a trait, unless a bound brings `Sized`
			dyn: boolean;
			target: Ty | null; // from `Deref<Target = X>`
			generic?: string; // the name of a type parameter, whose type the caller of the function picks
			place?: number; // where a parameter has its type `impl Trait`, which has no name
			opaque?: true; // a returned `impl Trait`, whose traits have to be in scope
			lossy?: true; // a bound has arguments, such as `Iterator<Item = u8>`, which are not kept
			parts?: number; // how many parts those have, `target` included
	  }
	| { k: "ref"; mut: boolean; to: Ty }
	// `to` behind any number of references, none included, because the source does not show how many; never a reference
	| { k: "maybeRef"; to: Ty }
	| { k: "unknown"; parts?: number }; // how many parts it is made of, where that is known and more than one

export type SelfForm = "value" | "ref" | "mut" | "other"; // self, &self, &mut self, anything else such as `self: Rc<Self>`
export type TraitMethods = ReadonlyMap<string, ReadonlyMap<string, SelfForm>>; // trait -> its methods with `self`, provided ones included
export type OwnTraits = {
	methods: ReadonlyMap<string, SelfForm>;
	maybeMethods: ReadonlyMap<string, SelfForm>;
	always: readonly string[];
	whenInner: readonly string[];
	maybe: readonly string[];
};

/** What the names stand for that module paths do not see: generic parameters and the types of a function body. */
export type Names = Pick<ReadonlyMap<string, Ty>, "get">;

type Context = {
	scope: Scope;
	self: Ty;
	generics: Names;
	graph: ModuleGraph;
	aliases: ReadonlySet<Decl>; // the aliases that are being expanded
	// The parts that may still be read for the type at hand, and the definitions that may each have as many again.
	budget: { left: number; choices: number };
};

type Path = { segments: string[]; args: Node | null };

const UNKNOWN: Ty = { k: "unknown" };
const UNIT: Ty = { k: "std", name: "tuple", args: [] };
const MAX_ALIASES = 16;

// The largest type in the source of 870 crates has 65 parts.
const MAX_PARTS = 256;
const MOST_CHOICES = 64;

/** The type of what has more parts than any real type. */
const TOO_LARGE: Ty = { k: "unknown" };

export const isTooLarge = (t: Ty): boolean => t === TOO_LARGE;

/** What a written type leaves to rustc to infer: `_`, or a type argument that is not there. */
export const HOLE: Ty = { k: "unknown" };

/** How many parts `types` have together. The count stops where it is above `MAX_PARTS`. */
function partsIn(types: readonly Ty[]): number {
	let count = 0;
	const add = (t: Ty): boolean => {
		count++;
		if (t.k === "bound")
			count += t.traits.length + t.outside.length + (t.parts ?? 0);
		else if (t.k === "unknown") count += (t.parts ?? 1) - 1;
		if (count > MAX_PARTS) return false;
		if (t.k === "ref" || t.k === "maybeRef") return add(t.to);
		return t.k === "bound" || t.k === "unknown" || t.args.every(add);
	};
	types.every(add);
	return count;
}

/**
 * `t` unless it has too many parts. A line can make a type of twice the size of the one before out of parts that both
 * halves share, and what reads or prints such a type does not see that they are shared. So each type that outlives the
 * expression it is made for goes through here.
 */
export const limited = (t: Ty): Ty =>
	partsIn([t]) > MAX_PARTS ? TOO_LARGE : t;

function holdsTooLarge(t: Ty): boolean {
	switch (t.k) {
		case "ref":
		case "maybeRef":
			return holdsTooLarge(t.to);
		case "repo":
		case "std":
		case "outside":
			return t.args.some(holdsTooLarge);
		default:
			return isTooLarge(t);
	}
}

/** A type of which nothing is known but that it is made `of` these, and how many parts it has. */
function unknownWith(parts: number, of: readonly Ty[]): Ty {
	if (parts > MAX_PARTS || of.some(holdsTooLarge)) return TOO_LARGE;
	return parts > 1 ? { k: "unknown", parts } : UNKNOWN;
}

/** What is left of a type that is not known, when these are its parts. */
export const unknownOf = (parts: readonly Ty[]): Ty =>
	unknownWith(1 + partsIn(parts), parts);

/** What is left of a type that is one of these, and it is not known which. */
const unknownOneOf = (types: readonly Ty[]): Ty =>
	unknownWith(Math.max(...types.map((t) => partsIn([t]))), types);

/** Std traits with `Sized` as a supertrait. */
const BRINGS_SIZED = words(
	"Sized Clone Copy Default From Into TryFrom TryInto FromStr FromIterator Sum Product",
);
const CONST_ARGUMENTS = words(
	"block integer_literal negative_literal boolean_literal char_literal string_literal",
);

const textOf = (context: Context, node: Node): string =>
	context.graph.files
		.get(context.scope.file)!
		.source.slice(node.startIndex, node.endIndex)
		.replace(/^r#/u, "");

/** The segments of a path, with the generic arguments of the last one. */
function pathOf(context: Context, node: Node): Path | null {
	switch (node.type) {
		case "generic_type":
		case "generic_type_with_turbofish": {
			const type = node.childForFieldName("type");
			const path = type && pathOf(context, type);
			return path && !path.args
				? {
						segments: path.segments,
						args: node.childForFieldName("type_arguments"),
					}
				: null;
		}
		case "type_identifier":
		case "identifier":
		case "primitive_type":
		case "self":
		case "super":
		case "crate":
			return { segments: [textOf(context, node)], args: null };
		case "scoped_type_identifier":
		case "scoped_identifier": {
			const head = node.childForFieldName("path");
			const name = node.childForFieldName("name");
			if (!name) return null;
			const before = head
				? pathOf(context, head)
				: { segments: [""], args: null };
			// `Foo<T>::Bar` and `<T as Tr>::Bar` name an associated type.
			return before && !before.args
				? {
						segments: [...before.segments, textOf(context, name)],
						args: null,
					}
				: null;
		}
		default:
			return null;
	}
}

/** The name that a `use` line may give to a type. `use std::str;` brings the module, which is no type. */
const typeNameOf = (use: UseDecl): string | undefined =>
	use.glob ||
	(use.path.length === 2 && STD_CRATES.has(use.path[0]) && !use.alias)
		? undefined
		: (use.alias ?? use.path.at(-1));

const typeNames = new WeakMap<FileDecls, Set<string>>();

/** The names of the types that the modules of a file declare or import, behind the path of the module. */
function typeNamesIn(file: FileDecls): Set<string> {
	let names = typeNames.get(file);
	if (!names) {
		names = new Set();
		for (const { kind, symbol } of file.decls)
			if (["struct", "enum", "interface", "type"].includes(kind))
				names.add(symbol.qualifiedName);
		for (const use of file.uses) {
			const name = typeNameOf(use);
			if (name) names.add([...use.modPath, name].join("."));
		}
		typeNames.set(file, names);
	}
	return names;
}

function declaresType(context: Context, name: string): boolean {
	const { file, modPath, locals } = context.scope;
	return (
		typeNamesIn(context.graph.files.get(file)!).has(
			[...modPath, name].join("."),
		) ||
		locals.some(({ uses }) => uses.some(({ use }) => typeNameOf(use) === name))
	);
}

/** The path of a trait, resolved; null when it starts with a name that module paths cannot answer for. */
function resolve(context: Context, node: Node, segments: string[]) {
	const { graph, scope, generics } = context;
	const [head] = segments;
	const isParameter =
		generics.get(head) && parameterAt(graph, scope, node, head).present;
	if (head === "Self" || isParameter) return null;
	return resolvePath(graph, scope, segments, "type");
}

const isAssociated = (decl: Decl): boolean =>
	decl.node.parent?.type === "declaration_list" &&
	["impl_item", "trait_item"].includes(decl.node.parent.parent?.type ?? "");

function argumentsOf(context: Context, args: Node | null): Ty[] {
	return childrenOf(args)
		.filter((child) => !["lifetime", "type_binding"].includes(child.type))
		.map((child) =>
			CONST_ARGUMENTS.has(child.type) ? UNKNOWN : read(context, child),
		);
}

/** The types that are written in a path, or in the arguments of a bound. */
function typesIn(context: Context, node: Node | null): Ty[] {
	return childrenOf(node).flatMap((child) => {
		if (child.type === "type_arguments")
			return [...argumentsOf(context, child), ...bindingsIn(context, child)];
		return ["bracketed_type", "qualified_type"].includes(node!.type) &&
			child.type !== "qualified_type"
			? [read(context, child)]
			: typesIn(context, child);
	});
}

/** The types in the bindings of `args`, such as `u8` in `Item = u8`. */
const bindingsIn = (context: Context, args: Node | null): Ty[] =>
	childrenOf(args).flatMap((child) => {
		const type =
			child.type === "type_binding" && child.childForFieldName("type");
		return type ? [read(context, type)] : [];
	});

/** The context for what is written where `decl` is. */
const contextOf = (context: Context, decl: Decl, generics: Names): Context => ({
	graph: context.graph,
	scope: scopeAt(decl),
	self: UNKNOWN,
	generics,
	aliases: new Set([...context.aliases, decl]),
	budget: context.budget,
});

/** One type for each type or const parameter of `decl`: the one written, else the default, else what rustc infers. */
function parametersOf(
	context: Context,
	decl: Decl,
	written: Ty[],
	inferred: boolean,
): { args: Ty[]; generics: Map<string, Ty> } {
	const generics = new Map<string, Ty>();
	const args: Ty[] = [];
	const names: string[] = [];
	const inside = contextOf(context, decl, generics);
	const parameters = genericsIn(
		decl.node.childForFieldName("type_parameters"),
		context.graph.files.get(decl.file)!.source,
	);
	const ranges = rangesOf(parameters);
	context.budget.left -= parameters.length;
	if (context.budget.left < 0) return { args, generics };
	parameters.forEach(({ node }, i) => {
		const name = node.childForFieldName("name");
		const fallback = node.childForFieldName("default_type");
		const [first, last] = ranges[i];
		const unwritten = (): Ty => {
			if (!fallback || inferred) return HOLE;
			return context.aliases.has(decl) ? UNKNOWN : read(inside, fallback);
		};
		// The one that it has where all in front of it are there. Those may be fewer, and then it has one before that.
		const own = written[last] ?? unwritten();
		const options = [...written.slice(first, last), own];
		const text = name ? textOf(inside, name) : "";
		// Of several parameters of one name `cfg` leaves one, and which is not known.
		const before = generics.get(text);
		if (before) {
			options.push(before);
			args[names.lastIndexOf(text)] = unknownOneOf([before]);
		}
		const isOpen = options.length > 1;
		// Among all arguments each written one counts once.
		args.push(isOpen ? unknownOneOf([own]) : own);
		names.push(text);
		if (text) generics.set(text, isOpen ? unknownOneOf(options) : own);
	});
	return { args, generics };
}

function fromDecl(
	context: Context,
	decl: Decl,
	written: Ty[],
	inferred: boolean,
): Ty {
	if (isAssociated(decl)) return unknownOf(written);
	if (decl.kind === "struct" || decl.kind === "enum") {
		return {
			k: "repo",
			decl,
			args: parametersOf(context, decl, written, inferred).args,
		};
	}
	const body = decl.kind === "type" && decl.node.childForFieldName("type");
	if (!body || context.aliases.has(decl) || context.aliases.size >= MAX_ALIASES)
		return unknownOf(written);
	const { generics } = parametersOf(context, decl, written, inferred);
	return read(contextOf(context, decl, generics), body);
}

/** Whether every crate of the file locks the package to versions that the one read stands for. */
export function dependencyFits(
	context: Pick<Context, "graph" | "scope">,
	crate: string,
	version: string,
): boolean {
	const { graph, scope } = context;
	const modules = modulesAt(graph, scope.file, scope.modPath);
	return modules.length > 0 && modules.every((m) => locksTo(m, crate, version));
}

function fromOutside(
	context: Context,
	path: readonly string[],
	args: () => Ty[],
): Ty {
	const [crate, ...rest] = path;
	const std = (name: string, list: Ty[] = []): Ty => ({
		k: "std",
		name,
		args: list,
	});
	if (path.length === 1 && PRIMITIVES.has(crate)) return std(crate);
	if (!STD_CRATES.has(crate)) {
		const name = path.join("::");
		const alias = DEP_ALIASES.get(name);
		return alias && dependencyFits(context, crate, alias.version)
			? aliased(alias.type, args())
			: { k: "outside", name, args: args() };
	}
	const inside = rest.join("::");
	if (rest.length === 2 && rest[0] === "primitive" && PRIMITIVES.has(rest[1]))
		return std(rest[1]);
	if (inside === "io::Result")
		return std("Result", [args()[0] ?? UNKNOWN, UNKNOWN]);
	if (inside === "fmt::Result") return std("Result", [UNIT, UNKNOWN]);
	const known = STD_TYPES.get(inside);
	const list = args();
	if (!known) return unknownOf(list);
	while (list.length < known.arity) list.push(HOLE);
	return std(known.name, list);
}

/** `inExpression`: rustc infers the type arguments of such a path when it writes none; elsewhere the defaults hold. */
function named(context: Context, node: Node, inExpression = false): Ty {
	const path = pathOf(context, node);
	if (!path) return unknownOf(typesIn(context, node));
	const { segments, args } = path;
	const [head] = segments;
	const alone = segments.length === 1 && !args;
	if (head === "_") return HOLE;
	if (head === "Self")
		return alone
			? context.self
			: unknownOf([context.self, ...argumentsOf(context, args)]);
	const generic = context.generics.get(head);
	if (!generic) return namedInModule(context, path, inExpression);
	const { graph, scope } = context;
	const { present, absent } = parameterAt(graph, scope, node, head);
	const types: Ty[] = [];
	if (present && alone) types.push(generic);
	else if (present) {
		const given = argumentsOf(context, args);
		// Any part of an alias of a body may be the argument that is given for its parameter.
		const largest = Math.max(1, ...given.map((t) => partsIn([t])));
		types.push(
			unknownWith(1 + partsIn([generic]) * largest, [generic, ...given]),
		);
	}
	if (absent)
		types.push(
			namedInModule({ ...context, scope: absent }, path, inExpression),
		);
	return types.reduce(common);
}

/** `named` for a path whose first name is no generic parameter. */
function namedInModule(
	context: Context,
	path: Path,
	inExpression: boolean,
): Ty {
	const { segments, args } = path;
	const [head] = segments;
	const alone = segments.length === 1 && !args;
	const unread = (): Ty => unknownOf(argumentsOf(context, args));
	const { graph, scope } = context;
	const found = resolvePath(graph, scope, segments, "type");
	if (found.kind === "body") return unread();
	// A primitive's name stays the primitive beside a module of that name, such as after `use std::str;`, and where
	// only an item macro or a glob could bring another type.
	if (
		alone &&
		PRIMITIVES.has(head) &&
		found.kind !== "decls" &&
		!declaresType(context, head)
	)
		return { k: "std", name: head, args: [] };
	if (found.kind === "outside")
		return fromOutside(context, found.path, () => argumentsOf(context, args));
	if (found.kind !== "decls") return unread();
	const written = argumentsOf(context, args);
	const inferred = inExpression && written.length === 0;
	const typeBy = (decl: Decl): Ty => fromDecl(context, decl, written, inferred);
	if (found.decls.length === 1) return typeBy(found.decls[0]);
	const { budget } = context;
	budget.choices -= found.decls.length;
	if (budget.choices < 0 || !excludeEachOther(context, found.decls))
		return unknownOf([...written, ...found.decls.map(typeBy)]);
	const { left } = budget;
	let least = left;
	const types = found.decls.map((decl) => {
		budget.left = left;
		const type = typeBy(decl);
		least = Math.min(least, budget.left);
		return type;
	});
	budget.left = least;
	return unknownOneOf(types);
}

/** Whether no crate has more than one of `decls`. */
function excludeEachOther({ graph }: Context, decls: readonly Decl[]): boolean {
	const conditions = decls.map(({ node, file }) =>
		conditionsOf(node, graph.files.get(file)!.source),
	);
	return conditions.every((own, i) =>
		conditions
			.slice(i + 1)
			.every((other) => coversAll([[opposite(own)]], other)),
	);
}

/** Whether a repo trait has `Sized` among its supertraits, also as `where Self: Sized`. */
function traitBringsSized(
	context: Context,
	trait: Decl,
	seen = new Set<Decl>(),
): boolean {
	if (seen.has(trait)) return false;
	seen.add(trait);
	const inside = contextOf(context, trait, new Map());
	const onSelf = childrenOf(trait.node)
		.filter((child) => child.type === "where_clause")
		.flatMap(childrenOf)
		.filter((predicate) => {
			const left = subjectOf(predicate);
			return left && textOf(inside, left) === "Self";
		});
	const bounds = [trait.node, ...onSelf].flatMap((node) =>
		childrenOf(node.childForFieldName("bounds")),
	);
	return bounds.some((bound) => {
		const path = pathOf(inside, bound);
		const found = path && resolve(inside, bound, path.segments);
		if (found?.kind === "outside") return isStdSized(found.path);
		return (
			found?.kind === "decls" &&
			found.decls.some((d) => traitBringsSized(inside, d, seen))
		);
	});
}

const isStdSized = (path: readonly string[]): boolean =>
	STD_CRATES.has(path[0]) && BRINGS_SIZED.has(path.at(-1)!);

function derefTarget(
	context: Context,
	path: readonly string[],
	args: Node | null,
): Ty | null {
	if (
		!STD_CRATES.has(path[0]) ||
		path[1] !== "ops" ||
		!["Deref", "DerefMut"].includes(path.at(-1)!)
	)
		return null;
	for (const binding of childrenOf(args)) {
		if (binding.type !== "type_binding") continue;
		const name = binding.childForFieldName("name");
		const type = binding.childForFieldName("type");
		if (name && type && textOf(context, name) === "Target")
			return read(context, type);
	}
	return null;
}

function bounded(context: Context, bounds: Node[], dyn: boolean): Ty {
	const traits: Decl[] = [];
	const outside: (readonly string[])[] = [];
	let target: Ty | null = null;
	let relaxed = false;
	let lossy = false;
	let isKnown = true; // a bound that is not known may have any method
	const parts: Ty[] = []; // what the bounds are given, which is not kept but counts
	const queue = [...bounds];
	// Wrappers are replaced by what they hold while the queue is read, in source order.
	for (const [i, bound] of queue.entries()) {
		if (--context.budget.left < 0) return TOO_LARGE;
		switch (bound.type) {
			case "lifetime":
			case "use_bounds":
			case "line_comment":
			case "block_comment":
				continue;
			case "removed_trait_bound":
				relaxed = true;
				continue;
			case "bounded_type":
				queue.splice(i + 1, 0, ...boundsIn(bound));
				continue;
			case "dynamic_type":
			case "abstract_type":
			case "higher_ranked_trait_bound":
			case "function_type": {
				const inner =
					bound.childForFieldName("trait") ?? bound.childForFieldName("type");
				isKnown &&= inner !== null;
				if (bound.type === "function_type") {
					lossy = true;
					parts.push(...signatureOf(context, bound).parts);
				}
				if (inner) queue.splice(i + 1, 0, inner);
				continue;
			}
		}
		const path = pathOf(context, bound);
		const found = path && resolve(context, bound, path.segments);
		const args = childrenOf(path?.args ?? null);
		if (args.some((a) => a.type !== "lifetime")) {
			lossy = true;
			parts.push(...argumentsOf(context, path!.args));
			parts.push(...bindingsIn(context, path!.args));
		}
		if (!path) parts.push(read(context, bound));
		if (found?.kind === "outside") {
			outside.push(found.path);
			target ??= derefTarget(context, found.path, path!.args);
		} else if (
			found?.kind === "decls" &&
			found.decls.length === 1 &&
			found.decls[0].kind === "interface"
		) {
			traits.push(found.decls[0]);
		} else {
			isKnown = false;
		}
	}
	const unread = unknownOf(parts);
	if (!isKnown || isTooLarge(unread)) return unread;
	const sized =
		!dyn &&
		(!relaxed ||
			outside.some(isStdSized) ||
			traits.some((trait) => traitBringsSized(context, trait)));
	const type: Ty = { k: "bound", traits, outside, dyn, sized, target };
	return lossy ? { ...type, lossy, parts: partsIn(parts) } : type;
}

/** Whether a node stands in what a function gives back. */
function isReturned(node: Node): boolean {
	for (let child = node; child.parent; child = child.parent) {
		const { type } = child.parent;
		if (type === "function_item" || type === "function_signature_item")
			return child.parent.childForFieldName("return_type")?.id === child.id;
	}
	return false;
}

function implTrait(context: Context, node: Node): Ty {
	const type = bounded(context, [node], false);
	if (type.k !== "bound") return type;
	return isReturned(node)
		? { ...type, opaque: true }
		: { ...type, place: node.startIndex };
}

/** What a function takes, and behind that what it gives. `gated`: a `cfg` may leave out one of the parameters. */
function signatureOf(
	context: Context,
	node: Node,
): { parts: Ty[]; gated: boolean } {
	const parameters = entriesOf(
		node.childForFieldName("parameters"),
		context.graph.files.get(context.scope.file)!.source,
	);
	const result = node.childForFieldName("return_type");
	const parts = parameters.map(({ node: p }) =>
		read(
			context,
			p.type === "parameter" ? (p.childForFieldName("type") ?? p) : p,
		),
	);
	parts.push(result ? read(context, result) : UNIT);
	return { parts, gated: parameters.some((p) => p.gated) };
}

function read(context: Context, node: Node): Ty {
	if (--context.budget.left < 0) return TOO_LARGE;
	const field = (name: string): Ty => {
		const child = node.childForFieldName(name);
		return child ? read(context, child) : UNKNOWN;
	};
	const std = (name: string, args: Ty[]): Ty => ({ k: "std", name, args });
	switch (node.type) {
		case "type_identifier":
		case "primitive_type":
		case "scoped_type_identifier":
		case "generic_type":
		case "generic_type_with_turbofish":
			return named(context, node);
		case "reference_type":
			return {
				k: "ref",
				mut: childrenOf(node).some((c) => c.type === "mutable_specifier"),
				to: field("type"),
			};
		case "pointer_type":
			return std("pointer", [field("type")]);
		case "array_type":
			return std(node.childForFieldName("length") ? "array" : "slice", [
				field("element"),
			]);
		case "unit_type":
			return UNIT;
		case "tuple_type": {
			const items = childrenOf(node);
			// Without a comma the parentheses only group.
			return items.length === 1 && !node.children.some((c) => c?.type === ",")
				? read(context, items[0])
				: std(
						"tuple",
						items.map((item) => read(context, item)),
					);
		}
		case "function_type": {
			const { parts, gated } = signatureOf(context, node);
			// `unsafe fn` and `extern fn` are other types with the same parameters.
			const isOther =
				node.childForFieldName("trait") !== null ||
				childrenOf(node).some((c) => c.type === "function_modifiers");
			return isOther || gated ? unknownOf(parts) : std("fn", parts);
		}
		case "dynamic_type":
			return bounded(context, [node], true);
		case "abstract_type":
			return implTrait(context, node);
		case "bounded_type": {
			let first: Node | undefined = node;
			while (first?.type === "bounded_type") first = childrenOf(first)[0];
			if (first?.type === "dynamic_type" || dynBefore(node))
				return bounded(context, [node], true);
			return first?.type === "abstract_type"
				? implTrait(context, node)
				: unknownOf(childrenOf(node).map((child) => read(context, child)));
		}
		default: {
			// What a macro is given has a separator or a bracket for each part of a type.
			const parts = Math.trunc(node.descendantCount / 2);
			context.budget.left -= parts;
			return unknownWith(parts, []);
		}
	}
}

const contextAt = (
	scope: Scope,
	self: Ty,
	generics: Names,
	graph: ModuleGraph,
): Context => ({
	scope,
	self,
	generics,
	graph,
	aliases: new Set(),
	budget: { left: MAX_PARTS, choices: MOST_CHOICES },
});

/** The type that `make` reads with `context`, unless it or the way to it is too large. */
function within(context: Context, make: () => Ty): Ty {
	const type = limited(make());
	return context.budget.left < 0 ? TOO_LARGE : type;
}

/** Whether `Self` in a repo trait is sized. */
export function bringsSized(trait: Decl, graph: ModuleGraph): boolean {
	const context = contextAt(scopeAt(trait), UNKNOWN, new Map(), graph);
	return traitBringsSized(context, trait);
}

/** The type that `node` writes. `generics`: what each generic parameter around it stands for. */
export function typeOf(
	node: Node | null,
	scope: Scope,
	self: Ty,
	generics: Names,
	graph: ModuleGraph,
): Ty {
	const context = contextAt(scope, self, generics, graph);
	return node ? within(context, () => read(context, node)) : UNKNOWN;
}

/** The type that a path in an expression or a pattern names, such as the `Store` of `Store::open`. */
export function namedType(
	node: Node,
	scope: Scope,
	self: Ty,
	generics: Names,
	graph: ModuleGraph,
): Ty {
	const context = contextAt(scope, self, generics, graph);
	return within(context, () => named(context, node, true));
}

/** The type of a generic parameter from its bounds, or of `dyn` and `impl` with these bounds. */
export function boundOf(
	bounds: Node[],
	dyn: boolean,
	scope: Scope,
	self: Ty,
	generics: Names,
	graph: ModuleGraph,
): Ty {
	const context = contextAt(scope, self, generics, graph);
	return within(context, () => bounded(context, bounds, dyn));
}

/** All that is known of a type, as text. `sized`: with how many parts it has that are not kept. */
export function tyKey(t: Ty, sized = false): string {
	const keyOf = (part: Ty): string => tyKey(part, sized);
	switch (t.k) {
		case "repo":
			return `${t.decl.key}<${t.args.map(keyOf)}>`;
		case "std":
			return `${t.name}<${t.args.map(keyOf)}>`;
		case "ref":
			return `&${t.mut ? "mut " : ""}${keyOf(t.to)}`;
		case "maybeRef":
			return `~${keyOf(t.to)}`;
		case "outside":
			return `::${t.name}<${t.args.map(keyOf)}>`;
		case "bound": {
			const marks = [t.dyn, t.sized, t.generic, t.place, t.opaque, t.lossy];
			if (sized) marks.push(t.parts);
			return `dyn[${t.traits.map((d) => d.key)}][${t.outside.map((p) => p.join("::"))}]${marks.join()}${t.target ? keyOf(t.target) : ""}`;
		}
		case "unknown":
			return isTooLarge(t) ? "??" : `?${(sized && t.parts) || ""}`;
	}
}

export const peel = (t: Ty): Ty =>
	t.k === "ref" || t.k === "maybeRef" ? peel(t.to) : t;

/** What is certain of a type that is either `a` or `b`: the parts in which they differ are not known. */
export function common(a: Ty, b: Ty): Ty {
	if (a === b) return a;
	const args = (one: Ty[], other: Ty[]) =>
		one.map((arg, i) => common(arg, other[i]));
	if (a.k === "ref" && b.k === "ref" && a.mut === b.mut)
		return { ...a, to: common(a.to, b.to) };
	const pointers = ["ref", "maybeRef"];
	if (pointers.includes(a.k) || pointers.includes(b.k))
		return behind(common(peel(a), peel(b)));
	if (a.k === "bound" && b.k === "bound" && tyKey(a) === tyKey(b))
		return (a.parts ?? 0) < (b.parts ?? 0) ? b : a;
	if (a.k === "repo" && b.k === "repo" && a.decl === b.decl)
		return { ...a, args: args(a.args, b.args) };
	if (
		((a.k === "std" && b.k === "std") ||
			(a.k === "outside" && b.k === "outside")) &&
		a.name === b.name &&
		a.args.length === b.args.length
	)
		return { ...a, args: args(a.args, b.args) };
	return unknownOneOf([a, b]);
}
