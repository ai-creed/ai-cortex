import type { Node } from "web-tree-sitter";
import type { SymbolKind } from "../models.js";
import { eitherOf, opposite } from "./cfg.js";
import { allHold, type Held, oneHolds } from "./conditions.js";
import type { Decl, FileDecls, ImplDecl } from "./declarations.js";
import {
	type CrateContext,
	type Doubt,
	type Import,
	KEYWORD_SEGMENTS,
	type LocalBlock,
	type Lookup,
	mayGenerate,
	memberKey,
	type Module,
	type ModuleGraph,
	modulesAt,
	type Namespace,
	namespacesOf,
	scopeKey,
	type Target,
	textIn,
	TOO_MANY,
	UNKNOWN,
	type Visibility,
	segmentsIn,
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
	veiled: false,
	macros: null,
	outside: [],
});

function addDoubt(to: Doubt, from: Doubt): void {
	to.unresolved ||= from.unresolved;
	to.hidden ||= from.hidden;
	to.veiled ||= from.veiled;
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
): boolean => !allHold(scope.held, conditions);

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

/** What an import brings into a namespace; null when it is not resolved yet. */
const broughtInto = (imp: Import, ns: Namespace): Target[] | null => {
	if (imp[ns] === null || (imp.use.onlyType && ns !== "type")) return imp[ns];
	return isUnresolved(imp) ? [UNKNOWN] : imp[ns];
};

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

/** A module that a lookup reads: the one that is asked, or the source of a glob. */
type Seen = {
	at: Module;
	from: Module;
	gated: boolean;
	under: readonly string[];
	veiled: boolean;
};

/** Whether a target is code of the repo. */
const isOurs = ({ kind }: Target): boolean =>
	kind !== "outside" && kind !== "unknown";

const isMadeByAny = (t: Target): boolean =>
	t.kind === "unknown" && t.made === "any";

const isNamedByMacro = (t: Target): boolean =>
	t.kind === "unknown" && t.made === "named";

/** Also for a file with one `mod` line for each `cfg`, which is a module for each of them. */
const isSameModule = (a: Target, b: Target): boolean =>
	a === b ||
	(a.kind === "module" &&
		b.kind === "module" &&
		scopeKey(a.module.file, a.module.modPath) ===
			scopeKey(b.module.file, b.module.modPath));

/**
 * The `cfg` conditions under which an import brings `source`, one of the meanings of its path. Where that has others too,
 * the conditions of the line itself are not all of them.
 */
export function conditionsFor(
	{ conditions, type, use }: Import,
	source: Target,
): readonly string[] {
	const others = (type ?? []).filter(
		(target) => !isSameModule(target, source) && !isMadeByAny(target),
	);
	if (others.length === 0) return conditions;
	const { unless } = source;
	if (unless) return [...conditions, opposite(eitherOf(unless))];
	const [other] = others;
	const isElse = other.unless && others.every((t) => t.unless === other.unless);
	return [
		...conditions,
		// The second is a condition that no `cfg` around a call implies.
		...(isElse
			? eitherOf(other.unless!)
			: [`cfg(?${use.node.startIndex}.${type!.indexOf(source)})`]),
	];
}

const NOT_KNOWN = ["cfg(?)"];

/**
 * What `name` means in `module`, seen from `viewer`: its items and imports, then what its globs bring. `pastUnknown`:
 * an import that leads nowhere known does not hide what a glob brings.
 */
