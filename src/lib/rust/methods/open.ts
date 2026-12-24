import type { Node } from "web-tree-sitter";
import { attributesIn, runsMacro } from "../attributes.js";
import { attributesOf, type Decl, type FileDecls } from "../declarations.js";
import { isIdentifier, lexRust } from "../lexer.js";
import {
	aliasesGiven,
	isRead,
	macrosRun,
	mayImplement,
	renamingMacros,
	writesImpl,
} from "../macro-calls.js";
import { pathTo } from "../macro-statements.js";
import { Tokens } from "../macro-tokens.js";
import { addTo, type ModuleGraph, segmentsIn } from "../module-graph.js";
import { implTypes } from "../module-lookup.js";
import { heldBy, isTooDeep } from "../source.js";
import { words } from "../std-table.js";
import { isDeclaredByMacro, isTypeAlias, unwrapped } from "./aliases.js";
import type { MethodIndex } from "./method-index.js";

// Macros of std that add no `impl` whatever they are given.
export const PLAIN_MACROS = words(
	"assert assert_eq assert_ne debug_assert debug_assert_eq debug_assert_ne compile_error concat thread_local include include_str include_bytes env option_env stringify format_args",
);

/**
 * A macro call. `macros`: those of the repo that it may run. `words`: all that is in its arguments. Or the rules of a
 * macro, where `macros` is null: any call may give them the name of a method.
 */
type Given = { macros: readonly string[] | null; words: ReadonlySet<string> };

/**
 * The types and traits that a macro may add methods or impls to: any at all by key and by name, and by the names in the
 * calls and the rules of macros whose rules are read, which show what they add.
 */
type Openness = {
	keys: Set<string>;
	names: Set<string>;
	given: Map<string, Given[]>;
	rules: Map<string, ReadonlySet<string>[]>; // the words in the rules of each macro that may write an `impl`
	renamed: Renamed[];
};

/** A macro call that may make one of the names in its arguments an alias of a type that it is given. */
type Renamed = {
	aliases: readonly string[];
	words: ReadonlySet<string>;
	writers: readonly string[]; // the macros that write the alias
};

const textIn = (source: string, node: Node): string =>
	source.slice(node.startIndex, node.endIndex);

