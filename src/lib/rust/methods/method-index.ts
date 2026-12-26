import type { Node } from "web-tree-sitter";
import { blocksAround } from "../blocks.js";
import type { Ways } from "../cfg.js";
import { waysOf } from "../conditions.js";
import {
	attributesNamed,
	type Decl,
	type FileDecls,
	type ImplDecl,
} from "../declarations.js";
import { parameterAt } from "../gated-parameters.js";
import {
	boundsOf,
	entriesOf,
	genericsIn,
	isReceiver,
	subjectOf,
} from "../lists.js";
import { addTo, memberKey, scopeAt, segmentsIn } from "../module-graph.js";
import { bothOf, implTypes } from "../module-lookup.js";
import type { ModuleGraph, Scope } from "../modules.js";
import { nameIn, nodesOf } from "../nodes.js";
import { STD_CRATES } from "../prelude.js";
import { STD_TRAITS } from "../std-names.js";
import { words } from "../std-table.js";
import { common, type SelfForm, type Ty, typeOf } from "../types.js";
import {
	type Aliases,
	aliasesOf,
	importedAs,
	namesAlias,
	namesFor,
} from "./aliases.js";
import {
	type BoundRef,
	lastName,
	type Meaning,
	namesakesInStd,
	readBounds,
	type TraitRef,
	traitsAt,
} from "./trait-refs.js";

/**
 * How `self` is written, such as "Self", "&Self" or "Rc<Self>"; "other" for what cannot be told, and null for an
 * associated function.
 */
export type Form = string | null;

export const SELF_SHAPES: Record<SelfForm, string> = {
	value: "Self",
	ref: "&Self",
	mut: "&mut Self",
	other: "other",
};

export type Method = {
	decl: Decl;
	form: Form;
	ways: Ways; // it is there where one of these holds
};

export type Param = { bounds: BoundRef[]; sized: boolean };

/** `where` on anything but a plain parameter of the `impl`. */
export type Predicate = { subject: Ty; bounds: BoundRef[] };

/** What the two kinds of `impl` say about the types that they cover. */
export type ImplHeader = {
	target: Ty;
	params: ReadonlyMap<string, Param>;
	predicates: readonly Predicate[];
	fixed: boolean; // it writes what `Ty` does not keep, such as an array length
	words: ReadonlySet<string> | null; // the names that a target which is not known may be of; null when it may be any type
	generic: boolean; // whatever the target stands for has type arguments
	ways: Ways; // it is there where one of these holds
};

export type InherentImpl = ImplHeader & { methods: Map<string, Method[]> };

export type TraitImpl = ImplHeader & {
	item: ImplDecl;
	scope: Scope; // of its header
	trait: TraitRef;
	plain: boolean; // its trait has no arguments, so two such impls of one trait cannot cover one type
	written: Map<string, Method[]>;
	writtenWays: Ways; // those of the item itself; `ways` also says where its path names the trait
	derefTarget: Ty | null; // `type Target`, of a `Deref`
};

export type TraitInfo = {
	decls: Decl[]; // the variants that `cfg` picks between
	methods: Map<string, Method[]>;
	defaults: Set<string>; // the methods that have a body
	supers: BoundRef[];
	anyMethod: boolean; // a macro among its items may add any method
};

/** An `impl` in a body, or for a type that cannot be told, such as one that a macro writes. */
export type LooseImpl = Pick<ImplHeader, "target" | "words"> & {
	traits: ReadonlySet<string>; // the last names that its trait may have; none for an inherent one
	of: TraitRef | null; // its trait, unless that has arguments: then there may be others for the same type
	methods: Set<string>;
};

export type Derive = {
	name: string;
	ways: Ways; // it is there where one of these holds
	generic: boolean;
};

/** The impls of one trait, also by what their target is. */
export type ImplsOfTrait = {
	all: TraitImpl[];
	byTarget: Map<string, TraitImpl[]>;
};

export type WrittenImpl = Pick<TraitImpl, "trait" | "target" | "written">;

/**
 * What the impls of traits write: those of `traitImpls`, and those for a type that a macro writes, which only `loose`
 * has for a receiver. For what any `impl` of a trait may do, whatever its type.
 */
export type WrittenImpls = {
	all: WrittenImpl[];
	byTrait: Map<string, WrittenImpl[]>; // by the id of the trait
};

