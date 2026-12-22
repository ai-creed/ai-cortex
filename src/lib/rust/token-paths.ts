// Paths in code that is read token by token, and what they name in the module around them.
import type { Node } from "web-tree-sitter";
import { blockAt } from "./blocks.js";
import type { FileDecls } from "./declarations.js";
import { isIdentifier, type Token } from "./lexer.js";
import {
	type ModuleGraph,
	type Resolution,
	resolvePath,
	type Scope,
} from "./modules.js";

// Stands for a part of a path that is no name, so that the path resolves to nothing.
const NO_NAME = "<";

const plain = (text: string): string => text.replace(/^r#/u, "");

/** The `<` of the generic arguments or qualified type that the `>` at `close` ends. */
function openerOf(tokens: Token[], close: number): number | null {
	let depth = 0;
	for (let i = close; i >= 0; i--) {
		const { text } = tokens[i];
		if (text === ">") depth++;
		else if (text === "<" && --depth === 0) return i;
		else if (text === ";" || text === "{" || text === "}") break;
	}
	return null;
}

/** The names in `<Type as Trait>` that pick the path: those of the trait, or of the type without one. */
function qualified(tokens: Token[], open: number, close: number): string[] {
	let depth = 0;
	let names: string[] = [];
	for (let i = open + 1; i < close; i++) {
		const token = tokens[i];
		if (token.text === "<") depth++;
		else if (token.text === ">") depth--;
		else if (depth === 0 && token.text === "as") names = [];
		else if (depth === 0 && isIdentifier(token)) names.push(plain(token.text));
	}
	return names.length > 0 ? names : [NO_NAME];
}

/** The segments of the path that ends in the name at `at`, generic arguments dropped. */
export function pathAt(tokens: Token[], at: number): string[] {
	const segments = [plain(tokens[at].text)];
	let i = at;
	while (tokens[i - 1]?.text === "::") {
		let before = i - 2;
		if (tokens[before]?.text === ">") {
			const open = openerOf(tokens, before);
			if (open === null) return [NO_NAME, ...segments];
			if (tokens[open - 1]?.text === "::") {
				i = open;
				continue;
			}
			if (!tokens[open - 1] || !isIdentifier(tokens[open - 1]))
				return [...qualified(tokens, open, before), ...segments];
			before = open - 1;
		}
		const token = tokens[before];
		if (!token || !isIdentifier(token)) return ["", ...segments];
		segments.unshift(plain(token.text));
		i = before;
		if (tokens[i - 1]?.text === "$")
			return token.text === "crate" ? segments : [NO_NAME, ...segments];
	}
	return segments;
}

/** A module, block, `impl` or trait, and what a path written in it is seen from. */
type Region = {
	start: number;
	end: number;
	parent: Region | null;
	scope: Scope;
	self: string[] | null; // the names of what `Self` stands for
};

const regions = new WeakMap<FileDecls, Region[]>();

/** The names of the type or trait that `Self` stands for in `node`, when it is an `impl` or a trait. */
function selfPath(source: string, node: Node): string[] | null {
	const named = node.childForFieldName(
		node.type === "impl_item" ? "type" : "name",
	);
	if (!named) return null;
	const text = source.slice(named.startIndex, named.endIndex);
	return text.split("<")[0].split("::").map(plain);
}

/** The regions of a file in the order in which they start, each with the one around it. */
function regionsOf(file: FileDecls): Region[] {
	let found = regions.get(file);
	if (found) return found;
	const root: Region = {
		start: 0,
		end: Infinity,
		parent: null,
		scope: { file: file.file, modPath: [], locals: [] },
		self: null,
	};
	found = [root];
	let around = root;
	const nodes = file.tree.rootNode.descendantsOfType([
		"mod_item",
		"block",
		"impl_item",
		"trait_item",
	]);
	for (const node of nodes) {
		if (!node) continue;
		while (node.startIndex >= around.end) around = around.parent!;
		let { modPath, locals } = around.scope;
		let { self } = around;
		if (node.type === "mod_item") {
			const name = node.childForFieldName("name");
			if (!name) continue;
			const text = file.source.slice(name.startIndex, name.endIndex);
			modPath = [...modPath, plain(text)];
			locals = [];
			self = null;
		} else if (node.type === "block") {
			const block = blockAt(file, node);
			if (!block) continue;
			locals = [block, ...locals];
		} else {
			self = selfPath(file.source, node);
		}
		around = {
			start: node.startIndex,
			end: node.endIndex,
			parent: around,
			scope: { file: file.file, modPath, locals },
			self,
		};
		found.push(around);
	}
	regions.set(file, found);
	return found;
}

function regionAt(file: FileDecls, offset: number): Region {
	const list = regionsOf(file);
	let low = 0;
	let high = list.length;
	while (high - low > 1) {
		const middle = (low + high) >> 1;
		if (list[middle].start <= offset) low = middle;
		else high = middle;
	}
	let region = list[low];
	while (offset >= region.end) region = region.parent!;
	return region;
}

/** What a path written at `offset` names, seen from the modules and blocks around it. */
export function resolveAt(
	graph: ModuleGraph,
	file: FileDecls,
	offset: number,
	segments: readonly string[],
	ns: "type" | "value",
): Resolution {
	const { scope, self } = regionAt(file, offset);
	const path =
		segments[0] === "Self" && self ? [...self, ...segments.slice(1)] : segments;
	return resolvePath(graph, scope, path, ns);
}
