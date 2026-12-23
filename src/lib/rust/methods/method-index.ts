import type { Node } from "web-tree-sitter";
import { blocksAround } from "../blocks.js";
import {
	attributesOf,
	type Decl,
	type FileDecls,
	type ImplDecl,
} from "../declarations.js";
import {
	boundsOf,
	entriesOf,
	genericsIn,
	isReceiver,
	subjectOf,
} from "../lists.js";
import { addTo, memberKey, scopeAt, segmentsIn } from "../module-graph.js";
import { implTypes } from "../module-lookup.js";
import { conditionsOf } from "../module-tree.js";
import { type ModuleGraph, resolvePath, type Scope } from "../modules.js";
import { STD_TRAITS } from "../std-names.js";
import { words } from "../std-table.js";
import { printTy, type SelfForm, type Ty, typeOf } from "../types.js";
import {
	type BoundRef,
	readBounds,
	traitAt,
	type TraitRef,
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
	conditions: readonly string[];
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
	words: ReadonlySet<string> | null; // of a target that is not known; null when one of them is an alias
	conditions: readonly string[];
};

export type InherentImpl = ImplHeader & { methods: Map<string, Method[]> };

export type TraitImpl = ImplHeader & {
	trait: TraitRef;
	traitArgs: boolean; // there may be other impls of the trait for the same type
	written: Map<string, Method[]>;
	derefTarget: Ty | null; // `type Target`, of a `Deref`
};

export type TraitInfo = {
	decls: Decl[]; // the variants that `cfg` picks between
	methods: Map<string, Method[]>;
	defaults: Set<string>; // the methods that have a body
	supers: BoundRef[];
	anyMethod: boolean; // a macro among its items may add any method
};

/** An `impl` that the declarations do not hold: in a body, or for a type that they cannot name. */
export type LooseImpl = {
	types: ReadonlySet<string> | null; // the keys of the types, when they resolve
	words: ReadonlySet<string>;
	blanket: boolean;
	trait: string | null; // the last name of its trait
	methods: Set<string>;
};

export type Derive = {
	name: string;
	conditions: readonly string[];
	generic: boolean;
};

/** The impls of one trait, also by what their target is. */
export type ImplsOfTrait = {
	all: TraitImpl[];
	byTarget: Map<string, TraitImpl[]>;
};

export type MethodIndex = {
	graph: ModuleGraph;
	inherent: Map<string, InherentImpl[]>; // by the key of the type
	dynInherent: Map<string, InherentImpl[]>; // `impl dyn Port`, by the id of the trait
	traitImpls: ImplsOfTrait & { byTrait: Map<string, ImplsOfTrait> };
	traits: Map<string, TraitInfo>; // by the key of the trait
	named: Map<string, Map<string, TraitRef>>; // the traits that may have a method, by its name and their id
	loose: Map<string, LooseImpl[]>; // by the name of a method
	looseTraits: Map<string, LooseImpl[]>; // by the last name of the trait
	derives: Map<string, Derive[]>; // by the key of the type
	methodNames: Set<string>;
	cache: Map<string, unknown>; // answers that the lookup keeps
};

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
			return "outside";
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
		return name ? textIn(file.source, name) : "";
	});

const wordsOf = (node: Node, source: string): string[] =>
	textIn(source, node).match(/\w+/gu) ?? [];

const SHAPES: Record<string, string> = {
	tuple_type: "tuple",
	unit_type: "tuple",
	pointer_type: "pointer",
	function_type: "fn",
};

/** The words of a type, with what `Ty` calls the parts of it that are written without a name. */
function namesIn(node: Node, source: string): Set<string> {
	const names = new Set(wordsOf(node, source));
	const add = (at: Node): void => {
		const shape =
			at.type === "array_type"
				? at.childForFieldName("length")
					? "array"
					: "slice"
				: SHAPES[at.type];
		if (shape) names.add(shape);
		for (const child of at.namedChildren) if (child) add(child);
	};
	add(node);
	return names;
}

/** The names that stand for a type of another name: type aliases and renamed imports. */
const aliasesIn = (files: ReadonlyMap<string, FileDecls>): Set<string> =>
	new Set(
		[...files.values()].flatMap((file) => [
			...file.decls.filter((d) => d.kind === "type").map((d) => d.name),
			...file.uses.flatMap((use) =>
				use.alias && use.alias !== "_" ? use.alias : [],
			),
		]),
	);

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

