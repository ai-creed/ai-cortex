import type { Node } from "web-tree-sitter";
import { attributesIn, runsMacro } from "../attributes.js";
import {
	attributesOf,
	type Decl,
	type FileDecls,
	type ImplDecl,
} from "../declarations.js";
import { lexRust } from "../lexer.js";
import {
	aliasesGiven,
	isMakingObjects,
	isRead,
	macrosRun,
	mayImplement,
	namesImplementing,
	objectsWritten,
	renamingMacros,
	writesImpl,
} from "../macro-calls.js";
import { isAlone } from "../macro-statements.js";
import { Tokens } from "../macro-tokens.js";
import { addTo, type ModuleGraph, segmentsIn } from "../module-graph.js";
import { implTypes } from "../module-lookup.js";
import { dynBefore, nodesOf, unparsedIn } from "../nodes.js";
import { heldBy, isTooDeep } from "../source.js";
import { words } from "../std-table.js";
import {
	isObject,
	namesOf,
	objectOf,
	plainNamesOf,
	type Pointers,
	pointersBeside,
	traitOf,
} from "../trait-objects.js";
import {
	GIVEN_FUNCTION,
	isDeclaredByMacro,
	isTypeAlias,
	unwrapped,
} from "./aliases.js";
import {
	type ImplsOfTrait,
	listImpl,
	type MethodIndex,
	type TraitImpl,
} from "./method-index.js";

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
	implementing: Set<string>; // those of `names` that a macro of another crate may put into an `impl`
	given: Map<string, Given[]>;
	filled: Map<ImplDecl, Given[] | null>; // the calls in each `impl` of a trait, null for any method
	fills: Map<string, Given[]>; // those in each other `impl` of a type, by its key or else by its name
	headers: Map<string, (Given | null)[]>; // those by the name in the header where the key is known, null for any method
	rules: Map<string, ReadonlySet<string>[]>; // the words in the rules of each macro
	definitions: { file: FileDecls; name: string; text: string }[]; // the macros
	isWritten: boolean; // whether each call of one shows for which objects it writes an `impl`
	renamed: Renamed[];
	doubts: Map<Given, string[]>; // the names that a macro may make aliases, by the calls that add to them
	behind: ReadonlyMap<string, readonly string[]>; // what a name may stand for
	reached: ReadonlySet<string>; // what the names of `doubts` may stand for
	byMethod: Map<string, ReadonlySet<string>>; // `reached` by the calls that may write the method alone
};

/** A macro call that may make one of the names in its arguments an alias of a type that it is given. */
type Renamed = {
	aliases: readonly string[];
	words: ReadonlySet<string>;
	writers: readonly string[]; // the macros that write the alias
};

const textIn = (source: string, node: Node): string =>
	source.slice(node.startIndex, node.endIndex);

function pointersOf({ aliases, cache }: MethodIndex): Pointers {
	let pointers = cache.get("pointers") as Pointers | undefined;
	if (!pointers) {
		const { written, shown } = aliases;
		pointers = pointersBeside((n) => written.has(n) || shown.has(n));
		cache.set("pointers", pointers);
	}
	return pointers;
}

const namesIn = (index: MethodIndex, text: string): string[] =>
	namesOf(lexRust(text), pointersOf(index));

/** The names in a type, that of a trait object also where its `dyn` is no part of the node. */
const namesInType = (
	index: MethodIndex,
	source: string,
	type: Node,
): string[] =>
	namesIn(
		index,
		source.slice((dynBefore(type) ?? type).startIndex, type.endIndex),
	);

/** The names in some text of a macro, each also as the one of a trait object. */
function anyIn(text: string): Set<string> {
	const names = plainNamesOf(lexRust(text));
	return new Set([...names, ...names.map(objectOf)]);
}

/**
 * The names in the rules of a macro that runs one of another crate. `isApart`: what the rules give to a macro may be taken
 * apart.
 */
function namesInRules(
	index: MethodIndex,
	text: string,
	isApart: boolean,
): Set<string> {
	const names = new Set(namesIn(index, text));
	if (!isApart) return names;
	const tokens = Tokens.of(text);
	let end = 0;
	const given = tokens.list.filter((_, i) => {
		end = Math.max(end, tokens.givenBehind(i)?.to ?? 0);
		return i < end;
	});
	for (const name of plainNamesOf(given)) names.add(objectOf(name));
	return names;
}

