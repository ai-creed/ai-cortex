import type { Node } from "web-tree-sitter";
import { rangeFromNode } from "../../adapters/_range.js";
import type { CallEdge } from "../../models.js";
import { blockAt } from "../blocks.js";
import { type Decl, isFunction, type UseDecl } from "../declarations.js";
import { parameterAt } from "../gated-parameters.js";
import { genericsIn } from "../lists.js";
import { boundIn, namesIn } from "../macro-bindings.js";
import { macroEffect } from "../macro-calls.js";
import type { Outcome } from "../methods.js";
import {
	KEYWORD_SEGMENTS,
	mayGenerate,
	namesNothing,
	segmentsIn,
} from "../module-graph.js";
import { typesBehind } from "../module-lookup.js";
import {
	type Brings,
	innermostBrings,
	innermostMakes,
	mayCall,
	mayStartInRepo,
	type Resolution,
	resolvePath,
	type Scope,
} from "../modules.js";
import { nameIn, nodesOf } from "../nodes.js";
import { behindMacros } from "../renames.js";
import { type Names, type Ty, typeOf, unknownOf } from "../types.js";
import { repoNamesOf } from "../values.js";
import type { Context, Frame, Generics, Walk } from "./state.js";
import { join, thaw, UNKNOWN } from "./types.js";

export const childrenOf = (node: Node | null | undefined): Node[] =>
	(node?.namedChildren ?? []).filter(
		(child): child is Node => child !== null && !child.type.includes("comment"),
	);

/** The sub-patterns in their places: `_` is a token without a name. */
export const positions = (node: Node): Node[] =>
	node.children.filter(
		(c): c is Node =>
			c !== null &&
			(c.isNamed || c.type === "_") &&
			!c.type.includes("comment") &&
			c.type !== "mutable_specifier",
	);

export const textOf = (walk: Walk, node: Node): string =>
	walk.file.source.slice(node.startIndex, node.endIndex);

export const nameOf = (walk: Walk, node: Node): string =>
	nameIn(walk.file.source, node);

/** The listed macro in place of whose arguments a node stands. */
export const macroAt = (
	walk: Walk,
	node: Node | null | undefined,
): string | undefined => (node ? walk.macros.get(node.startIndex) : undefined);

/** The segments of a path without generic arguments; null for `<T>::name` and the like. */
export const segmentsOf = (walk: Walk, node: Node): string[] | null =>
	segmentsIn(node, walk.file.source);

/** `at`: the code that is read, for the `cfg` attributes around it. Without it those of the innermost block count. */
export const scopeOf = (
	walk: Walk,
	frame: Frame,
	context: Context,
	at?: Node,
): Scope => ({
	file: walk.file.file,
	modPath: context.modPath,
	locals: frame.locals,
	at: at?.startIndex ?? frame.locals[0]?.start,
});

/**
 * The generic parameters and the types of the bodies around, which module paths do not see: an alias stands for its
 * target, any other type of a body is not known.
 */
export const typeNames = (
	walk: Walk,
	frame: Frame,
	context: Context,
): Names => ({
	get(name) {
		const named = lookupName(walk, frame, name, "type", context);
		switch (named?.k) {
			case "generic":
				return named.type;
			case "item":
				return join(
					named.nodes.map((node) =>
						aliasType(walk, node, named.frame, context),
					),
				);
			case "doubt":
				return UNKNOWN;
			default:
				return undefined;
		}
	},
});

function aliasType(walk: Walk, item: Node, frame: Frame, context: Context): Ty {
	const known = walk.aliases.get(item.startIndex);
	if (known) return known;
	walk.aliases.set(item.startIndex, UNKNOWN);
	const target =
		item.type === "type_item" ? item.childForFieldName("type") : null;
	const whole = target
		? writtenBy(walk, item, target, frame, context)
		: UNKNOWN;
	const type = item.childForFieldName("type_parameters")
		? unknownOf([whole])
		: whole;
	walk.aliases.set(item.startIndex, type);
	return type;
}

