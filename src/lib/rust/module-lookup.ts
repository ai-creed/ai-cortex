import type { Node } from "web-tree-sitter";
import type { SymbolKind } from "../models.js";
import type { Decl, FileDecls, ImplDecl } from "./declarations.js";
import {
	type CrateContext,
	type Doubt,
	type Import,
	KEYWORD_SEGMENTS,
	type Lookup,
	memberKey,
	type Module,
	type ModuleGraph,
	modulesAt,
	type Namespace,
	namespacesOf,
	type Target,
	textIn,
	UNKNOWN,
	type Visibility,
} from "./module-graph.js";
import {
	BUILT_IN_CRATES,
	PRELUDE,
	PRIMITIVES,
	STD_CRATES,
	STD_MODULES,
} from "./prelude.js";
import { STD_LOWER_NAMES, STD_VARIANTS } from "./std-names.js";

const noDoubt = (): Doubt => ({
	unresolved: false,
	hidden: false,
	macros: null,
	outside: [],
});

function addDoubt(to: Doubt, from: Doubt): void {
	to.unresolved ||= from.unresolved;
	to.hidden ||= from.hidden;
	if (from.macros) to.macros = new Set([...(to.macros ?? []), ...from.macros]);
	to.outside.push(...from.outside);
}

const isOpen = (doubt: Doubt): boolean =>
	doubt.unresolved || doubt.hidden || doubt.macros !== null;

/** An outside path that is certainly a type or a module: a crate, or a module at the root of a std crate. */
export const isOutsideModule = (path: readonly string[]): boolean =>
	path.length === 1 ||
	(path.length === 2 && STD_CRATES.has(path[0]) && STD_MODULES.has(path[1]));

export const isConditional = (
	conditions: readonly string[],
	scope: Module,
): boolean => conditions.some((c) => !scope.conditions.has(c));

/** The module path that a visibility limits an item of `owner` to. */
function restriction(
	owner: Module,
	visibility: readonly string[],
): readonly string[] {
	const [first, ...rest] = visibility;
	if (first === "crate") return rest;
	if (first === "self") return [...owner.path, ...rest];
	if (first !== "super") return visibility;
	let supers = 1;
	while (visibility[supers] === "super") supers++;
	return [
		...owner.path.slice(0, Math.max(0, owner.path.length - supers)),
		...visibility.slice(supers),
	];
}

export function visible(
	viewer: Module,
	visibility: Visibility,
	owner: Module,
): boolean {
	if (visibility === "pub") return true;
	return (
		viewer.crate === owner.crate &&
		restriction(owner, visibility).every((name, i) => viewer.path[i] === name)
	);
}

/** The members of a trait or the variants of an enum. */
function membersOf(graph: ModuleGraph, owner: Decl, name: string): Decl[] {
	const key = memberKey(owner.file, owner.modPath, owner.symbol.qualifiedName);
	return (graph.members.get(key) ?? []).filter((d) => d.name === name);
}

/** An enum's members also hold its associated items, which a `use` cannot name. */
const variantsOf = (graph: ModuleGraph, owner: Decl, name: string): Target[] =>
	membersOf(graph, owner, name)
		.filter((decl) => decl.kind === "enum_member")
		.map((decl) => ({ kind: "decl", decl }));

/** Whether nothing that an import names was found, in any namespace. */
export const isUnresolved = (imp: Import): boolean =>
	!imp.type?.length && !imp.value?.length && !imp.macro?.length;

/** Whether a glob of what `path`, from outside the repo, names may bring `name`. */
function outsideBrings(
	path: readonly string[],
	name: string,
	ns: Namespace,
): boolean {
	if (!STD_CRATES.has(path[0]) || ns === "macro") return true;
	const isCapital = /^_*[A-Z]/u.test(name);
	const owner = path.at(-1)!;
	if (/^[A-Z]/u.test(owner))
		return STD_VARIANTS.get(owner)?.includes(name) ?? isCapital;
	if (path[1] === "prelude") return PRELUDE[ns].has(name);
	// The types and constants of the other modules are not listed.
	if (isCapital || (ns === "type" && STD_MODULES.has(name))) return true;
	return STD_LOWER_NAMES.get(path[1])?.includes(name) ?? true;
}

