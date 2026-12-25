import {
	allHold,
	type Held,
	heldUnder,
	type Verdict,
	whether,
	writtenAt,
} from "./conditions.js";
import type { Decl } from "./declarations.js";
import {
	addTo,
	type BodyBlock,
	conditionsIn,
	type Import,
	type LocalBlock,
	mayGenerate,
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
	hides,
	isTypeElsewhere,
	isUnresolved,
	leftUnder,
	visible,
} from "./module-lookup.js";
import { keyInDependency, keyInStd } from "./module-outside.js";
import {
	PRELUDE_TRAIT_MODULES,
	PRELUDE_TRAITS,
	STD_CRATES,
} from "./prelude.js";

/** An import in effect in a scope that can matter for traits or leads out of the repo. */
type Brought = {
	conditional: boolean;
	name?: string | null; // the one that it has there
} & (
	| { decl: Decl }
	| { path: readonly string[]; glob: false }
	| { path: readonly string[]; glob: true; shadowed: Hidden } // the names that hide what it brings
	| { unresolved: true }
);

/** The names that hide what a glob brings: "maybe" where a `cfg` or a macro decides over it. */
type Hidden = ReadonlyMap<string, Verdict>;

/** Stands for each name, where a macro may define any. */
const ANY_NAME = "*";

const isHidden = (by: Hidden, name: string): Verdict =>
	by.get(name) ?? by.get(ANY_NAME) ?? "no";

function hide(by: Map<string, Verdict>, name: string, verdict: Verdict): void {
	if (verdict === "yes" || (verdict === "maybe" && by.get(name) !== "yes"))
		by.set(name, verdict);
}

function hideMade(
	by: Map<string, Verdict>,
	place: Pick<Module, "generated" | "imports"> | LocalBlock,
): void {
	const { generated: made } = place;
	if (made?.any) hide(by, ANY_NAME, "maybe");
	for (const name of [...(made?.names ?? []), ...(made?.alone ?? [])])
		if (mayGenerate(place, name, "type")) hide(by, name, "maybe");
}

// More ways to one module than this leave open what it brings.
const MOST_WAYS = 16;

