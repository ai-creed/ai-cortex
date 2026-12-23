import { withFeatures } from "./cfg.js";
import type { Decl } from "./declarations.js";
import {
	type BodyBlock,
	type Import,
	type Module,
	type ModuleGraph,
	modulesAt,
	type Scope,
	type Target,
	type TraitName,
} from "./module-graph.js";
import { localBlocks } from "./module-imports.js";
import {
	conditionsFor,
	isUnresolved,
	leftUnder,
	visible,
} from "./module-lookup.js";
import {
	PRELUDE_TRAIT_MODULES,
	PRELUDE_TRAITS,
	STD_CRATES,
} from "./prelude.js";

/** An import in effect in a scope that can matter for traits or leads out of the repo. */
type Brought = { conditional: boolean } & (
	| { decl: Decl }
	| { path: readonly string[]; glob: boolean }
	// `silent`: an item macro that brings no import. A trait of std is still doubted beside it.
	| { unresolved: true; silent?: true }
);

/** Whether code in `scope` may name a method or field with this visibility. */
export function canSee(
	graph: ModuleGraph,
	scope: Scope,
	item: {
		file: string;
		modPath: readonly string[];
		visibility: Decl["visibility"];
	},
): boolean {
	if (item.visibility === "pub") return true;
	const owners = modulesAt(graph, item.file, item.modPath);
	return modulesAt(graph, scope.file, scope.modPath).some((viewer) =>
		owners.some((owner) => visible(viewer, item.visibility, owner)),
	);
}

/** The traits and outside paths that the imports of `scope` bring, through repo globs, in source order. */
function broughtInto(
	graph: ModuleGraph,
	scope: Module,
	locals: readonly BodyBlock[],
	held: ReadonlySet<string>,
): Brought[] {
	const gates = (conditions: readonly string[]): boolean =>
		conditions.some((c) => !held.has(c));
	const found: Brought[] = [];
	let seen = new Set<string>();
	/** `own`: the names beside the imports, which hide those that a glob brings. */
	const follow = (
		imports: readonly Import[],
		own: ReadonlySet<string>,
		at: Module,
		viewer: Module,
		shadowed: ReadonlySet<string>,
		conditional: boolean,
	): void => {
		for (const imp of imports) {
			if (at !== scope && !visible(viewer, imp.use.visibility, at)) continue;
			const under = (target: Target): boolean =>
				conditional || gates(conditionsFor(imp, target));
			const types = leftUnder([...(imp.type ?? [])], () => [...held]);
			const uncertain = conditional || gates(imp.conditions);
			const unresolved = (): void => {
				found.push({ unresolved: true, conditional: uncertain });
			};
			if (isUnresolved(imp)) {
				unresolved();
			} else if (!imp.use.glob) {
				for (const target of types) {
					if (target.kind === "unknown") unresolved();
					else if (target.kind === "outside")
						found.push({
							path: target.path,
							glob: false,
							conditional: under(target),
						});
					else if (
						target.kind === "decl" &&
						target.decl.kind === "interface" &&
						!(imp.name && shadowed.has(imp.name))
					)
						found.push({ decl: target.decl, conditional: under(target) });
				}
				// An outside import has a value half as well, which names the same thing.
				if (!imp.type?.length)
					for (const target of imp.value ?? []) {
						if (target.kind === "outside")
							found.push({
								path: target.path,
								glob: false,
								conditional: uncertain,
							});
					}
			} else {
				for (const source of types) {
					if (source.kind === "module") {
						const names = new Set([...shadowed, ...own]);
						for (const other of imports) {
							if (other.name && other.type?.length) names.add(other.name);
						}
						walk(source.module, at, names, under(source));
					} else if (source.kind === "outside") {
						found.push({
							path: source.path,
							glob: true,
							conditional: under(source),
						});
					} else if (source.kind === "unknown") {
						unresolved();
					}
				}
			}
		}
	};
	const walk = (
		at: Module,
		viewer: Module,
		shadowed: ReadonlySet<string>,
		conditional: boolean,
	): void => {
		const key = `${at.id}:${viewer.id}:${conditional}`;
		if (seen.has(key)) return;
		seen.add(key);
		const own = new Set<string>();
		for (const [name, entries] of at.items) {
			if (entries.some((e) => e.type)) own.add(name);
			for (const entry of entries) {
				if (
					entry.target.kind === "decl" &&
					entry.target.decl.kind === "interface" &&
					!shadowed.has(name) &&
					visible(viewer, entry.visibility, at)
				)
					found.push({
						decl: entry.target.decl,
						conditional: conditional || gates(entry.conditions),
					});
			}
		}
		follow(at.imports, own, at, viewer, shadowed, conditional);
		if (at.mayImport) found.push({ unresolved: true, conditional });
		else if (at.unlisted)
			found.push({ unresolved: true, conditional, silent: true });
	};
	// The traits of every block around are in scope, and the names of a block hide only what its own globs bring.
	for (const { items, imports, generated } of localBlocks(
		graph,
		scope,
		locals,
	)) {
		if (generated?.imports)
			found.push({ unresolved: true, conditional: false });
		const own = [...items].filter(([, item]) => item.type.length > 0);
		const names = new Set(own.map(([name]) => name));
		follow(imports, names, scope, scope, new Set(), false);
		seen = new Set();
	}
	walk(scope, scope, new Set(), false);
	return found;
}

