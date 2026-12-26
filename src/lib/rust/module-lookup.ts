import type { Node } from "web-tree-sitter";
import type { SymbolKind } from "../models.js";
import { eitherOf, opposite, untold, type Ways } from "./cfg.js";
import { allHold, ALWAYS, type Held, oneHolds, whether } from "./conditions.js";
import type { Decl, FileDecls, ImplDecl } from "./declarations.js";
import {
	ABSENT,
	conditionsIn,
	type CrateContext,
	CRATELESS,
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
	NAMESPACES,
	namespacesOf,
	scopeKey,
	type Target,
	TOO_MANY,
	UNKNOWN,
	type Visibility,
	segmentsIn,
} from "./module-graph.js";
import { isCertain, isOutsideModule } from "./module-outside.js";
import { mayBringUnseen } from "./module-unseen.js";
import { nameIn } from "./nodes.js";
import { BUILT_IN_CRATES, PRELUDE, PRIMITIVES, STD_CRATES } from "./prelude.js";
import { globOfStdBrings, kindInStd, mayBeTypeOutside } from "./std-items.js";

const noDoubt = (): Doubt => ({
	unresolved: false,
	hidden: false,
	veiled: false,
	macros: null,
	unseen: false,
	outside: [],
});

function addDoubt(to: Doubt, from: Doubt): void {
	to.unresolved ||= from.unresolved;
	to.hidden ||= from.hidden;
	to.veiled ||= from.veiled;
	to.unseen ||= from.unseen;
	if (from.macros) to.macros = new Set([...(to.macros ?? []), ...from.macros]);
	to.outside.push(...from.outside);
}

const isOpen = (doubt: Doubt): boolean =>
	doubt.unresolved || doubt.hidden || doubt.macros !== null;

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
	if (!isUnresolved(imp)) return imp[ns];
	return [NAMESPACES.every((n) => imp.absent[n] === true) ? ABSENT : UNKNOWN];
};

/** Whether an import that brings something else may bring something of this namespace as well. */
const mayBringMore = (imp: Import, ns: Namespace): boolean =>
	imp[ns]?.length === 0 &&
	!imp.absent[ns] &&
	!isUnresolved(imp) &&
	!(ns === "type" && imp.mayBeType);

/** Whether something from outside the repo may be of another namespace only, such as a derive macro. */
const mayBeOther = (target: Target, ns: Namespace): boolean =>
	target.kind === "outside" && !isCertain(target, ns);

/** What an import brings, and apart from that what may be of another namespace only. */
function withoutOthers(
	{ use }: Import,
	targets: Target[],
	ns: Namespace,
): [Target[], others: Target[]] {
	if (use.onlyType || !targets.some((t) => mayBeOther(t, ns)))
		return [targets, []];
	return [
		targets.filter((t) => !mayBeOther(t, ns)),
		targets.filter((t) => mayBeOther(t, ns)),
	];
}

/**
 * Whether a module has a type or trait of the repo wherever it has this import of the same name. rustc rejects two of
 * them, so the import then brings a macro or a function.
 */
export function isTypeElsewhere(at: Module, imp: Import): boolean {
	if (imp.name === null) return false;
	const isWithin = (conditions: readonly string[]): boolean =>
		conditions.every((c) => imp.conditions.includes(c));
	const isWithinIt = (other: Import): boolean => {
		const ours = other.type?.filter(isOurs) ?? [];
		return ours.length > 0 && isWithin(conditionsIn(other, "type", ours));
	};
	return (
		(at.items.get(imp.name) ?? []).some(
			(entry) => entry.type && isWithin(entry.conditions),
		) ||
		(at.named.get(imp.name) ?? []).some(
			(other) => other !== imp && isWithinIt(other),
		)
	);
}

/** Whether a glob of what `path`, from outside the repo, names may bring `name`. */
const outsideBrings = (
	path: readonly string[],
	name: string,
	ns: Namespace,
): boolean => !STD_CRATES.has(path[0]) || globOfStdBrings(path, name, ns);

