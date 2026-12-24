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
import { addTo } from "./module-graph.js";
import {
	mayCall,
	mayName,
	mayStartInRepo,
	type ModuleGraph,
	type Resolution,
	resolvePath,
	type Scope,
} from "./modules.js";
import { around, nest, type Nested } from "./nested.js";
import { nodesOf, type NodeType } from "./nodes.js";
import { MAX_NESTING } from "./source.js";

// Stands for a part of a path that is no name, so that the path resolves to nothing.
const NO_NAME = "<";

const plain = (text: string): string => text.replace(/^r#/u, "");

/** The `<` of the generic arguments or qualified type that the `>` at `close` ends, if they are not too deep. */
function openerOf(tokens: Token[], close: number): number | null {
	let depth = 0;
	for (let i = close; i >= 0 && depth <= MAX_NESTING; i--) {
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

/** The brackets around some `use` lines, and the paths that the lines between them give one name. */
interface MacroUse extends Nested<MacroUse> {
	paths: string[][];
	inRules: boolean;
	// `crate` without `$` in an exported macro is the crate that uses it.
	isOfCaller: boolean;
}

/** The body of a `mod` that is written inside a macro. */
interface MacroMod extends Nested<MacroMod> {
	// A line in it may reach the lines around it.
	looksOut: boolean;
}

// A path that starts with one of these means the same wherever a macro is used.
const FIXED_HEADS = new Set(["crate", "", "std", "core", "alloc"]);

// No real path is this long, and a longer one would be copied once for each name in its braces.
const LONGEST_PATH = 64;

/** `onlyType`: see `UseDecl`. */
type LineName = { name: string; path: string[]; onlyType: boolean };

/** The names that the `use` line at the token `at` brings, each with its path, in the order in which they stand. */
export function linePaths(
	tokens: Token[],
	at: number,
	end: number,
): LineName[] {
	const found: LineName[] = [];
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
			const onlyType = path.length > 1 && path.at(-1) === "self";
			if (onlyType) path.pop();
			const name = alias ? plain(alias.text) : path.at(-1)!;
			found.push({ name, path: path.slice(), onlyType });
			if (alias) i += 2;
		} else if (text === "*") {
			found.push({ name: "*", path: path.slice(), onlyType: false });
		} else {
			add(NO_NAME);
		}
	}
	return found;
}

/** Whether an attribute in front of the token at `at` exports the macro that starts there. */
function isExported(tokens: Token[], at: number): boolean {
	let i = at - 1;
	while (tokens[i]?.text === "]") {
		for (let depth = 0; i >= 0; i--) {
			const { text } = tokens[i];
			if (text === "]") depth++;
			else if (text === "[" && --depth === 0) break;
			else if (text === "macro_export") return true;
		}
		i -= 2;
	}
	return false;
}

/** What the lines are listed under that bring `name` as the start of a longer path, so as a module or a type. */
const asHead = (name: string): string => `${name}::`;

/**
 * The `use` lines inside macro calls and macro bodies, which the tree does not show, by the name that they bring (`*`
 * for a glob), and the bodies of the modules that are written there.
 */
function usesInMacros(
	file: FileDecls,
	tokens: Token[],
): { uses: Map<string, MacroUse[]>; mods: MacroMod[] } {
	const macros = nodesOf(file.tree, "macro_invocation", "macro_definition").map(
		(node) => [node.startIndex, node.endIndex],
	);
	const uses = new Map<string, MacroUse[]>();
	const mods: MacroMod[] = [];
	if (macros.length === 0) return { uses, mods };
	const pairs = matchingBrackets(tokens);
	// The open pairs, each with what holds for the tokens in it.
	const open: {
		from: number;
		mod: MacroMod | null;
		inRules: boolean;
		isExported: boolean;
	}[] = [];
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
			// The name may be written as `#name` or `$name`.
			const isMod =
				start < end &&
				(tokens[i - 2]?.text === "mod" ||
					(["#", "$"].includes(tokens[i - 2]?.text) &&
						tokens[i - 3]?.text === "mod"));
			let mod = outer?.mod ?? null;
			if (isMod) {
				mod = { from: i, to: close, outer: null, looksOut: false };
				mods.push(mod);
			}
			const isRules = tokens[i - 3]?.text === "macro_rules";
			open.push({
				from: i,
				mod,
				inRules: !!outer?.inRules || isRules,
				isExported:
					!!outer?.isExported || (isRules && isExported(tokens, i - 3)),
			});
		}
		if (text !== "use" || start >= end || tokens[i + 1]?.text === "<") return;
		const from = outer?.from ?? -1;
		const to = pairs.get(from) ?? tokens.length;
		let isOfCaller = false;
		if (outer?.isExported)
			for (let j = i + 1; j < to && tokens[j].text !== ";"; j++)
				if (tokens[j].text === "crate" && tokens[j - 1].text !== "$")
					isOfCaller = true;
		for (const { name, path, onlyType } of linePaths(tokens, i, to)) {
			// One module more for each further `super`, from the innermost out.
			let supers = 0;
			while (path[supers] === "super") supers++;
			let reach = Math.max(supers, name === "*" ? 1 : 0);
			let marked: MacroMod | null = null;
			for (let j = open.length - 1; j >= 0 && reach > 0; j--) {
				const { mod } = open[j];
				if (!mod || mod === marked) continue;
				mod.looksOut = true;
				marked = mod;
				reach--;
			}
			const keys = [...(onlyType ? [] : [name]), asHead(name)];
			for (const key of name === "*" ? ["*"] : keys)
				addTo(uses, key, {
					from,
					to,
					paths: [path],
					inRules: !!outer?.inRules,
					isOfCaller,
					outer: null,
				});
		}
	});
	for (const [name, list] of uses) {
		const merged: MacroUse[] = [];
		// A line behind an inner pair of brackets belongs to a pair that opened before it.
		for (const use of list.sort((a, b) => a.from - b.from)) {
			const last = merged.at(-1);
			if (last?.from === use.from) {
				last.paths.push(use.paths[0]);
				last.isOfCaller ||= use.isOfCaller;
			} else merged.push(use);
		}
		uses.set(name, nest(merged));
	}
	return { uses, mods: nest(mods) };
}

