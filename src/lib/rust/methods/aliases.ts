import type { Node } from "web-tree-sitter";
import type { SymbolKind } from "../../models.js";
import type { FileDecls } from "../declarations.js";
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
import { STD_CRATES } from "../prelude.js";
import { mayBeAlias, words } from "../std-table.js";
import { PLAIN_MACROS } from "./open.js";

/** The names that stand for a type of another name. */
export type Aliases = {
	written: ReadonlySet<string>; // type aliases and renamed imports
	generated: ReadonlySet<string>; // those that a macro may define
	types: ReadonlySet<string>; // the names of the types themselves, also those that macros define
	hidden: boolean; // there is code that is not read, which may define any name
};

const OWN_KINDS = new Set<SymbolKind>(["struct", "enum", "interface"]);
// `type` or `use` as an argument of its own.
const KEYWORD_GIVEN = /\b(?:type|use)\s*[,;)\]}=]/u;

// In both, "$" is a name that the macro is given.

/** The types that the text of a macro defines. */
const typesIn = (text: string): string[] =>
	[...text.matchAll(/\b(?:enum|struct|trait|union)\s+(?:r#)?(\$|\w+)/gu)].map(
		([, name]) => name,
	);

/** What stands behind `type`, and behind `as` in a `use` line. */
function aliasesIn(text: string): string[] {
	const lines = [...text.matchAll(/\buse\b([^;]*)/gu)].map(([line]) => line);
	return [
		...text.matchAll(/\btype\s+(?:r#)?(\$|\w+)/gu),
		...lines.join(";").matchAll(/\bas\s+(?:r#)?(\$|\w+)/gu),
		...(KEYWORD_GIVEN.test(text) ? text.matchAll(/(\$|\w+)/gu) : []),
	].map(([, name]) => name);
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
	files: readonly FileDecls[],
): Pick<Aliases, "generated" | "types"> {
	const bodies = new Set<string>();
	const callers = new Map<string, string[]>();
	const calls: { name: string; text: string; atModule: boolean }[] = [];
	const naming: string[] = [];
	const defining: string[] = [];
	const generated = new Set<string>();
	const types = new Set<string>();
	for (const { tree, source } of files) {
		const nodes = tree.rootNode.descendantsOfType([
			"macro_definition",
			"macro_invocation",
		]);
		for (const node of nodes) {
			if (!node) continue;
			const text = textIn(source, node);
			const defined = typesIn(text);
			for (const name of defined) types.add(name);
			const named = aliasesIn(text);
			for (const name of named) generated.add(name);
			const isCall = node.type === "macro_invocation";
			const path = node.childForFieldName(isCall ? "macro" : "name");
			const name = segmentsIn(path, source)?.at(-1);
			if (!name) continue;
			if (isCall) {
				calls.push({ name, text, atModule: isItem(node) });
				continue;
			}
			bodies.add(name);
			if (named.includes("$")) naming.push(name);
			if (defined.includes("$")) defining.push(name);
			for (const called of new Set(text.match(/\w+(?=\s*!)/gu)))
				addTo(callers, called, name);
		}
	}
	for (const { decls } of files)
		for (const d of decls) if (OWN_KINDS.has(d.kind)) types.add(d.name);
	const isUnread = (name: string): boolean =>
		!bodies.has(name) && !PLAIN_MACROS.has(name);
	const mayName = withCallers(naming, callers);
	const mayDefine = withCallers(defining, callers);
	const unread = withCallers([...callers.keys()].filter(isUnread), callers);
	for (const { name, text } of calls)
		if (mayDefine.has(name) && !mayName.has(name))
			for (const [word] of text.matchAll(/\w+/gu)) types.add(word);
	for (const { name, text, atModule } of calls) {
		const isRead = !unread.has(name) && !(atModule && isUnread(name));
		if (isRead && !mayName.has(name)) continue;
		// What a macro of another crate makes of a name does not show, but most calls only mention the types they hold.
		const own = mayName.has(name) ? new Set(typesIn(text)) : types;
		for (const [word] of text.matchAll(/\w+/gu))
			if (!own.has(word)) generated.add(word);
	}
	return { generated, types };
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

export function aliasesOf(graph: ModuleGraph): Aliases {
	const all = [...graph.files.values()];
	const written = all.flatMap(({ decls, uses, localUses }) => [
		...decls.filter((d) => d.kind === "type").map((d) => d.name),
		...[...uses, ...localUses].flatMap(({ alias }) =>
			alias && alias !== "_" ? alias : [],
		),
	]);
	return {
		written: new Set(written),
		...generatedIn(all),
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
function unwrapped(type: Node): Node {
	const items = type.namedChildren.filter((c) => !c?.type.includes("comment"));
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