/** What the header of an `impl` says about the types that it covers. */
function headerOf(
	graph: ModuleGraph,
	file: FileDecls,
	impl: ImplDecl,
	aliases: ReadonlySet<string>,
): ImplHeader {
	const owner = impl.type.parent!;
	const names = parameterNames(file, impl.generics);
	const generics = new Map(names.map((n) => [n, parameterType(n)]));
	const scope = implScope(file, impl);
	const read = (node: Node) => typeOf(node, scope, UNKNOWN, generics, graph);
	const target = read(impl.type);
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
			if (!left || !subject || names.includes(textIn(file.source, subject)))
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
				!names.includes(textIn(file.source, length))) ||
			node.type === "pointer_type" ||
			// In `dyn A + B` the node of the `dyn` holds the first bound alone.
			((node.type === "dynamic_type" || node.type === "bounded_type") &&
				writesArguments(node)) ||
			node.namedChildren.some((c) => c !== null && isFixed(c))
		);
	};
	const isAliased = wordsOf(impl.type, file.source).some((w) => aliases.has(w));
	return {
		target,
		params,
		predicates,
		// An alias may hide any of these.
		fixed: isFixed(impl.type) || (isAliased && losesDetail(target)),
		words:
			target.k !== "unknown"
				? new Set()
				: isAliased
					? null
					: namesIn(impl.type, file.source),
		conditions: conditionsOf(owner, file.source),
	};
}

