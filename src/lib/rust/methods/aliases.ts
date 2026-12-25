import type { Node } from "web-tree-sitter";
import type { SymbolKind } from "../../models.js";
import type { Decl, FileDecls } from "../declarations.js";
import { macrosBehind, mayBeUnread } from "../macro-calls.js";
import { MOST_STEPS } from "../macro-statements.js";
import { Tokens } from "../macro-tokens.js";
import {
	addTo,
	modulesAt,
	segmentsIn,
	type Target,
	textIn,
	UNKNOWN,
} from "../module-graph.js";
import { isConditional } from "../module-lookup.js";
import { type ModuleGraph, resolvePath, type Scope } from "../modules.js";
import { childrenOf, nodesOf } from "../nodes.js";
import { STD_CRATES } from "../prelude.js";
import { mayBeAlias, words } from "../std-table.js";

/** What the body of a trait holds that a macro writes. */
type Body = {
	names: Set<string>; // of its functions and in the calls of macros; "$" may be any
	called: Set<string>; // macros
};

/** The names that stand for a type of another name. */
export type Aliases = {
	written: ReadonlySet<string>; // type aliases and renamed imports
	generated: ReadonlySet<string>; // those that a macro may define
	shown: ReadonlySet<string>; // those of `generated` that the text of a macro or a call shows to be aliases
	types: ReadonlySet<string>; // the names of the types themselves, also those that macros define
	traits: ReadonlyMap<string, Body>; // those that macros write, "$" for a name that is given
	writersOf: (name: string) => ReadonlySet<string>; // the macros of the repo that may write such a function
	hidden: boolean; // there is code that is not read, which may define any name
};

const OWN_KINDS = new Set<SymbolKind>(["struct", "enum", "interface"]);
const DEFINING = words("enum struct trait union");
const PATH_STARTS = words(":: { crate self super");

/** Among the functions that macros write: one whose name the macro is given, not only what it hands to another macro. */
export const GIVEN_FUNCTION = "fn $";

/** What the text of a macro, or of a call of one, names. "$" is a name that the macro is given. */
type Named = {
	all: ReadonlySet<string>;
	types: ReadonlySet<string>; // that it defines
	aliases: ReadonlySet<string>; // what stands behind `type`, and behind `as` in a `use` line
	called: ReadonlySet<string>; // macros
	functions: ReadonlySet<string>; // that it may write: behind `fn`, or in the call of a macro
	defined: readonly { name: string; text: string }[]; // macros, without those inside of them
};

const nameAt = (tokens: Tokens, i: number): string | undefined =>
	tokens.text(i) === "$" ? "$" : tokens.name(i);

/** Tells of the names in the text of a macro whether they stand behind `fn`, or behind what may be the `fn`. */
class FunctionNames {
	private readonly words = new Set<string>(); // the metavariables that may be `fn` or a name
	private readonly others = new Set<string>();
	private readonly apart = new Set<string>(); // those of `$($x:tt),*`

	constructor(private readonly tokens: Tokens) {
		for (let i = 0; i < tokens.list.length; i++) {
			if (!tokens.isVariable(i) || tokens.text(i + 2) !== ":") continue;
			const [name, kind] = [tokens.text(i + 1), tokens.text(i + 3)];
			(/^(?:tt|ident)$/u.test(kind) ? this.words : this.others).add(name);
			if (tokens.text(i + 4) === ")" && !/^[*+?]$/u.test(tokens.text(i + 5)))
				this.apart.add(name);
		}
	}

	has(i: number): boolean {
		const { tokens } = this;
		if (tokens.text(i - 1) === "fn") return true;
		const isVariable = tokens.isVariable(i);
		if (isVariable ? !this.mayBeWord(i) : tokens.text(i) === "$") return false;
		const isInFront = /^[(<$)]$/u.test(tokens.text(isVariable ? i + 2 : i + 1));
		return isInFront && this.endsInFn(i - 1);
	}

	private mayBeWord(i: number): boolean {
		const name = this.tokens.text(i + 1);
		return this.words.has(name) || !this.others.has(name);
	}

