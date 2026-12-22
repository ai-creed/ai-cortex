// Paths in code that is read token by token, and what they name in the module around them.
import type { Node } from "web-tree-sitter";
import { blockAt } from "./blocks.js";
import type { Decl, FileDecls } from "./declarations.js";
import { genericsIn } from "./lists.js";
import {
	isIdentifier,
	KEYWORDS,
	matchingBrackets,
	type Token,
} from "./lexer.js";
import {
	mayName,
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

// The keywords that can be a part of a path.
const PATH_KEYWORDS = new Set(["self", "Self", "super", "crate"]);

const isPathName = (token: Token | undefined): token is Token =>
	token !== undefined &&
	isIdentifier(token) &&
	(!KEYWORDS.has(token.text) || PATH_KEYWORDS.has(token.text));

/** The segments of the path that ends in the name at `at`, generic arguments dropped. */
export function pathAt(tokens: Token[], at: number): string[] {
	// From the last segment to the first.
	const found = [plain(tokens[at].text)];
	const after = (...head: string[]): string[] => head.concat(found.reverse());
	let i = at;
	while (tokens[i - 1]?.text === "::") {
		let before = i - 2;
		if (tokens[before]?.text === ">") {
			const open = openerOf(tokens, before);
			if (open === null) return after(NO_NAME);
			if (tokens[open - 1]?.text === "::") {
				i = open;
				continue;
			}
			if (!isPathName(tokens[open - 1]))
				return after(...qualified(tokens, open, before));
			before = open - 1;
		}
		const token = tokens[before];
		// A metavariable can be named like a keyword.
		const isMetavariable = tokens[before - 1]?.text === "$";
		if (!isPathName(token) && !(isMetavariable && isIdentifier(token)))
			return after("");
		found.push(plain(token.text));
		i = before;
		if (tokens[i - 1]?.text === "$")
			return token.text === "crate" ? after() : after(NO_NAME);
	}
	return after();
}

/** A name that a `use` line inside a macro brings, and the tokens between the brackets around the line. */
type MacroUse = { name: string; original: string; from: number; to: number };

/** The `use` lines inside macro calls and macro bodies, which the tree does not show. */
function usesInMacros(file: FileDecls, tokens: Token[]): MacroUse[] {
	const macros = file.tree.rootNode
		.descendantsOfType(["macro_invocation", "macro_definition"])
		.flatMap((node) => (node ? [[node.startIndex, node.endIndex]] : []));
	if (macros.length === 0) return [];
	const pairs = matchingBrackets(tokens);
	const open: number[] = [];
	const found: MacroUse[] = [];
	let macro = 0;
	let end = 0;
	tokens.forEach(({ text, start }, i) => {
		while (open.length > 0 && (pairs.get(open.at(-1)!) ?? Infinity) <= i)
			open.pop();
		if (pairs.has(i)) open.push(i);
		while (macro < macros.length && macros[macro][0] <= start)
			end = Math.max(end, macros[macro++][1]);
		if (text !== "use" || start >= end || tokens[i + 1]?.text === "<") return;
		const around = open.at(-1) ?? -1;
		const to = pairs.get(around) ?? tokens.length;
		for (let j = i + 1; j < to && tokens[j].text !== ";"; j++) {
			if (!isPathName(tokens[j])) continue;
			const next = tokens[j + 1]?.text;
			const alias = next === "as" ? tokens[j + 2] : undefined;
			const isLast =
				tokens[j - 1]?.text !== "as" && [",", "}", ";"].includes(next ?? "");
			if (!alias && !isLast) continue;
			found.push({
				name: plain((alias ?? tokens[j]).text),
				original: plain(tokens[j].text),
				from: around,
				to,
			});
		}
	});
	return found;
}

/**
 * What a `use` line inside a macro, the nearest around the token at `at`, brings under `name`: the last name of its
 * path.
 */
export function macroUses(
	file: FileDecls,
	tokens: Token[],
): (at: number, name: string) => string | undefined {
	const uses = usesInMacros(file, tokens);
	return (at, name) =>
		uses
			.filter((u) => u.name === name && u.from < at && at < u.to)
			.sort((a, b) => a.to - a.from - (b.to - b.from))[0]?.original;
}

/** A module, block, `impl` or trait, and what a path written in it is seen from. */
type Region = {
	start: number;
	end: number;
	parent: Region | null;
	scope: Scope;
	self: string[] | null; // the names of what `Self` stands for
	generics: ReadonlySet<string>; // the generic parameters of the item that starts here
};

const NO_GENERICS: ReadonlySet<string> = new Set();

// The items that can have generic parameters.
const GENERIC_ITEMS = new Set(
	"function_item function_signature_item struct_item enum_item union_item trait_item impl_item type_item associated_type".split(
		" ",
	),
);

/** The names of the type and const parameters of an item. */
function parametersOf(source: string, node: Node): ReadonlySet<string> {
	const list = node.childForFieldName("type_parameters");
	if (!list) return NO_GENERICS;
	return new Set(
		genericsIn(list, source).map(({ node: parameter }) => {
			const name = parameter.childForFieldName("name") ?? parameter;
			return plain(source.slice(name.startIndex, name.endIndex));
		}),
	);
}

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
		generics: NO_GENERICS,
	};
	found = [root];
	let around = root;
	const nodes = file.tree.rootNode.descendantsOfType([
		"mod_item",
		"block",
		...GENERIC_ITEMS,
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
		} else if (node.type === "impl_item" || node.type === "trait_item") {
			self = selfPath(file.source, node);
		}
		const generics = GENERIC_ITEMS.has(node.type)
			? parametersOf(file.source, node)
			: NO_GENERICS;
		around = {
			start: node.startIndex,
			end: node.endIndex,
			parent: around,
			scope: { file: file.file, modPath, locals },
			self,
			generics,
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

/** The inline modules around an offset, as one string. */
export const modPathAt = (file: FileDecls, offset: number): string =>
	regionAt(file, offset).scope.modPath.join(".");

/** Whether `name` is a generic parameter of an item around an offset. */
export function isGenericAt(
	file: FileDecls,
	offset: number,
	name: string,
): boolean {
	for (let at: Region | null = regionAt(file, offset); at; at = at.parent)
		if (at.generics.has(name)) return true;
	return false;
}

/** The repo declarations that a plain name at `offset` may mean, whatever doubt there is about which. */
export const mayNameAt = (
	graph: ModuleGraph,
	file: FileDecls,
	offset: number,
	name: string,
): Decl[] => mayName(graph, regionAt(file, offset).scope, name);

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