export const written = (
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): Ty =>
	typeOf(
		node,
		scopeOf(walk, frame, context, node),
		context.self,
		typeNames(walk, frame, context),
		walk.graph,
	);

/** `generics`: the frame is that of an item with these parameters. */
export const newFrame = (
	parent: Frame | null,
	generics: Generics | null = null,
): Frame => ({
	parent,
	boundary: generics !== null,
	vars: new Map(),
	generics,
	block: null,
	locals: parent?.locals ?? [],
});

/** The frame of a block, or of the body of a module inside a function. */
export function blockFrame(walk: Walk, node: Node, parent: Frame): Frame {
	const frame = newFrame(parent);
	const block = blockAt(walk.file, node);
	return block ? { ...frame, block, locals: [block, ...parent.locals] } : frame;
}

export const NO_GENERICS: Generics = { types: new Map(), consts: new Set() };

/** A type that `item`, a function or constant of the block of `frame`, writes. Of the generics it sees only its own. */
export function writtenBy(
	walk: Walk,
	item: Node,
	type: Node,
	frame: Frame,
	context: Context,
): Ty {
	const types = genericsIn(
		item.childForFieldName("type_parameters"),
		walk.file.source,
	)
		.filter(({ node }) => node.type !== "const_parameter")
		.map(({ node }): [string, Ty] => [
			nameOf(walk, node.childForFieldName("name") ?? node),
			UNKNOWN,
		]);
	const generics = { types: new Map(types), consts: NO_GENERICS.consts };
	const inside = { ...context, self: UNKNOWN };
	return written(walk, type, newFrame(frame, generics), inside);
}

// Stands for a variable that may or may not take the place of what is no variable.
const MAYBE_VARIABLE: Ty = { k: "unknown" };

/** What a value is called so before something may bind the name. */
function meaning(
	walk: Walk,
	name: string,
	frame: Frame,
	context: Context,
): { before: Named; isKnown: boolean } {
	const before = lookupName(walk, frame, name, "value", context);
	const isKnown =
		before !== null ||
		!namesNothing(resolve(walk, [name], "value", frame, context));
	return { before, isKnown };
}

/** Binds through `bind` something that may or may not take the place of what the names were before. */
export function bindGated(
	walk: Walk,
	frame: Frame,
	context: Context,
	bind: (into: Frame) => void,
): void {
	const into = newFrame(frame);
	bind(into);
	for (const [name, type] of into.vars) {
		const { before, isKnown } = meaning(walk, name, frame, context);
		if (before?.k === "variable")
			frame.vars.set(name, thaw(join([before.type, type])));
		else frame.vars.set(name, isKnown ? MAYBE_VARIABLE : type);
	}
}

export type Named =
	| { k: "variable"; type: Ty }
	| { k: "generic"; type: Ty }
	| { k: "item"; nodes: Node[]; frame: Frame } // of the block that declares it
	| { k: "doubt" }
	| null; // module paths decide, which see the `use` lines of the blocks

const DOUBT: Named = { k: "doubt" };

/**
 * What a name means inside a function, as a value or as a type and the head of a path. This is the one walk over the
 * blocks for all that module paths do not see. As in rustc the innermost block wins, and in a block its variables come
 * first, then its items and named imports, then its globs, before anything of the block around it. `node`: where the name
 * stands, to tell whether a parameter under a `cfg` is there. Without a `node` it is.
 */