/** The `(` or `[` that the closer at `at` ends, or the `{` of a `}`. */
function openersOf(pairs: Map<number, number>): Map<number, number> {
	return new Map([...pairs].map(([open, close]) => [close, open]));
}

/**
 * Marks the tokens that may stand in a pattern: between `for` and `in`, between the bars of a closure, and in front of
 * the `=>` of an arm. It marks too much rather than too little, since a mark only takes a target away.
 */
function inPatterns(tokens: Token[]): (at: number) => boolean {
	const openers = openersOf(matchingBrackets(tokens));
	const marks = new Int32Array(tokens.length + 1);
	const mark = (from: number, to: number): void => {
		if (from >= to) return;
		marks[from]++;
		marks[to]--;
	};
	/** The first token behind `from` with one of the texts, if none of `stops` comes before it. */
	const next = (from: number, text: string, stops: string[]): number | null => {
		for (let i = from + 1; i < tokens.length; i++) {
			if (tokens[i].text === text) return i;
			if (stops.includes(tokens[i].text)) break;
		}
		return null;
	};
	tokens.forEach(({ text }, i) => {
		if (text === "for") {
			const end = next(i, "in", ["for", "{", ";"]);
			if (end !== null) mark(i + 1, end);
		} else if (
			text === "|" &&
			[
				undefined,
				"(",
				",",
				"=",
				"{",
				"[",
				";",
				"}",
				":",
				"=>",
				"move",
				"return",
				"async",
				"&",
				"static",
			].includes(tokens[i - 1]?.text)
		) {
			const end = next(i, "|", ["=>", ";"]);
			if (end !== null) mark(i + 1, end);
		} else if (text === "=>") {
			let j = i - 1;
			for (; j >= 0; j--) {
				const before = tokens[j].text;
				// The braces of a struct pattern, unlike those of the arm before, are followed by more of the pattern.
				const isInside =
					before === ")" ||
					before === "]" ||
					(before === "}" && ["|", "if", "=>"].includes(tokens[j + 1].text));
				if (isInside) j = openers.get(j) ?? 0;
				else if ([",", ";", "{", "}", "(", "[", "=>"].includes(before)) break;
			}
			mark(j + 1, i);
		} else if (text === ":" && ["}", ")", "]"].includes(tokens[i - 1]?.text)) {
			// A parameter or a `let` that takes something apart.
			mark(openers.get(i - 1) ?? i, i);
		}
	});
	let depth = 0;
	const marked = Array.from(tokens, (_, i) => (depth += marks[i]) > 0);
	return (at) => marked[at];
}

