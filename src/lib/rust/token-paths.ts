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

/** A pair of brackets, and the nearest pair of the same list around it. */
interface Nested<T> {
	from: number;
	to: number;
	outer: T | null;
}

/** The brackets around some `use` lines, and the paths that the lines between them give one name. */
interface MacroUse extends Nested<MacroUse> {
	paths: string[][];
	inRules: boolean;
}

/** The body of a `mod` that is written inside a macro. */
type MacroMod = Nested<MacroMod>;

// A path that starts with one of these means the same wherever a macro is used.
const FIXED_HEADS = new Set(["crate", "", "std", "core", "alloc"]);

// No real path is this long, and a longer one would be copied once for each name in its braces.
const LONGEST_PATH = 64;

/** The names that the `use` line at the token `at` brings, each with its path, in the order in which they stand. */
function linePaths(
	tokens: Token[],
	at: number,
	end: number,
): [string, string[]][] {
	const found: [string, string[]][] = [];
	const groups: string[][] = [];
	let path: string[] = [];
	const add = (segment: string): void => {
		if (path.length >= LONGEST_PATH) path = [NO_NAME];
		path.push(segment);
	};
	for (let i = at + 1; i < end; i++) {
		const { text } = tokens[i];
		if (text === ";" || text === "use") break;
		if (text === "{") {
			groups.push(path.slice());
		} else if (text === "," || text === "}") {
			if (text === "}") groups.pop();
			path = groups.at(-1)?.slice() ?? [];
		} else if (text === "::") {
			if (path.length === 0) add("");
		} else if (text === "$") {
			if (tokens[i + 1]?.text !== "crate") add(NO_NAME);
		} else if (isPathName(tokens[i])) {
			add(plain(text));
			const next = tokens[i + 1]?.text;
			const alias = next === "as" ? tokens[i + 2] : undefined;
			if (!alias && i + 1 < end && ![",", "}", ";"].includes(next)) continue;
			// `a::{self}` names `a`.
			if (path.length > 1 && path.at(-1) === "self") path.pop();
			found.push([alias ? plain(alias.text) : path.at(-1)!, path.slice()]);
			if (alias) i += 2;
		} else if (text === "*") {
			found.push(["*", path.slice()]);
		} else {
			add(NO_NAME);
		}
	}
	return found;
}

/** Sorts the pairs of one list by where they open, and tells each the nearest of the list around it. */
function nest<T extends Nested<T>>(list: T[]): T[] {
	list.sort((a, b) => a.from - b.from);
	let last: T | null = null;
	for (const pair of list) {
		while (last && last.to <= pair.from) last = last.outer;
		pair.outer = last;
		last = pair;
	}
	return list;
}

/** The innermost pair of a nested list around the token at `at`. */
function around<T extends Nested<T>>(list: readonly T[], at: number): T | null {
	let low = 0;
	let high = list.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (list[middle].from < at) low = middle + 1;
		else high = middle;
	}
	let found: T | null = list[low - 1] ?? null;
	while (found && found.to <= at) found = found.outer;
	return found;
}

/**
 * The `use` lines inside macro calls and macro bodies, which the tree does not show, by the name that they bring (`*`
 * for a glob), and the bodies of the modules that are written there.
 */
