import type { Node } from "web-tree-sitter";
import type { CallEdge, Range } from "../../models.js";
import type { Decl, FileDecls, UseDecl } from "../declarations.js";
import type { MethodIndex, Outcome } from "../methods.js";
import type { ModuleGraph, TraitName } from "../modules.js";
import type { Ty } from "../types.js";

export type TrackedCall = {
	file: string;
	from: Decl | null;
	writtenName: string;
	nameStart: number;
	nameRange: Range;
	site: Range;
	kind: CallEdge["kind"];
	outcome: Outcome;
};

/** The declarations that share a name: more than one when `cfg` picks between them. */
export type BodyItem = { value: Node[]; type: Node[] };

/** The names that a block, a function or a match arm adds. */
export type Frame = {
	parent: Frame | null;
	boundary: boolean; // a function body, which the variables outside do not reach
	vars: Map<string, Ty>;
	items: Map<string, BodyItem>;
	uses: Set<string>; // names that the `use` lines of the block bind
	globs: ((name: string) => boolean)[]; // whether a glob of the block may bring a value of the name
	locals: readonly UseDecl[]; // of this block and of the ones around it
};

export type Context = {
	from: Decl | null;
	modPath: readonly string[];
	self: Ty;
	traits: readonly TraitName[]; // of the `impl` and the traits around, which rustc has in scope there
	generics: ReadonlyMap<string, Ty>;
	conditions: ReadonlySet<string>;
	poisoned: boolean; // the source around did not parse, so bindings may be missing
};

export type Constructor = { decl: Decl } | { std: "Some" | "Ok" | "Err" };

export type Walk = {
	file: FileDecls;
	graph: ModuleGraph;
	index: MethodIndex;
	visited: Set<number>;
	calls: TrackedCall[];
	decls: Map<number, Decl>; // by the start of the node
	uses: Map<number, UseDecl[]>; // `use` lines in blocks, by the start of the node
	aliases: Map<number, Ty>; // the targets of `type` items in bodies, by the start of the node
	expected: Map<number, Ty>; // the types written where closures stand, by the start of the closure
	// The walks that reach back into the modules above the one that asks, so that no import goes in a circle.
	expression: (
		walk: Walk,
		node: Node | null | undefined,
		frame: Frame,
		context: Context,
	) => Ty;
	closure: (
		walk: Walk,
		node: Node,
		hints: Ty[],
		frame: Frame,
		context: Context,
	) => Ty;
	bodyItem: (walk: Walk, node: Node, frame: Frame, context: Context) => void;
};
