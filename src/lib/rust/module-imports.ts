import type { UseDecl } from "./declarations.js";
import {
	type BodyBlock,
	type Import,
	type LocalBlock,
	type Module,
	type ModuleGraph,
	type Namespace,
	NAMESPACES,
	type Target,
	TOO_MANY,
	UNKNOWN,
} from "./module-graph.js";
import {
	crateNamed,
	isOutsideModule,
	resolveSegments,
	startsAtRoot,
	useBase,
} from "./module-lookup.js";
import { conditionsOf, importOf } from "./module-tree.js";

const MAX_ROUNDS = 20;

const signature = (targets: Target[] | null): string =>
	(targets ?? [])
		.map((t) =>
			t.kind === "decl"
				? `d${t.decl.file}:${t.decl.node.startIndex}`
				: t.kind === "module"
					? `m${t.module.id}`
					: t.kind === "outside"
						? `o${t.path.join("::")}`
						: t.kind === "body"
							? `b${t.item.startIndex}`
							: "u",
		)
		.join(",") + (targets ? "" : "?");

/** Resolves an import again, and gives the namespaces in which that changed what it brings. */
function settle(
	imp: Import,
	resolve: (ns: Namespace) => Target[],
): Namespace[] {
	return NAMESPACES.filter((ns) => {
		const before = signature(imp[ns]);
		imp[ns] = imp.use.glob && ns !== "type" ? [] : resolve(ns);
		return before !== signature(imp[ns]);
	});
}

/**
 * Imports depend on each other in any order and in cycles, so they are resolved again until nothing changes. `round`
 * resolves each once, and gives those that changed.
 */
function untilSettled(round: () => [Import, Namespace[]][]): void {
	let unsettled: [Import, Namespace[]][] = [];
	for (let i = 0; i < MAX_ROUNDS; i++) {
		unsettled = round();
		if (unsettled.length === 0) return;
	}
	// A name can be settled as a type while its value goes on changing.
	for (const [imp, changing] of unsettled)
		for (const ns of changing) imp[ns] = [UNKNOWN];
}

export function resolveImports(graph: ModuleGraph): void {
	untilSettled(() =>
		graph.modules.flatMap((module) =>
			module.imports.flatMap((imp): [Import, Namespace[]][] => {
				const changed = settle(imp, (ns) => resolveUse(graph, module, imp, ns));
				return changed.length > 0 ? [[imp, changed]] : [];
			}),
		),
	);
}

/**
 * Whether an import brings what an outside crate calls by its own name, such as `anyhow::anyhow`. rustc accepts
 * `use anyhow::{anyhow, Context}` either way: a module or a type would hide the crate from `Context`, a macro or a
 * function does not. Crates give their name to a macro or a function, so the crate stays visible. Both readings leave
 * the repo, so this never makes a link.
 */
function hasNameOfItsCrate(
	graph: ModuleGraph,
	module: Module,
	{ name }: Import,
	target: Target,
): boolean {
	if (
		name === null ||
		target.kind !== "outside" ||
		target.path.at(-1) !== name ||
		isOutsideModule(target.path)
	)
		return false;
	const crate = crateNamed(graph, module.crate, name);
	if (crate && crate.kind !== "outside") return false;
	return target.path[0] === (crate?.path[0] ?? name);
}

/** What an import brings into a namespace in which its path means `targets`. */
function broughtBy(
	graph: ModuleGraph,
	module: Module,
	imp: Import,
	ns: Namespace,
	targets: Target[],
): Target[] {
	if (targets.every((t) => t.kind === "unknown" && t !== TOO_MANY)) return [];
	return ns === "type"
		? targets.filter((t) => !hasNameOfItsCrate(graph, module, imp, t))
		: targets;
}

function resolveUse(
	graph: ModuleGraph,
	module: Module,
	imp: Import,
	ns: Namespace,
): Target[] {
	const { path: segments } = imp.use;
	if (imp.externCrate && segments[0] === "") {
		const found = crateNamed(graph, module.crate, segments[1]);
		return [
			found ??
				(module.crate.crate
					? { kind: "outside", path: [segments[1]] }
					: UNKNOWN),
		];
	}
	const targets = resolveSegments(
		graph,
		useBase(module, segments),
		[],
		segments,
		ns,
		imp,
		true,
	);
	return broughtBy(graph, module, imp, ns, targets);
}

/** What the path of the `use` line `use`, in the innermost of `blocks`, can start with: the line does not see itself. */
export function blocksSeenBy(
	module: Module,
	use: UseDecl,
	[own, ...around]: readonly LocalBlock[],
): LocalBlock[] {
	if (startsAtRoot(module, use.path) || !own) return [];
	const others = own.imports.filter((imp) => imp.use !== use);
	return [{ ...own, imports: others }, ...around];
}

/** The blocks of a function body, from the inside out, with their `use` lines resolved in the module around it. */
export function localBlocks(
	graph: ModuleGraph,
	module: Module,
	locals: readonly BodyBlock[],
): LocalBlock[] {
	const [block, ...outer] = locals;
	if (!block) return [];
	const key = `${module.id}\0${locals.map(({ start }) => start)}`;
	const known = graph.blocks.get(key);
	if (known) return known;

	const { source } = graph.files.get(module.file)!;
	const imports = block.uses.map(({ use, gated }) =>
		importOf(use, gated ? conditionsOf(use.node, source, true) : []),
	);
	const blocks = [
		{ items: block.items, imports },
		...localBlocks(graph, module, outer),
	];
	const resolve = (imp: Import, ns: Namespace): Target[] => {
		const targets = resolveSegments(
			graph,
			useBase(module, imp.use.path),
			blocksSeenBy(module, imp.use, blocks),
			imp.use.path,
			ns,
			undefined,
			true,
		);
		return broughtBy(graph, module, imp, ns, targets);
	};
	// They may name each other in any order, so each round sees what the one before found.
	untilSettled(() =>
		imports.flatMap((imp): [Import, Namespace[]][] => {
			const changed = settle(imp, (ns) => resolve(imp, ns));
			return changed.length > 0 ? [[imp, changed]] : [];
		}),
	);
	graph.blocks.set(key, blocks);
	return blocks;
}