/** The names that a macro is given alone. */
function aloneIn(text: string): ReadonlySet<string> {
	const tokens = Tokens.of(text);
	const names = tokens.list.flatMap((_, i) => {
		const name = tokens.name(i);
		return name !== undefined && isAlone(tokens, i, true) ? [name] : [];
	});
	return new Set(names);
}

const hasMacroAttribute = (file: FileDecls, node: Node): boolean =>
	attributesOf(node).some((a) =>
		attributesIn(textIn(file.source, a)).some(runsMacro),
	);

/** The macro calls among the items of an `impl`; null where one of them may add any method. */
function fillsOf(
	index: MethodIndex,
	file: FileDecls,
	impl: Node,
): Given[] | null {
	const { graph, aliases } = index;
	const fills: Given[] = [];
	for (const item of impl.childForFieldName("body")?.namedChildren ?? []) {
		const call = [item, item?.namedChildren[0]].find(
			(node) => node?.type === "macro_invocation",
		);
		if (!call) continue;
		const macros = macrosRun(graph, file, call);
		const given = heldBy(call);
		if (!macros || !given) return null;
		const tokens = lexRust(textIn(file.source, given));
		// One that writes `fn $name` may take the name from anywhere. Another one writes the functions that it is given.
		const naming = aliases.writersOf(GIVEN_FUNCTION);
		const isNaming = macros.some((macro) => naming.has(macro));
		const names = tokens.filter((_, i) => tokens[i - 1]?.text === "fn");
		const words = namesOf(isNaming ? tokens : names, pointersOf(index));
		fills.push({ macros, words: new Set(words) });
	}
	return fills;
}

// An `impl` for one of these is none for a type that is written inside.
const HOLDING = words(
	"array_type tuple_type unit_type pointer_type function_type never_type",
);

/** The names in the header of an `impl` that may be the one of its type. */
function headerNames(
	index: MethodIndex,
	originals: Originals,
	file: FileDecls,
	header: Node,
): string[] {
	const { generated } = index.aliases;
	const type = unwrapped(header);
	if (HOLDING.has(type.type)) return [];
	const name = nameOf(type, file.source);
	// An alias may stand for any type that it is given.
	return name && !originals.has(name) && !generated.has(name)
		? [name]
		: namesInType(index, file.source, type);
}

/** The name of a type without its path. That of a trait object is none of its trait. */
function nameOf(type: Node, source: string): string | undefined {
	if (type.type !== "dynamic_type") return segmentsIn(type, source)?.at(-1);
	const bound = type.childForFieldName("trait");
	const isForAny = bound?.type === "higher_ranked_trait_bound";
	const path = isForAny ? bound.childForFieldName("type") : bound;
	const trait = segmentsIn(path, source)?.at(-1);
	return trait && objectOf(trait);
}

/**
 * Adds what the macros in an `impl` may write to its type, or keeps it with the `impl` of a trait, whose items are those
 * of the trait. `impl`: not there for one in a body, which is known by name.
 */
function addFills(
	index: MethodIndex,
	originals: Originals,
	file: FileDecls,
	node: Node,
	impl: ImplDecl | undefined,
	into: Openness,
): void {
	const { graph } = index;
	const header = node.childForFieldName("type");
	const isRewritten = hasMacroAttribute(file, node);
	const fills = header && !isRewritten ? fillsOf(index, file, node) : null;
	if (!header || fills?.length === 0) return;
	if (impl?.trait && !isRewritten) {
		into.filled.set(impl, fills);
		return;
	}
	const types = impl ? implTypes(graph, file, impl) : [];
	const names = headerNames(index, originals, file, header);
	for (const fill of fills ?? [null]) {
		for (const { key } of types)
			if (fill) addTo(into.fills, key, fill);
			else into.keys.add(key);
		for (const name of names)
			if (types.length > 0) addTo(into.headers, name, fill);
			else if (fill) addTo(into.fills, name, fill);
			else into.names.add(name);
	}
}

const isInFunction = (node: Node): boolean => {
	for (let up = node.parent; up; up = up.parent)
		if (up.type === "function_item") return true;
	return false;
};

function listGiven({ given }: Openness, call: Given): void {
	for (const word of call.words) addTo(given, word, call);
}

function listNames(
	into: Openness,
	names: ReadonlySet<string>,
	isImplementing: boolean,
): void {
	for (const name of names) {
		into.names.add(name);
		if (isImplementing) into.implementing.add(name);
	}
}