/** A scope and the `cfg` predicates that the code in it is under. */
export type CallScope = Scope & { conditions?: ReadonlySet<string> };

const kept = new WeakMap<ModuleGraph, Map<string, Brought[]>>();

const NONE: ReadonlySet<string> = new Set();

/** `broughtInto` for the code of a scope, which is under the `cfg` of its module too. */
function broughtTo(
	graph: ModuleGraph,
	module: Module,
	{ locals, conditions = NONE }: CallScope,
): Brought[] {
	let found = kept.get(graph);
	if (!found) {
		found = new Map();
		kept.set(graph, found);
	}
	const key = `${module.id}\0${locals.map((block) => block.start)}\0${[...conditions].sort()}`;
	let brought = found.get(key);
	if (!brought) {
		const held = withFeatures(
			[...module.conditions, ...conditions],
			module.crate.crate?.features,
		);
		brought = broughtInto(graph, module, locals, held);
		found.set(key, brought);
	}
	return brought;
}

/** The repo traits that may be in scope. `any`: an import that cannot be read may bring one that is not listed. */
export function repoTraitsIn(
	graph: ModuleGraph,
	scope: CallScope,
): { decls: Decl[]; any: boolean } {
	const decls = new Set<Decl>();
	let any = false;
	for (const module of modulesAt(graph, scope.file, scope.modPath))
		for (const brought of broughtTo(graph, module, scope)) {
			if ("decl" in brought) decls.add(brought.decl);
			else if ("unresolved" in brought) any ||= !brought.silent;
		}
	return { decls: [...decls], any };
}

/** Two std paths name one trait when the last names are equal and so are the modules, `prelude` standing for any. */
function sameTrait(a: readonly string[], b: readonly string[]): boolean {
	if (!STD_CRATES.has(a[0]) || !STD_CRATES.has(b[0]))
		return a.join("::") === b.join("::");
	return (
		a.at(-1) === b.at(-1) &&
		(a[1] === b[1] || a[1] === "prelude" || b[1] === "prelude")
	);
}

function traitIn(
	graph: ModuleGraph,
	module: Module,
	scope: CallScope,
	trait: TraitName,
): "in" | "out" | "unknown" {
	let unsure = false;
	if ("path" in trait && STD_CRATES.has(trait.path[0])) {
		const name = trait.path.at(-1)!;
		const since = PRELUDE_TRAITS.get(name);
		const prelude = since
			? ["std", PRELUDE_TRAIT_MODULES.get(name)!, name]
			: null;
		if (prelude && sameTrait(trait.path, prelude)) {
			const { crate, noStd } = module.crate;
			const inEdition = since === "2015" || (crate && crate.edition >= since!);
			// A `no_std` crate has the prelude of core, without these two.
			const std = name === "ToOwned" || name === "ToString" ? noStd : "no";
			if (inEdition && std === "no") return "in";
			unsure = std === "maybe" || !crate;
		}
	}
	for (const brought of broughtTo(graph, module, scope)) {
		let hit = false;
		if ("unresolved" in brought) {
			unsure = true;
		} else if ("decl" in brought) {
			hit = "decl" in trait && brought.decl.key === trait.decl.key;
		} else if ("path" in trait) {
			const std = STD_CRATES.has(brought.path[0]);
			if (brought.glob) {
				// A glob of std brings std only; one of a dependency may re-export anything.
				if (!std || STD_CRATES.has(trait.path[0])) unsure = true;
			} else if (sameTrait(brought.path, trait.path)) {
				hit = true;
			} else if (!std && brought.path.at(-1) === trait.path.at(-1)) {
				unsure = true;
			}
		}
		if (hit && !brought.conditional) return "in";
		if (hit) unsure = true;
	}
	return unsure ? "unknown" : "out";
}

export function traitScope(
	graph: ModuleGraph,
	scope: CallScope,
	trait: TraitName,
): "in" | "out" | "unknown" {
	const answers = new Set(
		modulesAt(graph, scope.file, scope.modPath).map((module) =>
			traitIn(graph, module, scope, trait),
		),
	);
	const [answer] = answers;
	return answers.size === 1 ? answer : "unknown";
}

/** The imports in effect in a scope that lead out of the repo; null for one that does not resolve. */
export function outsideImports(
	graph: ModuleGraph,
	scope: CallScope,
): Array<{ path: readonly string[]; glob: boolean } | null> {
	const found = new Map<
		string,
		{ path: readonly string[]; glob: boolean } | null
	>();
	for (const module of modulesAt(graph, scope.file, scope.modPath)) {
		for (const brought of broughtTo(graph, module, scope)) {
			if ("decl" in brought || ("silent" in brought && brought.silent))
				continue;
			const entry =
				"path" in brought ? { path: brought.path, glob: brought.glob } : null;
			found.set(JSON.stringify(entry), entry);
		}
	}
	return [...found.values()];
}