/** A module that a lookup reads: the one that is asked, or the source of a glob. */
type Seen = {
	at: Module;
	from: Module;
	gated: boolean;
	under: readonly string[]; // the conditions of the globs on the way
	nearer: Ways; // where one of these holds, a module on the way has the name itself, and that hides what its globs bring
	veiled: boolean;
};

/** Whether a module that is read on the way `a` gives all that it gives on the way `b`, wherever that one is there. */
const covers = (a: Seen, b: Seen): boolean =>
	(b.gated || !a.gated) &&
	(b.veiled || !a.veiled) &&
	a.under.every((c) => b.under.includes(c)) &&
	a.nearer.every((way) =>
		b.nearer.some((other) => other.every((c) => way.includes(c))),
	);

/** Whether a target is code of the repo. */
export const isOurs = ({ kind }: Target): boolean =>
	kind !== "outside" && kind !== "unknown";

export const isAbsent = (t: Target): boolean =>
	t.kind === "unknown" && t.absent === true;

export const isLikelyAbsent = (t: Target): boolean =>
	t.kind === "unknown" && t.absent !== undefined;

const isMadeByAny = (t: Target): boolean =>
	t.kind === "unknown" && t.made === "any";

const isNamedByMacro = (t: Target): boolean =>
	t.kind === "unknown" && t.made === "named";

// More of them take too long to compare.
const MOST_WAYS = 16;

/** What is left of too many `ways`: what all of them share, and that it is not known when one of them holds. */
function manyOf([first, ...rest]: Ways): Ways {
	const shared = first.filter((c) => rest.every((way) => way.includes(c)));
	const texts = [first, ...rest].map((way) => [...way].sort().join());
	return [[...shared, untold(texts.sort().join("\n"))]];
}

/** `ways` without those that hold only where another of them does. */
function fewest(ways: Ways): Ways {
	const kept: (readonly string[])[] = [];
	for (const way of [...ways].sort((a, b) => a.length - b.length))
		if (!kept.some((other) => other.every((c) => way.includes(c))))
			kept.push(way);
	return kept.length > MOST_WAYS ? manyOf(kept) : kept;
}

/** The conditions under which one of `a` and one of `b` holds. */
export function bothOf(a: Ways, b: Ways): Ways {
	if (a.length * b.length > MOST_WAYS ** 2) return bothOf(fewest(a), fewest(b));
	return fewest(a.flatMap((x) => b.map((y) => [...new Set([...x, ...y])])));
}