	/** Whether what ends at `at` may end in `fn`. */
	private endsInFn(at: number): boolean {
		const { tokens } = this;
		const places = new Set([at]);
		// The set grows while it is read.
		for (const i of places) {
			const text = tokens.text(i);
			if (places.size > MOST_STEPS || text === "fn") return true;
			if (tokens.isVariable(i - 1)) {
				if (this.mayBeWord(i - 1)) return true;
			} else if (text === "(" && tokens.text(i - 1) === "$") {
				places.add(i - 2);
				const close = tokens.closers.get(i) ?? i;
				// `$($x)*` leaves the arguments as they are.
				const isAsGiven =
					tokens.isVariable(i + 1) &&
					close === i + 3 &&
					!this.apart.has(tokens.text(i + 2));
				if (!isAsGiven) places.add(close - 1);
			} else if (/^[*+?]$/u.test(text)) {
				const close = [i - 1, i - 2, i - 3].find(
					(end) => tokens.repetitionTo(end) !== undefined,
				);
				if (close === undefined) continue;
				places.add(close - 1);
				if (text !== "+") places.add(tokens.repetitionTo(close)! - 2);
			}
		}
		return false;
	}
}

/** The `{` of the trait whose `trait` stands at `at`, or a place without one. */
function bodyOf(tokens: Tokens, at: number): number {
	let i = at + 1;
	while (i < tokens.list.length && !/^(?:;|trait)$/u.test(tokens.text(i))) {
		const behind = tokens.treeEnd(i) ?? i + 1;
		// Braces are the value of a constant too: `<const N: usize = { 3 }>`.
		const isValue =
			/^[=<]$/u.test(tokens.text(i - 1)) || tokens.text(behind) === ">";
		if (tokens.text(i) === "{" && !isValue) return i;
		i = behind;
	}
	return -1;
}

// What stands around a part of an item that the macro is given, where the part is no item itself.
const BEFORE_PART = words("fn type const where mut dyn impl -> & + : = < ,");
const BEHIND_PART = words("fn type const unsafe async extern");

/** Adds what the trait whose `trait` stands at `at` may declare. */
function readTrait(tokens: Tokens, at: number, { names, called }: Body): void {
	const open = bodyOf(tokens, at);
	const end = tokens.closers.get(open);
	// The macro is given the body as well.
	if (end === undefined) names.add("$");
	const isPart = (i: number): boolean =>
		BEFORE_PART.has(tokens.text(i - 1)) || BEHIND_PART.has(tokens.text(i + 2));
	let i = open + 1;
	while (end !== undefined && i < end) {
		const before = tokens.text(i - 1);
		const word = tokens.text(i);
		let behind = tokens.treeEnd(i) ?? i + 1;
		if (tokens.isVariable(i)) {
			if (!isPart(i)) names.add("$");
			behind = i + 2;
		} else if (word === "(" && before === "$") {
			behind = i + 1; // what is repeated stands in the trait itself
		} else if (word === "fn" && tokens.text(i + 1) !== "(") {
			names.add(nameAt(tokens, i + 1) ?? "$");
		} else if (tokens.isWord(i) && tokens.text(i + 1) === "!") {
			const given = tokens.givenBehind(i + 1);
			behind = Math.min((given?.last ?? i + 2) + 1, tokens.list.length);
			called.add(tokens.name(i) ?? word);
			for (let to = given?.from ?? behind; to < behind; to++) {
				const name = nameAt(tokens, to);
				if (name) names.add(name);
			}
		}
		i = behind;
	}
}

