import type { Node } from "web-tree-sitter";
import type { Decl } from "../declarations.js";
import { DEP_TRAITS } from "../dep-traits.js";
import { type ModuleGraph, resolvePath, type Scope } from "../modules.js";
import type { TraitName } from "../modules.js";
import { STD_CRATES } from "../prelude.js";
import { STD_TRAIT_MODULES, STD_TRAITS } from "../std-names.js";

/** A trait as the lookup knows it. `id` is the same for every way of writing it. */
export type TraitRef =
	| { k: "repo"; id: string; decl: Decl }
	| { k: "std"; id: string; name: string } // a key of STD_TRAITS, or a marker such as `Send`
	| { k: "dep"; id: string; path: readonly string[] }
	| { k: "unknown"; id: string; name: string };

export type BoundRef = {
	trait: TraitRef | null; // null when the path does not resolve to a trait
	args: boolean; // it has type arguments or associated types
};

export const repoTrait = (decl: Decl): TraitRef => ({
	k: "repo",
	id: `r:${decl.key}`,
	decl,
});

export const stdRef = (name: string): TraitRef => ({
	k: "std",
	id: `s:${name}`,
	name,
});

/** std defines a `Write` in `fmt` and one in `io`. */
export function stdRefAt(path: readonly string[]): TraitRef {
	const last = path.at(-1)!;
	return stdRef(last === "Write" ? `${path.at(-2)}::Write` : last);
}

export function refOfPath(path: readonly string[]): TraitRef {
	if (STD_CRATES.has(path[0])) return stdRefAt(path);
	// A dependency that was read exports a trait of a name once, however the path to it is written.
	const last = path.at(-1)!;
	const written = DEP_TRAITS.get(path[0])?.traits.has(last)
		? [path[0], last]
		: path;
	return { k: "dep", id: `d:${written.join("::")}`, path: written };
}

export const stdName = (name: string): TraitName => {
	const module = STD_TRAIT_MODULES.get(name);
	const last = name.replace(/^.*::/u, "");
	return { path: module ? ["std", module, last] : ["std", last] };
};

export function traitNameOf(
	trait: Exclude<TraitRef, { k: "unknown" }>,
): TraitName {
	if (trait.k === "repo") return { decl: trait.decl };
	return trait.k === "std" ? stdName(trait.name) : { path: trait.path };
}

export const isStdMethodTrait = (trait: TraitRef): boolean =>
	trait.k === "std" && (STD_TRAITS.get(trait.name)?.size ?? 0) > 0;

export function segmentsIn(node: Node, source: string): string[] | null {
	const text = () =>
		source.slice(node.startIndex, node.endIndex).replace(/^r#/u, "");
	switch (node.type) {
		case "generic_type":
		case "generic_type_with_turbofish": {
			const type = node.childForFieldName("type");
			return type && segmentsIn(type, source);
		}
		case "type_identifier":
		case "identifier":
		case "primitive_type":
		case "crate":
		case "self":
		case "super":
			return [text()];
		case "scoped_type_identifier":
		case "scoped_identifier": {
			const head = node.childForFieldName("path");
			const name = node.childForFieldName("name");
			const before = head ? segmentsIn(head, source) : [""];
			return before && name
				? [
						...before,
						source.slice(name.startIndex, name.endIndex).replace(/^r#/u, ""),
					]
				: null;
		}
		default:
			return null;
	}
}

/** The trait that a written path names, seen from `scope`. */
export function traitAt(
	graph: ModuleGraph,
	scope: Scope,
	segments: readonly string[],
): TraitRef {
	const name = segments.at(-1)!;
	const found = resolvePath(graph, scope, segments, "type");
	if (found.kind === "outside") return refOfPath(found.path);
	if (found.kind === "decls") {
		const [first] = found.decls;
		if (
			first.kind === "interface" &&
			found.decls.every((d) => d.key === first.key)
		)
			return repoTrait(first);
	}
	return { k: "unknown", id: `u:${name}`, name };
}

export type Bounds = { bounds: BoundRef[]; relaxed: boolean };

/** The bounds written in `nodes`. A lifetime is none; `?Sized` is told apart. */
export function readBounds(
	graph: ModuleGraph,
	scope: Scope,
	nodes: readonly Node[],
): Bounds {
	const { source } = graph.files.get(scope.file)!;
	const found: BoundRef[] = [];
	let relaxed = false;
	const queue: [Node, boolean][] = nodes.map((node) => [node, false]);
	// Wrappers are replaced by what they hold while the queue is read.
	for (const [node, args] of queue) {
		switch (node.type) {
			case "lifetime":
			case "use_bounds":
			case "line_comment":
			case "block_comment":
				continue;
			case "removed_trait_bound":
				relaxed = true;
				continue;
			case "bounded_type":
				for (const child of node.namedChildren)
					if (child) queue.push([child, args]);
				continue;
			case "dynamic_type":
			case "abstract_type":
			case "higher_ranked_trait_bound": {
				const inner =
					node.childForFieldName("trait") ?? node.childForFieldName("type");
				if (inner) queue.push([inner, args]);
				else found.push({ trait: null, args });
				continue;
			}
			case "function_type": {
				const inner = node.childForFieldName("trait");
				if (inner) queue.push([inner, true]);
				else found.push({ trait: null, args });
				continue;
			}
		}
		const segments = segmentsIn(node, source);
		const trait = segments ? traitAt(graph, scope, segments) : null;
		found.push({
			trait: trait?.k === "unknown" ? null : trait,
			args: args || node.type === "generic_type",
		});
	}
	return { bounds: found, relaxed };
}