/** What `name` means in `module`, seen from `viewer`: its items and imports, then what its globs bring. */
function lookup(
	graph: ModuleGraph,
	module: Module,
	name: string,
	ns: Namespace,
	viewer: Module,
	exclude?: Import,
): Lookup {
	// What `exclude` may not see, every other question may.
	const cacheKey =
		graph.frozen && !exclude && `${module.id}\0${name}\0${ns}\0${viewer.id}`;
	const cached = cacheKey ? graph.lookups.get(cacheKey) : undefined;
	if (cached) return cached;

	const result: Lookup = { found: [], ...noDoubt() };
	let generated = false;
	const queue: [Module, Module][] = [[module, viewer]];
	const seen = new Set([`${module.id}:${viewer.id}`]);
	// The queue grows while it is read.
	for (const [at, from] of queue) {
		let taken = false;
		const take = (
			targets: Target[],
			visibility: Visibility,
			conditions: readonly string[],
		): void => {
			if (visible(from, visibility, at)) result.found.push(...targets);
			else result.hidden = true;
			// An outside import may bring no name of this namespace, so the globs still count.
			if (
				!isConditional(conditions, at) &&
				!targets.every((t) => t.kind === "outside")
			)
				taken = true;
		};
		for (const entry of at.items.get(name) ?? []) {
			if (entry[ns]) take([entry.target], entry.visibility, entry.conditions);
		}
		for (const imp of at.imports) {
			if (imp === exclude || imp.name !== name) continue;
			const targets = imp[ns];
			if (targets === null) taken = true;
			else if (isUnresolved(imp))
				take([UNKNOWN], imp.use.visibility, imp.conditions);
			else if (targets.length > 0)
				take(targets, imp.use.visibility, imp.conditions);
		}
		if (taken) continue;
		if (at.unlisted) {
			result.macros = new Set([...(result.macros ?? []), ...at.unlisted]);
			generated = true;
		}
		for (const imp of at.imports) {
			if (
				!imp.use.glob ||
				imp === exclude ||
				!visible(from, imp.use.visibility, at)
			)
				continue;
			if (imp.type?.length === 0) result.unresolved = true;
			for (const source of imp.type ?? []) {
				if (source.kind === "module") {
					const key = `${source.module.id}:${at.id}`;
					if (seen.has(key)) continue;
					seen.add(key);
					queue.push([source.module, at]);
				} else if (source.kind === "outside") {
					if (outsideBrings(source.path, name, ns))
						result.outside.push([...source.path, name]);
				} else if (source.kind === "decl" && source.decl.kind === "enum") {
					result.found.push(...variantsOf(graph, source.decl, name));
				} else {
					result.unresolved = true;
				}
			}
		}
	}
	// A macro may define the name, and then it would win over what a glob brings.
	if (generated && result.found.length > 0) result.found.push(UNKNOWN);
	result.hidden &&= result.found.length === 0;
	if (cacheKey) graph.lookups.set(cacheKey, result);
	return result;
}

/** Whether the glob `imp` of a body may bring a value called `name`, also when what it names cannot be read. */
export function mayBring(
	graph: ModuleGraph,
	viewer: Module,
	imp: Import,
	name: string,
): boolean {
	const sources = imp.type ?? [];
	if (sources.length === 0) return true;
	return sources.some((source) => {
		if (source.kind === "module") {
			const found = lookup(graph, source.module, name, "value", viewer);
			return (
				found.found.length > 0 ||
				found.unresolved ||
				(found.macros?.has(name) ?? false) ||
				found.outside.length > 0
			);
		}
		if (source.kind === "outside")
			return outsideBrings(source.path, name, "value");
		if (source.kind === "decl" && source.decl.kind === "enum")
			return variantsOf(graph, source.decl, name).length > 0;
		return true;
	});
}

