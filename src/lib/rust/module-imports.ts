import { untold } from "./cfg.js";
import { conditionsOf, heldAt } from "./conditions.js";
import type { UseDecl } from "./declarations.js";
import {
	ABSENT,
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
	describe,
	isAbsent,
	isLikelyAbsent,
	isOnlyValue,
	leftUnder,
	resolveSegments,
	startsAtRoot,
	useBase,
	withoutConditions,
} from "./module-lookup.js";
import { isOutsideModule, outsideIn } from "./module-outside.js";
import { importOf } from "./module-tree.js";

// How often what an import brings may change. Only imports that depend on themselves go on for ever.
const MAX_CHANGES = 32;

// After that it is no longer known under which `cfg` it is there, which can change for longer than what it is.
const MAX_CHANGES_OF_CFG = 8;

const signature = (targets: readonly Target[] | null): string =>
	targets
		? targets
				.map((t) => {
					const only = t.only ? JSON.stringify(t.only) : "";
					const cases = t.kind === "outside" && t.cases;
					return `${describe(t)}${only}${cases ? `(${signature(cases)})` : ""}`;
				})
				.join(",")
		: "?";

/** An import, and how to find what it brings into a namespace while others may still change. */
type Pending = {
	imp: Import;
	module: Module;
	resolve: (ns: Namespace) => Target[];
	changes: Record<Namespace, number>; // how often it changed; Infinity when it was given up
	readers: Set<number>; // the places in the list of those that read it
};

/** `targets` with a condition of its own, which stays the same, for each that is not always there. */
function withoutCfg({ imp, module }: Pending, targets: Target[]): Target[] {
	const line = `${module.id} ${imp.use.node.startIndex} ${imp.name}`;
	return targets.map((target) => {
		const t =
			target.kind === "outside" && target.cases
				? { ...target, cases: withoutConditions(target.cases) }
				: target;
		return t.only ? { ...t, only: [[untold(`${line} ${describe(t)}`)]] } : t;
	});
}

/** Resolves an import again, and gives the namespaces in which that changed what it brings. */
function settle(pending: Pending): Namespace[] {
	const { imp, resolve, changes } = pending;
	return NAMESPACES.filter((ns) => {
		if (changes[ns] === Infinity) return false;
		const before = signature(imp[ns]);
		const { mayBeType } = imp;
		const wasAbsent = imp.absent[ns];
		const bringsNone = ns !== "type" && (imp.use.glob || imp.use.onlyType);
		if (bringsNone) imp.absent[ns] = true;
		const found = bringsNone ? [] : resolve(ns);
		imp[ns] =
			changes[ns] > MAX_CHANGES_OF_CFG ? withoutCfg(pending, found) : found;
		return (
			before !== signature(imp[ns]) ||
			mayBeType !== imp.mayBeType ||
			wasAbsent !== imp.absent[ns]
		);
	});
}

/**
 * Imports depend on each other in any order and in cycles, so each is resolved again when one that it read has changed.
 */
function settleAll(
	graph: ModuleGraph,
	imports: readonly Pick<Pending, "imp" | "module" | "resolve">[],
): void {
	const list = imports.map(
		(entry): Pending => ({
			...entry,
			changes: { type: 0, value: 0, macro: 0 },
			readers: new Set(),
		}),
	);
	const placeOf = new Map(list.map(({ imp }, i) => [imp, i]));
	const stale = new Set(list.keys());
	const addReaders = (entry: Pending): void => {
		for (const reader of entry.readers) stale.add(reader);
	};
	/** The imports of a cycle change equally often, so none of them has a meaning when one goes on for ever. */
	const giveUp = (ns: Namespace): void => {
		for (const entry of list) {
			const { imp, changes } = entry;
			if (changes[ns] === Infinity || changes[ns] <= MAX_CHANGES / 2) continue;
			changes[ns] = Infinity;
			imp[ns] = [UNKNOWN];
			addReaders(entry);
		}
	};
	while (stale.size > 0) {
		for (const i of [...stale].sort((a, b) => a - b)) {
			stale.delete(i);
			const read = new Set<Import>();
			graph.reading = read;
			const changed = settle(list[i]);
			graph.reading = null;
			for (const imp of read) {
				const place = placeOf.get(imp);
				if (place !== undefined) list[place].readers.add(i);
			}
			if (changed.length > 0) addReaders(list[i]);
			// A name can be settled as a type while its value goes on changing.
			for (const ns of changed)
				if (++list[i].changes[ns] > MAX_CHANGES) giveUp(ns);
		}
	}
}