function namedIn(text: string, traits: Map<string, Body>): Named {
	const tokens = Tokens.of(text);
	const all = new Set<string>();
	const types = new Set<string>();
	const aliases = new Set<string>();
	const called = new Set<string>();
	const functions = new Set<string>();
	const functionNames = new FunctionNames(tokens);
	let calledTo = 0;
	const defined: { name: string; text: string }[] = [];
	let definedTo = 0;
	let isImport = false;
	let isApart = false; // `type` or `use` is an argument of its own, and any name may belong to it
	for (let i = 0; i < tokens.list.length; i++) {
		const word = tokens.text(i);
		const name = nameAt(tokens, i);
		if (name) all.add(name);
		const isFunction = name !== undefined && functionNames.has(i);
		if (name && (i < calledTo || isFunction)) functions.add(name);
		if (name === "$" && isFunction) functions.add(GIVEN_FUNCTION);
		if (word === ";") isImport = false;
		const behind = tokens.isVariable(i) ? i + 2 : i + 1;
		const given = name ? tokens.givenBehind(behind) : undefined;
		if (name && given) {
			called.add(name);
			calledTo = Math.max(calledTo, given.to);
		}
		if (tokens.text(i - 1) === "$") continue;
		const next = nameAt(tokens, i + 1);
		const macro = word === "macro_rules" && tokens.name(i + 2);
		const close = tokens.closers.get(i + 3);
		if (macro && close !== undefined && i >= definedTo) {
			const { start } = tokens.list[i];
			defined.push({
				name: macro,
				text: text.slice(start, tokens.list[close].end),
			});
			definedTo = close;
		}
		if (word === "trait" && next) {
			const body = traits.get(next) ?? { names: new Set(), called: new Set() };
			traits.set(next, body);
			readTrait(tokens, i, body);
		}
		if (DEFINING.has(word) && next) types.add(next);
		else if (word === "type") {
			if (next) aliases.add(next);
			else isApart = true;
		} else if (word === "use") {
			if (next || PATH_STARTS.has(tokens.text(i + 1))) isImport = true;
			// `use<T>` tells what a function captures.
			else if (tokens.text(i + 1) !== "<") isApart = true;
		} else if (word === "as" && isImport && next) aliases.add(next);
	}
	return {
		all,
		types,
		aliases: isApart ? all : aliases,
		called,
		functions,
		defined,
	};
}

function isItem({ parent }: Node): boolean {
	const around =
		parent?.type === "expression_statement" ? parent.parent : parent;
	return around?.type === "source_file" || around?.type === "declaration_list";
}

/** The macros of `first`, and those that hand on to one of them what they are given. */
function withCallers(
	first: Iterable<string>,
	callers: ReadonlyMap<string, readonly string[]>,
): Set<string> {
	const found = new Set(first);
	// The set grows while it is read.
	for (const name of found)
		for (const caller of callers.get(name) ?? []) found.add(caller);
	return found;
}

function generatedIn(
	graph: ModuleGraph,
	files: readonly FileDecls[],
): Omit<Aliases, "written" | "hidden"> {
	const traits = new Map<string, Body>();
	const writers = new Map<string, string[]>(); // the macros by the functions that they may write
	const callers = new Map<string, string[]>();
	const calls: { name: string; named: Named; atModule: boolean }[] = [];
	const namers: string[] = []; // the macros that give an alias the name that they are given
	const definers: string[] = []; // those that give it to a type of their own
	const shown = new Set<string>();
	const types = new Set<string>();
	const define = (name: string, named: Named): void => {
		for (const written of named.functions) addTo(writers, written, name);
		if (named.aliases.has("$")) namers.push(name);
		if (named.types.has("$")) definers.push(name);
		for (const called of named.called) {
			for (const macro of macrosBehind(graph, called))
				addTo(callers, macro, name);
			// The rules may hand on names of their own.
			calls.push({ name: called, named, atModule: true });
		}
	};
	for (const { tree, source } of files) {
		for (const node of nodesOf(tree, "macro_definition", "macro_invocation")) {
			const named = namedIn(textIn(source, node), traits);
			for (const name of named.types) types.add(name);
			for (const name of named.aliases) shown.add(name);
			const isCall = node.type === "macro_invocation";
			const path = node.childForFieldName(isCall ? "macro" : "name");
			const name = segmentsIn(path, source)?.at(-1);
			if (!name) continue;
			if (!isCall) {
				define(name, named);
				continue;
			}
			calls.push({ name, named, atModule: isItem(node) });
			// A macro around a definition hands it on. One that a macro writes may hold more than it shows.
			for (const { name: inner, text } of named.defined)
				define(inner, namedIn(text, traits));
		}
	}
	for (const { decls } of files)
		for (const d of decls) if (OWN_KINDS.has(d.kind)) types.add(d.name);
	const isUnread = (name: string): boolean => mayBeUnread(graph, name);
	/** Whether what is called `name` may be one of `macros`. */
	const mayBe = (macros: ReadonlySet<string>, name: string): boolean =>
		[...macrosBehind(graph, name)].some((macro) => macros.has(macro));
	const naming = withCallers(namers, callers);
	const defining = withCallers(definers, callers);
	const unread = withCallers([...callers.keys()].filter(isUnread), callers);
	for (const { name, named } of calls)
		if (mayBe(defining, name) && !mayBe(naming, name))
			for (const word of named.all) types.add(word);
	const guessed = new Set<string>();
	for (const { name, named, atModule } of calls) {
		const mayName = mayBe(naming, name);
		const isRead = !mayBe(unread, name) && !(atModule && isUnread(name));
		if (isRead && !mayName) continue;
		// What a macro of another crate makes of a name does not show, but most calls only mention the types they hold.
		const [own, found] = mayName ? [named.types, shown] : [types, guessed];
		for (const word of named.all) if (!own.has(word)) found.add(word);
	}
	for (const { names, called } of traits.values()) {
		if ([...called].some((name) => mayBe(unread, name) || isUnread(name)))
			names.add("$");
		// The set grows while it is read.
		for (const name of called)
			for (const macro of macrosBehind(graph, name)) called.add(macro);
	}
	const known = new Map<string, Set<string>>();
	const writersOf = (name: string): Set<string> => {
		const found =
			known.get(name) ?? withCallers(writers.get(name) ?? [], callers);
		known.set(name, found);
		return found;
	};
	const generated = new Set([...shown, ...guessed]);
	return { generated, shown, types, traits, writersOf };
}