/** What `name` means as the name of a crate; null when no manifest declares it. */
export function crateNamed(
	graph: ModuleGraph,
	context: CrateContext,
	name: string,
): Target | null {
	const root = context.crate?.names.get(name);
	if (root !== undefined) {
		const library = graph.libraries.get(root);
		return library ? { kind: "module", module: library.root } : UNKNOWN;
	}
	const external = context.crate?.outside.get(name);
	if (external)
		return { kind: "outside", path: [external.package.replaceAll("-", "_")] };
	if (context.crate?.unclear.has(name)) return UNKNOWN;
	return BUILT_IN_CRATES.has(name) ? { kind: "outside", path: [name] } : null;
}

/**
 * Whether what is not known can hide the crate that a path in an expression or a type names. rustc rejects a `use`
 * line that such a thing would make ambiguous, but not every other path.
 */
function mayHide(name: string, crate: Target, doubt: Doubt): boolean {
	if (doubt.unresolved) return true;
	// A repo crate would become a link, so any item macro or dependency glob is enough.
	if (crate.kind === "module")
		return (
			doubt.macros !== null ||
			doubt.outside.some(
				([from]) => !STD_CRATES.has(from) || STD_MODULES.has(name),
			)
		);
	// Another crate leaves the repo whether or not a glob from outside brings the name. Limit: a dependency prelude
	// that exports a module named `std`, `core` or `alloc` is taken not to exist.
	return doubt.macros?.has(name) ?? false;
}

/** The first segment of a path: names in scope, then crate names, then the prelude. `block`: the body's `use` lines. */
export function resolveFirst(
	graph: ModuleGraph,
	module: Module,
	block: readonly Import[],
	name: string,
	ns: Namespace,
	length: number,
	exclude: Import | undefined,
	inUse: boolean,
): Target[] {
	const declared = crateNamed(graph, module.crate, name);
	// What comes from outside may be a macro or a function only, and then a path starts at the crate of the repo. An
	// import of the bare name is in doubt as a whole, or its other half would hide that.
	const mayMeanCrate = (targets: Target[]): boolean =>
		(ns === "type" || inUse) &&
		declared?.kind === "module" &&
		targets.every((t) => t.kind === "outside" && !isOutsideModule(t.path));

	const settled = block.filter((imp) => imp.type !== null);
	const named = settled.filter((imp) => imp.name === name);
	if (named.length > 0) {
		if (named.every(isUnresolved)) return [UNKNOWN];
		const targets = named.flatMap((imp) => imp[ns]!);
		if (targets.length > 0) {
			// An outside item may have no value of this name, and then the one of the module is meant.
			const shared =
				ns === "value" &&
				targets.every((t) => t.kind === "outside") &&
				lookup(graph, module, name, ns, module, exclude).found.some(
					(t) => t.kind !== "outside",
				);
			return shared || mayMeanCrate(targets) ? [UNKNOWN] : targets;
		}
	}
	const body = noDoubt();
	const globbed: Target[] = [];
	for (const imp of settled) {
		if (!imp.use.glob || imp === exclude) continue;
		if (imp.type!.length === 0) body.unresolved = true;
		for (const source of imp.type!) {
			if (source.kind === "module") {
				const found = lookup(graph, source.module, name, ns, module);
				globbed.push(...found.found);
				addDoubt(body, found);
			} else if (source.kind === "outside") {
				if (outsideBrings(source.path, name, ns))
					body.outside.push([...source.path, name]);
			} else if (source.kind === "decl" && source.decl.kind === "enum") {
				globbed.push(...variantsOf(graph, source.decl, name));
			} else {
				body.unresolved = true;
			}
		}
	}
	if (globbed.length > 0) return globbed;

	const inModule = lookup(graph, module, name, ns, module, exclude);
	if (inModule.found.length > 0) {
		// A glob of the body ranks above the items of the module.
		const outranked =
			!inUse &&
			(body.unresolved || body.macros !== null || body.outside.length > 0);
		return outranked || mayMeanCrate(inModule.found)
			? [UNKNOWN]
			: inModule.found;
	}
	// The bare name of a `macro_rules!` counts from its line on, in the modules below too and through `#[macro_use]`.
	// rustc rejects a `use` of it from anywhere else, so its name in the crate is enough.
	if (ns === "macro") return module.crate.macros.get(name) ?? [UNKNOWN];
	const doubt = noDoubt();
	addDoubt(doubt, body);
	addDoubt(doubt, inModule);

	if (ns === "type") {
		// `extern crate` at the root of a crate names it for all of its modules.
		const renamed = module.crate.root.imports
			.filter((imp) => imp !== exclude && imp.externCrate && imp.name === name)
			.flatMap((imp) => imp.type ?? []);
		const crates = renamed.length > 0 ? renamed : declared ? [declared] : [];
		if (crates.length > 0)
			return !inUse && crates.some((c) => mayHide(name, c, doubt))
				? [UNKNOWN]
				: crates;
	}
	const prelude = PRELUDE[ns].get(name);
	// Many modules have an item macro, and hardly any defines `Vec`, so here it must hold the name to count.
	if (prelude && !doubt.macros?.has(name)) doubt.macros = null;
	if (isOpen(doubt)) return [UNKNOWN];

	const { outside } = doubt;
	// Any other crate name is external. Alone in a `use` line, a name that is no macro can be nothing else.
	const crateLike =
		(length > 1 ||
			(inUse && ns === "type" && !module.crate.macros.has(name))) &&
		/^[a-z_]/u.test(name) &&
		!PRIMITIVES.has(name);
	if (crateLike && module.crate.crate)
		return [{ kind: "outside", path: [name] }];
	if (outside.length > 0) {
		const [glob] = outside;
		// The globs of std shadow almost nothing of the prelude.
		const shadows =
			!STD_CRATES.has(glob[0]) ||
			(name === "Result" && ["fmt", "io", "thread"].includes(glob[1]));
		if (prelude && !shadows) return [{ kind: "outside", path: prelude }];
		if (outside.every((p) => p.join() === glob.join()))
			return [{ kind: "outside", path: glob }];
		return [UNKNOWN];
	}
	if (prelude) return [{ kind: "outside", path: prelude }];
	if (PRIMITIVES.has(name))
		return length === 1 && ns === "type"
			? [{ kind: "outside", path: [name] }]
			: [UNKNOWN];
	// A capital letter is a type or a parameter that is not listed here.
	return [UNKNOWN];
}