function lookup(
	graph: ModuleGraph,
	module: Module,
	name: string,
	ns: Namespace,
	viewer: Module,
	exclude?: Import,
	pastUnknown = false,
): Lookup {
	// What `exclude` may not see, every other question may.
	const cacheKey =
		graph.frozen &&
		!exclude &&
		`${module.id}\0${name}\0${ns}\0${viewer.id}\0${pastUnknown}`;
	const cached = cacheKey ? graph.lookups.get(cacheKey) : undefined;
	if (cached) return cached;

	const ways: (readonly string[])[] = [];
	const result: Lookup = { found: [], gated: true, ways, ...noDoubt() };
	let ofModule = 0; // how much of what is found stands in the module itself
	let isNamed = false; // by what a macro is seen to define
	// `under`: the conditions of the globs on the way.
	const queue: Seen[] = [
		{ at: module, from: viewer, gated: false, under: [], veiled: false },
	];
	const seen = new Set([`${module.id}:${viewer.id}`]);
	// The queue grows while it is read.
	for (const { at, from, gated, under, veiled: isVeiled } of queue) {
		let veiled = isVeiled;
		let taken = false;
		const add = (
			targets: Target[],
			conditions: readonly string[],
			inDoubt: boolean,
		): void => {
			if (targets.length === 0) return;
			for (const target of targets)
				result.found.push(
					veiled && target.kind !== "outside" ? UNKNOWN : target,
				);
			result.gated &&= inDoubt;
			if (targets.some((t) => hides(t, ns)))
				ways.push([...under, ...conditions]);
		};
		const take = (
			targets: Target[],
			visibility: Visibility,
			conditions: readonly string[],
			isSure = false,
		): void => {
			if (visible(from, visibility, at))
				add(targets, conditions, gated || isConditional(conditions, at));
			else result.hidden = true;
			// An outside import may bring no name of this namespace, so the globs still count.
			if (
				!isConditional(conditions, at) &&
				!targets.every(
					(t) =>
						(t.kind === "outside" && !isSure) ||
						(pastUnknown && t.kind === "unknown"),
				)
			)
				taken = true;
		};
		for (const entry of at.items.get(name) ?? []) {
			if (entry[ns]) take([entry.target], entry.visibility, entry.conditions);
		}
		let mayBeType = false;
		for (const imp of at.named.get(name) ?? []) {
			if (imp === exclude) continue;
			graph.reading?.add(imp);
			const targets = broughtInto(imp, ns);
			if (targets === null) {
				taken = true;
				result.unresolved = true;
			} else if (targets.length > 0) {
				const { onlyType, visibility } = imp.use;
				take(targets, visibility, imp.conditions, onlyType);
			}
			mayBeType ||= ns === "type" && imp.mayBeType;
		}
		if (taken) continue;
		// It stands before what the globs bring, and beside an item of its name it cannot be a type.
		veiled ||= mayBeType;
		result.veiled ||= mayBeType;
		if (at === module) ofModule = result.found.length;
		if (at.unlisted)
			result.macros = new Set([...(result.macros ?? []), ...at.unlisted]);
		isNamed ||= mayGenerate(at, name);
		for (const imp of at.globs) {
			if (imp === exclude || !visible(from, imp.use.visibility, at)) continue;
			graph.reading?.add(imp);
			if (imp.type?.length === 0) result.unresolved = true;
			for (const source of imp.type ?? []) {
				const conditions = conditionsFor(imp, source);
				const inDoubt = gated || isConditional(conditions, at);
				if (source.kind === "module") {
					const key = `${source.module.id}:${at.id}`;
					if (seen.has(key)) continue;
					seen.add(key);
					queue.push({
						at: source.module,
						from: at,
						gated: inDoubt,
						under: [...under, ...conditions],
						veiled,
					});
				} else if (source.kind === "outside") {
					if (outsideBrings(source.path, name, ns))
						result.outside.push([...source.path, name]);
				} else if (source.kind === "decl" && source.decl.kind === "enum") {
					const variants = variantsOf(graph, source.decl, name);
					add(variants, conditions, inDoubt);
				} else {
					result.unresolved = true;
				}
			}
		}
	}
	// A macro may define the name, and then it wins over what a glob brings, and is there where `cfg` leaves out the rest.
	if (result.macros && result.found.length > 0) {
		const isOfModule = result.found.length === ofModule && ways.length > 0;
		result.found.push({
			kind: "unknown",
			made: isNamed ? "named" : "any",
			...(isOfModule ? { unless: [...ways] } : {}),
		});
	}
	result.hidden &&= result.found.length === 0;
	if (cacheKey) graph.lookups.set(cacheKey, result);
	return result;
}

/**
 * The repo declarations that the blocks around and the module have under a value name, also where the lookup cannot tell
 * whether one of them is meant.
 */
export function declsNamed(
	graph: ModuleGraph,
	module: Module,
	blocks: readonly LocalBlock[],
	name: string,
): Decl[] {
	const found = blocks.flatMap((block) =>
		[...ranksOf(graph, module, block, name, "value")].flatMap((r) => r.found),
	);
	found.push(
		...lookup(graph, module, name, "value", module, undefined, true).found,
	);
	return found.flatMap((t) => (t.kind === "decl" ? [t.decl] : []));
}