/** Adds what the rules of the macros hold, once all calls are read. */
function addRules(index: MethodIndex, into: Openness): void {
	const { graph } = index;
	for (const { file, name, text } of into.definitions) {
		if (isRead(graph, file, name)) {
			const words = into.isWritten
				? new Set(plainNamesOf(lexRust(text)))
				: anyIn(text);
			listGiven(into, { macros: null, words });
		} else {
			const names = into.isWritten
				? namesInRules(index, text, isMakingObjects(graph, file, name))
				: anyIn(text);
			listNames(into, names, writesImpl(graph, name, file));
		}
	}
}

/** Adds the names that macros and unparsed regions of a file are given, and what macros may write in its impls. */
function addGiven(
	index: MethodIndex,
	file: FileDecls,
	originals: Originals,
	into: Openness,
): void {
	const { graph } = index;
	const wordsIn = (node: Node | null): Set<string> =>
		new Set(node ? namesIn(index, textIn(file.source, node)) : []);
	const wordsGiven = (node: Node, objects: readonly string[] | null) => {
		const text = textIn(file.source, node);
		if (!objects) return anyIn(text);
		return new Set([...plainNamesOf(lexRust(text)), ...objects]);
	};
	const addNames = (names: ReadonlySet<string>, isImplementing: boolean) =>
		listNames(into, names, isImplementing);
	const addShown = (given: Given): void => listGiven(into, given);
	/** Adds what may get an `impl` from a text that is read neither as items nor as a macro call. */
	const addText = (from: number, to: number): void => {
		const text = file.source.slice(from, to);
		const isRunning = namesImplementing(graph, file, text, from);
		const names = isRunning ? anyIn(text) : new Set(namesIn(index, text));
		if (isRunning || names.has("impl") || names.has("trait"))
			addNames(names, true);
	};
	for (const { startIndex, endIndex } of [
		...unparsedIn(file.tree.rootNode),
		...nodesOf(file.tree, "attribute_item", "inner_attribute_item"),
	])
		addText(startIndex, endIndex);
	for (const { from, to } of file.hidden) addText(from, to);
	const nodes = nodesOf(
		file.tree,
		"impl_item",
		"macro_definition",
		"macro_invocation",
	);
	const renaming = renamingMacros(graph);
	const impls = new Map(file.impls.map((impl) => [impl.type.startIndex, impl]));
	for (const node of nodes) {
		if (node.type === "impl_item") {
			const type = node.childForFieldName("type");
			const impl = type ? impls.get(type.startIndex) : undefined;
			addFills(index, originals, file, node, impl, into);
			continue;
		}
		if (node.type === "macro_definition") {
			for (const name of wordsIn(node.childForFieldName("name"))) {
				const text = textIn(file.source, node);
				addTo(into.rules, name, new Set(plainNamesOf(lexRust(text))));
				into.definitions.push({ file, name, text });
			}
			continue;
		}
		const given = heldBy(node);
		if (!given) continue;
		const macros = macrosRun(graph, file, node);
		const text = textIn(file.source, given);
		const writers = (macros ?? []).filter((m) => renaming.has(m));
		const aliases = aliasesGiven(graph, text, writers);
		const isRenaming = writers.length > 0 || aliases.length > 0;
		const isValue = !isTooDeep(node) && !mayImplement(graph, file, node);
		const isPlain = isValue && isInFunction(node);
		// An `impl` in a body holds everywhere, so a call there is passed over only if all that it runs is read. One of std
		// that runs none of the repo writes nothing of its own.
		const isPassed = macros && (isPlain || (isValue && macros.length === 0));
		if (isPassed && !isRenaming) continue;
		const objects = objectsWritten(graph, file, node, pointersOf(index));
		const words = wordsGiven(given, objects);
		if (isRenaming) into.renamed.push({ aliases, words, writers });
		if (isPassed) continue;
		if (macros) {
			addShown({ macros, words });
			into.isWritten &&= objects !== null;
		}
		// Most macros in a body are given values or code, which name types for other reasons, but not objects.
		else if (isPlain)
			addNames(
				new Set([...aloneIn(text), ...[...words].filter(isObject)]),
				false,
			);
		else addNames(wordsGiven(node, objects), !isValue);
	}
}