/** In edition 2015 a `use` path starts at the crate root. */
export const useBase = (module: Module, segments: readonly string[]): Module =>
	module.crate.crate?.edition === "2015" &&
	!KEYWORD_SEGMENTS.has(segments[0] ?? "")
		? module.crate.root
		: module;

/**
 * What the start of a path means when it is `::`, `crate`, `self` or `super`, and the index of the segment after it;
 * null when the path starts with a name.
 */
export function anchor(
	graph: ModuleGraph,
	module: Module,
	segments: readonly string[],
	ns: Namespace,
	exclude: Import | undefined,
): { targets: Target[]; next: number } | null {
	const [head] = segments;
	if (head === undefined || head === "Self")
		return { targets: [UNKNOWN], next: segments.length };
	if (head === "") {
		const name = segments[1];
		if (name === undefined) return { targets: [UNKNOWN], next: 1 };
		const inRoot =
			module.crate.crate?.edition === "2015"
				? lookup(
						graph,
						module.crate.root,
						name,
						segments.length === 2 ? ns : "type",
						module,
						exclude,
					).found
				: [];
		const found =
			crateNamed(graph, module.crate, name) ??
			(module.crate.crate
				? { kind: "outside" as const, path: [name] }
				: UNKNOWN);
		return { targets: inRoot.length ? inRoot : [found], next: 2 };
	}
	if (head === "crate") {
		return {
			targets: module.crate.crate
				? [{ kind: "module", module: module.crate.root }]
				: [UNKNOWN],
			next: 1,
		};
	}
	if (head !== "self" && head !== "super") return null;
	let at: Module | null = module;
	let next = head === "self" ? 1 : 0;
	while (at && segments[next] === "super") {
		at = at.parent;
		next++;
	}
	return { targets: at ? [{ kind: "module", module: at }] : [UNKNOWN], next };
}

