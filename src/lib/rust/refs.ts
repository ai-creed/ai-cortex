// The rows of `refs` that the text shows without following types: type names and the names of `use` lines.
import type { Node } from "web-tree-sitter";
import { rangeFromNode } from "../adapters/_range.js";
import type { RefEdge } from "../models.js";
import { blocksAround } from "./blocks.js";
import type { FileDecls, UseDecl } from "./declarations.js";
import { plain } from "./lexer.js";
import { type ModuleGraph, modulesAt } from "./module-graph.js";
import { localBlocks } from "./module-imports.js";
import { nameIn, nodesOf } from "./nodes.js";
import { PRIMITIVES } from "./prelude.js";
import { callers } from "./sweep.js";
import { isGenericAt, resolveAt } from "./token-paths.js";

type Row = { node: Node; kind: RefEdge["kind"]; to: string | undefined };

// The items whose `name` declares the type name rather than using it.
const DECLARING = new Set(
	"struct_item enum_item union_item trait_item type_item associated_type type_parameter".split(
		" ",
	),
);

const textOf = (file: FileDecls, node: Node): string =>
	nameIn(file.source, node);

// `Node.parent` walks down from the root, so each rise asks for it once: deeply nested types were slow to read.
const isField = (parent: Node, node: Node, field: string): boolean =>
	parent.childForFieldName(field)?.id === node.id;

// The field through which a type name is the head of a bound or a trait.
const HEAD_FIELDS = new Map([
	["scoped_type_identifier", "name"],
	["generic_type", "type"],
	["function_type", "trait"],
	["higher_ranked_trait_bound", "type"],
]);

/** What the type name at `node` is written as: a trait that is implemented, a supertrait, or a type. */
function kindOf(
	file: FileDecls,
	node: Node,
	parent: Node | null,
): RefEdge["kind"] {
	// Up to the whole bound or trait that the name is the head of.
	let at = node;
	let around = parent;
	while (around) {
		const field = HEAD_FIELDS.get(around.type);
		if (!field || !isField(around, at, field)) break;
		at = around;
		around = at.parent;
	}
	if (around?.type === "impl_item" && isField(around, at, "trait"))
		return "implements";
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
	parent: Node | null,
): string | undefined {
	// The name of an associated type in `Iterator<Item = u8>` is looked up in the trait, not in the module.
	if (parent?.type === "type_binding" && isField(parent, node, "name"))
		return undefined;
	const path =
		parent?.type === "scoped_type_identifier" && isField(parent, node, "name")
			? textOf(file, parent)
					.replace(/<.*>/su, "")
					.split("::")
					.map((part) => plain(part.trim()))
			: [textOf(file, node)];
	if (isGenericAt(graph, file, node.startIndex, path[0], "type") !== "no")
		return undefined;
	const found = resolveAt(graph, file, node.startIndex, path, "type");
	if (found.kind !== "decls") return undefined;
	const [first] = found.decls;
	return found.decls.every((d) => d.key === first.key) ? first.key : undefined;
}

function typeRows(file: FileDecls, graph: ModuleGraph): Row[] {
	const rows: Row[] = [];
	for (const node of nodesOf(file.tree, "type_identifier")) {
		const name = textOf(file, node);
		const { parent } = node;
		const isScoped = parent?.type === "scoped_type_identifier";
		const isGeneric = (ns: "type" | "value"): boolean =>
			!isScoped &&
			isGenericAt(graph, file, node.startIndex, name, ns) === "yes";
		if (
			!name ||
			name === "Self" ||
			(parent && DECLARING.has(parent.type) && isField(parent, node, "name")) ||
			isGeneric("type")
		)
			continue;
		const to = typeKey(file, graph, node, parent);
		// `u8` gives no row, and `r#u8` is the same type where the repo has none of the name.
		const isPrimitive = (): boolean =>
			!isScoped &&
			PRIMITIVES.has(name) &&
			file.source.startsWith("r#", node.startIndex);
		// An argument of the name is a const parameter only where no type has it.
		if (to === undefined && (isPrimitive() || isGeneric("value"))) continue;
		rows.push({ node, kind: kindOf(file, node, parent), to });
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