/** `target` where the way to it is there under `only`, and hidden under `unless`. */
function reachedBy(
	target: Target,
	{ only, unless }: Pick<Target, "only" | "unless">,
): Target {
	if ((!only && !unless) || target === TOO_MANY) return target;
	const both = { ...target };
	if (only) both.only = target.only ? bothOf(target.only, only) : only;
	if (unless)
		both.unless = target.unless ? [...unless, ...target.unless] : unless;
	return both;
}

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
export function conditionsFor(imp: Import, source: Target): readonly string[] {
	const { conditions, type, use } = imp;
	const others = (type ?? []).filter((t) => !isSameModule(t, source));
	if (others.length === 0) return conditionsIn(imp, "type");
	const { only, unless } = source;
	if (unless) return [...conditions, opposite(eitherOf(unless))];
	const [other] = others;
	const isElse = other.unless && others.every((t) => t.unless === other.unless);
	return [
		...conditions,
		...(only ? eitherOf(only) : []),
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
	const likelyWays: (readonly string[])[] = [];
	const beside: Target[] = [];
	const result: Lookup = {
		...noDoubt(),
		found: [],
		gated: true,
		ways,
		beside,
	};
	const addUnknown = (way: readonly string[]): void => {
		result.unresolved = true;
		beside.push(reachedBy(UNKNOWN, { only: [way] }));
	};
	let ofModule = 0; // how much of what is found stands in the module itself
	let isNamed = false; // by what a macro is seen to define
	const start: Seen = {
		at: module,
		from: viewer,
		gated: false,
		under: [],
		nearer: [],
		veiled: false,
	};
	const queue = [start];
	let seen: Map<string, Seen[]> | undefined; // few lookups come to a glob
	// The queue grows while it is read.
	for (const { at, from, gated, under, nearer, veiled: isVeiled } of queue) {
		let veiled = isVeiled;
		let taken = false;
		let unless = nearer.length > 0 ? nearer : undefined;
		const add = (
			targets: Target[],
			conditions: readonly string[],
			inDoubt: boolean,
		): void => {
			if (targets.length === 0) return;
			const way = [...under, ...conditions];
			const only = inDoubt ? [way] : undefined;
			for (const target of targets) {
				const seenAs = veiled && target.kind !== "outside" ? UNKNOWN : target;
				result.found.push(reachedBy(seenAs, { only, unless }));
			}
			result.gated &&= inDoubt;
			const isHiding = targets.some((t) => hides(t, ns));
			if (isHiding) ways.push(way);
			if (isHiding || targets.some((t) => isLikelyType(t, ns)))
				likelyWays.push(way);
		};
		const before = ways.length;
		const take = (
			targets: Target[],
			visibility: Visibility,
			conditions: readonly string[],
			isSure = false,
		): void => {
			if (visible(from, visibility, at))
				add(targets, conditions, gated || isConditional(conditions, at));
			// A glob leaves out what it cannot see.
			else result.hidden ||= at === module;
			// An outside import may bring no name of this namespace, so the globs still count.
			if (
				!isConditional(conditions, at) &&
				!targets.every(
					(t) =>
						(!isSure && mayBeOther(t, ns)) ||
						(pastUnknown && t.kind === "unknown"),
				)
			)
				taken = true;
		};
		for (const entry of at.items.get(name) ?? []) {
			if (entry[ns]) take([entry.target], entry.visibility, entry.conditions);
		}
		let mayBeType = false;
		// The imports that may bring nothing of this namespace, and what they bring if they do.
		const others: {
			imp: Import;
			targets: Target[];
			isMore: boolean;
			beside: Ways; // where the same import certainly brings something
		}[] = [];
		for (const imp of at.named.get(name) ?? []) {
			if (imp === exclude) continue;
			graph.reading?.add(imp);
			const targets = broughtInto(imp, ns);
			const { onlyType, visibility } = imp.use;
			if (targets === null) {
				taken = true;
				addUnknown([...under, ...imp.conditions]);
			} else if (mayBringMore(imp, ns)) {
				others.push({ imp, targets: [UNKNOWN], isMore: true, beside: [] });
			} else {
				const [sure, rest] = withoutOthers(imp, targets, ns);
				const start = ways.length;
				if (sure.length > 0)
					take(sure, visibility, conditionsIn(imp, ns, sure), onlyType);
				const beside = ways.slice(start);
				if (rest.length > 0)
					others.push({ imp, targets: rest, isMore: false, beside });
			}
			mayBeType ||= ns === "type" && imp.mayBeType;
		}
		const own = ways.slice(before);
		const hiddenBy = (more: Ways): Ways | undefined =>
			nearer.length + more.length > 0 ? [...nearer, ...more] : undefined;
		const isTaken = taken;
		for (const { imp, targets, isMore, beside } of others) {
			if (isMore && isTaken) continue;
			const all = new Set([...under, ...imp.conditions]);
			const rivals = own.filter((way) => !beside.includes(way));
			// rustc rejects two things of one name in a module, so where another one is there these bring nothing.
			if (rivals.some((way) => way.every((c) => all.has(c)))) continue;
			unless = hiddenBy(rivals);
			take(targets, imp.use.visibility, imp.conditions);
		}
		unless = hiddenBy(own);
		if (taken) continue;
		// It stands before what the globs bring, and beside an item of its name it cannot be a type.
		veiled ||= mayBeType;
		result.veiled ||= mayBeType;
		if (at === module) ofModule = result.found.length;
		const isHere = mayGenerate(at, name, ns);
		if (isHere || at.unread)
			result.macros = new Set([...(result.macros ?? []), ...(at.unread ?? [])]);
		if (at.generated?.names.has(name)) result.macros!.add(name);
		result.unseen ||= mayBringUnseen(graph, name, ns, at.unseen, at.unread);
		isNamed ||= isHere || at.unread?.has(name) === true;
		for (const imp of at.globs) {
			if (imp === exclude || !visible(from, imp.use.visibility, at)) continue;
			graph.reading?.add(imp);
			if (imp.type?.length === 0) addUnknown([...under, ...imp.conditions]);
			for (const source of imp.type ?? []) {
				const conditions = conditionsFor(imp, source);
				const inDoubt = gated || isConditional(conditions, at);
				const way = [...under, ...conditions];
				if (source.kind === "module") {
					const next: Seen = {
						at: source.module,
						from: at,
						gated: inDoubt,
						under: way,
						nearer: unless ?? [],
						veiled,
					};
					seen ??= new Map([[`${module.id}:${viewer.id}`, [start]]]);
					const key = `${source.module.id}:${at.id}`;
					const earlier = seen.get(key) ?? [];
					if (earlier.some((other) => covers(other, next))) continue;
					if (earlier.length >= MOST_WAYS) {
						addUnknown(way);
						continue;
					}
					seen.set(key, [...earlier, next]);
					queue.push(next);
				} else if (source.kind === "outside") {
					if (!outsideBrings(source.path, name, ns)) continue;
					const path = [...source.path, name];
					result.outside.push(path);
					beside.push({ kind: "outside", path, only: [way] });
				} else if (source.kind === "decl" && source.decl.kind === "enum") {
					const variants = variantsOf(graph, source.decl, name);
					add(variants, conditions, inDoubt);
				} else {
					addUnknown(way);
				}
			}
		}
	}
	// rustc takes no two types of one name in a module, but an import may bring no value.
	const isOnly = ns === "type" && result.found.length === ofModule;
	const isBrought =
		!result.gated && leavesRepo(result.found) && (isOnly || !result.unseen);
	// Hardly any macro defines a `Vec`, or what an import from outside brings, without a word of it.
	const isLikely = (ns === "macro" || !PRELUDE[ns].has(name)) && !isBrought;
	// A macro may define the name, and then it wins over what a glob brings, and is there where `cfg` leaves out the rest.
	if (
		result.found.length > 0 &&
		(isLikely ? result.macros : result.macros?.has(name))
	) {
		const isOfModule =
			result.found.length === ofModule && likelyWays.length > 0;
		result.found.push({
			kind: "unknown",
			made: isNamed ? "named" : "any",
			...(isOfModule ? { unless: likelyWays } : {}),
		});
	}
	result.hidden &&= result.found.length === 0;
	if (cacheKey) graph.lookups.set(cacheKey, result);
	return result;
}

/**
 * Whether a module certainly has a value of the name, and may have a type or a module of it only from a macro that does
 * not hold the name.
 */
export function isOnlyValue(
	graph: ModuleGraph,
	module: Module,
	name: string,
	viewer: Module,
): boolean {
	const type = lookup(graph, module, name, "type", viewer);
	const value = lookup(graph, module, name, "value", viewer);
	return (
		value.found.some(isOurs) &&
		!value.gated &&
		type.found.length === 0 &&
		type.outside.length === 0 &&
		type.macros !== null &&
		!type.macros.has(name) &&
		!isOpen({ ...type, macros: null })
	);
}

/** Whether nothing in the module can give the name of an attribute of std to another macro. */
export function isAttributeOfStd(
	graph: ModuleGraph,
	module: Module,
	name: string,
): boolean {
	const { crate } = module;
	const { found, unresolved, hidden, macros, outside } = lookup(
		graph,
		module,
		name,
		"macro",
		module,
	);
	return (
		!unresolved &&
		!hidden &&
		!macros?.has(name) &&
		!crate.macros.has(name) &&
		!crate.takesMacros &&
		found.every((t) => t.kind === "outside" && STD_CRATES.has(t.path[0])) &&
		outside.every(([root]) => STD_CRATES.has(root))
	);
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

/** Whether a target certainly has the name in the namespace, and then hides what comes from further out. */
export const hides = (target: Target, ns: Namespace): boolean =>
	isOurs(target) || (target.kind === "outside" && isCertain(target, ns));

/**
 * Whether the case of a name from another crate than std tells of a type. It may be a derive macro only, as
 * `thiserror::Error` is, so what the repo calls so may still be meant. A macro that may define such a type does not count
 * beside it.
 */
const isLikelyType = (target: Target, ns: Namespace): boolean =>
	ns === "type" &&
	target.kind === "outside" &&
	!STD_CRATES.has(target.path[0]) &&
	/^_*[A-Z]/u.test(target.path.at(-1)!);

/** The variant `name` of an enum of a body. */
function variantsInBody(source: string, item: Node, name: string): Target[] {
	const variants = item.childForFieldName("body")?.namedChildren ?? [];
	return variants.flatMap((variant): Target[] => {
		const written = variant?.childForFieldName("name");
		return variant?.type === "enum_variant" &&
			written &&
			nameIn(source, written) === name
			? [{ kind: "body", item: variant }]
			: [];
	});
}

/** What one place of a scope calls a name. `sure`: it is there whatever `cfg` decides. */
type Rank = Omit<Lookup, "beside"> & { sure: boolean };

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
		const only = conditions.length > 0 ? [conditions] : undefined;
		rank.found.push(...targets.map((t) => reachedBy(t, { only })));
		if (targets.some((t) => hides(t, ns)))
			rank.ways = [...rank.ways, ...ways.map((w) => [...conditions, ...w])];
		if (gated || conditions.length > 0) return;
		rank.gated = false;
		rank.sure ||= targets.some((t) => isSure || !mayBeOther(t, ns));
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
		for (const targets of withoutOthers(imp, broughtInto(imp, ns)!, ns))
			add(targets, conditionsIn(imp, ns, targets), imp.use.onlyType);
		rank.veiled ||= ns === "type" && imp.mayBeType;
	}
	const isTaken = rank.sure;
	for (const imp of imports)
		if (!imp.use.glob && !isTaken && mayBringMore(imp, ns))
			add([UNKNOWN], imp.conditions);
	// Where nothing that is written there has the name for certain, a macro may have defined it.
	rank.unresolved ||= mayGenerate(block, name, ns);
	const { mentioned } = block.generated ?? {};
	rank.unseen ||= mayBringUnseen(graph, name, ns, false, mentioned);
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
		return doubt.macros !== null || doubt.outside.length > 0;
	// Another crate leaves the repo whether or not a glob from outside brings the name. Limit: a dependency prelude
	// that exports a module named `std`, `core` or `alloc` is taken not to exist.
	return doubt.macros?.has(name) ?? false;
}