export function resolveImports(graph: ModuleGraph): void {
	settleAll(
		graph,
		graph.modules.flatMap((module) =>
			module.imports.map((imp) => ({
				imp,
				module,
				resolve: (ns: Namespace) => resolveUse(graph, module, imp, ns),
			})),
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
	{ name, use }: Import,
	target: Target,
): boolean {
	if (
		name === null ||
		use.onlyType ||
		target.kind !== "outside" ||
		target.path.at(-1) !== name ||
		isOutsideModule(target.path)
	)
		return false;
	const crate = crateNamed(graph, module.crate, name);
	if (crate && crate.kind !== "outside") return false;
	return target.path[0] === (crate?.path[0] ?? name);
}

/**
 * The same for a crate of the repo, as in `use app::{app, go}`, where the crate has a function `app` and a macro whose
 * rules are not read.
 */
function hasNameOfItsLibrary(
	graph: ModuleGraph,
	module: Module,
	{ name, use }: Import,
): boolean {
	const [head, ...rest] = use.path.filter((segment) => segment !== "");
	if (name === null || use.onlyType || head !== name || rest.join() !== name)
		return false;
	const crate = crateNamed(graph, module.crate, name);
	return (
		crate?.kind === "module" && isOnlyValue(graph, crate.module, name, module)
	);
}

/** What an import brings into a namespace in which its path means `targets`. */
function broughtBy(
	graph: ModuleGraph,
	module: Module,
	imp: Import,
	ns: Namespace,
	meant: Target[],
): Target[] {
	const left = meant.flatMap(
		(t) => (t.kind === "outside" ? outsideIn(t, ns, module) : t) ?? [],
	);
	const targets = left.length > 0 || meant.length === 0 ? left : [ABSENT];
	imp.absent[ns] =
		targets.every(isAbsent) || (targets.every(isLikelyAbsent) && "likely");
	const isNothing = targets.every(
		(t) => t.kind === "unknown" && t !== TOO_MANY,
	);
	const brought = isNothing ? [] : targets;
	if (ns !== "type") return brought;
	const types = brought.filter(
		(t) => !hasNameOfItsCrate(graph, module, imp, t),
	);
	imp.mayBeType =
		types.length < brought.length ||
		(isNothing && hasNameOfItsLibrary(graph, module, imp));
	return types;
}

/** The other crate that an `extern crate` line brings; null for a `use` line and for the crate itself. */
function crateOf(
	graph: ModuleGraph,
	{ crate }: Module,
	{ externCrate, use }: Import,
): Target | null {
	const [head, name] = use.path;
	if (!externCrate || head !== "") return null;
	return (
		crateNamed(graph, crate, name) ??
		(crate.crate ? { kind: "outside", path: [name] } : UNKNOWN)
	);
}

function resolveUse(
	graph: ModuleGraph,
	module: Module,
	imp: Import,
	ns: Namespace,
): Target[] {
	const { path: segments } = imp.use;
	const crate = crateOf(graph, module, imp);
	if (crate) return [crate];
	const targets = resolveSegments(
		graph,
		useBase(module, segments),
		[],
		segments,
		ns,
		imp,
		true,
	);
	const left = leftUnder(targets, () =>
		module.crate.conditions.hold([...module.conditions, ...imp.conditions]),
	);
	return broughtBy(graph, module, imp, ns, left);
}

/** What the path of the `use` line `use`, in the innermost of `blocks`, can start with: the line does not see itself. */
export function blocksSeenBy(
	module: Module,
	use: UseDecl,
	[own, ...around]: readonly LocalBlock[],
): LocalBlock[] {
	if (startsAtRoot(module, use.path) || !own) return [];
	const imports = own.imports.filter((imp) => imp.use !== use);
	const { generated } = own;
	// What it brings is not known yet, so it counts as taking its name.
	const taken = own.imports.find((imp) => imp.use === use && !use.glob);
	const alone = new Set(generated?.alone);
	if (taken?.conditions.length === 0 && alone.delete(taken.name ?? ""))
		return [
			{ ...own, imports, generated: { ...generated!, alone } },
			...around,
		];
	return [{ ...own, imports }, ...around];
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
	const { conditions } = module.crate;
	const imports = block.uses.map(({ use, gated }) =>
		importOf(
			use,
			gated ? conditions.own(conditionsOf(use.node, source, true)) : [],
		),
	);
	const blocks = [
		{ items: block.items, generated: block.generated, imports },
		...localBlocks(graph, module, outer),
	];
	const resolve = (imp: Import, ns: Namespace): Target[] => {
		const crate = crateOf(graph, module, imp);
		if (crate) return [crate];
		const targets = resolveSegments(
			graph,
			useBase(module, imp.use.path),
			blocksSeenBy(module, imp.use, blocks),
			imp.use.path,
			ns,
			undefined,
			true,
		);
		const left = leftUnder(targets, () =>
			heldAt(graph, module, imp.use.node.startIndex),
		);
		return broughtBy(graph, module, imp, ns, left);
	};
	settleAll(
		graph,
		imports.map((imp) => ({
			imp,
			module,
			resolve: (ns) => resolve(imp, ns),
		})),
	);
	graph.blocks.set(key, blocks);
	return blocks;
}