export function lookupName(
	walk: Walk,
	frame: Frame,
	name: string,
	ns: "value" | "type",
	context: Context,
	node?: Node,
): Named {
	let outside = false;
	// What the inner blocks have under `cfg`, and whether their `use` lines may bring the name. After either, what a
	// block further out has is not certain.
	let gated: Named = null;
	let brings: Brings = "no";
	for (let at: Frame | null = frame; at; at = at.parent) {
		const unsure = gated !== null || brings === "maybe";
		const type = ns === "value" && !outside && at.vars.get(name);
		if (type)
			return unsure || type === MAYBE_VARIABLE
				? DOUBT
				: { k: "variable", type };
		const generic =
			ns === "type"
				? at.generics?.types.get(name)
				: at.generics?.consts.has(name) && UNKNOWN;
		if (generic) {
			const scope = scopeOf(walk, at, context);
			const builds = node && parameterAt(walk.graph, scope, node, name);
			if (unsure || (builds?.present && builds.absent)) return DOUBT;
			if (!builds || builds.present) return { k: "generic", type: generic };
		}
		outside ||= at.boundary;
		if (!at.block || KEYWORD_SEGMENTS.has(name)) continue;
		const entries = at.block.items.get(name)?.[ns] ?? [];
		if (entries.length > 0) {
			if (unsure || brings === "hardly") return DOUBT;
			const nodes = entries.map((entry) => entry.node);
			const item: Named = { k: "item", nodes, frame: at };
			if (entries.some((entry) => !entry.gated)) return item;
			gated = item;
		}
		const isMade = mayGenerate(at.block, name, ns);
		if (at.block.uses.length === 0) {
			if (isMade) return DOUBT;
			continue;
		}
		const scope = scopeOf(walk, at, context);
		if (isMade && innermostMakes(walk.graph, scope, name, ns)) return DOUBT;
		const here = innermostBrings(walk.graph, scope, name, ns);
		if (here === "yes") return gated && DOUBT;
		if (here === "maybe" || brings === "no") brings = here;
	}
	if (!gated) return null;
	const module = { ...scopeOf(walk, frame, context), locals: [] };
	const isAlone =
		brings !== "maybe" &&
		namesNothing(resolvePath(walk.graph, module, [name], ns));
	return isAlone ? gated : DOUBT;
}

/** `at`: the code that has the path. */
export function resolve(
	walk: Walk,
	segments: readonly string[],
	ns: "value" | "type",
	frame: Frame,
	context: Context,
	at?: Node,
): Resolution {
	const scope = scopeOf(walk, frame, context, at);
	return resolvePath(walk.graph, scope, segments, ns);
}

/**
 * Whether a capitalised name in a pattern is a constant, a unit struct or a variant, which binds nothing. A variable may
 * take the place of a function.
 */
export function isConstant(
	walk: Walk,
	name: string,
	frame: Frame,
	context: Context,
): boolean {
	if (!/^[A-Z]/u.test(name)) return false;
	const isNoFunction = (item: Node): boolean =>
		!["function_item", "function_signature_item"].includes(item.type);
	const named = lookupName(walk, frame, name, "value", context);
	if (named?.k === "variable") return false;
	if (named?.k === "item") return named.nodes.every(isNoFunction);
	const found = resolve(walk, [name], "value", frame, context);
	switch (found.kind) {
		case "outside":
			return true;
		case "decls":
			return !found.decls.some(isFunction);
		case "body":
			return found.items.every(isNoFunction);
		default:
			return false;
	}
}

/** Whether a call or a struct literal can make or run something of the repo that has the name. */
function isOfRepo(walk: Walk, name: string, isCall: boolean): boolean {
	const { any, made } = repoNamesOf(walk.graph);
	return made.has(name) || (isCall && any.has(name));
}

/**
 * The names that a call or a struct literal through an alias may mean: one for each original where `cfg` picks between
 * renames, as far as the repo has them.
 */
export function originalNames(
	walk: Walk,
	segments: readonly string[],
	ns: "value" | "type",
	found: Resolution | null,
	frame: Frame,
	context: Context,
): string[] {
	const names = seenNames(walk, segments, ns, found, frame, context);
	const isOurs = (own: string): boolean => isOfRepo(walk, own, ns === "value");
	const others = behindMacros(walk.graph, segments, ns).filter(isOurs);
	if (others.length === 0) return names;
	return [...new Set([...names.filter(isOurs), ...others])];
}