function read(index: MethodIndex): Openness {
	const { graph } = index;
	const open: Openness = {
		keys: new Set(),
		names: new Set(),
		implementing: new Set(),
		given: new Map(),
		filled: new Map(),
		fills: new Map(),
		headers: new Map(),
		rules: new Map(),
		definitions: [],
		isWritten: !graph.hasUnread,
		renamed: [],
		doubts: new Map(),
		behind: new Map(),
		reached: new Set(),
		byMethod: new Map(),
	};
	const { keys, names, implementing, given, fills, rules, doubts } = open;
	const files = [...graph.files.values()];
	const originals = originalsIn(index, files);
	for (const file of files) {
		addGiven(index, file, originals, open);
		for (const decl of file.decls)
			if (
				(decl.kind === "struct" || decl.kind === "enum") &&
				hasMacroAttribute(file, decl.node)
			)
				keys.add(decl.key);
	}
	for (const [key, trait] of index.traits) if (trait.anyMethod) keys.add(key);
	addRules(index, open);
	// A macro may be given another name of what it adds to.
	for (const calls of [given, fills])
		for (const [word, own] of [...calls]) {
			const all = standFor([word], originals);
			all.delete(word);
			for (const name of all)
				calls.set(name, [...(calls.get(name) ?? []), ...own]);
		}
	const behind = behindAliases(graph, open);
	for (const [name, all] of originals)
		for (const original of all) addTo(behind, name, original);
	open.behind = behind;
	open.reached = standFor([...doubts.values()].flat(), behind);
	// A macro of another crate may run those of the repo that it is given, and give each what stands in the rules of
	// another one. With the name of a macro as one of an object, those in its rules are too. The sets grow while they are
	// read.
	for (const name of implementing) {
		names.add(name);
		for (const next of behindName(behind, name)) implementing.add(next);
		const asGiven = isObject(name) ? objectOf : (word: string) => word;
		for (const words of rules.get(isObject(name) ? traitOf(name) : name) ?? [])
			for (const word of words) implementing.add(asGiven(word));
	}
	for (const name of names)
		for (const next of behindName(behind, name)) names.add(next);
	return open;
}

type Behind = ReadonlyMap<string, readonly string[]>;

/** What a name may stand for by one step. With another name of its trait an object has another one too. */
function behindName(behind: Behind, name: string): readonly string[] {
	const own = behind.get(name) ?? [];
	if (!isObject(name)) return own;
	const traits = behind.get(traitOf(name)) ?? [];
	return [...own, ...traits.map((t) => (isObject(t) ? t : objectOf(t)))];
}

/** `names`, and all that they may stand for. */
function standFor(names: Iterable<string>, behind: Behind): Set<string> {
	const all = new Set(names);
	// The set grows while it is read.
	for (const name of all)
		for (const next of behindName(behind, name)) all.add(next);
	return all;
}

/**
 * What a macro may add to with a name that another one may write as an alias: which type it is one of does not show, so
 * it may be any in the same call. Finds the calls that may add something to those names. Beside names, the keys are the
 * numbers of calls, and `given` and `rules` with the name of a macro.
 */