/** Of several traits that globs bring to one place under one name, rustc takes one, and it is open which. */
function doubtRivals(found: readonly Brought[], module: Module): void {
	const traits = new Map<string, Set<string>>();
	const keyOf = (path: readonly string[]): string | undefined =>
		keyInStd(path) ?? keyInDependency(module, path);
	for (const brought of found) {
		if (!brought.name || "unresolved" in brought) continue;
		const key = "decl" in brought ? brought.decl.key : keyOf(brought.path);
		if (!key) continue;
		const keys = traits.get(brought.name);
		if (keys) keys.add(key);
		else traits.set(brought.name, new Set([key]));
	}
	for (const brought of found)
		if ("shadowed" in brought)
			for (const [name, keys] of traits) {
				const key = keyOf([...brought.path, name]);
				if (key && isHidden(brought.shadowed, name) !== "yes") keys.add(key);
			}
	for (const brought of found)
		if (brought.name && (traits.get(brought.name)?.size ?? 0) > 1)
			brought.conditional = true;
}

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
	held: Held,
): Brought[] {
	const gates = (conditions: readonly string[]): boolean =>
		!allHold(held, conditions);
	const isOff = (conditions: readonly string[]): boolean =>
		conditions.length > 0 && whether([held], [conditions]) === "no";
	const found: Brought[] = [];
	type Way = { shadowed: Hidden; conditional: boolean };
	let seen = new Map<string, Way[]>();
	/** `own`: the names beside the imports, which hide those that a glob brings. */
	const follow = (
		imports: readonly Import[],
		own: Hidden,
		at: Module,
		viewer: Module,
		shadowed: Hidden,
		conditional: boolean,
	): void => {
		const names = new Map(shadowed);
		for (const [name, verdict] of own) hide(names, name, verdict);
		const ways = new Map<string, (readonly string[])[]>();
		for (const imp of imports) {
			const { name, type } = imp;
			if (!name || !type?.length) continue;
			const sure = type.filter((t) => hides(t, "type"));
			if (sure.length > 0) addTo(ways, name, conditionsIn(imp, "type", sure));
			if (sure.length === type.length) continue;
			const others = type.filter((t) => !sure.includes(t));
			if (!isOff(conditionsIn(imp, "type", others))) hide(names, name, "maybe");
		}
		for (const [name, all] of ways) hide(names, name, whether([held], all));
		for (const imp of imports) {
			if (at !== scope && !visible(viewer, imp.use.visibility, at)) continue;
			if (isOff(imp.conditions)) continue;
			const under = (target: Target): boolean =>
				conditional || gates(conditionsFor(imp, target));
			const types = leftUnder([...(imp.type ?? [])], () => held);
			const uncertain = conditional || gates(imp.conditions);
			const unresolved = (): void => {
				found.push({ unresolved: true, conditional: uncertain });
			};
			if (isUnresolved(imp)) {
				unresolved();
			} else if (!imp.use.glob) {
				const isNoTrait = at.imports === imports && isTypeElsewhere(at, imp);
				const { name } = imp;
				const hidden = name ? isHidden(shadowed, name) : "no";
				for (const target of types) {
					const conditional = under(target) || hidden === "maybe";
					if (target.kind === "unknown") unresolved();
					else if (hidden === "yes") continue;
					else if (target.kind === "outside" && !isNoTrait)
						found.push({ path: target.path, glob: false, name, conditional });
					else if (target.kind === "decl" && target.decl.kind === "interface")
						found.push({ decl: target.decl, name, conditional });
				}
				// An outside import has a value half as well, which names the same thing.
				if (!imp.type?.length && !imp.absent.type)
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
						walk(source.module, at, names, under(source));
					} else if (source.kind === "outside") {
						found.push({
							path: source.path,
							glob: true,
							shadowed: names,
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
		shadowed: Hidden,
		conditional: boolean,
	): void => {
		const key = `${at.id}:${viewer.id}`;
		const before = seen.get(key) ?? [];
		/** Whether an earlier way brings all that this one does. */
		const covers = (way: Way): boolean =>
			(conditional || !way.conditional) &&
			[...way.shadowed].every(
				([name, verdict]) =>
					shadowed.get(name) === "yes" || shadowed.get(name) === verdict,
			);
		if (before.some(covers)) return;
		if (before.length >= MOST_WAYS) {
			found.push({ unresolved: true, conditional: true });
			return;
		}
		seen.set(key, [...before, { shadowed, conditional }]);
		const own = new Map<string, Verdict>();
		hideMade(own, at);
		for (const [name, entries] of at.items) {
			const ways = entries.filter((e) => e.type).map((e) => e.conditions);
			if (ways.length > 0) hide(own, name, whether([held], ways));
			const hidden = isHidden(shadowed, name);
			for (const entry of entries) {
				if (
					entry.target.kind === "decl" &&
					entry.target.decl.kind === "interface" &&
					hidden !== "yes" &&
					visible(viewer, entry.visibility, at) &&
					!isOff(entry.conditions)
				)
					found.push({
						decl: entry.target.decl,
						name,
						conditional:
							conditional || hidden === "maybe" || gates(entry.conditions),
					});
			}
		}
		follow(at.imports, own, at, viewer, shadowed, conditional);
		if (at.unread || at.generated?.imports)
			found.push({ unresolved: true, conditional });
	};
	// The traits of every block around are in scope, and the names of a block hide only what its own globs bring.
	let start = 0;
	for (const block of localBlocks(graph, scope, locals)) {
		const { items, imports, generated } = block;
		if (generated?.imports)
			found.push({ unresolved: true, conditional: false });
		const own = new Map<string, Verdict>();
		hideMade(own, block);
		for (const [name, { type }] of items)
			if (type.length > 0)
				hide(own, name, type.some((t) => !t.gated) ? "yes" : "maybe");
		follow(imports, own, scope, scope, new Map(), false);
		seen = new Map();
		doubtRivals(found.slice(start), scope);
		start = found.length;
	}
	walk(scope, scope, new Map(), false);
	doubtRivals(found.slice(start), scope);
	return found;
}

const kept = new WeakMap<Held, Map<string, Brought[]>>();

/** `broughtInto` for the code of a module under what holds there. */
function broughtUnder(
	graph: ModuleGraph,
	module: Module,
	locals: readonly BodyBlock[],
	held: Held,
): Brought[] {
	let found = kept.get(held);
	if (!found) {
		found = new Map();
		kept.set(held, found);
	}
	const key = [module.id, ...locals.map((block) => block.start)].join();
	let brought = found.get(key);
	if (!brought) {
		brought = broughtInto(graph, module, locals, held);
		found.set(key, brought);
	}
	return brought;
}

/** What the imports bring to some code, for each module that its file is. */
type BroughtToEach = readonly (readonly Brought[])[];

const NO_MODULE: BroughtToEach = [];

const lists = new WeakMap<readonly Module[], Map<string, BroughtToEach>>();

/**
 * What the imports of a scope bring. The code of the same modules under the same attributes and in the same blocks gets
 * one list, so an answer that follows from it alone can be kept with the list.
 */
function broughtTo(
	graph: ModuleGraph,
	{ file, modPath, locals, at }: Scope,
): BroughtToEach {
	const modules = modulesAt(graph, file, modPath);
	if (modules.length === 0) return NO_MODULE;
	let found = lists.get(modules);
	if (!found) {
		found = new Map();
		lists.set(modules, found);
	}
	const written = writtenAt(graph, file, at);
	const blocks = locals.map((block) => block.start);
	const key = `${blocks.join()}\0${written.join("\0")}`;
	let brought = found.get(key);
	if (!brought) {
		brought = modules.map((module) =>
			broughtUnder(graph, module, locals, heldUnder(module, written)),
		);
		found.set(key, brought);
	}
	return brought;
}

/** `any`: an import that cannot be read may bring a trait that is not listed. */
type RepoTraits = { decls: readonly Decl[]; any: boolean };

const reposOf = new WeakMap<BroughtToEach, RepoTraits>();

/** The repo traits that may be in scope. */
export function repoTraitsIn(graph: ModuleGraph, scope: Scope): RepoTraits {
	const brought = broughtTo(graph, scope);
	let found = reposOf.get(brought);
	if (!found) {
		const all = brought.flat();
		const decls = new Set(all.flatMap((b) => ("decl" in b ? [b.decl] : [])));
		found = { decls: [...decls], any: all.some((b) => "unresolved" in b) };
		reposOf.set(brought, found);
	}
	return found;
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
	module: Module,
	all: readonly Brought[],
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
	for (const brought of all) {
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
	scope: Scope,
	trait: TraitName,
): "in" | "out" | "unknown" {
	const brought = broughtTo(graph, scope);
	const answers = new Set(
		modulesAt(graph, scope.file, scope.modPath).map((module, i) =>
			traitIn(module, brought[i], trait),
		),
	);
	const [answer] = answers;
	return answers.size === 1 ? answer : "unknown";
}

/** An import that leads out of the repo; null for one that does not resolve. */
type OutsideImport = { path: readonly string[]; glob: boolean } | null;

const outsideOf = new WeakMap<BroughtToEach, readonly OutsideImport[]>();

/**
 * The different imports in effect in a scope that lead out of the repo. The scopes that share a list are of the same
 * modules.
 */
export function outsideImports(
	graph: ModuleGraph,
	scope: Scope,
): readonly OutsideImport[] {
	const all = broughtTo(graph, scope);
	let found = outsideOf.get(all);
	if (!found) {
		const different = new Map<string, OutsideImport>();
		for (const brought of all.flat()) {
			if ("decl" in brought) continue;
			const entry =
				"path" in brought ? { path: brought.path, glob: brought.glob } : null;
			different.set(JSON.stringify(entry), entry);
		}
		found = [...different.values()];
		outsideOf.set(all, found);
	}
	return found;
}
