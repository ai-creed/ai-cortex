import { TEST_ATTRIBUTES } from "./attributes.js";
import type { Crate } from "./cargo.js";
import { heldInEach } from "./conditions.js";
import { type Decl, type FileDecls, isFunction } from "./declarations.js";
import { readBlocksAgain, readGenerated } from "./macro-calls.js";
import {
	type FilesNamed,
	KEYWORD_SEGMENTS,
	mayGenerate,
	type ModuleGraph,
	modulesAt,
	type Namespace,
	type PathAnswer,
	placeOf,
	type Resolution,
	type Scope,
	type Target,
} from "./module-graph.js";
import { localBlocks, resolveImports } from "./module-imports.js";
import {
	blockBrings,
	type Brings,
	casesUnder,
	declsNamed,
	isAbsent,
	isAttributeOfStd,
	isOurs,
	leavesRepo,
	leftUnder,
	resolveSegments,
	unique,
} from "./module-lookup.js";
import { buildTree } from "./module-tree.js";
import { filesNamed } from "./unread-files.js";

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
	canSee,
	outsideImports,
	repoTraitsIn,
	traitScope,
} from "./module-traits.js";
export { PRELUDE_TRAITS } from "./prelude.js";

/** `named`: what the files name, if that is known from an earlier graph of them. */
export function buildModules(
	crates: Crate[],
	files: ReadonlyMap<string, FileDecls>,
	named?: FilesNamed | null,
): ModuleGraph {
	const graph = buildTree(crates, files);
	graph.named = named ?? filesNamed(graph, crates);
	graph.hasUnread = graph.named.mayBeOther;
	readGenerated(graph);
	resolveImports(graph);
	graph.frozen = true;
	readBlocksAgain(graph);
	for (const module of graph.modules)
		module.testsOfStd = new Set(
			TEST_ATTRIBUTES.filter((name) => isAttributeOfStd(graph, module, name)),
		);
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

/** Whether a macro in the innermost block of `scope` may define `name` beside the `use` lines there. */
export const innermostMakes = (
	graph: ModuleGraph,
	scope: Scope,
	name: string,
	ns: "type" | "value",
): boolean =>
	modulesAt(graph, scope.file, scope.modPath).some((module) =>
		mayGenerate(localBlocks(graph, module, scope.locals)[0], name, ns),
	);

/** The repo declarations that a path may mean as a value, whatever doubt there is about which. */
export const mayName = (
	graph: ModuleGraph,
	{ file, modPath, locals }: Scope,
	path: readonly string[],
): Decl[] =>
	modulesAt(graph, file, modPath).flatMap((module) => {
		const blocks = localBlocks(graph, module, locals).map((block) =>
			block.generated ? { ...block, generated: null } : block,
		);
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
 * The names of the repo functions that a call by `path` may mean, whatever doubt there is about which: the originals
 * behind an alias, and the written name when a function has it.
 */
export const mayCall = (
	graph: ModuleGraph,
	scope: Scope,
	path: readonly string[],
): string[] => [
	...new Set(
		mayName(graph, scope, path)
			.filter(isFunction)
			.map((d) => d.name),
	),
];

const written = new WeakMap<ModuleGraph, ReadonlySet<string>>();

/** The names behind the word `mod` anywhere in the repo, also in a macro. `$` or `#`: a macro makes one up. */
export function writtenModules(graph: ModuleGraph): ReadonlySet<string> {
	let found = written.get(graph);
	if (!found) {
		found = new Set(
			[...graph.files.values()].flatMap(({ source }) =>
				Array.from(
					source.matchAll(/\bmod\s+(?:r#)?([$#]|\w+)/gu),
					([, name]) => name,
				),
			),
		);
		written.set(graph, found);
	}
	return found;
}

/**
 * Whether a path without an answer may start in the repo. If not, it only lacks one because a macro could bring anything,
 * and starts with a crate that the manifest does not list.
 */
export function mayStartInRepo(
	graph: ModuleGraph,
	scope: Scope,
	path: readonly string[],
): boolean {
	const [head] = path;
	if (path.length < 2 || KEYWORD_SEGMENTS.has(head)) return true;
	const modules = writtenModules(graph);
	if ([head, "$", "#"].some((name) => modules.has(name))) return true;
	const { kind } = resolvePath(graph, scope, [head], "type");
	return kind !== "unknown" && kind !== "outside";
}

function resolutionOf(targets: Target[], ns: "type" | "value"): Resolution {
	// What stands in front of a target does not make it another one.
	const list = unique(
		targets.map((t) => (t.unless ? { ...t, unless: undefined } : t)),
	);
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
	// A call of any of them leaves the repo, but as types they have not one `impl` in common.
	if (first?.kind === "outside" && ns === "value" && leavesRepo(list))
		return { kind: "outside", path: ["", first.path.at(-1)!] };
	if (first && list.every((t) => t.kind === "body"))
		return { kind: "body", items: list.map((t) => t.item) };
	return list.every(isAbsent)
		? { kind: "unknown", absent: true }
		: { kind: "unknown" };
}

export function resolvePath(
	graph: ModuleGraph,
	scope: Scope,
	segments: readonly string[],
	ns: "type" | "value",
): Resolution {
	const key = `${ns}\0${segments.join("\0")}\0\0${placeOf(scope)}`;
	let answer = graph.paths.get(key);
	if (!answer) {
		answer = readPath(graph, scope, segments, ns);
		graph.paths.set(key, answer);
	}
	const { always, readings, under } = answer;
	if (!readings) return always;
	const all = heldInEach(graph, scope);
	const held = all.map((h) => h.key).join("\0\0");
	let decided = under.get(held);
	if (!decided) {
		const left = readings.map((r, i) => leftUnder(r, () => all[i]));
		decided = joined(left, ns);
		// With nothing left the code cannot be there, or something was not seen.
		if (decided.kind === "unknown" && left.some((r) => r.length > 0))
			decided = always;
		under.set(held, decided);
	}
	return decided;
}

/** All that a path may mean for the code of `scope`, where it is compiled. */
export function meaningsOf(
	graph: ModuleGraph,
	scope: Scope,
	segments: readonly string[],
	ns: Namespace,
): Target[] {
	const held = heldInEach(graph, scope);
	const readings = modulesAt(graph, scope.file, scope.modPath).map(
		(module, i) => {
			const blocks = localBlocks(graph, module, scope.locals);
			const found = resolveSegments(
				graph,
				module,
				blocks,
				segments,
				ns,
				undefined,
				false,
			);
			return casesUnder(found, held[i]);
		},
	);
	const all = unique(readings.flat());
	if (readings.length < 2) return all;
	// Nothing tells of which of the modules a condition is.
	return all.map((t) => ({ ...t, only: undefined, unless: undefined }));
}

/** Whether more than one item of the repo may be meant. Those that share a key count as one. */
const isAmbiguous = (found: Resolution): boolean =>
	found.kind === "decls" &&
	found.decls.some((decl) => decl.key !== found.decls[0].key);

function readPath(
	graph: ModuleGraph,
	scope: Scope,
	segments: readonly string[],
	ns: "type" | "value",
): PathAnswer {
	const readings = modulesAt(graph, scope.file, scope.modPath).map((module) =>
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
	const found = joined(readings, ns);
	const all = readings.flat();
	const isOpen = found.kind === "unknown" || isAmbiguous(found);
	const depends =
		(isOpen && all.some((t) => t.only || t.unless)) ||
		(all.length > 0 && all.every((t) => t.unless));
	return {
		always:
			found.kind === "unknown" && all.some(isOurs)
				? { kind: "unknown", mayBeOurs: true }
				: found,
		readings: depends ? readings : null,
		under: new Map(),
	};
}

/** What a path means that each module of a file, in one crate or several, reads on its own. */
function joined(
	readings: readonly Target[][],
	ns: "type" | "value",
): Resolution {
	const read = readings.filter((targets) => !targets.every(isAbsent));
	const all = read.flat();
	// "Outside" says that no crate has it in the repo, so none may lack it.
	if (all.length > 0 && read.length < readings.length && leavesRepo(all))
		return { kind: "unknown" };
	return resolutionOf(all, ns);
}