/** Whether a trait of the name that a macro writes may declare the method. */
export function isDeclaredByMacro(
	{ traits, writersOf }: Aliases,
	trait: string,
	method: string,
): boolean {
	const body = traits.get(trait);
	if (!body) return false;
	const { names, called } = body;
	if (names.has(method) || names.has("$")) return true;
	return [...called].some((name) => writersOf(method).has(name));
}

/** Whether an item macro, a file that is not there or a glob may bring names that nothing here shows. */
const hasHidden = ({ modules }: ModuleGraph): boolean =>
	modules.some(
		({ unread, generated, items, globs }) =>
			unread !== null ||
			generated?.imports === true ||
			globs.some((imp) => imp.type?.some((t) => t.kind === "outside")) ||
			[...items.values()].flat().some((entry) => entry.target === UNKNOWN),
	);

/** Whether a `type` item gives a type another name, which an associated type does only behind the name of its owner. */
export const isTypeAlias = ({ parent }: Node): boolean =>
	!/^(?:impl|trait)_item$/u.test(parent?.parent?.type ?? "");

const isAlias = ({ kind, node }: Decl): boolean =>
	kind === "type" && isTypeAlias(node);

export function aliasesOf(graph: ModuleGraph): Aliases {
	const all = [...graph.files.values()];
	const written = all.flatMap(({ decls, uses, localUses }) => [
		...decls.filter(isAlias).map((d) => d.name),
		...[...uses, ...localUses].flatMap(({ alias }) =>
			alias && alias !== "_" ? alias : [],
		),
	]);
	return {
		written: new Set(written),
		...generatedIn(graph, all),
		hidden: hasHidden(graph),
	};
}

const wordsOf = (node: Node, source: string): string[] =>
	textIn(source, node).match(/\w+/gu) ?? [];

export const namesAlias = (
	type: Node,
	source: string,
	{ written }: Aliases,
): boolean => wordsOf(type, source).some((word) => written.has(word));

const SHAPES: Record<string, string> = {
	tuple_type: "tuple",
	unit_type: "tuple",
	pointer_type: "pointer",
	function_type: "fn",
	reference_type: "&",
};

/** The words of a type, with what `Ty` calls the parts of it that are written without a name. */
function namesIn(type: Node, source: string): Set<string> {
	const names = new Set(wordsOf(type, source));
	const add = (at: Node): void => {
		const shape =
			at.type === "array_type"
				? at.childForFieldName("length")
					? "array"
					: "slice"
				: SHAPES[at.type];
		if (shape) names.add(shape);
		for (const child of at.namedChildren) if (child) add(child);
	};
	add(type);
	return names;
}

