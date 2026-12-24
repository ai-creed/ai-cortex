import type { Node } from "web-tree-sitter";
import { eitherOf, opposite, type Ways } from "../cfg.js";
import { ALWAYS } from "../conditions.js";
import type { Decl } from "../declarations.js";
import { DEP_TRAITS } from "../dep-traits.js";
import { segmentsIn, type Target } from "../module-graph.js";
import { bothOf, isAbsent } from "../module-lookup.js";
import {
	meaningsOf,
	type ModuleGraph,
	resolvePath,
	type Scope,
} from "../modules.js";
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

/** The name of a trait where it is declared, as the tables of std have it. */
export function lastName(trait: TraitRef): string {
	if (trait.k === "repo") return trait.decl.name;
	return trait.k === "dep" ? trait.path.at(-1)! : trait.name;
}

/** The traits of std that a trait may be by its name, where nothing shows that it is another one. */
export function namesakesInStd(trait: TraitRef): TraitRef[] {
	if (trait.k === "repo" || trait.k === "std") return [];
	const name = lastName(trait);
	// Another crate may export a trait of std as its own.
	const isKnown =
		trait.k === "dep" && DEP_TRAITS.get(trait.path[0])?.traits.has(name);
	const names = name === "Write" ? ["fmt::Write", "io::Write"] : [name];
	return isKnown
		? []
		: names.filter((n) => STD_TRAIT_MODULES.has(n)).map(stdRef);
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

/** A trait that a path may name, and where it does: where one of `ways` holds, or null when that is not known. */
export type Meaning = { trait: TraitRef; ways: Ways | null };

/** Where a path has this meaning; null when nothing tells. */
function waysTo({ only, unless }: Target): Ways | null {
	if (!unless) return only ?? null;
	const rest: Ways = [[opposite(eitherOf(unless))]];
	return only ? (bothOf(only, rest) ?? null) : rest;
}

/** Each trait that a written path may name, seen from `scope`: more than one where a `cfg` or a macro decides. */
export function traitsAt(
	graph: ModuleGraph,
	scope: Scope,
	segments: readonly string[],
): Meaning[] {
	const sure = traitAt(graph, scope, segments);
	if (sure.k !== "unknown") return [{ trait: sure, ways: ALWAYS }];
	const found = new Map<string, Meaning>();
	for (const target of meaningsOf(graph, scope, segments, "type")) {
		if (isAbsent(target)) continue;
		const trait =
			target.kind === "outside"
				? refOfPath(target.path)
				: target.kind === "decl" && target.decl.kind === "interface"
					? repoTrait(target.decl)
					: sure;
		const ways = waysTo(target);
		const same = found.get(trait.id);
		found.set(trait.id, {
			trait: same?.trait ?? trait,
			ways: same ? same.ways && ways && [...same.ways, ...ways] : ways,
		});
	}
	return found.size > 0 ? [...found.values()] : [{ trait: sure, ways: null }];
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
