import { createRequire } from "node:module";
import type { Node, Parser, Tree } from "web-tree-sitter";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	dropNodes,
	NODE_TYPES,
	nodesOf,
	type NodeType,
} from "../../../../src/lib/rust/nodes.js";

let parser: Parser;
const trees: Tree[] = [];

beforeAll(async () => {
	const { Parser: TreeSitter, Language } = await import("web-tree-sitter");
	await TreeSitter.init();
	const wasm = createRequire(import.meta.url).resolve(
		"tree-sitter-rust/tree-sitter-rust.wasm",
	);
	parser = new TreeSitter();
	parser.setLanguage(await Language.load(wasm));
});

afterEach(() => {
	for (const tree of trees.splice(0)) tree.delete();
});

function parse(source: string): Tree {
	const tree = parser.parse(source)!;
	trees.push(tree);
	return tree;
}

const placesOf = (nodes: readonly (Node | null)[]): string[] =>
	nodes.map((n) => `${n!.type} ${n!.startIndex}-${n!.endIndex}`);

const SOURCE = `#![allow(unused)]
extern crate alloc; use std::fmt;
#[cfg(a)] mod m { pub trait T { type O; fn f(&self); fn g() {} } }
struct S<X>(Vec<Option<X>>, [u8; { 1 }]);
enum E { A } union U { a: u8 } type Q = m::S<S<u8>>;
macro_rules! mk { () => {} }
mk!();
impl m::T for S<u8> { fn f(&self) { { use a::b; mk!(); } fn inner() { mk! {} } } }
`;

describe("the nodes of a tree", () => {
	it.each([
		["code without an error", SOURCE],
		[
			"code with one",
			`${SOURCE} fn ) { mk!(); { struct } } fn last() { mk!() }`,
		],
		["no code", ""],
	])("are those that a search for their types finds: %s", (_name, source) => {
		const tree = parse(source);
		const lists: NodeType[][] = [
			...NODE_TYPES.map((type) => [type]),
			["macro_invocation", "macro_definition"],
			["block", "declaration_list", "type_arguments"],
			[...NODE_TYPES],
		];
		for (const types of lists)
			expect(placesOf(nodesOf(tree, ...types)), types.join()).toEqual(
				placesOf(tree.rootNode.descendantsOfType(types)),
			);
	});

	it("has each listed type in the code that is compared", () => {
		const tree = parse(SOURCE);
		expect(
			NODE_TYPES.filter((type) => nodesOf(tree, type).length === 0),
		).toEqual([]);
	});

	it("come in the order of the code, the outer one of two first", () => {
		const tree = parse("fn a() { { mk!(); } } fn b() {}");
		expect(
			placesOf(nodesOf(tree, "macro_invocation", "block", "function_item")),
		).toEqual([
			"function_item 0-21",
			"block 7-21",
			"block 9-19",
			"macro_invocation 11-16",
			"function_item 22-31",
			"block 29-31",
		]);
	});

	it("are searched for once for all that ask", () => {
		const tree = parse(SOURCE);
		let searches = 0;
		const root = tree.rootNode;
		Object.defineProperty(tree, "rootNode", {
			get: () => {
				searches++;
				return root;
			},
		});
		const blocks = nodesOf(tree, "block");
		expect(nodesOf(tree, "block")).toBe(blocks);
		expect(nodesOf(tree, "use_declaration")).toHaveLength(2);
		expect(searches).toBe(1);
	});

	it("are found again when they were dropped", () => {
		const tree = parse(SOURCE);
		const before = nodesOf(tree, "block");
		expect(dropNodes(tree)).toBe(true);
		expect(dropNodes(tree)).toBe(false);
		const after = nodesOf(tree, "block");
		expect(after).not.toBe(before);
		expect(placesOf(after)).toEqual(placesOf(before));
	});

	it("are those of the tree that is asked", () => {
		const [one, two] = [parse("fn a() {}"), parse("struct S; fn b() {}")];
		expect(placesOf(nodesOf(one, "function_item"))).toEqual([
			"function_item 0-9",
		]);
		expect(placesOf(nodesOf(two, "function_item"))).toEqual([
			"function_item 10-19",
		]);
	});
});