/** Whether the token at `i` can bind the name that it is, or is inside a `let` pattern. */
function binds(tokens: Token[], i: number, inLet: boolean): boolean {
	const previous = tokens[i - 1]?.text;
	const next = tokens[i + 1]?.text;
	if (
		inLet ||
		[
			"fn",
			"for",
			"static",
			"const",
			"mut",
			"ref",
			"|",
			"mod",
			"struct",
			"enum",
			"trait",
			"type",
		].includes(previous)
	)
		return true;
	return next === ":" || next === "|" || next === "=>" || next === "@";
}

/** Where each name is bound, or may be, in the order of the tokens. */
function bindings(tokens: Token[]): Map<string, number[]> {
	const found = new Map<string, number[]>();
	const inPattern = inPatterns(tokens);
	let inLet = false;
	tokens.forEach((token, i) => {
		const { text } = token;
		if (text === "let") inLet = true;
		else if (text === "=" || text === ";") inLet = false;
		if (!isPathName(token) || !(inPattern(i) || binds(tokens, i, inLet)))
			return;
		const list = found.get(plain(text));
		if (list) list.push(i);
		else found.set(plain(text), [i]);
	});
	return found;
}

/** What the `use` lines inside a macro say of a path at a token. */
export type Brought = {
	// What it stands for by the nearest lines that bring its first name: several when `cfg` picks between them.
	paths: readonly (readonly string[])[] | undefined;
	// Those of the nearest globs, when no line brings the name itself.
	globs?: readonly (readonly string[])[];
	// The name may mean something else than the lines, or the module around, would give.
	isDoubtful: boolean;
};

// Each module of a macro can double the paths that the one around it gives.
const MOST_PATHS = 32;

// A path that starts with one of these means the same in a module of a macro as around it.
const FROM_A_ROOT = new Set(["crate", ""]);

export function macroUses(
	file: FileDecls,
	tokens: Token[],
): (at: number, path: readonly string[]) => Brought {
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
	/** The nearest lines that bring `key`. A module sees those around it only through a line of its own. */
	const nearest = (key: string, at: number): MacroUse | null => {
		const list = uses.get(key);
		if (!list) return null;
		let from = at;
		for (let mod = around(mods, at); ; mod = mod.outer) {
			const use = around(list, from);
			if (use && use.from >= (mod?.from ?? -1)) return use;
			if (!mod?.looksOut) return null;
			from = mod.from;
		}
	};
	const seenPaths = new Map<MacroUse, string[][]>();
	/**
	 * The paths of some lines. `self` and `super` in a module of a macro mean what is around it there, which the module
	 * tree has not, so a `super` path may also be what the lines around give.
	 */
	const pathsOf = (use: MacroUse): string[][] => {
		const mod = around(mods, use.from + 1);
		if (!mod) return use.paths;
		const known = seenPaths.get(use);
		if (known) return known;
		const all = use.paths.flatMap((path) => {
			if (path[0] !== "self" && path[0] !== "super") return [path];
			const unknown = [NO_NAME, ...path.slice(1)];
			if (path[0] === "self" || path.length < 2) return [unknown];
			const [, head, ...rest] = path;
			const outer =
				(rest.length === 0 && nearest(head, mod.from)) ||
				nearest(asHead(head), mod.from);
			const seen = outer ? pathsOf(outer) : [[head]];
			return [...seen.map((p) => [...p, ...rest]), unknown];
		});
		// Too many to list is left unknown, which keeps the doubt.
		const paths = all.length > MOST_PATHS ? [[NO_NAME, NO_NAME]] : all;
		seenPaths.set(use, paths);
		return paths;
	};
	/** The lines that stand directly in `mod`, or without one in the module around the macro, and bring `key`. */
	const directlyIn = (
		key: string,
		mod: MacroMod | null,
		at: number,
	): MacroUse | null => {
		const list = uses.get(key);
		if (!list) return null;
		let use = around(list, mod ? mod.from + 1 : at);
		while (use && (mod ? use.from > mod.from : use.outer)) use = use.outer;
		return use && (!mod || use.from === mod.from) ? use : null;
	};
	/** What a path from `self` or `super` stands for by the lines of a module that is written in the same macro. */
	const fromModule = (
		at: number,
		path: readonly string[],
	): string[][] | null => {
		let mod = around(mods, at);
		let next = path[0] === "self" ? 1 : 0;
		for (; path[next] === "super"; next++) {
			// Further out is no longer in the macro.
			if (!mod) return null;
			mod = mod.outer;
		}
		const [head, ...rest] = path.slice(next);
		// The lines of a block are not in the module that a path starts from.
		if (next === 0 || !head || (!mod && isInBlock(file, tokens[at].start)))
			return null;
		const use = directlyIn(rest.length > 0 ? asHead(head) : head, mod, at);
		return use && pathsOf(use).map((p) => [...p, ...rest]);
	};
	return (at, path) => {
		const [name, ...rest] = path;
		const own = fromModule(at, path);
		if (own) return { paths: own, isDoubtful: true };
		const mod = around(mods, at);
		const inMod = mod !== null;
		const use = nearest(rest.length > 0 ? asHead(name) : name, at);
		if (!use) {
			const glob = nearest("*", at);
			return {
				paths: undefined,
				globs: glob ? pathsOf(glob) : undefined,
				// A glob may bring any name, but not one that starts a path in its own way.
				isDoubtful: inMod
					? !FROM_A_ROOT.has(name)
					: glob !== null &&
						!["crate", "", "self", "super", "Self"].includes(name),
			};
		}
		const paths = pathsOf(use).map((p) => [...p, ...rest]);
		return {
			paths,
			isDoubtful:
				isBound(name, use) ||
				use.isOfCaller ||
				// A line around the module is not known to reach into it.
				(mod !== null && use.from < mod.from) ||
				(inMod && !paths.every((p) => FROM_A_ROOT.has(p[0]))) ||
				(use.inRules && !paths.every((p) => FIXED_HEADS.has(p[0]))),
		};
	};
}

