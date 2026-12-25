// What macros may bring that are given no word of it: from a file, or through a glob of a module or enum that they name.
import { namesBehind } from "./macro-statements.js";
import {
	type Module,
	type ModuleGraph,
	type Namespace,
	NAMESPACES,
} from "./module-graph.js";

type NameLists = Map<string, Set<string>>;

type Sources = {
	// For each name that the repo has: the modules and enums of which a glob brings it, by the names that they have.
	bringing: Record<Namespace, NameLists>;
	open: ReadonlySet<string>; // those of which a glob may bring any name
};

const known = new WeakMap<ModuleGraph, Sources>();

function sourcesIn(graph: ModuleGraph): Sources {
	const before = known.get(graph);
	if (before) return before;
	const files = [...graph.files.values()];
	const found: Sources = {
		bringing: { type: new Map(), value: new Map(), macro: new Map() },
		open: new Set(),
	};
	known.set(graph, found);
	const add = (lists: NameLists, name: string, more: Iterable<string>) => {
		const list = lists.get(name) ?? new Set();
		for (const one of more) list.add(one);
		lists.set(name, list);
	};
	const addToAll = (name: string, of: Iterable<string>) => {
		for (const ns of NAMESPACES) add(found.bringing[ns], name, of);
	};
	const renamed: NameLists = new Map(); // the names that `use` lines give, by the originals
	for (const { alias, path } of files.flatMap((f) => [
		...f.uses,
		...f.localUses,
	])) {
		if (!alias || path.length === 0) continue;
		add(renamed, path.at(-1)!, [alias]);
		addToAll(alias, []);
	}
	for (const { kind, name, symbol } of files.flatMap((f) => f.decls)) {
		if (kind !== "enum_member") continue;
		const owner = symbol.qualifiedName.split(".").at(-2)!;
		addToAll(name, namesBehind(renamed, owner));
	}
	const crates = new Map<Module, string[]>();
	for (const { crate } of new Set(graph.modules.map((m) => m.crate)))
		for (const [name, file] of crate?.names ?? []) {
			const library = graph.libraries.get(file)?.root;
			if (library) crates.set(library, [...(crates.get(library) ?? []), name]);
		}
	const named = graph.modules.map((module): [Module, Set<string>] => {
		const names = crates.get(module) ?? module.path.slice(-1);
		return [
			module,
			new Set(names.flatMap((name) => [...namesBehind(renamed, name)])),
		];
	});
	const open = new Set<string>();
	for (const [{ items, globs, unread, generated }, of] of named) {
		for (const [name, entries] of items)
			for (const ns of NAMESPACES)
				if (entries.some((entry) => entry[ns]))
					add(found.bringing[ns], name, of);
		for (const name of generated?.names ?? []) addToAll(name, of);
		if (globs.length > 0 || unread || generated?.any)
			for (const name of of) open.add(name);
	}
	found.open = open;
	for (const [{ named: imports }, of] of named)
		for (const name of imports.keys())
			for (const ns of NAMESPACES)
				// Otherwise it is not of the repo.
				if (found.bringing[ns].has(name)) add(found.bringing[ns], name, of);
	return found;
}

const leading = new WeakMap<ReadonlySet<string>, boolean>();

/**
 * Whether macros may bring something of the repo under `name` that they are not given. `isUnseen`: their words do not
 * tell what they bring. `words`: those that the macros whose rules are not read are given.
 */
export function mayBringUnseen(
	graph: ModuleGraph,
	name: string,
	ns: Namespace,
	isUnseen: boolean,
	words: ReadonlySet<string> | null | undefined,
): boolean {
	if (!isUnseen && !words?.size) return false;
	const { bringing, open } = sourcesIn(graph);
	const of = bringing[ns].get(name);
	if (!of || isUnseen || !words) return of !== undefined && isUnseen;
	let leads = leading.get(words);
	if (leads === undefined) {
		leads = [...words].some((word) => open.has(word));
		leading.set(words, leads);
	}
	return leads || [...of].some((source) => words.has(source));
}