/** Those that the module tree and the `use` lines around show. */
function seenNames(
	walk: Walk,
	segments: readonly string[],
	ns: "value" | "type",
	found: Resolution | null,
	frame: Frame,
	context: Context,
): string[] {
	const name = segments.at(-1)!;
	const isCall = ns === "value";
	const mayMean = (path: readonly string[]): string[] =>
		isCall ? mayCall(walk.graph, scopeOf(walk, frame, context), path) : [];
	const decls = found?.kind === "decls" ? found.decls : [];
	if (decls.length > 0 && decls.every((d) => d.name === decls[0].name))
		return [decls[0].name];
	const meant = new Set(
		decls.flatMap((d) =>
			isCall && isFunction(d) ? d.name : (madeName(walk, [d]) ?? []),
		),
	);
	// The last name of a longer path is not looked up where the aliases of this module are.
	if (segments.length > 1) {
		for (const own of mayMean(segments)) meant.add(own);
		return meant.size > 0 ? [...meant] : [name];
	}
	const { paths, isSure } = aliasesOf(walk, name, isCall, frame, context);
	const { made } = repoNamesOf(walk.graph);
	const isOurs = (own: string): boolean => isOfRepo(walk, own, isCall);
	const resolved = paths.map((path) => ({
		path,
		own: path.at(-1)!,
		found: resolve(walk, path, ns, frame, context),
	}));
	// Those that only lack an answer since a macro could bring the crate that they start with.
	const unlikely: string[] = [];
	for (const { path, own, found: behind } of resolved) {
		if (behind.kind === "outside") continue;
		const second = behind.kind === "decls" && madeName(walk, behind.decls);
		const names = mayMean(path);
		const isLikely =
			behind.kind !== "unknown" ||
			mayStartInRepo(walk.graph, scopeOf(walk, frame, context), path);
		if (names.length > 0) for (const n of names) meant.add(n);
		else if (isOurs(own))
			if (isLikely) meant.add(own);
			else unlikely.push(own);
		else if (second) meant.add(second);
	}
	// What is further out is hidden by a line that is there whatever `cfg` decides.
	if (!isSure) for (const own of mayMean(segments)) meant.add(own);
	if (meant.size > 0) return [...meant];
	if (unlikely.length > 0) return unlikely;
	// A macro or a glob may bring the repo item of the written name, where no `use` line shows it.
	// A constructor of the repo may stand beside the rename without a `use` line of its own, so only a call that can mean
	// nothing but a function is ruled out this way.
	const isOnlyOutside =
		isCall &&
		!made.has(name) &&
		resolved.length > 0 &&
		resolved.every((r) => r.found.kind === "outside") &&
		!mayBringUnseen(walk, frame);
	return [isOurs(name) && !isOnlyOutside ? name : (resolved[0]?.own ?? name)];
}

/**
 * The paths that the `use` lines around give the name `name`, from the inside out. `isSure`: one of a body is there
 * whatever `cfg` decides, and hides those further out, while no line of a block inside of it may bring the name.
 */
function aliasesOf(
	walk: Walk,
	name: string,
	isCall: boolean,
	frame: Frame,
	context: Context,
): { paths: (readonly string[])[]; isSure: boolean } {
	const isAliasLine = (use: UseDecl): boolean =>
		use.alias === name && !(isCall && use.onlyType);
	const paths: (readonly string[])[] = [];
	let isAlone = true;
	for (const { uses } of frame.locals) {
		const lines = uses.filter(({ use }) => isAliasLine(use));
		for (const { use } of lines) paths.push(use.path);
		if (lines.some(({ gated }) => !gated)) return { paths, isSure: isAlone };
		isAlone &&= !uses.some(
			({ use }) => use.glob || (!use.alias && use.path.at(-1) === name),
		);
	}
	const here = context.modPath.join(".");
	for (const use of walk.file.uses)
		if (use.modPath.join(".") === here && isAliasLine(use))
			paths.push(use.path);
	return { paths, isSure: false };
}