function usesInMacros(
	file: FileDecls,
	tokens: Token[],
): { uses: Map<string, MacroUse[]>; mods: MacroMod[] } {
	const macros = file.tree.rootNode
		.descendantsOfType(["macro_invocation", "macro_definition"])
		.flatMap((node) => (node ? [[node.startIndex, node.endIndex]] : []));
	const uses = new Map<string, MacroUse[]>();
	const mods: MacroMod[] = [];
	if (macros.length === 0) return { uses, mods };
	const pairs = matchingBrackets(tokens);
	// The open pairs, each with what holds for the tokens in it.
	const open: { from: number; inMod: boolean; inRules: boolean }[] = [];
	let macro = 0;
	let end = 0;
	tokens.forEach(({ text, start }, i) => {
		while (open.length > 0 && (pairs.get(open.at(-1)!.from) ?? Infinity) <= i)
			open.pop();
		while (macro < macros.length && macros[macro][0] <= start)
			end = Math.max(end, macros[macro++][1]);
		const outer = open.at(-1);
		const close = pairs.get(i);
		if (close !== undefined) {
			const isMod = start < end && tokens[i - 2]?.text === "mod";
			if (isMod) mods.push({ from: i, to: close, outer: null });
			open.push({
				from: i,
				inMod: isMod || !!outer?.inMod,
				inRules: !!outer?.inRules || tokens[i - 3]?.text === "macro_rules",
			});
		}
		if (text !== "use" || start >= end || tokens[i + 1]?.text === "<") return;
		const from = outer?.from ?? -1;
		const to = pairs.get(from) ?? tokens.length;
		for (const [name, written] of linePaths(tokens, i, to)) {
			// `self` and `super` in a module of a macro mean what is around it there, which the module tree has not.
			const path =
				outer?.inMod && ["self", "super"].includes(written[0])
					? [NO_NAME, ...written.slice(1)]
					: written;
			const use = {
				from,
				to,
				paths: [path],
				inRules: !!outer?.inRules,
				outer: null,
			};
			const list = uses.get(name);
			if (list) list.push(use);
			else uses.set(name, [use]);
		}
	});
	for (const [name, list] of uses) {
		const merged: MacroUse[] = [];
		// A line behind an inner pair of brackets belongs to a pair that opened before it.
		for (const use of list.sort((a, b) => a.from - b.from)) {
			const last = merged.at(-1);
			if (last?.from === use.from) last.paths.push(use.paths[0]);
			else merged.push(use);
		}
		uses.set(name, nest(merged));
	}
	return { uses, mods: nest(mods) };
}

/** Whether the token at `i` can bind the name that it is, or is inside a `let` pattern. */
function binds(tokens: Token[], i: number, inLet: boolean): boolean {
	const previous = tokens[i - 1]?.text;
	const next = tokens[i + 1]?.text;
	if (
		inLet ||
		["fn", "for", "static", "const", "mut", "ref", "|"].includes(previous)
	)
		return true;
	if (next === ":" || next === "|" || next === "=>") return true;
	// The one name in the brackets of an arm, as in `Some(x) =>`.
	return (
		(previous === "(" || previous === ",") &&
		next === ")" &&
		tokens[i + 2]?.text === "=>"
	);
}

/** Where each name is bound, or may be, in the order of the tokens. */
function bindings(tokens: Token[]): Map<string, number[]> {
	const found = new Map<string, number[]>();
	let inLet = false;
	tokens.forEach((token, i) => {
		const { text } = token;
		if (text === "let") inLet = true;
		else if (text === "=" || text === ";") inLet = false;
		if (!isPathName(token) || !binds(tokens, i, inLet)) return;
		const list = found.get(plain(text));
		if (list) list.push(i);
		else found.set(plain(text), [i]);
	});
	return found;
}

/** What the `use` lines inside a macro say of a name at a token. */
export type Brought = {
	// Those of the nearest lines around that bring it: several when `cfg` picks between them.
	paths: readonly (readonly string[])[] | undefined;
	// The name may mean something else than the lines, or the module around, would give.
	isDoubtful: boolean;
};

export function macroUses(
	file: FileDecls,
	tokens: Token[],
): (at: number, name: string) => Brought {
	const { uses, mods } = usesInMacros(file, tokens);
	let bound: Map<string, number[]> | undefined;
	const isBound = (name: string, { from, to }: MacroUse): boolean => {
		bound ??= bindings(tokens);
		const list = bound.get(name) ?? [];
		let low = 0;
		let high = list.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (list[middle] <= from) low = middle + 1;
			else high = middle;
		}
		return list[low] < to;
	};
	return (at, name) => {
		// A module sees no line around it.
		const floor = around(mods, at)?.from ?? -1;
		const nearest = (key: string): MacroUse | null => {
			const use = around(uses.get(key) ?? [], at);
			return use && use.from >= floor ? use : null;
		};
		const use = nearest(name);
		// A glob may bring any name, but not one that starts a path in its own way.
		if (!use)
			return {
				paths: undefined,
				isDoubtful:
					!["crate", "", "self", "super"].includes(name) &&
					nearest("*") !== null,
			};
		return {
			paths: use.paths,
			isDoubtful:
				isBound(name, use) ||
				(use.inRules && !use.paths.every((p) => FIXED_HEADS.has(p[0]))),
		};
	};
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

/** The repo declarations that a path at `offset` may mean, whatever doubt there is about which. */
export const mayNameAt = (
	graph: ModuleGraph,
	file: FileDecls,
	offset: number,
	path: readonly string[],
): Decl[] => mayName(graph, regionAt(file, offset).scope, path);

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