export const leavesRepo = (targets: readonly Target[]): boolean =>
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
	if (written.length === 0) return [declared];
	const isLeftOut = lines.every((imp) =>
		isConditional(imp.conditions, crate.root),
	);
	const isSame = written.every((t) => describe(t) === describe(declared));
	if (!isLeftOut || isSame) return written;
	const ways = lines.map((imp) => imp.conditions);
	const all = [
		...lines.flatMap(({ type, conditions }) =>
			(type ?? []).map((t) => reachedBy(t, { only: [conditions] })),
		),
		{ ...declared, unless: ways },
	];
	// Two crates from outside are alike here: neither gives a link.
	return declared.kind === "outside" && leavesRepo(all)
		? [{ ...declared, cases: joinCases(all) }]
		: all;
}

/**
 * What a module has under a name, and what else has the name where `cfg` may leave out all that the module has: `others`,
 * and what the globs of the module bring.
 */
function orElsewhere(
	module: Module,
	{ found, gated, ways, beside }: Lookup,
	others: () => readonly Target[] = () => [],
): Target[] {
	const isOutside = (targets: Target[]): boolean =>
		leavesRepo(targets.filter((t) => !isMadeByAny(t)));
	if (!gated || !(found.some(isOurs) || isOutside(found))) return found;
	const more: Target[] = [...others(), ...beside];
	if (more.length === 0 || oneHolds(module.held, ways)) return found;
	// What is outside the repo is alike here: none of it gives a link.
	if (isOutside([...found, ...more])) return forAll(found, more);
	const known = unique(found);
	// What is found under a `cfg` alone may be among the rest too, and then it is there without that `cfg` as well.
	return unique([...known, ...more]).map((t, i) =>
		i < known.length ? t : { ...t, unless: ways },
	);
}

