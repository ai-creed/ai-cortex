import type { Node } from "web-tree-sitter";
import { conditionsOf } from "./conditions.js";
import type { FileDecls, UseDecl } from "./declarations.js";
import { entriesOf, type Entry } from "./lists.js";
import { generatedAt } from "./macro-calls.js";
import {
	addTo,
	type BodyBlock,
	type BodyItem,
	type Generated,
	textIn,
} from "./module-graph.js";

const nameOf = (source: string, node: Node): string =>
	textIn(source, node).replace(/^r#/u, "");

const usesByStart = new WeakMap<FileDecls, Map<number, UseDecl[]>>();

/** What a `use` line of a body names, one entry for each name in its braces. */
function usesOf(file: FileDecls, line: Node): UseDecl[] {
	let uses = usesByStart.get(file);
	if (!uses) {
		uses = new Map();
		for (const use of file.localUses) addTo(uses, use.node.startIndex, use);
		usesByStart.set(file, uses);
	}
	return uses.get(line.startIndex) ?? [];
}

/** What macros may define beside the `use` lines of a block. rustc takes no two types of one name. */
function madeBeside(
	uses: BodyBlock["uses"],
	made: Generated | null,
): Generated | null {
	if (!made?.alone) return made;
	const alone = new Set(made.alone);
	for (const { use, gated } of uses)
		if (!gated && !use.glob) alone.delete(use.alias ?? use.path.at(-1)!);
	return { ...made, alone };
}

function read(file: FileDecls, block: Node): BodyBlock | null {
	const { source } = file;
	const uses: { use: UseDecl; gated: boolean }[] = [];
	const items = new Map<string, BodyItem>();
	const declare = ({ node, gated, modifier }: Entry): void => {
		if (node.type === "use_declaration") {
			for (const use of usesOf(file, node)) uses.push({ use, gated });
			return;
		}
		if (node.type === "foreign_mod_item") {
			for (const entry of entriesOf(node.childForFieldName("body"), source))
				declare({ ...entry, gated: gated || entry.gated });
			return;
		}
		const spaces = spacesOf(node);
		const name = node.childForFieldName("name");
		if (!name || spaces.length === 0) return;
		const key = nameOf(source, name);
		const item = items.get(key) ?? { type: [], value: [] };
		for (const ns of spaces) item[ns].push({ node, gated, modifier });
		items.set(key, item);
	};
	let entries = entriesOf(block, source);
	if (entries.some((entry) => entry.gated))
		entries = entriesOf(block, source, new Set(conditionsOf(block, source)));
	entries.forEach(declare);
	const generated = madeBeside(uses, generatedAt(file, block.startIndex));
	return uses.length > 0 || items.size > 0 || generated
		? { start: block.startIndex, uses, items, generated }
		: null;
}

/** The namespaces in which an item of a body has its name. */
function spacesOf(node: Node): ("type" | "value")[] {
	switch (node.type) {
		case "function_item":
		case "function_signature_item":
		case "const_item":
		case "static_item":
			return ["value"];
		case "struct_item":
			return node.childForFieldName("body")?.type === "field_declaration_list"
				? ["type"]
				: ["type", "value"];
		case "enum_item":
		case "union_item":
		case "trait_item":
		case "type_item":
		case "mod_item":
			return ["type"];
		default:
			return [];
	}
}

const blocks = new WeakMap<FileDecls, Map<number, BodyBlock | null>>();

/** What a block of a body declares and imports, which holds in all of it, also above the line; null for nothing. */
export function blockAt(file: FileDecls, block: Node): BodyBlock | null {
	let known = blocks.get(file);
	if (!known) {
		known = new Map();
		blocks.set(file, known);
	}
	let found = known.get(block.startIndex);
	if (found === undefined) {
		found = read(file, block);
		known.set(block.startIndex, found);
	}
	return found;
}

/** The blocks around `node` that declare or import something, from the inside out. */
export function blocksAround(file: FileDecls, node: Node): BodyBlock[] {
	const found: BodyBlock[] = [];
	for (let up = node.parent; up && up.type !== "mod_item"; up = up.parent) {
		const block = up.type === "block" && blockAt(file, up);
		if (block) found.push(block);
	}
	return found;
}
