import type { ImportEdge } from "../models.js";
import type { UseDecl } from "./declarations.js";
import type { Import, Module, ModuleGraph } from "./module-graph.js";
import { localImports } from "./module-imports.js";
import {
	anchor,
	crateNamed,
	implTypes,
	resolveFirst,
	useBase,
} from "./module-lookup.js";

const childModules = (module: Module, name: string): Module[] =>
	(module.items.get(name) ?? []).flatMap((entry) =>
		entry.target.kind === "module" ? [entry.target.module] : [],
	);

/**
 * The deepest module that the path of a `use` names. The first name is looked up as in any path; after it only the
 * modules declared in one another are followed, so that the edge does not go behind a re-export.
 */
function namedModules(
	graph: ModuleGraph,
	module: Module,
	use: UseDecl,
	block: readonly Import[],
	exclude: Import | undefined,
): Module[] {
	const segments = use.path;
	const from = useBase(module, segments);
	// `extern crate` names a crate, and would find itself in the root of an edition 2015 crate.
	const external = exclude?.externCrate && segments[0] === "";
	const start = external
		? { targets: [], next: 2 }
		: anchor(graph, from, segments, "type", exclude);
	const crate = external ? crateNamed(graph, module.crate, segments[1]) : null;
	const targets = crate
		? [crate]
		: (start?.targets ??
			resolveFirst(
				graph,
				from,
				block,
				segments[0],
				"type",
				segments.length,
				exclude,
				true,
			));
	let modules = targets.flatMap((t) => (t.kind === "module" ? [t.module] : []));
	for (let i = start?.next ?? 1; i < segments.length; i++) {
		const deeper = modules.flatMap((m) => childModules(m, segments[i]));
		if (deeper.length === 0) break;
		modules = deeper;
	}
	return modules;
}

/** One edge per file that a file reaches by `use` or `mod`. */
export function importEdges(graph: ModuleGraph): ImportEdge[] {
	const edges = new Map<string, ImportEdge>();
	const add = (from: string, to: string): void => {
		if (from !== to) edges.set(`${from}\0${to}`, { from, to });
	};
	for (const { from, to } of graph.modEdges) add(from, to);
	for (const module of graph.modules) {
		if (!module.crate.crate) continue;
		const key = module.modPath.join(".");
		const reach = (modules: Module[]): void => {
			for (const target of modules) add(module.file, target.file);
		};
		for (const imp of module.imports)
			reach(namedModules(graph, module, imp.use, [], imp));
		const locals = graph.files
			.get(module.file)!
			.localUses.filter((use) => use.modPath.join(".") === key);
		for (const use of locals) {
			// The `use` lines of its own block and of the blocks around it.
			const around = locals.filter((other) => {
				const block = other.node.parent!;
				return (
					other !== use &&
					block.startIndex <= use.node.startIndex &&
					block.endIndex >= use.node.endIndex
				);
			});
			const block = localImports(graph, module, around);
			reach(namedModules(graph, module, use, block, undefined));
		}
	}
	return [...edges.values()];
}

/** Names the container of the members whose `impl` writes its type in a way that the file alone does not show. */
export function setContainers(graph: ModuleGraph): void {
	for (const file of graph.files.values()) {
		for (const impl of file.impls) {
			const [type, ...others] = implTypes(graph, file, impl);
			if (!type || others.length > 0 || type.file !== file.file) continue;
			for (const member of impl.members) {
				member.symbol.containerQualifiedName ??= type.symbol.qualifiedName;
			}
		}
	}
}