/** A type without the references and the grouping parentheses around it. */
export function unwrapped(type: Node): Node {
	const items = childrenOf(type);
	const isGroup =
		type.type === "tuple_type" &&
		items.length === 1 &&
		!type.children.some((c) => c?.type === ",");
	const inner = isGroup
		? items[0]
		: type.type === "reference_type"
			? type.childForFieldName("type")
			: null;
	return inner ? unwrapped(inner) : type;
}

const PATHS = words(
	"type_identifier primitive_type scoped_type_identifier generic_type",
);

/** Whether a name that does not resolve may stand for a type of another name, or for one that is not here at all. */
const mayBeAnother = (
	name: string,
	{ written, generated, types, hidden }: Aliases,
): boolean =>
	written.has(name) || generated.has(name) || (hidden && !types.has(name));

const isDependency = (target: Target): boolean =>
	target.kind === "outside" && !STD_CRATES.has(target.path[0]);

/** Whether a module may take the name from a glob of a dependency. */
const mayBeBrought = (graph: ModuleGraph, scope: Scope): boolean =>
	modulesAt(graph, scope.file, scope.modPath).some(({ globs }) =>
		globs.some((imp) => imp.type?.some(isDependency)),
	);

/**
 * The outside path that a module imports under a name which only a macro there could give another meaning, when nothing
 * shows that one does.
 */
export function importedAs(
	graph: ModuleGraph,
	scope: Scope,
	type: Node,
	{ written, generated, types }: Aliases,
): readonly string[] | null {
	const { source } = graph.files.get(scope.file)!;
	const [name, ...rest] = segmentsIn(type, source) ?? [];
	if (!name || rest.length > 0 || scope.locals.length > 0) return null;
	const paths = modulesAt(graph, scope.file, scope.modPath).flatMap((module) =>
		(module.named.get(name) ?? []).flatMap((imp) =>
			isConditional(imp.conditions, module)
				? [[]]
				: (imp.type ?? []).map((t) => (t.kind === "outside" ? t.path : [])),
		),
	);
	const [path] = paths;
	if (!path?.length || paths.some((other) => other.join() !== path.join()))
		return null;
	// Beside a type that an import brings, nothing else can define the name. In a module of std all but the types and traits
	// are written in one case.
	const isType =
		STD_CRATES.has(path[0]) &&
		/^[A-Z]\w*[a-z]/u.test(path.at(-1)!) &&
		!/^[A-Z]/u.test(path.at(-2)!);
	const isElsewhere = [written, generated, types].some((set) => set.has(name));
	return isType || !isElsewhere ? path : null;
}

/**
 * The names of the types that the target of an `impl` may be, where `Ty` cannot say it; null when it may be any type.
 * `parameters`: those of the `impl`.
 */
export function namesFor(
	graph: ModuleGraph,
	scope: Scope,
	target: Node,
	parameters: readonly string[],
	aliases: Aliases,
): ReadonlySet<string> | null {
	const { source } = graph.files.get(scope.file)!;
	const type = unwrapped(target);
	if (type.type === "macro_invocation") return null;
	const names = namesIn(target, source);
	if (!PATHS.has(type.type)) return names;
	const segments = segmentsIn(type, source);
	// `T::Out` and `<S as Tr>::Out` stand for what an `impl` says.
	if (!segments || parameters.includes(segments[0])) return null;
	const last = segments.at(-1)!;
	const found = resolvePath(graph, scope, segments, "type");
	const outside =
		found.kind === "outside"
			? found.path
			: importedAs(graph, scope, type, aliases);
	if (outside) return mayBeAlias(outside) ? null : names.add(outside.at(-1)!);
	switch (found.kind) {
		case "decls":
			return found.decls.some((d) => d.kind === "type")
				? null
				: new Set(found.decls.map((d) => d.name));
		case "body":
			// Nothing outside the body is of a type that is declared there.
			return found.items.some((item) => item.type === "type_item")
				? null
				: new Set();
		default:
			return mayBeAnother(last, aliases) ||
				(segments.length === 1 && mayBeBrought(graph, scope))
				? null
				: names;
	}
}
