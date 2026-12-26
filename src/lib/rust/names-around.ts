// What a name means inside an item, for all that module paths do not see: variables, generic parameters and the items of
// blocks.
import type { Node } from "web-tree-sitter";
import { parameterAt } from "./gated-parameters.js";
import {
	KEYWORD_SEGMENTS,
	mayGenerate,
	namesNothing,
	type Scope,
} from "./module-graph.js";
import {
	type Brings,
	innermostBrings,
	innermostMakes,
	resolvePath,
} from "./modules.js";
import type { Context, Frame, Generics, Walk } from "./tracker/state.js";
import { UNKNOWN } from "./tracker/types.js";
import type { Ty } from "./types.js";

/** All of a walk and of its context that the names need. */
type Place = Pick<Walk, "file" | "graph">;
type Around = Pick<Context, "modPath">;

// Stands for a variable that may or may not take the place of what is no variable.
export const MAYBE_VARIABLE: Ty = { k: "unknown" };

/** `at`: the code that is read, for the `cfg` attributes around it. Without it those of the innermost block count. */
export const scopeOf = (
	{ file }: Place,
	frame: Frame,
	{ modPath }: Around,
	at?: Node,
): Scope => ({
	file: file.file,
	modPath,
	locals: frame.locals,
	at: at?.startIndex ?? frame.locals[0]?.start,
});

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

export type Named =
	| { k: "variable"; type: Ty }
	| { k: "generic"; type: Ty }
	| { k: "item"; nodes: Node[]; frame: Frame } // of the block that declares it
	| { k: "doubt" }
	| null; // module paths decide, which see the `use` lines of the blocks

const DOUBT: Named = { k: "doubt" };

/** The parameter of an item that has the name, as if no `cfg` left it out. */
export const parameterOf = (
	{ generics }: Frame,
	name: string,
	ns: "value" | "type",
): Ty | undefined =>
	ns === "type"
		? generics?.types.get(name)
		: generics?.consts.has(name)
			? UNKNOWN
			: undefined;

/**
 * What a name means inside a function, as a value or as a type and the head of a path. This is the one walk over the
 * blocks for all that module paths do not see. As in rustc the innermost block wins, and in a block its variables come
 * first, then its items and named imports, then its globs, before anything of the block around it. `node`: where the name
 * stands, to tell whether a parameter under a `cfg` is there. Null for one that asks `parameterAt` on its own.
 */
export function lookupName(
	place: Place,
	frame: Frame,
	name: string,
	ns: "value" | "type",
	around: Around,
	node: Node | null,
): Named {
	const { graph } = place;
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
		const generic = parameterOf(at, name, ns);
		if (generic) {
			const scope = scopeOf(place, at, around);
			const builds = node && parameterAt(graph, scope, node, name);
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
		const scope = scopeOf(place, at, around);
		if (isMade && innermostMakes(graph, scope, name, ns)) return DOUBT;
		const here = innermostBrings(graph, scope, name, ns);
		if (here === "yes") return gated && DOUBT;
		if (here === "maybe" || brings === "no") brings = here;
	}
	if (!gated) return null;
	const module = { ...scopeOf(place, frame, around), locals: [] };
	const isAlone =
		brings !== "maybe" && namesNothing(resolvePath(graph, module, [name], ns));
	return isAlone ? gated : DOUBT;
}
