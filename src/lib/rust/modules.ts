import type { Crate } from "./cargo.js";
import { coversAll } from "./cfg.js";
import { type Decl, type FileDecls, isFunction } from "./declarations.js";
import {
	type ModuleGraph,
	modulesAt,
	placeOf,
	type Resolution,
	type Scope,
	type Target,
	type Under,
} from "./module-graph.js";
import { localBlocks, resolveImports } from "./module-imports.js";
import {
	blockBrings,
	type Brings,
	declsNamed,
	resolveSegments,
	unique,
} from "./module-lookup.js";
import { buildTree, conditionsAt } from "./module-tree.js";

export type { Brings } from "./module-lookup.js";
export { importEdges, setContainers } from "./module-edges.js";
export { placeOf } from "./module-graph.js";
export type {
	BodyBlock,
	ModuleGraph,
	Resolution,
	Scope,
	TraitName,
} from "./module-graph.js";
export {
	type CallScope,
	canSee,
	outsideImports,
	repoTraitsIn,
	traitScope,
} from "./module-traits.js";
export { PRELUDE_TRAITS } from "./prelude.js";

export function buildModules(
	crates: Crate[],
	files: ReadonlyMap<string, FileDecls>,
): ModuleGraph {
	const graph = buildTree(crates, files);
	resolveImports(graph);
	graph.frozen = true;
	return graph;
}

/** Whether the `use` lines of the innermost block of `scope` bring `name`, and then hide what the outer blocks call so. */
export function innermostBrings(
	graph: ModuleGraph,
	scope: Scope,
	name: string,
	ns: "type" | "value",
): Brings {
	const answers = new Set(
		modulesAt(graph, scope.file, scope.modPath).map((module) => {
			const [block] = localBlocks(graph, module, scope.locals);
			return blockBrings(graph, module, block, name, ns);
		}),
	);
	const [answer] = answers;
	return answers.size === 1 ? answer : "maybe";
}

/** The repo declarations that a path may mean as a value, whatever doubt there is about which. */
export const mayName = (
	graph: ModuleGraph,
	{ file, modPath, locals }: Scope,
	path: readonly string[],
): Decl[] =>
	modulesAt(graph, file, modPath).flatMap((module) => {
		const blocks = localBlocks(graph, module, locals);
		const name = path.at(-1)!;
		if (path.length === 1) return declsNamed(graph, module, blocks, name);
		return resolveSegments(
			graph,
			module,
			blocks,
			path.slice(0, -1),
			"type",
			undefined,
			false,
		).flatMap((t) =>
			t.kind === "module" ? declsNamed(graph, t.module, [], name) : [],
		);
	});

/**
 * The name of a repo function that a call by `path` may mean, whatever doubt there is about which: the first original
 * behind an alias, else the written name when a function has it.
 */
export function mayCall(
	graph: ModuleGraph,
	scope: Scope,
	path: readonly string[],
): string | undefined {
	const names = mayName(graph, scope, path)
		.filter(isFunction)
		.map((d) => d.name);
	return names.find((name) => name !== path.at(-1)) ?? names[0];
}

function resolutionOf(targets: Target[]): Resolution {
	const list = unique(targets);
	const [first] = list;
	if (first?.kind === "decl" && list.every((t) => t.kind === "decl"))
		return { kind: "decls", decls: list.map((t) => t.decl) };
	if (
		first?.kind === "module" &&
		list.every(
			(t) => t.kind === "module" && t.module.file === first.module.file,
		)
	)
		return { kind: "module", file: first.module.file };
	if (first?.kind === "outside" && list.length === 1)
		return { kind: "outside", path: first.path };
	if (first && list.every((t) => t.kind === "body"))
		return { kind: "body", items: list.map((t) => t.item) };
	return { kind: "unknown" };
}

export function resolvePath(
	graph: ModuleGraph,
	scope: Scope,
	segments: readonly string[],
	ns: "type" | "value",
): Resolution {
	const key = `${ns}\0${segments.join("\0")}\0\0${placeOf(scope)}`;
	let found = graph.paths.get(key);
	if (!found) {
		found = readPath(graph, scope, segments, ns);
		graph.paths.set(key, found);
	}
	return found.kind === "unknown" && found.under
		? readUnder(graph, scope, found.under)
		: found;
}

/** A path that means something else than a crate where the `cfg` attributes around the code hold. */
function readUnder(
	graph: ModuleGraph,
	{ file, modPath, at }: Scope,
	{ ways, found }: Under,
): Resolution {
	const own = at === undefined ? [] : conditionsAt(graph.files.get(file)!, at);
	return modulesAt(graph, file, modPath).every(({ conditions }) =>
		ways.every((way) => coversAll(way, [...conditions, ...own])),
	)
		? found
		: { kind: "unknown" };
}

function readPath(
	graph: ModuleGraph,
	scope: Scope,
	segments: readonly string[],
	ns: "type" | "value",
): Resolution {
	// A file is one module in each crate that reaches it.
	const perCrate = modulesAt(graph, scope.file, scope.modPath).map((module) =>
		resolveSegments(
			graph,
			module,
			localBlocks(graph, module, scope.locals),
			segments,
			ns,
			undefined,
			false,
		),
	);
	const found = joined(perCrate);
	const ways = perCrate
		.flat()
		.flatMap(({ unless }) => (unless ? [unless] : []));
	if (found.kind !== "unknown" || ways.length === 0) return found;
	const left = perCrate.map((targets) => targets.filter((t) => !t.unless));
	return { kind: "unknown", under: { ways, found: joined(left) } };
}

/** What a path means that every crate of a file reads on its own. */
function joined(perCrate: Target[][]): Resolution {
	const resolved = perCrate.filter(
		(targets) => resolutionOf(targets).kind !== "unknown",
	);
	const all = resolved.flat();
	// "Outside" says that no crate has it in the repo, so no crate may be in doubt.
	if (
		resolved.length < perCrate.length &&
		all.every((t) => t.kind === "outside")
	)
		return { kind: "unknown" };
	return resolutionOf(all);
}
