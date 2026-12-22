import type { Node } from "web-tree-sitter";
import {
	attributesOf,
	type Decl,
	type FileDecls,
	type ImplDecl,
} from "../declarations.js";
import { entriesOf, genericsIn, isReceiver } from "../lists.js";
import { addTo, memberKey } from "../module-graph.js";
import { implTypes } from "../module-lookup.js";
import { conditionsOf } from "../module-tree.js";
import { type ModuleGraph, resolvePath } from "../modules.js";
import { STD_CRATES } from "../prelude.js";
import { STD_TRAITS } from "../std-names.js";
import { words } from "../std-table.js";
import { printTy, type SelfForm, type Ty, typeOf } from "../types.js";

export type Form = SelfForm | null; // null: an associated function

export type Method = {
	decl: Decl;
	form: Form;
	conditions: readonly string[];
};

type InherentImpl = {
	target: Ty;
	bounded: boolean;
	methods: Map<string, Method[]>;
};

type TraitRef =
	| { k: "repo"; decl: Decl }
	| { k: "std"; name: string }
	| { k: "other" };

type TraitImpl = {
	trait: TraitRef;
	traitName: string; // as written, without its path
	target: Ty;
	words: ReadonlySet<string> | null; // of a target that is not known; null when one of them is an alias
	bounded: boolean;
	conditions: readonly string[];
	written: Map<string, Form>;
	derefTarget: Ty | null; // `type Target`, of a `Deref`
};

type OutsideImpls = {
	byType: Map<Decl, TraitImpl[]>;
	rest: TraitImpl[]; // for anything but a single type of the repo
};

/** An `impl` that the declarations do not hold: in a body, or for a type that they cannot name. */
export type LooseImpl = {
	words: ReadonlySet<string>; // of the type
	blanket: boolean;
	methods: Set<string>;
};

export type MethodIndex = {
	graph: ModuleGraph;
	inherent: Map<Decl, InherentImpl[]>;
	traitImpls: TraitImpl[];
	// The impls that write a method of the name, or whose trait declares one.
	byMethod: Map<string, TraitImpl[]>;
	// The impls of the traits that are not of the repo, by the name of the trait.
	outside: Map<string, OutsideImpls>;
	stdTraits: Set<string>; // those that the repo implements
	loose: LooseImpl[];
	traits: Map<Decl, Map<string, Form>>;
	derives: Map<
		Decl,
		{ name: string; conditions: readonly string[]; generic: boolean }[]
	>;
	methodNames: Set<string>;
	scopes: Map<string, string>; // answers of traitScope
	// The methods of the traits of dependencies that a scope imports; null when any name may be among them.
	imports: Map<string, ReadonlySet<string> | null>;
};

export const UNKNOWN: Ty = { k: "unknown" };

export const PARAMETER = "$";

/** Stands for a generic parameter of an `impl` in its target. */
export const parameterType = (name: string): Ty => ({
	k: "std",
	name: `${PARAMETER}${name}`,
	args: [],
});

const DERIVABLE = words(
	"Clone Copy Debug Default PartialEq Eq PartialOrd Ord Hash",
);