/** The names that a repo trait, or a repo `impl` of any trait, gives to a type. */
function traitMembers(graph: ModuleGraph): Set<string> {
	if (graph.traitMembers) return graph.traitMembers;
	const names = new Set<string>();
	for (const file of graph.files.values()) {
		for (const impl of file.impls) {
			if (impl.trait) for (const member of impl.members) names.add(member.name);
		}
		for (const decl of file.decls) {
			if (decl.kind !== "interface") continue;
			const key = memberKey(decl.file, decl.modPath, decl.symbol.qualifiedName);
			for (const member of graph.members.get(key) ?? []) names.add(member.name);
		}
	}
	graph.traitMembers = names;
	return names;
}

/** Whether a path that leads out of the repo may still end in repo code: a repo trait on an outside type. */
function mayBeRepoMember(graph: ModuleGraph, path: readonly string[]): boolean {
	const owner = path.at(-2);
	return (
		owner !== undefined &&
		// By convention a module is lower case and a type is not.
		(/^[A-Z]/u.test(owner) || PRIMITIVES.has(owner)) &&
		traitMembers(graph).has(path.at(-1)!)
	);
}

/**
 * `exclude` is the import being resolved, which must not answer for itself. `inUse`: the path is that of a `use`
 * line.
 */
export function resolveSegments(
	graph: ModuleGraph,
	module: Module,
	block: readonly Import[],
	segments: readonly string[],
	ns: Namespace,
	exclude: Import | undefined,
	inUse: boolean,
): Target[] {
	const nsAt = (i: number): Namespace =>
		i === segments.length - 1 ? ns : "type";
	const start = anchor(graph, module, segments, ns, exclude);
	let targets =
		start?.targets ??
		resolveFirst(
			graph,
			module,
			block,
			segments[0],
			nsAt(0),
			segments.length,
			exclude,
			inUse,
		);
	for (let i = start?.next ?? 1; i < segments.length; i++) {
		const steps = targets.map((target) =>
			step(
				graph,
				target,
				segments[i],
				nsAt(i),
				module,
				i === segments.length - 1,
			),
		);
		// Like crates, the `cfg` branches where the path fails are ignored.
		const found = steps.filter(
			(list) => !list.every((t) => t.kind === "unknown"),
		);
		targets = found.length > 0 ? unique(found.flat()) : [UNKNOWN];
	}
	if (inUse) return targets;
	return targets.map((t) =>
		t.kind === "outside" && mayBeRepoMember(graph, t.path) ? UNKNOWN : t,
	);
}

export function unique(targets: Target[]): Target[] {
	const found = new Map<unknown, Target>();
	for (const target of targets) {
		const key =
			target.kind === "decl"
				? target.decl
				: target.kind === "module"
					? target.module
					: target.kind === "outside"
						? target.path.join("::")
						: target.kind;
		found.set(key, target);
	}
	return [...found.values()];
}

/** `target::name` */
function step(
	graph: ModuleGraph,
	target: Target,
	name: string,
	ns: Namespace,
	viewer: Module,
	last: boolean,
): Target[] {
	if (target.kind === "outside")
		return [{ kind: "outside", path: [...target.path, name] }];
	if (target.kind === "unknown") return [UNKNOWN];
	if (target.kind === "module") {
		const member = lookup(graph, target.module, name, ns, viewer);
		if (member.found.length > 0) return member.found;
		// A glob from outside may bring the last name of a path, but not a module on the way to it.
		return last && !isOpen(member) && member.outside.length === 1
			? [{ kind: "outside", path: member.outside[0] }]
			: [UNKNOWN];
	}
	const { decl } = target;
	const asDecls = (decls: Decl[]): Target[] =>
		decls.length > 0
			? decls.map((d) => ({ kind: "decl", decl: d }))
			: [UNKNOWN];
	if (decl.kind === "type") {
		if (graph.expanding.has(decl)) return [UNKNOWN];
		graph.expanding.add(decl);
		const found = aliased(graph, decl).flatMap((t) =>
			t.kind === "module" ? [UNKNOWN] : step(graph, t, name, ns, viewer, last),
		);
		graph.expanding.delete(decl);
		return found;
	}
	if (decl.kind === "interface")
		return asDecls(
			membersOf(graph, decl, name).filter((d) => namespacesOf(d)[ns]),
		);
	if (decl.kind !== "struct" && decl.kind !== "enum") return [UNKNOWN];
	if (decl.kind === "enum") {
		const variants = variantsOf(graph, decl, name);
		if (variants.length > 0) return variants;
	}
	// Imports cannot name what an `impl` holds, and the impls are read through the imports.
	if (!graph.frozen) return [UNKNOWN];
	return asDecls(
		(inherentMembers(graph).get(decl.key) ?? []).filter(
			(d) =>
				d.name === name &&
				namespacesOf(d)[ns] &&
				modulesAt(graph, d.file, d.modPath).some((owner) =>
					visible(viewer, d.visibility, owner),
				),
		),
	);
}