/** What each of `targets` may be, each with all the conditions for it. */
const casesOf = (targets: readonly Target[]): Target[] =>
	targets.flatMap((t) =>
		t.kind === "outside" && t.cases
			? t.cases.map((one) => reachedBy(one, t))
			: [t],
	);

/** The crates of `cases`, and no longer under which `cfg` each of them is meant. */
export function withoutConditions(cases: readonly Target[]): Target[] {
	const crates = new Map<string, Target>();
	for (const one of cases) {
		if (one.kind !== "outside") continue;
		const [crate] = one.path;
		if (one.isGuess || !crates.has(crate))
			crates.set(crate, {
				...one,
				path: [crate],
				only: undefined,
				unless: undefined,
			});
	}
	return [...crates.keys()].sort().map((crate) => crates.get(crate)!);
}

/** The `cases` of a target from outside that is each of `targets` where that is there. */
function joinCases(targets: readonly Target[]): Target[] {
	const cases = unique(casesOf(targets).filter((t) => t.kind === "outside"));
	return cases.length > MOST_WAYS ? withoutConditions(cases) : cases;
}

/** `targets` without the conditions under which alone each of them is there; elsewhere the name is one of `rest`. */
function forAll(targets: Target[], rest: readonly Target[]): Target[] {
	if (!targets.some((t) => t.only)) return targets;
	const unless = targets.flatMap((t) => t.only ?? ALWAYS);
	const elsewhere = rest.map((t) => reachedBy(t, { unless }));
	const cases = joinCases([...targets, ...elsewhere]);
	return targets.map((t) =>
		t.kind === "outside"
			? { ...t, only: undefined, cases }
			: { ...t, only: undefined },
	);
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
export function leftUnder(targets: Target[], held: () => Held): Target[] {
	if (!targets.some((t) => t.only || t.unless)) return targets;
	const here = held();
	return targets.filter(
		({ only, unless }) =>
			!(unless && oneHolds(here, unless)) &&
			!(only && whether([here], only) === "no"),
	);
}

/** The same, where it counts to which crate outside the repo a target leads. */
export const casesUnder = (targets: Target[], held: Held): Target[] =>
	leftUnder(casesOf(targets), () => held);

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
	// What `cfg` may leave out, or what may be a name of another namespace only, lets the next place answer as well.
	const join = (next: Target[]): Target[] => {
		if (found.length === 0) return next;
		const isLikely = found.every((t) => isLikelyType(t, ns));
		const others = next.filter(
			(t) =>
				!isAbsent(t) && !isMadeByAny(t) && !(isLikely && t.kind === "unknown"),
		);
		if (others.length === 0) return found;
		if (leavesRepo(found))
			return leavesRepo(others) ? forAll(found, others) : [UNKNOWN];
		// `ways` grows with each place, and what is in front of these does not. One copy for all: it is compared by identity.
		const unless = [...ways];
		return [...found, ...others.map((t) => reachedBy(t, { unless }))];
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
	const isUnseen = (doubt.unseen ||= inModule.unseen) && ns !== "type";
	/** An import from outside may bring no value, and then a macro counts that may bring one without a word of it. */
	const settled = (targets: Target[]): Target[] =>
		isUnseen && targets.every((t) => mayBeOther(t, ns)) ? [UNKNOWN] : targets;
	if (inModule.found.length > 0) {
		if (outranked() || mayMeanCrate(inModule.found) || isVeiled(inModule.found))
			return [UNKNOWN];
		return settled(
			join(
				orElsewhere(module, inModule, () =>
					beyond(graph, module, name, ns, exclude),
				),
			),
		);
	}
	addDoubt(doubt, inModule);
	const [glob, ...others] = doubt.outside;
	// Behind an import from outside, all that globs from outside may bring is alike, and what a macro that does not hold
	// the name may make does not count, as in `join`.
	const isAlike =
		found.length > 0 &&
		leavesRepo(found) &&
		glob !== undefined &&
		!doubt.macros?.has(name);
	if (isAlike) {
		doubt.macros = null;
		doubt.outside = [glob];
	}
	const mayBeCrate =
		found.length === 0 &&
		(first.length > 1 ||
			(inUse && ns === "type" && isNothingElse(graph, module, blocks, first)));
	const further = beyondModule(graph, module, first, doubt, mayBeCrate);
	const isOfGlob = further.some((t) => t.kind === "outside" && t.path === glob);
	const besideGlob = (isAlike && isOfGlob ? others : []).map(
		(path): Target => ({ kind: "outside", path }),
	);
	const all = join([...further, ...besideGlob]);
	return found.length > 0 ? settled(all) : all;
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
	const { outside } = doubt;
	if (isOpen(doubt)) {
		const isOnlyMacro = !doubt.unresolved && !doubt.hidden && !outside.length;
		return isOnlyMacro && !doubt.macros?.has(name)
			? [{ kind: "unknown", made: "any" }]
			: [UNKNOWN];
	}

	// Any other crate name is external.
	if (
		mayBeCrate &&
		module.crate.crate &&
		/^[a-z_]/u.test(name) &&
		!PRIMITIVES.has(name)
	)
		return outside.length > 0
			? [{ kind: "outside", path: [name], isGuess: true }]
			: [{ kind: "outside", path: [name] }];
	if (outside.length > 0) {
		const [glob] = outside;
		// What a module of std has under a name of the prelude is the same thing, unless it is an alias such as `io::Result`.
		const shadows = !STD_CRATES.has(glob[0]) || kindInStd(glob) === "alias";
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
	return [module.crate.crate ? ABSENT : CRATELESS];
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
					targets: orElsewhere(root, inRoot, () =>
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
	let at = module;
	let next = head === "self" ? 1 : 0;
	for (; segments[next] === "super"; next++) {
		const { parent, file }: Module = at;
		// The tree does not have all the parents of such a file.
		if (parent?.file !== file && graph.crowded.has(file))
			return { targets: [UNKNOWN], next: segments.length };
		if (!parent)
			return {
				targets: [module.crate.crate ? ABSENT : UNKNOWN],
				next: segments.length,
			};
		at = parent;
	}
	return { targets: [{ kind: "module", module: at }], next };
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

/** Whether a path that leads out of the repo may still end in repo code: a repo trait on an outside type. */
function mayBeRepoMember(graph: ModuleGraph, path: readonly string[]): boolean {
	const owner = path.slice(0, -1);
	return (
		owner.length > 0 &&
		traitMembers(graph).has(path.at(-1)!) &&
		(mayBeTypeOutside(owner) || implOwners(graph).has(owner.at(-1)!))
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
		// What a macro may define without a word of it counts beside what the repo has.
		const known = targets.some(isOurs)
			? targets
			: targets.filter((t) => !isMadeByAny(t));
		const next = (known.length > 0 ? known : targets).flatMap((target) =>
			step(graph, target, segments[i], nsAt(i), module).map((t) =>
				reachedBy(t, target),
			),
		);
		// The `cfg` branches where the path certainly fails are ignored.
		const left = next.filter((t) => !isAbsent(t));
		targets = left.length > 0 ? unique(left) : [ABSENT];
	}
	if (targets.includes(TOO_MANY)) return [TOO_MANY];
	if (inUse) {
		// Imports of one name take each other's targets, and would list them again in every round.
		const distinct = unique(targets);
		// Outside paths can lengthen one another and so multiply, while the items of the repo are a fixed number.
		const outside = distinct.filter((t) => t.kind === "outside");
		return outside.length > MOST_OUTSIDE_PATHS ? [TOO_MANY] : distinct;
	}
	return targets.map((t) =>
		t.kind === "outside" && !t.unless && mayBeRepoMember(graph, t.path)
			? reachedBy(UNKNOWN, t)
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
		case "outside": {
			// std hands on what is in core and alloc, under the same path.
			const [root, ...rest] = target.path;
			return `${under}o${[STD_CRATES.has(root) ? "std" : root, ...rest].join("::")}`;
		}
		case "body":
			return `${under}b${target.item.startIndex}`;
		default:
			if (target === TOO_MANY) return "many";
			if (target === CRATELESS) return "crateless";
			if (isLikelyAbsent(target))
				return `${under}${isAbsent(target) ? "a" : "l"}`;
			return `${under}${isNamedByMacro(target) ? "n" : "u"}`;
	}
}

/** `targets` without repetitions. One that is reached in several ways is there where one of them is. */
export function unique(targets: Target[]): Target[] {
	if (targets.length < 2) return targets;
	const found = new Map<string, Target>();
	for (const target of targets) {
		const key = describe(target);
		const same = found.get(key);
		if (!same) {
			found.set(key, target);
			continue;
		}
		const joined = joinedWith(same, target);
		if (same.only && same.only !== target.only) {
			const only = target.only && fewest([...same.only, ...target.only]);
			found.set(key, { ...joined, only });
		} else found.set(key, joined);
	}
	return [...found.values()];
}

/** `target` with the cases of `other` too, which is the same. */
function joinedWith(target: Target, other: Target): Target {
	if (target.kind !== "outside" || other.kind !== "outside") return target;
	if (target.cases === other.cases) return target;
	return { ...target, cases: joinCases([target, other]) };
}

/** `target::name` */
function step(
	graph: ModuleGraph,
	target: Target,
	name: string,
	ns: Namespace,
	viewer: Module,
): Target[] {
	if (target.kind === "outside") {
		const { kind, path, isGuess, cases } = target;
		return [
			{
				kind,
				path: [...path, name],
				...(isGuess && { isGuess }),
				...(cases && { cases }),
			},
		];
	}
	if (target.kind === "unknown") {
		const isKept =
			isNamedByMacro(target) || isAbsent(target) || target === CRATELESS;
		return [isKept ? target : UNKNOWN];
	}
	if (target.kind === "body") {
		const { source } = graph.files.get(viewer.file)!;
		const variants = variantsInBody(source, target.item, name);
		return variants.length > 0 ? variants : [UNKNOWN];
	}
	if (target.kind === "module") {
		const member = lookup(graph, target.module, name, ns, viewer);
		if (member.found.length > 0) return orElsewhere(target.module, member);
		const { outside } = member;
		if (isOpen(member) || member.veiled || !target.module.crate.crate) {
			const isLikely =
				ns !== "macro" &&
				PRELUDE[ns].has(name) &&
				!isOpen({ ...member, macros: null }) &&
				!member.macros?.has(name);
			return [isLikely ? { kind: "unknown", absent: "likely" } : UNKNOWN];
		}
		if (outside.length === 0) return [ABSENT];
		const cases = outside.length > 1 ? joinCases(member.beside) : undefined;
		return outside.map((path) => ({ kind: "outside", path, cases }));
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
			t.kind === "module" ? [UNKNOWN] : step(graph, t, name, ns, viewer),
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

/** Whether `viewer` certainly finds nothing of the name in a module besides `known`. */
export const hasNone = (
	graph: ModuleGraph,
	module: Module,
	name: string,
	spaces: readonly Namespace[],
	viewer: Module,
	known: readonly Target[],
): boolean =>
	spaces.every((ns) =>
		step(graph, { kind: "module", module }, name, ns, viewer).every(
			(t) => isAbsent(t) || known.some((k) => isSameModule(k, t)),
		),
	);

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
			return name && nameIn(file.source, name) === segments[0];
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
