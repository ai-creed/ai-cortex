import type { Crate } from "./cargo.js";
import type { FileDecls, UseDecl } from "./declarations.js";
import {
	type ModuleGraph,
	modulesAt,
	placeOf,
	type Resolution,
	type Scope,
	type Target,
} from "./module-graph.js";
import { localImports, resolveImports } from "./module-imports.js";
import { mayBring, resolveSegments, unique } from "./module-lookup.js";
import { buildTree } from "./module-tree.js";

export { importEdges, setContainers } from "./module-edges.js";
export { placeOf } from "./module-graph.js";
export type {
	ModuleGraph,
	Resolution,
	Scope,
	TraitName,
} from "./module-graph.js";
export { canSee, outsideImports, traitScope } from "./module-traits.js";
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

/** Whether the glob `use` of a body may bring a value called `name`, which then hides a variable of an outer block. */
export function globMayBring(
	graph: ModuleGraph,
	scope: Scope,
	use: UseDecl,
	name: string,
): boolean {
	return modulesAt(graph, scope.file, scope.modPath).some((module) =>
		localImports(graph, module, scope.locals).some(
			(imp) => imp.use === use && mayBring(graph, module, imp, name),
		),
	);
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
	return found;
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
			localImports(graph, module, scope.locals),
			segments,
			ns,
			undefined,
			false,
		),
	);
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