/**
 * Whether an outside path certainly names something in the namespace. The source of `use dep::parse;` does not show
 * whether that is a function or a module, and what stands behind the name in the other namespace may be meant.
 */
function isCertain(path: readonly string[], ns: Namespace): boolean {
	const last = path.at(-1)!;
	const ofStd = STD_CRATES.has(path[0]);
	if (ns === "type")
		return (
			isOutsideModule(path) ||
			/^_*[A-Z]/u.test(last) ||
			(ofStd && STD_MODULES.has(last))
		);
	return (
		ns === "value" &&
		ofStd &&
		(STD_VARIANTS.get(path.at(-2)!)?.includes(last) ||
			// Besides functions the list holds the C types and the modules of constants.
			(path[1] !== "ffi" &&
				last !== "consts" &&
				STD_LOWER_NAMES.get(path[1])?.includes(last) === true))
	);
}

/** Whether a target certainly has the name in the namespace, and then hides what comes from further out. */
const hides = (target: Target, ns: Namespace): boolean =>
	isOurs(target) || (target.kind === "outside" && isCertain(target.path, ns));

/** The variant `name` of an enum of a body. */
function variantsInBody(source: string, item: Node, name: string): Target[] {
	const variants = item.childForFieldName("body")?.namedChildren ?? [];
	return variants.flatMap((variant): Target[] => {
		const written = variant?.childForFieldName("name");
		return variant?.type === "enum_variant" &&
			written &&
			textIn(source, written).replace(/^r#/u, "") === name
			? [{ kind: "body", item: variant }]
			: [];
	});
}

/** What one place of a scope calls a name. `sure`: it is there whatever `cfg` decides. */
type Rank = Lookup & { sure: boolean };

/**
 * What a block calls `name`, the innermost rank first: rustc takes the items and named imports of a block, then its
 * globs, and only then looks at the block around it.
 */
function* ranksOf(
	graph: ModuleGraph,
	module: Module,
	block: LocalBlock,
	name: string,
	ns: Namespace,
): Generator<Rank> {
	let rank: Rank;
	const start = (): Rank => ({
		found: [],
		gated: true,
		ways: [],
		sure: false,
		...noDoubt(),
	});
	const add = (
		targets: Target[],
		conditions: readonly string[],
		isSure = false,
		{ gated, ways }: Pick<Lookup, "gated" | "ways"> = {
			gated: false,
			ways: [[]],
		},
	): void => {
		if (targets.length === 0) return;
		rank.found.push(...targets);
		if (targets.some((t) => hides(t, ns)))
			rank.ways = [...rank.ways, ...ways.map((w) => [...conditions, ...w])];
		if (gated || conditions.length > 0) return;
		rank.gated = false;
		rank.sure ||= targets.some(
			(t) => t.kind !== "outside" || isSure || isCertain(t.path, ns),
		);
	};

	rank = start();
	if (ns !== "macro")
		for (const { node, gated } of block.items.get(name)?.[ns] ?? [])
			add([{ kind: "body", item: node }], gated ? NOT_KNOWN : []);
	const read = block.imports.filter((i) => i.name === name || i.use.glob);
	for (const imp of read) graph.reading?.add(imp);
	const imports = read.filter((imp) => imp.type !== null);
	rank.unresolved = imports.length < read.length;
	for (const imp of imports) {
		if (imp.use.glob) continue;
		add(broughtInto(imp, ns)!, imp.conditions, imp.use.onlyType);
		rank.veiled ||= ns === "type" && imp.mayBeType;
	}
	// Where nothing that is written there has the name for certain, a macro may have defined it.
	rank.unresolved ||= mayGenerate(block, name);
	yield rank;

	rank = start();
	for (const imp of imports) {
		if (!imp.use.glob) continue;
		if (imp.type!.length === 0) rank.unresolved = true;
		for (const source of imp.type!) {
			const conditions = conditionsFor(imp, source);
			if (source.kind === "module") {
				const found = lookup(graph, source.module, name, ns, module);
				add(found.found, conditions, false, found);
				// A glob leaves out what it cannot see.
				addDoubt(rank, { ...found, hidden: false });
			} else if (source.kind === "outside") {
				if (outsideBrings(source.path, name, ns))
					rank.outside.push([...source.path, name]);
			} else if (source.kind === "decl" && source.decl.kind === "enum") {
				add(variantsOf(graph, source.decl, name), conditions);
			} else if (source.kind === "body" && source.item.type === "enum_item") {
				const { source: text } = graph.files.get(module.file)!;
				add(variantsInBody(text, source.item, name), conditions);
			} else {
				rank.unresolved = true;
			}
		}
	}
	yield rank;
}

/** "hardly": an item macro in the source of a glob may define the name, though nothing written there holds it. */
export type Brings = "yes" | "maybe" | "hardly" | "no";

/** Whether the imports of a block bring `name`, and then hide what the blocks around it call so. */
export function blockBrings(
	graph: ModuleGraph,
	module: Module,
	{ imports }: LocalBlock,
	name: string,
	ns: Namespace,
): Brings {
	let answer: Brings = "no";
	const block = { imports, items: new Map(), generated: null };
	for (const rank of ranksOf(graph, module, block, name, ns)) {
		if (rank.sure) return "yes";
		if (
			rank.found.length > 0 ||
			rank.unresolved ||
			rank.veiled ||
			rank.outside.length > 0 ||
			rank.macros?.has(name)
		)
			answer = "maybe";
		else if (rank.macros && answer === "no") answer = "hardly";
	}
	return answer;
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

const leavesRepo = (targets: readonly Target[]): boolean =>
	targets.every((t) => t.kind === "outside");

/** The first name of a path. `length`: of the whole path. `exclude` and `inUse`: see `resolveSegments`. */
type FirstName = {
	name: string;
	ns: Namespace;
	length: number;
	exclude?: Import;
	inUse: boolean;
};

/**
 * The crates that a name can start a path with. `extern crate` at the root of a crate gives one a name for all of its
 * modules.
 */
function cratesNamed(
	graph: ModuleGraph,
	{ crate }: Module,
	name: string,
	exclude: Import | undefined,
): Target[] {
	const lines = (crate.root.named.get(name) ?? []).filter(
		(imp) => imp !== exclude && imp.externCrate,
	);
	for (const imp of lines) graph.reading?.add(imp);
	const written = lines.flatMap((imp) => imp.type ?? []);
	const declared = crateNamed(graph, crate, name);
	if (!declared) return written;
	const isLeftOut = lines.every((imp) =>
		isConditional(imp.conditions, crate.root),
	);
	// Two crates from outside are alike here: neither gives a link.
	const isOther = leavesRepo(written) !== leavesRepo([declared]);
	return written.length === 0 || (isLeftOut && isOther)
		? [...written, declared]
		: written;
}

/**
 * What a module has under a name, and what else has the name where `cfg` may leave out all that the module has: `others`,
 * and what the globs of the module bring.
 */
function orElsewhere(
	module: Module,
	{ found, gated, ways, outside, unresolved }: Lookup,
	isLast: boolean,
	others: () => readonly Target[] = () => [],
): Target[] {
	if (!gated || !found.some(isOurs)) return found;
	const known = unique(found);
	const all: Target[] = [
		...known,
		...others(),
		...outside.map((path) => ({ kind: "outside" as const, path })),
		...(unresolved ? [UNKNOWN] : []),
	];
	const more = unique(all).slice(known.length);
	if (more.length === 0 || oneHolds(module.held, ways)) return found;
	// In the middle of a path what fails is passed over, and this would be taken for that.
	return !isLast && more.some((t) => t.kind === "unknown")
		? [UNKNOWN]
		: [...known, ...more.map((t) => ({ ...t, unless: ways }))];
}

/** What a name means to a module that does not have it, besides what its globs bring. */
function beyond(
	graph: ModuleGraph,
	module: Module,
	name: string,
	ns: Namespace,
	exclude: Import | undefined,
): Target[] {
	const prelude = ns === "macro" ? undefined : PRELUDE[ns].get(name);
	return [
		...(ns === "type" ? cratesNamed(graph, module, name, exclude) : []),
		...(prelude ? [{ kind: "outside" as const, path: prelude }] : []),
		...(ns === "type" && PRIMITIVES.has(name)
			? [{ kind: "outside" as const, path: [name] }]
			: []),
	];
}

/** The targets that are left for code for which `held` holds. */
export const leftUnder = (targets: Target[], held: () => Held): Target[] =>
	targets.some((t) => t.unless)
		? targets.filter((t) => !t.unless || !oneHolds(held(), t.unless))
		: targets;

/** The first segment of a path: the blocks around it from the inside out, the module, crate names, then the prelude. */
export function resolveFirst(
	graph: ModuleGraph,
	module: Module,
	blocks: readonly LocalBlock[],
	first: FirstName,
): Target[] {
	const { name, ns, exclude, inUse } = first;
	const declared = crateNamed(graph, module.crate, name);
	// What comes from outside may be a macro or a function only, and then a path starts at the crate of the repo. An
	// import of the bare name is in doubt as a whole, or its other half would hide that.
	const mayMeanCrate = (targets: Target[]): boolean =>
		(ns === "type" || inUse) &&
		declared?.kind === "module" &&
		targets.length > 0 &&
		targets.every((t) => t.kind === "outside" && !isOutsideModule(t.path));

	let found: Target[] = [];
	const ways: (readonly string[])[] = [];
	const under = (targets: Target[]): Target[] =>
		targets.map((t) => ({ ...t, unless: [...ways, ...(t.unless ?? [])] }));
	// What `cfg` may leave out, or what may be a name of another namespace only, lets the next place answer as well.
	const join = (next: Target[]): Target[] => {
		if (found.length === 0) return next;
		const known = next.filter((t) => t.kind !== "unknown" || isNamedByMacro(t));
		if (!leavesRepo(found))
			return [...found, ...(first.length === 1 ? under(known) : known)];
		return leavesRepo(known) ? found : [UNKNOWN];
	};
	const doubt = noDoubt();
	// rustc rejects a `use` line that a glob nearer to it would make ambiguous, but not every other path.
	const outranked = (): boolean =>
		!inUse &&
		(doubt.unresolved || doubt.macros !== null || doubt.outside.length > 0);
	const isVeiled = (targets: Target[]): boolean =>
		doubt.veiled && !leavesRepo(targets);
	for (const block of blocks) {
		for (const rank of ranksOf(graph, module, block, name, ns)) {
			if (rank.found.length > 0) {
				if (outranked() || isVeiled(rank.found)) return [UNKNOWN];
				found = join(rank.found);
				ways.push(...rank.ways);
				if (rank.sure) return mayMeanCrate(found) ? [UNKNOWN] : found;
			}
			addDoubt(doubt, rank);
		}
	}
	if (mayMeanCrate(found)) return [UNKNOWN];

	const inModule = lookup(graph, module, name, ns, module, exclude);
	if (inModule.found.length > 0) {
		if (outranked() || mayMeanCrate(inModule.found) || isVeiled(inModule.found))
			return [UNKNOWN];
		return join(
			orElsewhere(module, inModule, first.length === 1, () =>
				beyond(graph, module, name, ns, exclude),
			),
		);
	}
	addDoubt(doubt, inModule);
	const mayBeCrate =
		found.length === 0 &&
		(first.length > 1 ||
			(inUse && ns === "type" && isNothingElse(graph, module, blocks, first)));
	const rest = join(beyondModule(graph, module, first, doubt, mayBeCrate));
	// Without the `cfg`, what cannot be read may bring the name.
	if (
		found.length === 0 ||
		leavesRepo(found) ||
		(!doubt.unresolved && !doubt.macros?.has(name))
	)
		return rest;
	return first.length === 1 ? [...rest, ...under([UNKNOWN])] : [UNKNOWN];
}

/** Whether a name in a `use` line has no meaning as a value or a macro. */
function isNothingElse(
	graph: ModuleGraph,
	module: Module,
	blocks: readonly LocalBlock[],
	{ name, exclude }: FirstName,
): boolean {
	const names = (ns: "value" | "macro"): boolean =>
		lookup(graph, module, name, ns, module, exclude).found.length > 0 ||
		blocks.some((block) =>
			[...ranksOf(graph, module, block, name, ns)].some(
				(rank) => rank.found.length > 0,
			),
		);
	return (
		!module.crate.macros.has(name) &&
		!PRELUDE.value.has(name) &&
		!names("value") &&
		!names("macro")
	);
}

/** What a name means that neither the blocks around it nor the module have: a crate, or something of the prelude. */
function beyondModule(
	graph: ModuleGraph,
	module: Module,
	{ name, ns, length, exclude, inUse }: FirstName,
	doubt: Doubt,
	mayBeCrate: boolean,
): Target[] {
	// The bare name of a `macro_rules!` counts from its line on, in the modules below too and through `#[macro_use]`.
	// rustc rejects a `use` of it from anywhere else, so its name in the crate is enough.
	if (ns === "macro") return module.crate.macros.get(name) ?? [UNKNOWN];

	if (ns === "type") {
		const crates = cratesNamed(graph, module, name, exclude);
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
	// Any other crate name is external.
	if (
		mayBeCrate &&
		module.crate.crate &&
		/^[a-z_]/u.test(name) &&
		!PRIMITIVES.has(name)
	)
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

/** In edition 2015 a `use` path starts at the crate root, also in a function body. */
export const startsAtRoot = (
	module: Module,
	segments: readonly string[],
): boolean =>
	module.crate.crate?.edition === "2015" &&
	!KEYWORD_SEGMENTS.has(segments[0] ?? "");

export const useBase = (module: Module, segments: readonly string[]): Module =>
	startsAtRoot(module, segments) ? module.crate.root : module;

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
		const { crate, root } = module.crate;
		if (crate?.edition === "2015") {
			const nsOfName = segments.length === 2 ? ns : "type";
			const inRoot = lookup(graph, root, name, nsOfName, module, exclude);
			if (inRoot.found.length > 0)
				return {
					targets: orElsewhere(root, inRoot, segments.length === 2, () =>
						nsOfName === "type" ? cratesNamed(graph, root, name, exclude) : [],
					),
					next: 2,
				};
		}
		const crates = cratesNamed(graph, module, name, exclude);
		if (crates.length > 0) return { targets: crates, next: 2 };
		return {
			targets: [crate ? { kind: "outside", path: [name] } : UNKNOWN],
			next: 2,
		};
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
		const { parent, file }: Module = at;
		// The tree does not have all the parents of such a file.
		at = parent?.file !== file && graph.crowded.has(file) ? null : parent;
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

/** The last names of the types that an `impl` of a trait in the repo names, also behind a `use .. as` of its file. */
function implOwners(graph: ModuleGraph): Set<string> {
	if (graph.implOwners) return graph.implOwners;
	const names = new Set<string>();
	for (const { source, impls, uses, localUses } of graph.files.values()) {
		const own = new Set<string>();
		for (const { trait, type } of impls) {
			const name = trait && segmentsIn(type, source)?.at(-1);
			if (name) own.add(name);
		}
		for (const { alias, path } of own.size > 0 ? [...uses, ...localUses] : [])
			if (alias && own.has(alias)) own.add(path.at(-1)!);
		for (const name of own) names.add(name);
	}
	graph.implOwners = names;
	return names;
}

// The types of C, which a blanket `impl` also covers, are the ones from outside that are written in lower case.
const C_TYPE = /^(?:c_[a-z]+|[a-z][a-z0-9_]*_t)$/u;

/** Whether a path that leads out of the repo may still end in repo code: a repo trait on an outside type. */
function mayBeRepoMember(graph: ModuleGraph, path: readonly string[]): boolean {
	const owner = path.at(-2);
	return (
		owner !== undefined &&
		traitMembers(graph).has(path.at(-1)!) &&
		// By convention a module is lower case and a type is not.
		(/^[A-Z]/u.test(owner) ||
			PRIMITIVES.has(owner) ||
			C_TYPE.test(owner) ||
			implOwners(graph).has(owner))
	);
}

// Far more than the `cfg` branches of real code give one name.
const MOST_OUTSIDE_PATHS = 32;

/**
 * `exclude` is the import being resolved, which must not answer for itself. `inUse`: the path is that of a `use`
 * line.
 */
export function resolveSegments(
	graph: ModuleGraph,
	module: Module,
	blocks: readonly LocalBlock[],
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
		resolveFirst(graph, module, blocks, {
			name: segments[0],
			ns: nsAt(0),
			length: segments.length,
			exclude,
			inUse,
		});
	for (let i = start?.next ?? 1; i < segments.length; i++) {
		if (targets.includes(TOO_MANY)) break;
		// Behind the repo the rest is only appended, and at once: a long path would be copied once per segment.
		const [only] = targets;
		if (targets.length === 1 && only.kind === "outside") {
			targets = [{ ...only, path: only.path.concat(segments.slice(i)) }];
			break;
		}
		const isLast = i === segments.length - 1;
		const steps = targets.map((target) => {
			const next = step(graph, target, segments[i], nsAt(i), module, isLast);
			const { unless } = target;
			return unless
				? next.map((t) => (t.kind === "unknown" ? t : { ...t, unless }))
				: next;
		});
		// Like crates, the `cfg` branches where the path fails are ignored.
		const found = steps.filter(
			(list) => !list.every((t) => t.kind === "unknown" && !isNamedByMacro(t)),
		);
		targets = found.length > 0 ? unique(found.flat()) : [UNKNOWN];
	}
	if (targets.includes(TOO_MANY)) return [TOO_MANY];
	// A macro may define in the module of the repo what only the crate of its name is seen to have.
	if (targets.every((t) => t.unless)) return [UNKNOWN];
	if (inUse) {
		// Imports of one name take each other's targets, and would list them again in every round.
		const distinct = unique(targets);
		// Outside paths can lengthen one another and so multiply, while the items of the repo are a fixed number.
		const outside = distinct.filter((t) => t.kind === "outside");
		return outside.length > MOST_OUTSIDE_PATHS ? [TOO_MANY] : distinct;
	}
	return targets.map((t) =>
		t.kind === "outside" && !t.unless && mayBeRepoMember(graph, t.path)
			? UNKNOWN
			: t,
	);
}

/** What tells a target from another one. */
export function describe(target: Target): string {
	const { unless } = target;
	const under = unless ? `${JSON.stringify(unless)} ` : "";
	switch (target.kind) {
		case "decl":
			return `${under}d${target.decl.file}:${target.decl.node.startIndex}`;
		case "module":
			return `${under}m${target.module.id}`;
		case "outside":
			return `${under}o${target.path.join("::")}`;
		case "body":
			return `${under}b${target.item.startIndex}`;
		default:
			if (target === TOO_MANY) return "many";
			return `${under}${isNamedByMacro(target) ? "n" : "u"}`;
	}
}

export const unique = (targets: Target[]): Target[] =>
	targets.length < 2
		? targets
		: [...new Map(targets.map((t) => [describe(t), t])).values()];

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
	if (target.kind === "unknown")
		return [isNamedByMacro(target) ? target : UNKNOWN];
	if (target.kind === "body") {
		const { source } = graph.files.get(viewer.file)!;
		const variants = variantsInBody(source, target.item, name);
		return variants.length > 0 ? variants : [UNKNOWN];
	}
	if (target.kind === "module") {
		const member = lookup(graph, target.module, name, ns, viewer);
		if (member.found.length > 0)
			return orElsewhere(target.module, member, last);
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

/** What a type alias stands for. The caller guards against aliases that name each other. */
function aliased(graph: ModuleGraph, decl: Decl): Target[] {
	const { source } = graph.files.get(decl.file)!;
	const segments = segmentsIn(decl.node.childForFieldName("type"), source);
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
	const segments = segmentsIn(impl.type, file.source);
	if (!segments) return [];
	const isParameter =
		segments.length === 1 &&
		(impl.generics?.namedChildren ?? []).some((parameter) => {
			const name = parameter?.childForFieldName("name");
			return name && textIn(file.source, name) === segments[0];
		});
	if (isParameter) return [];
	const targets = modulesAt(graph, file.file, impl.modPath).flatMap((module) =>
		resolveSegments(graph, module, [], segments, "type", undefined, false),
	);
	return typesBehind(
		graph,
		targets.flatMap((t) => (t.kind === "decl" ? [t.decl] : [])),
	);
}

/** The types among `decls`, with the aliases followed to what they stand for. */
export function typesBehind(graph: ModuleGraph, decls: Decl[]): Decl[] {
	const found = new Map<string, Decl>();
	const followed = new Set<Decl>();
	let left = decls;
	while (left.length > 0) {
		const later: Decl[] = [];
		for (const decl of left) {
			if (!TYPE_KINDS.has(decl.kind)) continue;
			if (decl.kind !== "type") found.set(decl.key, decl);
			else if (!followed.has(decl)) {
				followed.add(decl);
				for (const t of aliased(graph, decl))
					if (t.kind === "decl") later.push(t.decl);
			}
		}
		left = later;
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
