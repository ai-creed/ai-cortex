// The rows of `refs` that the text shows without following types: type names and the names of `use` lines.
import type { Node } from "web-tree-sitter";
import { rangeFromNode } from "../adapters/_range.js";
import type { RefEdge } from "../models.js";
import { blocksAround } from "./blocks.js";
import type { FileDecls, UseDecl } from "./declarations.js";
import { genericsIn } from "./lists.js";
import { type ModuleGraph, modulesAt } from "./module-graph.js";
import { localBlocks } from "./module-imports.js";
import { callers } from "./sweep.js";
import { resolveAt } from "./token-paths.js";

type Row = { node: Node; kind: RefEdge["kind"]; to: string | undefined };

// The items whose `name` declares the type name rather than using it.
const DECLARING = new Set(
	"struct_item enum_item union_item trait_item type_item associated_type type_parameter".split(
		" ",
	),
);

const textOf = (file: FileDecls, node: Node): string =>
	file.source.slice(node.startIndex, node.endIndex).replace(/^r#/u, "");

const isField = (node: Node, field: string): boolean =>
	node.parent?.childForFieldName(field)?.id === node.id;

/** Whether `name` is a generic parameter of an item around `node`. */
function isParameter(file: FileDecls, node: Node, name: string): boolean {
	for (let up = node.parent; up; up = up.parent) {
		const list = up.childForFieldName("type_parameters");
		if (
			list &&
			genericsIn(list, file.source).some(({ node: parameter }) => {
				const own = parameter.childForFieldName("name") ?? parameter;
				return textOf(file, own) === name;
			})
		)
			return true;
	}
	return false;
}

/** What the type name at `node` is written as: a trait that is implemented, a supertrait, or a type. */
function kindOf(file: FileDecls, node: Node): RefEdge["kind"] {
	// Up to the whole bound or trait that the name is the head of.
	let at = node;
	while (
		(at.parent?.type === "scoped_type_identifier" && isField(at, "name")) ||
		(at.parent?.type === "generic_type" && isField(at, "type")) ||
		(at.parent?.type === "function_type" && isField(at, "trait")) ||
		(at.parent?.type === "higher_ranked_trait_bound" && isField(at, "type"))
	)
		at = at.parent;
	const around = at.parent;
	if (around?.type === "impl_item" && isField(at, "trait")) return "implements";
	if (around?.type !== "trait_bounds") return "type";
	const owner = around.parent;
	if (owner?.type === "trait_item") return "extends";
	// `where Self: Tr` on a trait names a supertrait too.
	const left = owner?.childForFieldName("left");
	return owner?.type === "where_predicate" &&
		owner.parent?.parent?.type === "trait_item" &&
		left &&
		textOf(file, left) === "Self"
		? "extends"
		: "type";
}

/** The key of the one repo item that the path of a type name means. */
function typeKey(
	file: FileDecls,
	graph: ModuleGraph,
	node: Node,
): string | undefined {
	// The name of an associated type in `Iterator<Item = u8>` is looked up in the trait, not in the module.
	if (node.parent?.type === "type_binding" && isField(node, "name"))
		return undefined;
	const path =
		node.parent?.type === "scoped_type_identifier" && isField(node, "name")
			? textOf(file, node.parent)
					.replace(/<.*>/su, "")
					.split("::")
					.map((part) => part.trim().replace(/^r#/u, ""))
			: [textOf(file, node)];
	const found = resolveAt(graph, file, node.startIndex, path, "type");
	if (found.kind !== "decls") return undefined;
	const [first] = found.decls;
	return found.decls.every((d) => d.key === first.key) ? first.key : undefined;
}

function typeRows(file: FileDecls, graph: ModuleGraph): Row[] {
	const rows: Row[] = [];
	for (const node of file.tree.rootNode.descendantsOfType("type_identifier")) {
		if (!node) continue;
		const name = textOf(file, node);
		const isScoped = node.parent?.type === "scoped_type_identifier";
		if (
			!name ||
			name === "Self" ||
			(DECLARING.has(node.parent?.type ?? "") && isField(node, "name")) ||
			(!isScoped && isParameter(file, node, name))
		)
			continue;
		rows.push({
			node,
			kind: kindOf(file, node),
			to: typeKey(file, graph, node),
		});
	}
	return rows;
}

/** The key of the one repo item that a `use` line brings under one of its names. */
function importKey(
	file: FileDecls,
	graph: ModuleGraph,
	use: UseDecl,
	isLocal: boolean,
): string | undefined {
	const targets = modulesAt(graph, file.file, use.modPath).flatMap((module) => {
		const imports = isLocal
			? (localBlocks(graph, module, blocksAround(file, use.node))[0]?.imports ??
				[])
			: module.imports;
		const own = imports.find((imp) => imp.use === use);
		return own
			? [own.type, own.value, own.macro].flatMap((list) => list ?? [])
			: [];
	});
	if (targets.some((t) => t.kind === "unknown")) return undefined;
	const keys = new Set(
		targets.flatMap((t) => (t.kind === "decl" ? [t.decl.key] : [])),
	);
	const [key] = keys;
	return keys.size === 1 ? key : undefined;
}

function useRows(file: FileDecls, graph: ModuleGraph): Row[] {
	const rows = (uses: readonly UseDecl[], isLocal: boolean): Row[] =>
		uses.flatMap((use) => {
			const node = use.nameNode;
			if (!node || ["crate", "self", "super"].includes(textOf(file, node)))
				return [];
			return [
				{
					node,
					kind: use.exported ? "export" : "import",
					to: importKey(file, graph, use, isLocal),
				},
			];
		});
	return [...rows(file.uses, false), ...rows(file.localUses, true)];
}

/** The `type`, `implements`, `extends`, `import` and `export` rows of a file. */
export function syntaxRefs(file: FileDecls, graph: ModuleGraph): RefEdge[] {
	const callerAt = callers(file.decls);
	return [...typeRows(file, graph), ...useRows(file, graph)]
		.sort((a, b) => a.node.startIndex - b.node.startIndex)
		.map(({ node, kind, to }) => {
			const from = callerAt(node.startIndex)?.key;
			return {
				file: file.file,
				name: textOf(file, node),
				kind,
				range: rangeFromNode(node),
				...(to === undefined ? {} : { to }),
				...(from ? { from } : {}),
			};
		});
}