/** The one name of the structs and variants behind `decls`, such as behind a type alias. */
function madeName(walk: Walk, decls: Decl[]): string | undefined {
	const made = decls
		.flatMap((d) => (d.kind === "type" ? typesBehind(walk.graph, [d]) : [d]))
		.filter((d) => d.kind === "struct" || d.kind === "enum_member");
	return made.every((d) => d.name === made[0].name) ? made[0]?.name : undefined;
}

const mayBringUnseen = ({ file }: Walk, frame: Frame): boolean =>
	nodesOf(file.tree, "macro_invocation").length > 0 ||
	file.uses.some((u) => u.glob) ||
	frame.locals.some(({ uses }) => uses.some(({ use }) => use.glob));

export function record(
	walk: Walk,
	name: Node,
	site: Node,
	kind: CallEdge["kind"],
	outcome: Outcome,
	context: Context,
): void {
	walk.visited.add(name.startIndex);
	const writtenName = nameOf(walk, name);
	// Broken code such as `x.()` has a call without a name.
	if (!writtenName) return;
	walk.calls.push({
		file: walk.file.file,
		from: context.from,
		writtenName,
		nameStart: name.startIndex,
		nameRange: rangeFromNode(name),
		site: rangeFromNode(site),
		kind,
		outcome: context.poisoned
			? { kind: "unproved", names: namesOf(outcome) ?? [writtenName] }
			: outcome,
	});
}

/** The original names of the functions, structs or variants that a call may reach. */
export function namesOf(outcome: Outcome): readonly string[] | undefined {
	if (outcome.kind === "unproved") return outcome.names;
	return outcome.kind === "linked"
		? [...new Set(outcome.candidates.map((d) => d.name))]
		: undefined;
}

/** What `names` were before may no longer hold from here on, since something that is not read may bind them. */
function hideNames(
	walk: Walk,
	names: Iterable<string>,
	frame: Frame,
	context: Context,
): void {
	for (const name of names) {
		if (isConstant(walk, name, frame, context)) continue;
		const { before, isKnown } = meaning(walk, name, frame, context);
		if (before?.k === "variable") frame.vars.set(name, UNKNOWN);
		else if (isKnown) frame.vars.set(name, MAYBE_VARIABLE);
	}
}

/** Hides the names in a part of a pattern that is not read. */
export const hideByPattern = (
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): void => hideNames(walk, namesIn(textOf(walk, node)), frame, context);

/**
 * The type of a variable, given what each part of an `|` pattern binds under its name; undefined when it is none. rustc
 * wants the same names in all parts, so where one binds it for certain, or one does not have it, the others do so too.
 */
export function joinBound(types: readonly (Ty | undefined)[]): Ty | undefined {
	const known = types.filter((type) => type !== MAYBE_VARIABLE);
	if (known.length === 0) return MAYBE_VARIABLE;
	if (known.every((type) => type === undefined)) return undefined;
	return known.length < types.length
		? UNKNOWN
		: join(types.map((type) => type ?? UNKNOWN));
}

/** What the names that a macro may bind were before no longer holds in the rest of the block. */
export function hideByMacro(
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): void {
	const tree = childrenOf(node).find((c) => c.type === "token_tree");
	const called = node.childForFieldName("macro");
	const path = called && segmentsOf(walk, called);
	if (!tree) return;
	const text = textOf(walk, tree);
	const scope = scopeOf(walk, frame, context);
	const effect = path
		? macroEffect(walk.graph, scope, path, text, tree.startIndex)
		: "written";
	if (effect === "none") return;
	if (effect === "every") {
		for (let at: Frame | null = frame; at; at = at.boundary ? null : at.parent)
			for (const name of at.vars.keys()) frame.vars.set(name, UNKNOWN);
		return;
	}
	const names = effect === "any" ? namesIn(text) : boundIn(text);
	hideNames(walk, names, frame, context);
}
