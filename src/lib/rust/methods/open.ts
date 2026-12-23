import type { Node } from "web-tree-sitter";
import { attributesOf, type Decl, type FileDecls } from "../declarations.js";
import { isIdentifier, lexRust } from "../lexer.js";
import { mayImplement } from "../macro-calls.js";
import type { ModuleGraph } from "../module-graph.js";
import { implTypes } from "../module-lookup.js";
import { heldBy, isTooDeep } from "../source.js";
import { words } from "../std-table.js";
import type { MethodIndex } from "./method-index.js";

const BUILT_IN_ATTRIBUTES = words(
	"cfg cfg_attr derive doc path allow warn deny forbid expect deprecated must_use non_exhaustive repr no_mangle export_name link link_name link_section inline cold track_caller target_feature used macro_use macro_export test should_panic ignore automatically_derived unsafe feature global_allocator panic_handler proc_macro proc_macro_derive proc_macro_attribute",
);
const TOOLS = words("rustfmt clippy diagnostic");
const BUILT_IN_DERIVES = words(
	"Clone Copy Debug Default PartialEq Eq PartialOrd Ord Hash",
);
// Macros of std that add no `impl` whatever they are given.
export const PLAIN_MACROS = words(
	"assert assert_eq assert_ne debug_assert debug_assert_eq debug_assert_ne compile_error concat thread_local include include_str include_bytes env option_env stringify format_args",
);

/** The types and traits that a macro may add methods or impls to: by key, and by a name that a macro is given. */
type Openness = { keys: Set<string>; names: Set<string> };

const textIn = (source: string, node: Node): string =>
	source.slice(node.startIndex, node.endIndex);

const namesIn = (text: string): string[] =>
	lexRust(text)
		.filter(isIdentifier)
		.map((token) => token.text.replace(/^r#/u, ""));

/** The parts of a list at its top level. */
function split(list: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let from = 0;
	for (let i = 0; i < list.length; i++) {
		if ("([{".includes(list[i])) depth++;
		else if (")]}".includes(list[i])) depth--;
		else if (list[i] === "," && depth === 0) {
			parts.push(list.slice(from, i));
			from = i + 1;
		}
	}
	parts.push(list.slice(from));
	return parts.map((part) => part.trim()).filter(Boolean);
}

/** Whether an attribute, written without `#[` and `]`, may run a macro that is not built in. */
function runsMacro(attribute: string): boolean {
	const head = /^(?:::)?\s*(\w+)/u.exec(attribute)?.[1] ?? "";
	const inside = /\((.*)\)\s*$/su.exec(attribute)?.[1] ?? "";
	if (head === "derive")
		return split(inside).some((path) => {
			const segments = path.split("::").map((s) => s.trim());
			const isStd =
				segments.length === 1 || ["std", "core", ""].includes(segments[0]);
			return !isStd || !BUILT_IN_DERIVES.has(segments.at(-1)!);
		});
	if (head === "cfg_attr") return split(inside).slice(1).some(runsMacro);
	return !BUILT_IN_ATTRIBUTES.has(head) && !TOOLS.has(head);
}

const hasMacroAttribute = (file: FileDecls, node: Node): boolean =>
	attributesOf(node).some((a) => runsMacro(textIn(file.source, a)));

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

/** The names that macros and unparsed regions of a file are given. */
function namesGiven(
	graph: ModuleGraph,
	file: FileDecls,
	ownMacros: ReadonlySet<string>,
): string[] {
	const found: string[] = [];
	for (const node of unparsed(file.tree.rootNode)) {
		const names = namesIn(textIn(file.source, node));
		if (names.includes("impl") || names.includes("trait")) found.push(...names);
	}
	const nodes = file.tree.rootNode.descendantsOfType([
		"macro_definition",
		"macro_invocation",
	]);
	for (const node of nodes) {
		if (!node) continue;
		if (node.type === "macro_definition") {
			found.push(...namesIn(textIn(file.source, node)));
			continue;
		}
		// An `impl` in a body holds everywhere, and nothing else tells of one that is too deep.
		if (
			!isTooDeep(node) &&
			!mayImplement(graph, file, node) &&
			isInFunction(node)
		)
			continue;
		const called = node.childForFieldName("macro");
		const name = called ? namesIn(textIn(file.source, called)).at(-1) : "";
		if (name && PLAIN_MACROS.has(name) && !ownMacros.has(name)) continue;
		const given = heldBy(node);
		if (given) found.push(...namesIn(textIn(file.source, given)));
	}
	return found;
}

function read(index: MethodIndex): Openness {
	const { graph } = index;
	const keys = new Set<string>();
	const names = new Set<string>();
	const files = [...graph.files.values()];
	const ownMacros = new Set(
		files.flatMap((f) =>
			f.decls.filter((d) => d.kind === "macro").map((d) => d.name),
		),
	);
	for (const file of files) {
		for (const name of namesGiven(graph, file, ownMacros)) names.add(name);
		for (const decl of file.decls)
			if (
				(decl.kind === "struct" || decl.kind === "enum") &&
				hasMacroAttribute(file, decl.node)
			)
				keys.add(decl.key);
		for (const impl of file.impls) {
			const owner = impl.type.parent!;
			const items = owner.childForFieldName("body")?.namedChildren ?? [];
			const written =
				hasMacroAttribute(file, owner) ||
				items.some(
					(child) =>
						child?.type === "macro_invocation" ||
						child?.namedChildren[0]?.type === "macro_invocation",
				);
			if (written)
				for (const type of implTypes(graph, file, impl)) keys.add(type.key);
		}
	}
	for (const [key, trait] of index.traits) if (trait.anyMethod) keys.add(key);
	// A macro may be given another name of what it adds to.
	for (const file of files) {
		for (const use of file.uses)
			if (use.alias && names.has(use.alias)) names.add(use.path.at(-1)!);
	}
	return { keys, names };
}

/** Whether a macro may add methods or impls to a type or trait of the repo. */
export function isOpen(index: MethodIndex, decl: Decl): boolean {
	let open = index.cache.get("open") as Openness | undefined;
	if (!open) {
		open = read(index);
		index.cache.set("open", open);
	}
	return open.keys.has(decl.key) || open.names.has(decl.name);
}
