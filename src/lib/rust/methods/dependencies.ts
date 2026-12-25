import type { Node } from "web-tree-sitter";
import { DEP_TRAITS } from "../dep-traits.js";
import { modulesAt, segmentsIn } from "../module-graph.js";
import {
	outsideImports,
	resolvePath,
	type Scope,
	type TraitName,
	traitScope,
} from "../modules.js";
import { nameIn, nodesOf } from "../nodes.js";
import { STD_CRATES } from "../prelude.js";
import { dependencyFits, type SelfForm } from "../types.js";
import { type MethodIndex, scopeAround } from "./method-index.js";
import { refOfPath, type TraitRef } from "./trait-refs.js";

/** The methods of a trait of a dependency whose source was read, if the version that is locked is the one read. */
export function tableOf(
	index: MethodIndex,
	scope: Scope,
	crate: string,
): ReturnType<typeof DEP_TRAITS.get> {
	const table = DEP_TRAITS.get(crate);
	return table &&
		dependencyFits({ graph: index.graph, scope }, crate, table.version)
		? table
		: undefined;
}

/** Whether the tables hold every method of a trait from outside the repo that takes `self`. `scope`: where it is named. */
export const isListed = (
	index: MethodIndex,
	scope: Scope,
	trait: TraitRef,
): boolean =>
	trait.k === "std" ||
	(trait.k === "dep" &&
		tableOf(index, scope, trait.path[0])?.traits.has(trait.path.at(-1)!) ===
			true);

// Where a type may stand so that no trait can: a parameter, a field, a result, and what is inside of these.
const WRAPPING = new Set([
	"reference_type",
	"array_type",
	"tuple_type",
	"pointer_type",
	"type_arguments",
	"generic_type",
]);
const TYPED = new Set([
	"parameter",
	"field_declaration",
	"let_declaration",
	"function_item",
	"function_signature_item",
	"const_item",
	"static_item",
	"type_item",
]);

function isTypePosition(node: Node): boolean {
	let at = node;
	while (at.parent && WRAPPING.has(at.parent.type)) at = at.parent;
	const owner = at.parent;
	if (!owner) return false;
	if (owner.type === "ordered_field_declaration_list") return true;
	return (
		TYPED.has(owner.type) &&
		[
			owner.childForFieldName("type"),
			owner.childForFieldName("return_type"),
		].some((typed) => typed?.startIndex === at.startIndex)
	);
}

/** The names of the generic parameters around a node, which hide an import of the same name. */
function genericsAround(node: Node, source: string): Set<string> {
	const names = new Set<string>();
	for (let up = node.parent; up; up = up.parent)
		for (const parameter of up.childForFieldName("type_parameters")
			?.namedChildren ?? []) {
			const name = parameter?.childForFieldName("name");
			if (name) names.add(nameIn(source, name));
		}
	return names;
}

/**
 * The paths from outside the repo that are written where only a type can stand. A trait cannot stand there since
 * edition 2021, which makes what such a path names a type.
 */
function outsideTypes(index: MethodIndex): ReadonlySet<string> {
	let found = index.cache.get("outsideTypes") as Set<string> | undefined;
	if (found) return found;
	found = new Set();
	const { graph } = index;
	for (const file of graph.files.values()) {
		const nodes = nodesOf(
			file.tree,
			"type_identifier",
			"scoped_type_identifier",
		);
		for (const node of nodes) {
			if (!isTypePosition(node)) continue;
			const segments = segmentsIn(node, file.source);
			if (!segments) continue;
			if (genericsAround(node, file.source).has(segments[0])) continue;
			const scope = scopeAround(file, node);
			const modules = modulesAt(graph, scope.file, scope.modPath);
			const isLate = modules.every(
				(m) => Number(m.crate.crate?.edition ?? 0) >= 2021,
			);
			if (modules.length === 0 || !isLate) continue;
			const resolved = resolvePath(graph, scope, segments, "type");
			if (resolved.kind === "outside") found.add(resolved.path.join("::"));
		}
	}
	index.cache.set("outsideTypes", found);
	return found;
}

export type Dependencies = {
	// The traits of the dependencies whose source was read that have the method.
	traits: Array<{ trait: TraitRef; form: SelfForm }>;
	open: boolean; // an import may bring a trait whose methods are not known
};

/** Whether a repo `impl` of the trait writes the method. */
export const isWritten = (
	index: MethodIndex,
	trait: TraitRef,
	name: string,
): boolean =>
	index.written.byTrait.get(trait.id)?.some((impl) => impl.written.has(name)) ??
	false;

type Imports = ReturnType<typeof outsideImports>;

/** What the imports of a scope bring from dependencies that may have the method. */
export function dependenciesOf(
	index: MethodIndex,
	scope: Scope,
	name: string,
): Dependencies {
	const imports = outsideImports(index.graph, scope);
	let kept = index.cache.get("dependencies") as
		| WeakMap<Imports, Map<string, Dependencies>>
		| undefined;
	if (!kept) {
		kept = new WeakMap();
		index.cache.set("dependencies", kept);
	}
	// All scopes that share a list are of the same modules, and with them of the same crates.
	let answers = kept.get(imports);
	if (!answers) {
		answers = new Map();
		kept.set(imports, answers);
	}
	let answer = answers.get(name);
	if (!answer) {
		answer = readDependencies(index, scope, name, imports);
		answers.set(name, answer);
	}
	return answer;
}

function readDependencies(
	index: MethodIndex,
	scope: Scope,
	name: string,
	imports: Imports,
): Dependencies {
	const traits = new Map<string, { trait: TraitRef; form: SelfForm }>();
	let open = false;
	const read = new Set<string>();
	for (const brought of imports) {
		if (!brought) {
			open = true;
			continue;
		}
		const [crate] = brought.path;
		if (STD_CRATES.has(crate)) continue;
		const last = brought.path.at(-1)!;
		const table = tableOf(index, scope, crate);
		const isForeign =
			!table ||
			(brought.glob ? table.foreign.size > 0 : table.foreign.has(last));
		if (table && !read.has(crate)) {
			read.add(crate);
			for (const [trait, methods] of table.traits) {
				const form = methods.get(name);
				if (!form) continue;
				const ref = refOfPath([crate, trait]);
				traits.set(ref.id, { trait: ref, form });
			}
		}
		if (!isForeign || open) continue;
		// An import that is known to be a trait with the method is looked at as that trait.
		open =
			brought.glob ||
			!(
				isWritten(index, refOfPath(brought.path), name) ||
				outsideTypes(index).has(brought.path.join("::"))
			);
	}
	return { traits: [...traits.values()], open };
}

/** Traits from outside the repo that are in scope and have the method, and whether an import may bring a trait whose methods are not known. */
export function outsideCandidates(
	index: MethodIndex,
	scope: Scope,
	name: string,
): {
	traits: Array<{ trait: TraitName; form: SelfForm; in: "in" | "unknown" }>;
	open: boolean;
} {
	const { traits, open } = dependenciesOf(index, scope, name);
	return {
		traits: traits.flatMap(({ trait, form }) => {
			if (trait.k !== "dep") return [];
			const path = { path: trait.path };
			const found = traitScope(index.graph, scope, path);
			return found === "out" ? [] : [{ trait: path, form, in: found }];
		}),
		open,
	};
}