const namesIn = (text: string): string[] =>
	lexRust(text)
		.filter(isIdentifier)
		.map((token) => token.text.replace(/^r#/u, ""));

const BEFORE_ARGUMENT = words("( [ { } , ; =>");
const BEHIND_ARGUMENT = words(") ] } , ; => {");

/** The last names of the paths that stand alone between two separators: `K` in `(a::K, u8)`, but not in `(x: K)`. */
function argumentsIn(text: string): string[] {
	const tokens = Tokens.of(text);
	return tokens.list.flatMap((_, i) => {
		const name = tokens.name(i);
		return name !== undefined &&
			BEHIND_ARGUMENT.has(tokens.text(i + 1)) &&
			BEFORE_ARGUMENT.has(tokens.text(pathTo(tokens, i).start - 1))
			? [name]
			: [];
	});
}

const hasMacroAttribute = (file: FileDecls, node: Node): boolean =>
	attributesOf(node).some((a) =>
		attributesIn(textIn(file.source, a)).some(runsMacro),
	);

/** Whether a macro may add a method to an `impl`: one among its items, or an attribute. */
const mayBeFilled = (file: FileDecls, impl: Node): boolean =>
	hasMacroAttribute(file, impl) ||
	(impl.childForFieldName("body")?.namedChildren ?? []).some(
		(item) =>
			item?.type === "macro_invocation" ||
			item?.namedChildren[0]?.type === "macro_invocation",
	);

const isInFunction = (node: Node): boolean => {
	for (let up = node.parent; up; up = up.parent)
		if (up.type === "function_item") return true;
	return false;
};

/** The regions of a file that did not parse. */
function unparsed(node: Node): Node[] {
	if (node.type === "ERROR") return [node];
	if (!node.hasError) return [];
	return node.children.flatMap((child) => (child ? unparsed(child) : []));
}

/** Adds the names that macros and unparsed regions of a file are given. */
function addGiven(
	graph: ModuleGraph,
	file: FileDecls,
	ownMacros: ReadonlySet<string>,
	into: Openness,
): void {
	const wordsIn = (node: Node | null): Set<string> =>
		new Set(node ? namesIn(textIn(file.source, node)) : []);
	const addNames = (names: ReadonlySet<string>): void => {
		for (const name of names) into.names.add(name);
	};
	const addShown = (given: Given): void => {
		for (const word of given.words) addTo(into.given, word, given);
	};
	for (const node of unparsed(file.tree.rootNode)) {
		const names = wordsIn(node);
		if (names.has("impl") || names.has("trait")) addNames(names);
	}
	const nodes = file.tree.rootNode.descendantsOfType([
		"impl_item",
		"macro_definition",
		"macro_invocation",
	]);
	const renaming = renamingMacros(graph);
	const known = new Set(file.impls.map((impl) => impl.type.startIndex));
	for (const node of nodes) {
		if (!node) continue;
		if (node.type === "impl_item") {
			// One in a body, whose type only its name tells.
			const type = node.childForFieldName("type");
			if (!type || known.has(type.startIndex) || !mayBeFilled(file, node))
				continue;
			const name = segmentsIn(unwrapped(type), file.source)?.at(-1);
			addNames(name ? new Set([name]) : wordsIn(type));
			continue;
		}
		if (node.type === "macro_definition") {
			const words = wordsIn(node);
			for (const name of wordsIn(node.childForFieldName("name"))) {
				if (writesImpl(graph, name)) addTo(into.rules, name, words);
				if (isRead(graph, name)) addShown({ macros: null, words });
				else addNames(words);
			}
			continue;
		}
		const macros = macrosRun(graph, file, node);
		const given = heldBy(node);
		const words = wordsIn(given);
		if (given) {
			const writers = (macros ?? []).filter((m) => renaming.has(m));
			const text = textIn(file.source, given);
			const aliases = aliasesGiven(graph, text, writers);
			if (writers.length > 0 || aliases.length > 0)
				into.renamed.push({ aliases, words, writers });
		}
		const isPlain =
			!isTooDeep(node) &&
			isInFunction(node) &&
			!mayImplement(graph, file, node);
		// An `impl` in a body holds everywhere, so a call there is passed over only if all that it runs is read.
		if (macros && isPlain) continue;
		const called = node.childForFieldName("macro");
		const name = called ? namesIn(textIn(file.source, called)).at(-1) : "";
		if (macros && name && PLAIN_MACROS.has(name) && !ownMacros.has(name))
			continue;
		if (!given) continue;
		if (macros) addShown({ macros, words });
		// Most macros in a body are given values or code, which name types for other reasons.
		else if (isPlain)
			addNames(new Set(argumentsIn(textIn(file.source, given))));
		else addNames(wordsIn(node));
	}
}

function read(index: MethodIndex): Openness {
	const { graph } = index;
	const open: Openness = {
		keys: new Set(),
		names: new Set(),
		given: new Map(),
		rules: new Map(),
		renamed: [],
	};
	const { keys, names, given, rules } = open;
	const files = [...graph.files.values()];
	const ownMacros = new Set(
		files.flatMap((f) =>
			f.decls.filter((d) => d.kind === "macro").map((d) => d.name),
		),
	);
	for (const file of files) {
		addGiven(graph, file, ownMacros, open);
		for (const decl of file.decls)
			if (
				(decl.kind === "struct" || decl.kind === "enum") &&
				hasMacroAttribute(file, decl.node)
			)
				keys.add(decl.key);
		for (const impl of file.impls) {
			if (mayBeFilled(file, impl.type.parent!))
				for (const type of implTypes(graph, file, impl)) keys.add(type.key);
		}
	}
	for (const [key, trait] of index.traits) if (trait.anyMethod) keys.add(key);
	// A macro may be given another name of what it adds to.
	const originals = originalsIn(files);
	const shown = [...given];
	for (const [word, calls] of shown) {
		const all = new Set(originals.get(word));
		// The set grows while it is read.
		for (const name of all)
			for (const next of originals.get(name) ?? []) all.add(next);
		all.delete(word);
		for (const name of all)
			given.set(name, [...(given.get(name) ?? []), ...calls]);
	}
	const behind = behindAliases(index, open);
	// A macro that is given one whose rules are not read may run it for what stands in its own rules. The set grows while
	// it is read.
	for (const name of names) {
		for (const original of originals.get(name) ?? []) names.add(original);
		for (const next of behind.get(name) ?? []) names.add(next);
		for (const words of rules.get(name) ?? [])
			for (const word of words) names.add(word);
	}
	return open;
}

/**
 * What a macro may add to with a name that another one may write as an alias: which type it is one of does not show, so
 * it may be any in the same call. Opens those names that a macro is given which may write an `impl`. Beside names, the
 * keys are the numbers of calls, and `given` and `rules` with the name of a macro.
 */
function behindAliases(
	{ graph, aliases: { types } }: MethodIndex,
	{ names, given, renamed }: Openness,
): Map<string, string[]> {
	const behind = new Map<string, string[]>();
	const openIfGiven = (alias: string, own?: ReadonlySet<string>): void => {
		const adds = ({ macros, words }: Given): boolean =>
			words !== own &&
			(macros?.some((m) => writesImpl(graph, m)) ?? words.has("impl"));
		if (given.get(alias)?.some(adds)) names.add(alias);
	};
	for (const [macro, { aliases, names, runs }] of renamingMacros(graph)) {
		for (const alias of aliases) {
			if (alias === "$" || types.has(alias)) continue;
			addTo(behind, alias, `given ${macro}`);
			openIfGiven(alias);
		}
		addTo(behind, `given ${macro}`, `rules ${macro}`);
		for (const name of names) addTo(behind, `rules ${macro}`, name);
		for (const inner of runs) {
			addTo(behind, `given ${inner}`, `given ${macro}`);
			addTo(behind, `rules ${macro}`, `rules ${inner}`);
		}
	}
	for (const [i, { aliases, words, writers }] of renamed.entries()) {
		for (const alias of aliases) {
			if (types.has(alias)) continue;
			addTo(behind, alias, `${i}`);
			openIfGiven(alias, words);
		}
		for (const word of words) addTo(behind, `${i}`, word);
		for (const macro of writers) {
			addTo(behind, `given ${macro}`, `${i}`);
			addTo(behind, `${i}`, `rules ${macro}`);
		}
	}
	return behind;
}

/** The names that the aliases of the repo stand for. An alias of `Vec<K>` is none of `K`. */
function originalsIn(files: readonly FileDecls[]): Map<string, string[]> {
	const found = new Map<string, string[]>();
	const items: { alias: string; name: string; words: string[] }[] = [];
	for (const { tree, source, uses, localUses } of files) {
		const wordsIn = (node: Node | null): string[] =>
			node ? namesIn(textIn(source, node)) : [];
		for (const { alias, path } of [...uses, ...localUses])
			if (alias && alias !== "_") addTo(found, alias, path.at(-1)!);
		for (const node of tree.rootNode.descendantsOfType("type_item")) {
			const type = node?.childForFieldName("type");
			if (!node || !type || !isTypeAlias(node)) continue;
			const [alias] = wordsIn(node.childForFieldName("name"));
			const inner = unwrapped(type);
			const parameters = wordsIn(node.childForFieldName("type_parameters"));
			const isMade = inner.type === "macro_invocation";
			const name = isMade ? "" : segmentsIn(inner, source)?.at(-1);
			if (!alias || name === undefined) continue;
			// The default of a parameter may be the type.
			if (parameters.includes(name))
				items.push({ alias, name: "", words: parameters });
			else items.push({ alias, name, words: wordsIn(inner) });
		}
	}
	const aliases = new Set([...found.keys(), ...items.map((it) => it.alias)]);
	for (const { alias, name, words } of items) {
		// Another alias, or a macro, may stand for any type that it is given.
		for (const original of name && !aliases.has(name) ? [name] : words)
			addTo(found, alias, original);
	}
	return found;
}

function opennessOf(index: MethodIndex): Openness {
	let open = index.cache.get("open") as Openness | undefined;
	if (!open) {
		open = read(index);
		index.cache.set("open", open);
	}
	return open;
}

/** Whether a macro holds the name or is given it, and so may define what is called so. */
export function isGivenToMacro(index: MethodIndex, name: string): boolean {
	const { names, given } = opennessOf(index);
	return names.has(name) || given.has(name);
}

/** Whether a macro may add something of any name to a type or trait of the repo. */
function isOpenToAll(index: MethodIndex, { key, name }: Decl): boolean {
	const { keys, names } = opennessOf(index);
	return keys.has(key) || names.has(name);
}

/** Whether a macro may add a method to a trait of the repo, or write an impl of it. */
export const isOpen = (index: MethodIndex, trait: Decl): boolean =>
	isOpenToAll(index, trait) || isGivenToMacro(index, trait.name);

/** Whether a macro may write an impl of a trait of the name for a type of the repo. */
export const mayGetTrait = (
	index: MethodIndex,
	type: Decl,
	trait: string,
): boolean =>
	isOpenToAll(index, type) ||
	(opennessOf(index).given.has(type.name) && isGivenToMacro(index, trait));

/** Whether a macro may add a method of the name to a type of the repo, and the source does not show it. */
export function mayGetMethod(
	index: MethodIndex,
	type: Decl,
	method: string,
): boolean {
	if (isOpenToAll(index, type)) return true;
	const calls = opennessOf(index).given.get(type.name) ?? [];
	if (calls.length === 0) return false;
	const { aliases } = index;
	const writers = aliases.writersOf(method);
	return (
		calls.some(
			({ macros, words }) =>
				words.has(method) ||
				(macros?.some((name) => writers.has(name)) ??
					isGivenToMacro(index, method)),
		) ||
		// The body of a trait that a macro writes, for an impl that leaves the method to it.
		[...aliases.traits.keys()].some((trait) =>
			isDeclaredByMacro(aliases, trait, method),
		)
	);
}