/** The segments of a type that is a path, with generic arguments dropped. */
function typeSegments(node: Node | null, source: string): string[] | null {
	if (!node) return null;
	switch (node.type) {
		case "generic_type":
		case "generic_type_with_turbofish":
			return typeSegments(node.childForFieldName("type"), source);
		case "type_identifier":
		case "identifier":
		case "primitive_type":
		case "crate":
		case "self":
		case "super":
			return [textIn(source, node).replace(/^r#/u, "")];
		case "scoped_type_identifier":
		case "scoped_identifier": {
			const head = node.childForFieldName("path");
			const name = node.childForFieldName("name");
			const before = head ? typeSegments(head, source) : [""];
			return before && name
				? [...before, textIn(source, name).replace(/^r#/u, "")]
				: null;
		}
		default:
			return null;
	}
}

/** What a type alias stands for. The caller guards against aliases that name each other. */
function aliased(graph: ModuleGraph, decl: Decl): Target[] {
	const { source } = graph.files.get(decl.file)!;
	const segments = typeSegments(decl.node.childForFieldName("type"), source);
	if (!segments) return [UNKNOWN];
	return modulesAt(graph, decl.file, decl.modPath).flatMap((module) =>
		resolveSegments(graph, module, [], segments, "type", undefined, false),
	);
}

const TYPE_KINDS = new Set<SymbolKind>(["struct", "enum", "interface", "type"]);

/** The repo types that the type of an `impl` names; aliases are followed. */
export function implTypes(
	graph: ModuleGraph,
	file: FileDecls,
	impl: ImplDecl,
): Decl[] {
	const segments = typeSegments(impl.type, file.source);
	if (!segments) return [];
	const isParameter =
		segments.length === 1 &&
		(impl.generics?.namedChildren ?? []).some((parameter) => {
			const name = parameter?.childForFieldName("name");
			return name && textIn(file.source, name) === segments[0];
		});
	if (isParameter) return [];
	let targets = modulesAt(graph, file.file, impl.modPath).flatMap((module) =>
		resolveSegments(graph, module, [], segments, "type", undefined, false),
	);
	const found = new Map<string, Decl>();
	const followed = new Set<Decl>();
	while (targets.length > 0) {
		const later: Target[] = [];
		for (const target of targets) {
			if (target.kind !== "decl" || !TYPE_KINDS.has(target.decl.kind)) continue;
			if (target.decl.kind !== "type") found.set(target.decl.key, target.decl);
			else if (!followed.has(target.decl)) {
				followed.add(target.decl);
				later.push(...aliased(graph, target.decl));
			}
		}
		targets = later;
	}
	return [...found.values()];
}

/** Members of the inherent impls, by the key of their type. */
function inherentMembers(graph: ModuleGraph): Map<string, Decl[]> {
	if (graph.inherent) return graph.inherent;
	const inherent = new Map<string, Decl[]>();
	// Set first: resolving the type of an `impl` can ask for a member of another one.
	graph.inherent = inherent;
	for (const file of graph.files.values()) {
		for (const impl of file.impls) {
			if (impl.trait) continue;
			for (const type of implTypes(graph, file, impl)) {
				const list = inherent.get(type.key);
				if (list) list.push(...impl.members);
				else inherent.set(type.key, [...impl.members]);
			}
		}
	}
	return inherent;
}