function behindAliases(
	graph: ModuleGraph,
	{ names, given, fills, headers, renamed, doubts }: Openness,
): Map<string, string[]> {
	const behind = new Map<string, string[]>();
	const addDoubts = (alias: string, own?: ReadonlySet<string>): void => {
		const writes = ({ macros, words }: Given): boolean =>
			words !== own &&
			(words.has("impl") ||
				(macros?.some((m) => writesImpl(graph, m)) ?? false));
		for (const name of [alias, objectOf(alias)])
			for (const call of [
				...(given.get(name) ?? []).filter(writes),
				...(fills.get(name) ?? []),
				...(headers.get(name) ?? []),
			])
				if (call) addTo(doubts, call, name);
				else names.add(name);
	};
	for (const [macro, { aliases, names, runs }] of renamingMacros(graph)) {
		for (const alias of aliases) {
			if (alias === "$") continue;
			addTo(behind, alias, `given ${macro}`);
			addDoubts(alias);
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
			addTo(behind, alias, `${i}`);
			addDoubts(alias, words);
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
type Originals = ReadonlyMap<string, readonly string[]>;

function originalsIn(
	index: MethodIndex,
	files: readonly FileDecls[],
): Originals {
	const found = new Map<string, string[]>();
	const items: { alias: string; name: string; words: string[] }[] = [];
	for (const { tree, source, uses, localUses } of files) {
		const wordsIn = (node: Node | null): string[] =>
			node ? namesIn(index, textIn(source, node)) : [];
		for (const { alias, path } of [...uses, ...localUses])
			if (alias && alias !== "_") addTo(found, alias, path.at(-1)!);
		for (const node of nodesOf(tree, "type_item")) {
			const type = node.childForFieldName("type");
			if (!type || !isTypeAlias(node)) continue;
			const [alias] = wordsIn(node.childForFieldName("name"));
			const inner = unwrapped(type);
			const parameters = wordsIn(node.childForFieldName("type_parameters"));
			const isMade = inner.type === "macro_invocation";
			const isBounded = inner.type === "bounded_type";
			const name = isMade || isBounded ? "" : nameOf(inner, source);
			if (!alias || name === undefined) continue;
			const all = namesInType(index, source, inner);
			// The default of a parameter may be the type. `dyn Send + D` is an object of `D`, but none of its traits.
			if (parameters.includes(name))
				items.push({ alias, name: "", words: parameters });
			else
				items.push({
					alias,
					name,
					words: isBounded ? all.filter(isObject) : all,
				});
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
	const { names, given, reached } = opennessOf(index);
	return names.has(name) || given.has(name) || reached.has(name);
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
export function mayGetTrait(
	index: MethodIndex,
	type: Decl,
	trait: string,
): boolean {
	const { given, reached } = opennessOf(index);
	return (
		isOpenToAll(index, type) ||
		((given.has(type.name) || reached.has(type.name)) &&
			isGivenToMacro(index, trait))
	);
}

/** Tells of a macro call whether it may write a method of the name. */
function writesMethod(
	index: MethodIndex,
	method: string,
): (call: Given) => boolean {
	const writers = index.aliases.writersOf(method);
	return ({ macros, words }) =>
		words.has(method) ||
		(macros?.some((name) => writers.has(name)) ??
			isGivenToMacro(index, method));
}

/** Whether a macro among the items of an `impl` of a trait may write the method. */
export function mayBeFilled(
	index: MethodIndex,
	{ item }: TraitImpl,
	method: string,
): boolean {
	const calls = opennessOf(index).filled.get(item);
	return calls === null || (calls?.some(writesMethod(index, method)) ?? false);
}

/** The impls of traits from outside the repo that a macro may fill. */
export function filledOutside(index: MethodIndex): ImplsOfTrait {
	let found = index.cache.get("filled") as ImplsOfTrait | undefined;
	if (!found) {
		const { filled } = opennessOf(index);
		found = { all: [], byTarget: new Map() };
		for (const impl of index.traitImpls.all)
			if (impl.trait.k !== "repo" && filled.has(impl.item))
				listImpl(found, impl);
		index.cache.set("filled", found);
	}
	return found;
}

/** Whether a macro whose rules are read may add a method to what is called `name`, or has its `impl` under `key`. */
function mayBeWritten(
	index: MethodIndex,
	name: string,
	key: string,
	method: string,
): boolean {
	const { given, fills, doubts, behind, reached, byMethod } = opennessOf(index);
	const writes = writesMethod(index, method);
	if (
		[given.get(name), fills.get(key), fills.get(name)].some((calls) =>
			calls?.some(writes),
		)
	)
		return true;
	if (!reached.has(name)) return false;
	let open = byMethod.get(method);
	if (!open) {
		const writing = [...doubts].filter(([call]) => writes(call));
		open = standFor(
			writing.flatMap(([, names]) => names),
			behind,
		);
		byMethod.set(method, open);
	}
	return open.has(name);
}

/** Whether a macro may add a method of the name to the trait object of a trait. */
export function mayObjectGetMethod(
	index: MethodIndex,
	trait: Decl,
	method: string,
): boolean {
	const name = objectOf(trait.name);
	return (
		opennessOf(index).names.has(name) || mayBeWritten(index, name, name, method)
	);
}

/** Whether a macro may add a method of the name to a type of the repo, and the source does not show it. */
export function mayGetMethod(
	index: MethodIndex,
	type: Decl,
	method: string,
): boolean {
	if (
		isOpenToAll(index, type) ||
		mayBeWritten(index, type.name, type.key, method)
	)
		return true;
	const { given, reached } = opennessOf(index);
	const { aliases } = index;
	// The body of a trait that a macro writes, for an impl that leaves the method to it.
	return (
		(reached.has(type.name) || given.has(type.name)) &&
		[...aliases.traits.keys()].some((trait) =>
			isDeclaredByMacro(aliases, trait, method),
		)
	);
}