/** A module, block, `impl` or trait, and what a path written in it is seen from. */
type Region = {
	start: number;
	end: number;
	parent: Region | null;
	scope: Scope;
	// The names of what `Self` stands for, and the blocks around the place that names it.
	self: { path: string[]; locals: Scope["locals"] } | null;
	generics: ReadonlySet<string>; // the generic parameters of the item that starts here
};

const NO_GENERICS: ReadonlySet<string> = new Set();

// The items that can have generic parameters.
const GENERIC_ITEMS: readonly NodeType[] = [
	"function_item",
	"function_signature_item",
	"struct_item",
	"enum_item",
	"union_item",
	"trait_item",
	"impl_item",
	"type_item",
	"associated_type",
];
const HAVE_GENERICS: ReadonlySet<string> = new Set(GENERIC_ITEMS);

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
	for (const node of nodesOf(
		file.tree,
		"mod_item",
		"block",
		...GENERIC_ITEMS,
	)) {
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
			const path = selfPath(file.source, node);
			self = path && { path, locals };
		}
		const generics = HAVE_GENERICS.has(node.type)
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

/** Whether a block that the tree shows is around an offset, inside of the innermost module. */
function isInBlock(file: FileDecls, offset: number): boolean {
	let node = file.tree.rootNode.descendantForIndex(offset);
	while (node && node.type !== "block" && node.type !== "mod_item")
		node = node.parent;
	return node?.type === "block";
}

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

/** The names of the repo functions that a call at `offset` may mean, whatever doubt there is about which. */
export const mayCallAt = (
	graph: ModuleGraph,
	file: FileDecls,
	offset: number,
	path: readonly string[],
): string[] => mayCall(graph, regionAt(file, offset).scope, path);

/** Whether a path at `offset` without an answer may start in the repo. */
export const mayStartInRepoAt = (
	graph: ModuleGraph,
	file: FileDecls,
	offset: number,
	path: readonly string[],
): boolean => mayStartInRepo(graph, regionAt(file, offset).scope, path);

/** What a path written at `offset` names, seen from the modules and blocks around it. */
export function resolveAt(
	graph: ModuleGraph,
	file: FileDecls,
	offset: number,
	segments: readonly string[],
	ns: "type" | "value",
): Resolution {
	const { scope, self } = regionAt(file, offset);
	const here = { ...scope, at: offset };
	if (segments[0] !== "Self" || !self)
		return resolvePath(graph, here, segments, ns);
	const path = [...self.path, ...segments.slice(1)];
	return resolvePath(graph, { ...here, locals: self.locals }, path, ns);
}