function selfForm(node: Node, source: string): Form {
	const [first] = entriesOf(node.childForFieldName("parameters"), source);
	if (!first || !isReceiver(first.node)) return null;
	const text = (n: Node) => source.slice(n.startIndex, n.endIndex);
	const type = first.node.childForFieldName("type");
	if (!type) {
		const written = text(first.node);
		if (!written.startsWith("&")) return "value";
		return /\bmut\b/u.test(written) ? "mut" : "ref";
	}
	const written = text(type).replace(/'\w+|\s/gu, "");
	if (written === "Self") return "value";
	if (written === "&Self") return "ref";
	return written === "&mutSelf" ? "mut" : "other";
}

const hasBounds = (impl: ImplDecl): boolean => {
	const parameters = impl.generics?.namedChildren ?? [];
	const owner = impl.type.parent;
	return (
		parameters.some((p) => p?.childForFieldName("bounds")) ||
		Boolean(owner?.namedChildren.some((c) => c?.type === "where_clause"))
	);
};

export const parameterNames = (
	file: FileDecls,
	generics: Node | null,
): string[] =>
	genericsIn(generics, file.source).map(({ node }) => {
		const name = node.childForFieldName("name");
		return name ? file.source.slice(name.startIndex, name.endIndex) : "";
	});

/** The names of the `fn` items written in a token tree. */
const functionsIn = (text: string): string[] =>
	[...text.matchAll(/\bfn\s+(?:r#)?(\w+)/gu)].map((match) => match[1]);

function traitRef(
	graph: ModuleGraph,
	file: FileDecls,
	impl: ImplDecl,
): { trait: TraitRef; traitName: string } {
	const node = impl.trait!;
	const text = file.source.slice(node.startIndex, node.endIndex);
	const segments = text
		.split("<")[0]
		.split("::")
		.map((s) => s.trim().replace(/^r#/u, ""));
	const traitName = segments.at(-1)!;
	const scope = { file: file.file, modPath: impl.modPath, locals: [] };
	const found = resolvePath(graph, scope, segments, "type");
	if (
		found.kind === "decls" &&
		found.decls.length === 1 &&
		found.decls[0].kind === "interface"
	)
		return { trait: { k: "repo", decl: found.decls[0] }, traitName };
	if (found.kind === "outside" && STD_CRATES.has(found.path[0])) {
		const last = found.path.at(-1)!;
		const name = last === "Write" ? `${found.path.at(-2)}::Write` : last;
		if (STD_TRAITS.has(name))
			return { trait: { k: "std", name }, traitName: last };
	}
	return { trait: { k: "other" }, traitName };
}

export function buildMethodIndex(
	files: ReadonlyMap<string, FileDecls>,
	graph: ModuleGraph,
): MethodIndex {
	const index: MethodIndex = {
		graph,
		inherent: new Map(),
		traitImpls: [],
		byMethod: new Map(),
		outside: new Map(),
		stdTraits: new Set(),
		loose: [],
		traits: new Map(),
		derives: new Map(),
		methodNames: new Set(),
		scopes: new Map(),
		imports: new Map(),
	};
	const aliases = aliasesIn(files);
	for (const file of files.values()) addFile(index, file, aliases);
	for (const impl of index.traitImpls) {
		const declared =
			impl.trait.k === "repo"
				? index.traits.get(impl.trait.decl)
				: impl.trait.k === "std"
					? STD_TRAITS.get(impl.trait.name)
					: undefined;
		for (const name of new Set([
			...impl.written.keys(),
			...(declared?.keys() ?? []),
		]))
			addTo(index.byMethod, name, impl);
		if (impl.trait.k === "repo") continue;
		if (impl.trait.k === "std") index.stdTraits.add(impl.trait.name);
		let outside = index.outside.get(impl.traitName);
		if (!outside) {
			outside = { byType: new Map(), rest: [] };
			index.outside.set(impl.traitName, outside);
		}
		if (impl.target.k === "repo") addTo(outside.byType, impl.target.decl, impl);
		else outside.rest.push(impl);
	}
	return index;
}

/** The impls of a trait from outside the repo that may cover a type of the repo. */
export function outsideImpls(
	index: MethodIndex,
	trait: string,
	type: Decl,
): TraitImpl[] {
	const impls = index.outside.get(trait);
	if (!impls) return [];
	const own = impls.byType.get(type);
	return own ? [...own, ...impls.rest] : impls.rest;
}

export const implsWith = (index: MethodIndex, name: string): TraitImpl[] =>
	index.byMethod.get(name) ?? [];

/** The form of a method of an impl: as written, or as the trait declares it. */
export function formIn(
	index: MethodIndex,
	impl: TraitImpl,
	name: string,
): Form | undefined {
	const written = impl.written.get(name);
	if (written !== undefined) return written;
	if (impl.trait.k === "repo")
		return index.traits.get(impl.trait.decl)?.get(name);
	return impl.trait.k === "std"
		? STD_TRAITS.get(impl.trait.name)?.get(name)
		: undefined;
}

const wordsOf = (node: Node, source: string): string[] =>
	source.slice(node.startIndex, node.endIndex).match(/\w+/gu) ?? [];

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

function addFile(
	index: MethodIndex,
	file: FileDecls,
	aliases: ReadonlySet<string>,
): void {
	const { graph } = index;
	const methodOf = (decl: Decl): Method => ({
		decl,
		form: selfForm(decl.node, file.source),
		conditions: conditionsOf(decl.node, file.source),
	});
	const known = new Set<number>();
	for (const impl of file.impls) {
		known.add(impl.type.startIndex);
		const generics = new Map(
			parameterNames(file, impl.generics).map((n) => [n, parameterType(n)]),
		);
		const scope = { file: file.file, modPath: impl.modPath, locals: [] };
		const target = typeOf(impl.type, scope, UNKNOWN, generics, graph);
		const methods = impl.methods.map(methodOf);
		for (const method of methods) index.methodNames.add(method.decl.name);
		if (impl.trait) {
			// `cfg` may pick between several targets, and then they have to agree.
			const targets = impl.members
				.filter((m) => m.kind === "type" && m.name === "Target")
				.flatMap((m) => m.node.childForFieldName("type") ?? [])
				.map((node) => typeOf(node, scope, target, generics, graph));
			const agreed = new Set(targets.map(printTy)).size === 1;
			const words =
				target.k === "unknown" ? wordsOf(impl.type, file.source) : [];
			index.traitImpls.push({
				...traitRef(graph, file, impl),
				derefTarget:
					targets.length === 0 ? null : agreed ? targets[0] : UNKNOWN,
				target,
				words: words.some((word) => aliases.has(word)) ? null : new Set(words),
				bounded: hasBounds(impl),
				conditions: conditionsOf(impl.type.parent!, file.source),
				written: new Map(methods.map((m) => [m.decl.name, m.form])),
			});
			continue;
		}
		const byName = new Map<string, Method[]>();
		for (const method of methods) addTo(byName, method.decl.name, method);
		const entry = { target, bounded: hasBounds(impl), methods: byName };
		for (const type of implTypes(graph, file, impl))
			addTo(index.inherent, type, entry);
	}
	addRest(index, file, known);
	addTypes(index, file);
}

/** The `impl` blocks that `file.impls` lacks, and the methods that macros write. */
function addRest(
	index: MethodIndex,
	file: FileDecls,
	known: ReadonlySet<number>,
): void {
	const text = (node: Node) =>
		file.source.slice(node.startIndex, node.endIndex);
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
		index.loose.push({
			words: new Set(wordsOf(type, file.source)),
			blanket: parameters.includes(text(type).replace(/^[&\s]+/u, "")),
			methods,
		});
	}
}

function addTypes(index: MethodIndex, file: FileDecls): void {
	for (const decl of file.decls) {
		if (decl.kind === "interface") {
			const members =
				index.graph.members.get(
					memberKey(decl.file, decl.modPath, decl.symbol.qualifiedName),
				) ?? [];
			const methods = new Map<string, Form>();
			for (const member of members) {
				if (member.kind !== "method") continue;
				methods.set(member.name, selfForm(member.node, file.source));
				index.methodNames.add(member.name);
			}
			index.traits.set(decl, methods);
		}
		if (decl.kind !== "struct" && decl.kind !== "enum") continue;
		const generic = decl.node.childForFieldName("type_parameters") !== null;
		const derives = attributesOf(decl.node).flatMap((attribute) => {
			const written = file.source.slice(
				attribute.startIndex,
				attribute.endIndex,
			);
			const list = /\bderive\s*\(([^)]*)\)/u.exec(written)?.[1];
			const conditions = written.startsWith("cfg_attr") ? [written] : [];
			return (list?.split(",") ?? [])
				.map((path) => path.trim().split("::").at(-1)!)
				.filter((name) => DERIVABLE.has(name))
				.map((name) => ({ name, conditions, generic }));
		});
		if (derives.length > 0) index.derives.set(decl, derives);
	}
}