export type MethodIndex = {
	graph: ModuleGraph;
	inherent: Map<string, InherentImpl[]>; // by the key of the type and the name of a method
	dynInherent: Map<string, InherentImpl[]>; // `impl dyn Port`, by the id of the trait
	traitImpls: ImplsOfTrait & { byTrait: Map<string, ImplsOfTrait> };
	written: WrittenImpls;
	traits: Map<string, TraitInfo>; // by the key of the trait
	named: Map<string, Map<string, TraitRef>>; // the traits that may have a method, by its name and their id
	loose: Map<string, LooseImpl[]>; // by the name of a method
	looseTraits: Map<string, LooseImpl[]>; // by the last name of the trait
	derives: Map<string, Derive[]>; // by the key of the type
	unnamed: ImplsOfTrait; // those whose trait did not resolve
	methodNames: Set<string>;
	aliases: Aliases;
	cache: Map<string, unknown>; // answers that the lookup keeps
};

/** What `inherent` keeps the impls of a type that write a method under. */
export const inherentKey = (type: Decl, method: string): string =>
	`${type.key}\0${method}`;

export const UNKNOWN: Ty = { k: "unknown" };

export const PARAMETER = "$";

/** Stands for a generic parameter of an `impl` in its target. */
export const parameterType = (name: string): Ty => ({
	k: "std",
	name: `${PARAMETER}${name}`,
	args: [],
});

export const isParameter = (
	t: Ty,
): t is Ty & { k: "std"; name: `$${string}` } =>
	t.k === "std" && t.name.startsWith(PARAMETER);

export const OUTSIDE = "outside";

/** What the targets of impls and the types that they may cover are sorted by; null for what any of them may be. */
export function targetKey(t: Ty): string | null {
	switch (t.k) {
		case "repo":
			return `r:${t.decl.key}`;
		case "std":
			return isParameter(t) ? null : `s:${t.name}`;
		case "ref":
			return "&";
		case "bound":
			return "dyn";
		case "outside":
			return OUTSIDE;
		default:
			return null;
	}
}

const DERIVABLE = words(
	"Clone Copy Debug Default PartialEq Eq PartialOrd Ord Hash",
);

const textIn = (source: string, node: Node): string =>
	source.slice(node.startIndex, node.endIndex);

