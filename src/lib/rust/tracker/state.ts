import type { Node } from "web-tree-sitter";
import type { CallEdge, Range, RefEdge } from "../../models.js";
import type { Decl, FileDecls } from "../declarations.js";
import type { MethodIndex, Outcome } from "../methods.js";
import type { BodyBlock, ModuleGraph, TraitName } from "../modules.js";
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

/** What the generic parameters of an item stand for. */
export type Generics = {
	types: ReadonlyMap<string, Ty>;
	consts: ReadonlySet<string>;
};

/** The names that a block, an item or a match arm adds. */
export type Frame = {
	parent: Frame | null;
	boundary: boolean; // an item, which the variables outside do not reach
	vars: Map<string, Ty>;
	generics: Generics | null;
	block: BodyBlock | null; // what a block declares and imports
	locals: readonly BodyBlock[]; // `block` and those of the frames around, from the inside out
};

export type Context = {
	from: Decl | null;
	modPath: readonly string[];
	self: Ty;
	header?: { type: Node; frame: Frame }; // what the `impl` around is for, and where that is written
	traits: readonly TraitName[]; // of the `impl` and the traits around, which rustc has in scope there
	conditions: ReadonlySet<string>;
	asked: ReadonlySet<string>; // what a `where` clause around asks of anything but a plain parameter
	poisoned: boolean; // the source around did not parse, so bindings may be missing
};

export type Constructor = { decl: Decl } | { std: "Some" | "Ok" | "Err" };

export type Walk = {
	file: FileDecls;
	graph: ModuleGraph;
	index: MethodIndex;
	called: ReadonlySet<number>; // where the names stand that the tokens show as called
	macros: ReadonlyMap<number, string>; // the listed macros, by the start of their arguments
	visited: Set<number>;
	calls: TrackedCall[];
	values: RefEdge[]; // the functions that are named without being called
	decls: Map<number, Decl>; // by the start of the node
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