function addTraitImpl(index: MethodIndex, impl: TraitImpl): void {
	const add = (to: ImplsOfTrait) => {
		to.all.push(impl);
		addTo(to.byTarget, targetKey(impl.target) ?? "*", impl);
	};
	add(index.traitImpls);
	let own = index.traitImpls.byTrait.get(impl.trait.id);
	if (!own) {
		own = { all: [], byTarget: new Map() };
		index.traitImpls.byTrait.set(impl.trait.id, own);
	}
	add(own);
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
	const index: MethodIndex = {
		graph,
		inherent: new Map(),
		dynInherent: new Map(),
		traitImpls: { all: [], byTarget: new Map(), byTrait: new Map() },
		traits: new Map(),
		named: new Map(),
		loose: new Map(),
		looseTraits: new Map(),
		derives: new Map(),
		methodNames: new Set(),
		cache: new Map(),
	};
	const aliases = aliasesIn(files);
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

const methodIn = (file: FileDecls, decl: Decl): Method => ({
	decl,
	form: selfForm(decl.node, file.source),
	conditions: conditionsOf(decl.node, file.source),
});

function addImpls(
	index: MethodIndex,
	file: FileDecls,
	aliases: ReadonlySet<string>,
): void {
	const { graph } = index;
	const known = new Set<number>();
	for (const impl of file.impls) {
		known.add(impl.type.startIndex);
		const header = headerOf(graph, file, impl, aliases);
		const byName = new Map<string, Method[]>();
		for (const decl of impl.methods) {
			addTo(byName, decl.name, methodIn(file, decl));
			index.methodNames.add(decl.name);
		}
		if (!impl.trait) {
			addInherent(index, file, impl, { ...header, methods: byName });
			continue;
		}
		const scope = implScope(file, impl);
		const segments = segmentsIn(impl.trait, file.source);
		const trait: TraitRef = segments
			? traitAt(graph, scope, segments)
			: { k: "unknown", id: "u:", name: "" };
		const generics = new Map(
			[...header.params.keys()].map((n) => [n, parameterType(n)]),
		);
		// `cfg` may pick between several targets, and then they have to agree.
		const targets = impl.members
			.filter((m) => m.kind === "type" && m.name === "Target")
			.flatMap((m) => m.node.childForFieldName("type") ?? [])
			.map((node) => typeOf(node, scope, header.target, generics, graph));
		const agreed = new Set(targets.map(printTy)).size === 1;
		addTraitImpl(index, {
			...header,
			trait,
			traitArgs: impl.trait.type === "generic_type",
			written: byName,
			derefTarget: targets.length === 0 ? null : agreed ? targets[0] : UNKNOWN,
		});
		for (const name of byName.keys()) nameTrait(index, name, trait);
	}
	addRest(index, file, known);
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
	for (const type of types) addTo(index.inherent, type.key, entry);
	// A type that cannot be told may be any of those that it names.
	if (types.length === 0 && target.k === "unknown")
		addLoose(index, {
			types: null,
			words: namesIn(impl.type, file.source),
			blanket: false,
			trait: null,
			methods: new Set(entry.methods.keys()),
		});
}

function addLoose(index: MethodIndex, impl: LooseImpl): void {
	for (const name of impl.methods) addTo(index.loose, name, impl);
	if (impl.trait !== null) addTo(index.looseTraits, impl.trait, impl);
}

/** The scope in which something is written that the declarations do not hold. */
export function scopeAround(file: FileDecls, node: Node): Scope {
	const modPath: string[] = [];
	for (let up = node.parent; up; up = up.parent) {
		const name = up.type === "mod_item" && up.childForFieldName("name");
		if (name) modPath.unshift(textIn(file.source, name));
	}
	const locals = blocksAround(file, node);
	return { file: file.file, modPath, locals, at: node.startIndex };
}

/** The types of the repo that a written type names; null when that cannot be told. */
function typesNamed(
	graph: ModuleGraph,
	scope: Scope,
	segments: readonly string[],
): ReadonlySet<string> | null {
	const found = resolvePath(graph, scope, segments, "type");
	if (found.kind === "decls")
		return found.decls.some((d) => d.kind === "type")
			? null
			: new Set(found.decls.map((d) => d.key));
	if (found.kind === "outside") return new Set();
	// A type of a body is none of the types that have a key, unless it is another name for one.
	if (found.kind !== "body") return null;
	const item = scope.locals
		.map((block) => block.items.get(segments[0])?.type)
		.find((entries) => entries !== undefined);
	return item?.every((entry) => entry.node.type !== "type_item")
		? new Set()
		: null;
}

/** The names of the `fn` items written in a token tree. */
const functionsIn = (text: string): string[] =>
	[...text.matchAll(/\bfn\s+(?:r#)?(\w+)/gu)].map((match) => match[1]);

/** The `impl` blocks that `file.impls` lacks, and the methods that macros write. */
function addRest(
	index: MethodIndex,
	file: FileDecls,
	known: ReadonlySet<number>,
): void {
	const text = (node: Node) => textIn(file.source, node);
	const found = file.tree.rootNode.descendantsOfType([
		"impl_item",
		"macro_definition",
		"macro_invocation",
	]);
	for (const node of found) {
		if (!node) continue;
		if (node.type !== "impl_item") {
			for (const name of functionsIn(text(node))) index.methodNames.add(name);
			continue;
		}
		const type = node.childForFieldName("type");
		if (!type || known.has(type.startIndex)) continue;
		const methods = new Set<string>();
		for (const child of node.childForFieldName("body")?.namedChildren ?? []) {
			const name = child?.childForFieldName("name");
			if (child?.type === "function_item" && name) methods.add(text(name));
		}
		for (const name of methods) index.methodNames.add(name);
		const parameters = parameterNames(
			file,
			node.childForFieldName("type_parameters"),
		);
		const trait = node.childForFieldName("trait");
		const traitName = trait
			? (segmentsIn(trait, file.source)?.at(-1) ?? null)
			: null;
		if (traitName !== null)
			for (const name of defaultsOf(index, file, traitName)) methods.add(name);
		const segments = segmentsIn(type, file.source);
		const blanket = parameters.includes(text(type).replace(/^[&\s]+/u, ""));
		addLoose(index, {
			types:
				segments && !blanket
					? typesNamed(index.graph, scopeAround(file, node), segments)
					: null,
			words: namesIn(type, file.source),
			blanket,
			trait: traitName,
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
		for (const node of file.tree.rootNode.descendantsOfType("trait_item")) {
			const name = node?.childForFieldName("name");
			if (!name) continue;
			const trait = textIn(file.source, name);
			const list = found.get(trait) ?? [];
			for (const child of node!.childForFieldName("body")?.namedChildren ??
				[]) {
				const method = child?.childForFieldName("name");
				if (child?.type === "function_item" && method)
					list.push(textIn(file.source, method));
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

const DERIVE = /\bderive\s*\(([^)]*)\)/u;

function addTypes(index: MethodIndex, file: FileDecls): void {
	for (const decl of file.decls) {
		if (decl.kind === "interface") addTrait(index, file, decl);
		if (decl.kind !== "struct" && decl.kind !== "enum") continue;
		const generic = decl.node.childForFieldName("type_parameters") !== null;
		const derives = attributesOf(decl.node).flatMap((attribute) => {
			const written = textIn(file.source, attribute);
			const list = DERIVE.exec(written)?.[1];
			const conditions = written.startsWith("cfg_attr") ? [written] : [];
			return (list?.split(",") ?? [])
				.map((path) => path.trim().split("::").at(-1)!)
				.filter((name) => DERIVABLE.has(name))
				.map((name) => ({ name, conditions, generic }));
		});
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
		addTo(info.methods, member.name, methodIn(file, member));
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