export function selfShape(written: string): string {
	const shape = written
		.replace(/'\w+/gu, "")
		.replace(/\s+/gu, " ")
		.replace(/(\w+\s?::\s?)+/gu, "")
		.replace(/ ?([<>&,]) ?/gu, "$1")
		.replace(/&mut /gu, "&mut ")
		.trim();
	const clean = shape.replace(/&mut(?=\S)/gu, "&mut ");
	return /\bSelf\b/u.test(clean) ? clean : "other";
}

export function selfForm(node: Node, source: string): Form {
	const [first] = entriesOf(node.childForFieldName("parameters"), source);
	if (!first || !isReceiver(first.node)) return null;
	const type = first.node.childForFieldName("type");
	if (type) return selfShape(textIn(source, type));
	const written = textIn(source, first.node);
	if (!written.startsWith("&")) return "Self";
	return /\bmut\b/u.test(written) ? "&mut Self" : "&Self";
}

export const parameterNames = (
	file: FileDecls,
	generics: Node | null,
): string[] =>
	genericsIn(generics, file.source).map(({ node }) => {
		const name = node.childForFieldName("name");
		return name ? nameIn(file.source, name) : "";
	});

const writesArguments = (node: Node): boolean =>
	node.descendantsOfType("function_type").length > 0 ||
	node
		.descendantsOfType("type_arguments")
		.some((list) => list?.namedChildren.some((c) => c?.type !== "lifetime"));

/** Whether there is more to the type than `Ty` says. */
const losesDetail = (t: Ty): boolean =>
	t.k === "ref"
		? losesDetail(t.to)
		: t.k === "bound"
			? t.dyn
			: (t.k === "std" || t.k === "repo") &&
				((t.k === "std" && (t.name === "array" || t.name === "pointer")) ||
					t.args.some(losesDetail));

const implScope = (
	{ file }: FileDecls,
	{ modPath, type }: ImplDecl,
): Scope => ({
	file,
	modPath,
	locals: [],
	at: type.startIndex,
});

function targetOf(
	graph: ModuleGraph,
	scope: Scope,
	type: Node,
	read: (node: Node) => Ty,
	aliases: Aliases,
): Ty {
	const target = read(type);
	const path =
		target.k === "unknown" ? importedAs(graph, scope, type, aliases) : null;
	if (!path || STD_CRATES.has(path[0])) return target;
	const args = type.childForFieldName("type_arguments")?.namedChildren ?? [];
	return {
		k: "outside",
		name: path.join("::"),
		args: args.flatMap((arg) =>
			!arg || arg.type === "lifetime" || arg.type.includes("comment")
				? []
				: read(arg),
		),
	};
}

/**
 * Whether two or more type parameters stand nowhere but in the target and before their own bounds. rustc then wants all of
 * them in the type that the target stands for. A single one could be that type itself, as in `type Id<T> = T`.
 */
function holdsParameters(
	owner: Node,
	target: Node,
	names: readonly string[],
	source: string,
): boolean {
	if (names.length < 2) return false;
	const body = owner.childForFieldName("body");
	const around = `${source.slice(owner.startIndex, target.startIndex)} ${source.slice(target.endIndex, body?.startIndex ?? owner.endIndex)}`;
	const subjects = owner.namedChildren
		.filter((c) => c?.type === "where_clause")
		.flatMap((clause) => entriesOf(clause, source))
		.flatMap(({ node }) => subjectOf(node) ?? [])
		.map((node) => nameIn(source, node));
	const uses = around.match(/[\p{L}\p{N}_]+/gu) ?? [];
	const count = (all: readonly string[], name: string): number =>
		all.filter((one) => one === name).length;
	const alone = names.filter(
		(name) => count(uses, name) === count([...names, ...subjects], name),
	);
	return new Set(alone).size > 1;
}

// Far more than real code has. Past them both meanings of a name count in one header.
const MOST_HEADERS = 16;

/**
 * The scope of the header of an `impl`, once for the builds in which each of its parameters is there. Without one that a
 * `cfg` leaves out, the header may name a type of the module in its place, so it is another one.
 */
function headerScopes(
	graph: ModuleGraph,
	file: FileDecls,
	impl: ImplDecl,
): Scope[] {
	let scopes = [implScope(file, impl)];
	for (const name of new Set(parameterNames(file, impl.generics))) {
		if (scopes.length > MOST_HEADERS) break;
		scopes = scopes.flatMap((scope) => {
			const builds = parameterAt(graph, scope, impl.type, name);
			return [builds.present, builds.absent].filter((s) => s !== null);
		});
	}
	return scopes;
}

/** What the header of an `impl` says about the types that it covers. */
function headerOf(
	graph: ModuleGraph,
	file: FileDecls,
	impl: ImplDecl,
	scope: Scope,
	aliases: Aliases,
): ImplHeader {
	const owner = impl.type.parent!;
	const names = parameterNames(file, impl.generics).filter(
		(name) => parameterAt(graph, scope, impl.type, name).present,
	);
	const generics = new Map(names.map((n) => [n, parameterType(n)]));
	const read = (node: Node) => typeOf(node, scope, UNKNOWN, generics, graph);
	const target = targetOf(graph, scope, impl.type, read, aliases);
	const params = new Map<string, Param>();
	for (const name of names) {
		const found = readBounds(graph, scope, boundsOf(owner, name, file.source));
		params.set(name, { bounds: found.bounds, sized: !found.relaxed });
	}
	const predicates = owner.namedChildren
		.filter((c) => c?.type === "where_clause")
		.flatMap((clause) => entriesOf(clause, file.source))
		.flatMap(({ node }) => {
			const left = node.childForFieldName("left");
			const subject = subjectOf(node);
			if (!left || !subject || names.includes(nameIn(file.source, subject)))
				return [];
			const bounds = entriesOf(node.childForFieldName("bounds"), file.source);
			return [
				{
					subject: read(left),
					bounds: readBounds(
						graph,
						scope,
						bounds.map((b) => b.node),
					).bounds,
				},
			];
		});
	const isFixed = (node: Node): boolean => {
		const length =
			node.type === "array_type" && node.childForFieldName("length");
		return (
			(length !== null &&
				length !== false &&
				!names.includes(nameIn(file.source, length))) ||
			node.type === "pointer_type" ||
			// In `dyn A + B` the node of the `dyn` holds the first bound alone.
			((node.type === "dynamic_type" || node.type === "bounded_type") &&
				writesArguments(node)) ||
			node.namedChildren.some((c) => c !== null && isFixed(c))
		);
	};
	const isAliased = namesAlias(impl.type, file.source, aliases);
	return {
		target,
		params,
		predicates,
		// An alias may hide any of these.
		fixed: isFixed(impl.type) || (isAliased && losesDetail(target)),
		words: namesFor(graph, scope, impl.type, names, aliases),
		generic: holdsParameters(owner, impl.type, names, file.source),
		ways: waysOf(graph, file, impl.modPath, owner, scope.under),
	};
}

/** Whether a written trait has arguments that tell its impls for one type apart, which lifetimes do not. */
const hasTraitArgs = (trait: Node): boolean =>
	trait
		.childForFieldName("type_arguments")
		?.namedChildren.some(
			(arg) => arg?.type !== "lifetime" && !arg?.type.includes("comment"),
		) ?? false;

export function listImpl(to: ImplsOfTrait, impl: TraitImpl): void {
	to.all.push(impl);
	addTo(to.byTarget, targetKey(impl.target) ?? "*", impl);
}

function addTraitImpl(index: MethodIndex, impl: TraitImpl): void {
	index.written.all.push(impl);
	addTo(index.written.byTrait, impl.trait.id, impl);
	// `addRest` lists it as one that may be for any type.
	if (impl.item.ofMacro) return;
	listImpl(index.traitImpls, impl);
	if (impl.trait.k === "unknown") listImpl(index.unnamed, impl);
	let own = index.traitImpls.byTrait.get(impl.trait.id);
	if (!own) {
		own = { all: [], byTarget: new Map() };
		index.traitImpls.byTrait.set(impl.trait.id, own);
	}
	listImpl(own, impl);
}

export function nameTrait(
	index: MethodIndex,
	name: string,
	trait: TraitRef,
): void {
	let traits = index.named.get(name);
	if (!traits) {
		traits = new Map();
		index.named.set(name, traits);
	}
	traits.set(trait.id, trait);
}

export function buildMethodIndex(
	files: ReadonlyMap<string, FileDecls>,
	graph: ModuleGraph,
): MethodIndex {
	const aliases = aliasesOf(graph);
	const index: MethodIndex = {
		graph,
		inherent: new Map(),
		dynInherent: new Map(),
		traitImpls: { all: [], byTarget: new Map(), byTrait: new Map() },
		written: { all: [], byTrait: new Map() },
		traits: new Map(),
		named: new Map(),
		loose: new Map(),
		looseTraits: new Map(),
		derives: new Map(),
		unnamed: { all: [], byTarget: new Map() },
		methodNames: new Set(),
		aliases,
		cache: new Map(),
	};
	for (const file of files.values()) addTypes(index, file);
	for (const file of files.values()) addImpls(index, file, aliases);
	for (const [name, methods] of STD_TRAITS)
		for (const method of methods.keys())
			nameTrait(index, method, {
				k: "std",
				id: `s:${name}`,
				name,
			});
	return index;
}

/** `under`: what holds besides in the builds that are looked at. */
const methodIn = (
	graph: ModuleGraph,
	file: FileDecls,
	decl: Decl,
	under?: readonly string[],
): Method => ({
	decl,
	form: selfForm(decl.node, file.source),
	ways: waysOf(graph, file, decl.modPath, decl.node, under),
});

function addImpls(index: MethodIndex, file: FileDecls, aliases: Aliases): void {
	const known = new Set<number>();
	for (const impl of file.impls) {
		if (!impl.ofMacro) known.add(impl.type.startIndex);
		else if (!impl.trait) continue;
		for (const { name } of impl.methods) index.methodNames.add(name);
		for (const scope of headerScopes(index.graph, file, impl))
			addImpl(index, file, impl, scope, aliases);
	}
	addRest(index, file, known, aliases);
}

/** Adds what an `impl` is in the builds of `scope`. */
function addImpl(
	index: MethodIndex,
	file: FileDecls,
	impl: ImplDecl,
	scope: Scope,
	aliases: Aliases,
): void {
	const { graph } = index;
	const header = headerOf(graph, file, impl, scope, aliases);
	const byName = new Map<string, Method[]>();
	for (const decl of impl.methods)
		addTo(byName, decl.name, methodIn(graph, file, decl, scope.under));
	if (!impl.trait) {
		addInherent(index, file, impl, { ...header, methods: byName });
		return;
	}
	const segments = segmentsIn(impl.trait, file.source);
	const traits: Meaning[] = segments
		? traitsAt(graph, scope, segments)
		: [{ trait: { k: "unknown", id: "u:", name: "" }, ways: null }];
	const generics = new Map(
		[...header.params.keys()].map((n) => [n, parameterType(n)]),
	);
	// `cfg` may pick between several targets.
	const targets = impl.members
		.filter((m) => m.kind === "type" && m.name === "Target")
		.flatMap((m) => m.node.childForFieldName("type") ?? [])
		.map((node) => typeOf(node, scope, header.target, generics, graph));
	const own = {
		...header,
		item: impl,
		scope,
		plain: !hasTraitArgs(impl.trait),
		written: byName,
		writtenWays: header.ways,
		derefTarget: targets.length === 0 ? null : targets.reduce(common),
	};
	// A condition that no `cfg` around a call implies.
	const unknown = (i: number): Ways => [[`cfg(?${impl.type.startIndex}.${i})`]];
	for (const [i, { trait, ways }] of traits.entries()) {
		const isOnly = traits.length === 1;
		addTraitImpl(index, {
			...own,
			trait,
			ways: isOnly
				? header.ways
				: ways
					? bothOf(header.ways, ways)
					: unknown(i),
		});
		for (const name of byName.keys()) nameTrait(index, name, trait);
	}
	const names = new Set(traits.map(({ trait }) => trait.id));
	for (const trait of traits.flatMap((t) => namesakesInStd(t.trait)))
		if (!names.has(trait.id))
			addTraitImpl(index, { ...own, trait, ways: unknown(traits.length) });
}

function addInherent(
	index: MethodIndex,
	file: FileDecls,
	impl: ImplDecl,
	entry: InherentImpl,
): void {
	const { target } = entry;
	if (target.k === "bound" && target.dyn) {
		const [trait] = target.traits;
		if (trait && target.traits.length === 1)
			addTo(index.dynInherent, `r:${trait.key}`, entry);
		return;
	}
	const types = implTypes(index.graph, file, impl);
	for (const type of types)
		for (const name of entry.methods.keys())
			addTo(index.inherent, inherentKey(type, name), entry);
	// A type that cannot be told may be any of those that it names.
	if (types.length === 0 && target.k === "unknown")
		addLoose(index, {
			target,
			words: entry.words,
			traits: new Set(),
			of: null,
			methods: new Set(entry.methods.keys()),
		});
}

function addLoose(index: MethodIndex, impl: LooseImpl): void {
	for (const name of impl.methods) addTo(index.loose, name, impl);
	for (const name of impl.traits) addTo(index.looseTraits, name, impl);
}

/** The scope in which something is written that the declarations do not hold. */
export function scopeAround(file: FileDecls, node: Node): Scope {
	const modPath: string[] = [];
	for (let up = node.parent; up; up = up.parent) {
		const name = up.type === "mod_item" && up.childForFieldName("name");
		if (name) modPath.unshift(nameIn(file.source, name));
	}
	const locals = blocksAround(file, node);
	return { file: file.file, modPath, locals, at: node.startIndex };
}

/** The names of the `fn` items written in a token tree. */
const functionsIn = (text: string): string[] =>
	[...text.matchAll(/\bfn\s+(?:r#)?(\w+)/gu)].map((match) => match[1]);

/** The `impl` blocks that `file.impls` lacks, and the methods that macros write. */
function addRest(
	index: MethodIndex,
	file: FileDecls,
	known: ReadonlySet<number>,
	aliases: Aliases,
): void {
	const text = (node: Node) => textIn(file.source, node);
	const found = nodesOf(
		file.tree,
		"impl_item",
		"macro_definition",
		"macro_invocation",
	);
	for (const node of found) {
		if (node.type !== "impl_item") {
			for (const name of functionsIn(text(node))) index.methodNames.add(name);
			continue;
		}
		const type = node.childForFieldName("type");
		if (!type || known.has(type.startIndex)) continue;
		const methods = new Set<string>();
		for (const child of node.childForFieldName("body")?.namedChildren ?? []) {
			const name = child?.childForFieldName("name");
			if (child?.type === "function_item" && name)
				methods.add(nameIn(file.source, name));
		}
		for (const name of methods) index.methodNames.add(name);
		const parameters = parameterNames(
			file,
			node.childForFieldName("type_parameters"),
		);
		const trait = node.childForFieldName("trait");
		const path = trait && segmentsIn(trait, file.source);
		const { graph } = index;
		const scope = scopeAround(file, node);
		const generics = new Map(parameters.map((n) => [n, parameterType(n)]));
		const named = path ? traitsAt(graph, scope, path) : [];
		// An import may give the trait another name than the one that the path writes.
		const traits = new Set(
			path ? [path.at(-1)!, ...named.map((n) => lastName(n.trait))] : [],
		);
		for (const one of traits)
			for (const name of defaultsOf(index, file, one)) methods.add(name);
		const [first] = named;
		const isOne = named.length === 1 && first.trait.k !== "unknown";
		addLoose(index, {
			target: typeOf(type, scope, UNKNOWN, generics, graph),
			words: namesFor(graph, scope, type, parameters, aliases),
			traits,
			of: isOne && !hasTraitArgs(trait!) ? first.trait : null,
			methods,
		});
	}
}

const writtenDefaults = new WeakMap<FileDecls, Map<string, string[]>>();

/** The methods with a body of each trait that a file writes, in modules or bodies, by the name of the trait. */
function defaultsIn(file: FileDecls): Map<string, string[]> {
	let found = writtenDefaults.get(file);
	if (!found) {
		found = new Map();
		for (const node of nodesOf(file.tree, "trait_item")) {
			const name = node.childForFieldName("name");
			if (!name) continue;
			const trait = nameIn(file.source, name);
			const list = found.get(trait) ?? [];
			for (const child of node.childForFieldName("body")?.namedChildren ?? []) {
				const method = child?.childForFieldName("name");
				if (child?.type === "function_item" && method)
					list.push(nameIn(file.source, method));
			}
			found.set(trait, list);
		}
		writtenDefaults.set(file, found);
	}
	return found;
}

/** The methods with a body of the traits of this name: those of modules, and those in bodies of the file. */
function defaultsOf(
	index: MethodIndex,
	file: FileDecls,
	trait: string,
): string[] {
	const ofModules = [...index.traits.values()]
		.filter((info) => info.decls[0].name === trait)
		.flatMap((info) => [...info.defaults]);
	return [...ofModules, ...(defaultsIn(file).get(trait) ?? [])];
}

function addTypes(index: MethodIndex, file: FileDecls): void {
	for (const decl of file.decls) {
		if (decl.kind === "interface") addTrait(index, file, decl);
		if (decl.kind !== "struct" && decl.kind !== "enum") continue;
		const generic = decl.node.childForFieldName("type_parameters") !== null;
		const derives = attributesNamed(decl.node, file.source, "derive").flatMap(
			({ given, when }) => {
				const ways = waysOf(index.graph, file, decl.modPath, decl.node, when);
				return given
					.map((path) => path.split("::").at(-1)!)
					.filter((name) => DERIVABLE.has(name))
					.map((name) => ({ name, ways, generic }));
			},
		);
		if (derives.length > 0)
			index.derives.set(decl.key, [
				...(index.derives.get(decl.key) ?? []),
				...derives,
			]);
	}
}

function addTrait(index: MethodIndex, file: FileDecls, decl: Decl): void {
	const { graph } = index;
	let info = index.traits.get(decl.key);
	if (!info) {
		info = {
			decls: [],
			methods: new Map(),
			defaults: new Set(),
			supers: [],
			anyMethod: false,
		};
		index.traits.set(decl.key, info);
	}
	info.decls.push(decl);
	const members =
		graph.members.get(
			memberKey(decl.file, decl.modPath, decl.symbol.qualifiedName),
		) ?? [];
	const trait = { k: "repo" as const, id: `r:${decl.key}`, decl };
	for (const member of members) {
		if (
			member.kind !== "method" ||
			member.node.startIndex < decl.node.startIndex
		)
			continue;
		if (member.node.endIndex > decl.node.endIndex) continue;
		addTo(info.methods, member.name, methodIn(graph, file, member));
		if (member.node.type === "function_item") info.defaults.add(member.name);
		index.methodNames.add(member.name);
		nameTrait(index, member.name, trait);
	}
	info.anyMethod ||= (
		decl.node.childForFieldName("body")?.namedChildren ?? []
	).some(
		(child) =>
			child?.type === "macro_invocation" ||
			child?.namedChildren[0]?.type === "macro_invocation",
	);
	const where = decl.node.namedChildren
		.filter((c) => c?.type === "where_clause")
		.flatMap((clause) => entriesOf(clause, file.source))
		.filter(({ node }) => {
			const left = subjectOf(node);
			return left && textIn(file.source, left) === "Self";
		})
		.map(({ node }) => node);
	const nodes = [decl.node, ...where]
		.flatMap((node) => entriesOf(node.childForFieldName("bounds"), file.source))
		.map(({ node }) => node);
	info.supers.push(...readBounds(graph, scopeAt(decl), nodes).bounds);
}
