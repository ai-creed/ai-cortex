import type { ImportEdge } from "../models.js";
import { blocksAround } from "./blocks.js";
import { heldAt, oneHolds } from "./conditions.js";
import type { UseDecl } from "./declarations.js";
import {
	type Entry,
	type Import,
	type LocalBlock,
	type Module,
	type ModuleGraph,
	NAMESPACES,
} from "./module-graph.js";
import { blocksSeenBy, localBlocks } from "./module-imports.js";
import {
	anchor,
	crateNamed,
	hasNone,
	implTypes,
	resolveFirst,
	useBase,
} from "./module-lookup.js";

const childModules = (module: Module, name: string): Entry[] =>
	(module.items.get(name) ?? []).filter(
		({ target }) => target.kind === "module",
	);

/**
 * The deepest module that the path of a `use` names. The first name is looked up as in any path; after it only the
 * modules declared in one another are followed, so that the edge does not go behind a re-export. Where `cfg` gives a name
 * several modules, the path ends in each on its own, and one that has nothing of the next name is passed over. The path
 * also ends in a module that may have something else of the next name where `cfg` leaves out the one declared there.
 */
function namedModules(
	graph: ModuleGraph,
	module: Module,
	use: UseDecl,
	blocks: readonly LocalBlock[],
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
			resolveFirst(graph, from, blocks, {
				name: segments[0],
				ns: "type",
				length: segments.length,
				exclude,
				inUse: true,
			}));
	let modules = targets.flatMap((t) => (t.kind === "module" ? [t.module] : []));
	const held = heldAt(graph, module, use.node.startIndex);
	const ended: Module[] = [];
	for (let i = start?.next ?? 1; i < segments.length; i++) {
		const name = segments[i];
		const deeper = modules.map((m) => childModules(m, name));
		if (deeper.every((children) => children.length === 0)) break;
		const isLast = i === segments.length - 1 && !use.glob && !use.onlyType;
		const spaces = isLast ? NAMESPACES : (["type"] as const);
		ended.push(
			...modules.filter((m, j) => {
				const ways = deeper[j].map(({ conditions }) => conditions);
				// The line does not compile without the modules on its path. Each condition is marked by whose it is, so one
				// that another crate decides for itself never holds here.
				const both = held.of.hold([...held.conditions, ...m.held.conditions]);
				const known = deeper[j].map(({ target }) => target);
				return (
					!oneHolds(both, ways) && !hasNone(graph, m, name, spaces, from, known)
				);
			}),
		);
		modules = deeper
			.flat()
			.flatMap(({ target }) =>
				target.kind === "module" ? [target.module] : [],
			);
	}
	return [...ended, ...modules];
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
		const file = graph.files.get(module.file)!;
		for (const use of file.localUses) {
			if (use.modPath.join(".") !== key) continue;
			const around = blocksAround(file, use.node);
			const blocks = localBlocks(graph, module, around);
			const seen = blocksSeenBy(module, use, blocks);
			reach(namedModules(graph, module, use, seen, undefined));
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
