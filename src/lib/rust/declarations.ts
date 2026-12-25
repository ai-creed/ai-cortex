import type { Node, Tree } from "web-tree-sitter";
import { rangeFromNode } from "../adapters/_range.js";
import type { SymbolKind, SymbolNode } from "../models.js";
import { type Attribute, attributesIn } from "./attributes.js";
import { symbolKey } from "../symbols.js";
import { lexRust } from "./lexer.js";
import { gatedIn } from "./lists.js";
import { boundsIn, childrenOf, nodesOf, type NodeType } from "./nodes.js";

export type Decl = {
	key: string;
	name: string;
	kind: SymbolKind;
	file: string;
	modPath: readonly string[];
	node: Node;
	symbol: SymbolNode;
	visibility: "pub" | readonly string[]; // ["self"] private, ["crate"], ["super"], or the path of pub(in path)
	gated: ReadonlySet<number>; // the places of the type parameters that have a `cfg`, so that they may not be there
};

export type FileDecls = {
	file: string;
	source: string;
	tree: Tree;
	decls: Decl[];
	mods: ModDecl[]; // `mod name;` only; an inline module is a namespace in `decls`
	uses: UseDecl[]; // module-level `use` lines and `extern crate`
	localUses: UseDecl[]; // those inside blocks, such as function bodies
	impls: ImplDecl[];
	hidden: readonly { from: number; to: number }[]; // what the grammar did not get to see, as a pattern of `matches!`
};

export type ModDecl = {
	modPath: readonly string[];
	name: string;
	node: Node;
};

export type UseDecl = {
	modPath: readonly string[];
	path: readonly string[]; // a first segment "" stands for a leading `::` or `extern crate`, which only names a crate
	alias: string | null;
	glob: boolean;
	onlyType: boolean; // `self` in a list and `extern crate` bring a module or a type, and no function or macro of the name
	exported: boolean;
	visibility: Decl["visibility"];
	node: Node;
	nameNode: Node | null; // the name that it brings, as written; a glob has none
};

export type ImplDecl = {
	modPath: readonly string[];
	type: Node;
	trait: Node | null;
	generics: Node | null;
	methods: Decl[];
	members: Decl[]; // the methods, associated consts and associated types
	ofMacro: boolean; // a macro writes its type, and the name of its members is that of the macro
};

type Visibility = { visibility: Decl["visibility"]; exported: boolean };

/** Where an item stands, and what it takes from the trait or `impl` around it. */
type Context = {
	modPath: readonly string[];
	owner?: string; // qualified name that members are prefixed with
	container?: string; // qualified name of the symbol around the item, when the file has it
	inherited?: Visibility;
};

type ImplMember = { decl: Decl; type: string };

const TYPE_KINDS = new Set<SymbolKind>(["struct", "enum", "interface", "type"]);

const PRIVATE: Visibility = { visibility: ["self"], exported: false };
const PUBLIC: Visibility = { visibility: "pub", exported: true };

/**
 * The nodes that have a child of this type. The parser finds a parent on a walk from the root over all that is before
 * it, so each is asked for once.
 */
export function parentsOf(tree: Tree, type: NodeType): Node[] {
	const found: Node[] = [];
	const seen = new Set<number>();
	for (const node of nodesOf(tree, type)) {
		const parent = seen.has(node.id) ? null : node.parent;
		if (!parent) continue;
		found.push(parent);
		for (const child of parent.namedChildren)
			if (child?.type === type) seen.add(child.id);
	}
	return found;
}

/** What an attribute holds besides comments, as a list of one or none. */
export const attributeOf = (item: Node): Node[] =>
	item.namedChildren.filter((child) => child?.type === "attribute") as Node[];

type Attributed = { node: Node; attributes: Node[] };

const attributed = new WeakMap<Tree, ReadonlyMap<number, Attributed>>();

/** The nodes of a tree with attributes in front of them, by their id. */
export function attributedIn(tree: Tree): ReadonlyMap<number, Attributed> {
	const known = attributed.get(tree);
	if (known) return known;
	const found = new Map<number, Attributed>();
	for (const parent of parentsOf(tree, "attribute_item")) {
		let attributes: Node[] = [];
		for (const node of parent.namedChildren) {
			if (!node || node.type.includes("comment")) continue;
			if (node.type === "attribute_item") {
				attributes.push(...attributeOf(node));
			} else if (attributes.length > 0) {
				found.set(node.id, { node, attributes: attributes.reverse() });
				attributes = [];
			}
		}
	}
	attributed.set(tree, found);
	return found;
}

/** The attributes written in front of `node`, the nearest first. */
export const attributesOf = (node: Node): readonly Node[] =>
	attributedIn(node.tree).get(node.id)?.attributes ?? [];

/** Each `name` attribute of `node`, also one in a `cfg_attr`, in the order of the file. */
export const attributesNamed = (
	node: Node,
	source: string,
	name: string,
): Attribute[] =>
	[...attributesOf(node)]
		.reverse()
		.map(({ startIndex, endIndex }) => source.slice(startIndex, endIndex))
		.filter((text) => text.includes(name))
		.flatMap(attributesIn)
		.filter((attribute) => attribute.name === name);

export const isFunction = (decl: Decl): boolean =>
	decl.kind === "function" || decl.kind === "method";

/** The trait around a method that it declares: a signature or a default body. */
export const traitAround = ({ node }: { node: Node }): Node | null =>
	node.parent?.parent?.type === "trait_item" ? node.parent.parent : null;

export function readVisibility(node: Node, source: string): Visibility {
	const modifier =
		node.type === "visibility_modifier"
			? node
			: node.namedChildren.find(
					(child) => child?.type === "visibility_modifier",
				);
	if (!modifier) return PRIVATE;
	const words = lexRust(
		source.slice(modifier.startIndex, modifier.endIndex),
	).map((token) => token.text.replace(/^r#/u, ""));
	if (words[0] === "crate") return { visibility: ["crate"], exported: true };
	const path = words
		.slice(1)
		.filter((word) => !["(", ")", "in", "::"].includes(word));
	return { visibility: path.length > 0 ? path : "pub", exported: true };
}

export function collectDeclarations(
	file: string,
	source: string,
	tree: Tree,
	hidden: FileDecls["hidden"] = [],
): FileDecls {
	const out: FileDecls = {
		file,
		source,
		tree,
		decls: [],
		mods: [],
		uses: [],
		localUses: [],
		impls: [],
		hidden,
	};
	const declaredTypes = new Set<string>();
	const implMembers: ImplMember[] = [];

	// The parsed text may be masked, so every name is read from the source.
	const textOf = (node: Node): string =>
		source.slice(node.startIndex, node.endIndex);
	const nameOf = (node: Node): string => textOf(node).replace(/^r#/u, "");
	const qualified = (context: Context, name: string): string =>
		[context.owner ?? context.modPath.join("."), name]
			.filter(Boolean)
			.join(".");

	const visibilityOf = (node: Node): Visibility => readVisibility(node, source);

	function emit(
		node: Node,
		kind: SymbolKind,
		context: Context,
		visibility: Visibility = context.inherited ?? visibilityOf(node),
		nameNode: Node | null = node.childForFieldName("name"),
	): Decl | null {
		if (!nameNode) return null;
		const name = nameOf(nameNode);
		// Error recovery can leave an empty name, and `const _` declares none.
		if (!name || name === "_") return null;
		const qualifiedName = qualified(context, name);
		const symbol: SymbolNode = {
			qualifiedName,
			name,
			file,
			kind,
			...(context.container
				? { containerQualifiedName: context.container }
				: {}),
			exported: visibility.exported,
			isDefaultExport: false,
			isDeclarationOnly: node.type === "function_signature_item",
			range: rangeFromNode(node),
			nameRange: rangeFromNode(nameNode),
		};
		const decl: Decl = {
			key: symbolKey(file, qualifiedName),
			name,
			kind,
			file,
			modPath: context.modPath,
			node,
			symbol,
			visibility: visibility.visibility,
			gated: gatedIn(node.childForFieldName("type_parameters"), source),
		};
		out.decls.push(decl);
		if (!context.owner && TYPE_KINDS.has(kind))
			declaredTypes.add(qualifiedName);
		return decl;
	}

	/** The context for what is declared inside `decl`. */
	const inside = (
		context: Context,
		decl: Decl,
		inherited?: Visibility,
	): Context => ({
		modPath: context.modPath,
		owner: decl.symbol.qualifiedName,
		container: decl.symbol.qualifiedName,
		inherited,
	});

	const children = (node: Node | null): Node[] =>
		(node?.namedChildren ?? []).filter((child) => child !== null);

	function fields(body: Node | null, context: Context): void {
		if (body?.type !== "field_declaration_list") return;
		for (const field of children(body)) {
			if (field.type === "field_declaration") emit(field, "property", context);
		}
	}

	function items(node: Node | null, context: Context): void {
		for (const child of children(node)) item(child, context);
	}

	/** Takes what was recovered from an unparsed region, except the body of a function that did not parse. */
	function recovered(node: Node, context: Context): void {
		let afterFn = false;
		let depth = 0;
		for (const child of node.children) {
			if (!child) continue;
			if (child.type === "fn") afterFn = true;
			else if (child.type === ";") afterFn = false;
			else if (child.type === "{" && (afterFn || depth > 0)) {
				afterFn = false;
				depth++;
			} else if (child.type === "}" && depth > 0) depth--;
			else if (depth === 0) item(child, context);
		}
	}

	function item(node: Node, context: Context): void {
		const member = context.owner !== undefined;
		switch (node.type) {
			case "function_item":
			case "function_signature_item":
				emit(node, member ? "method" : "function", context);
				return;
			case "struct_item":
			case "union_item": {
				const decl = emit(node, "struct", context);
				if (decl) fields(node.childForFieldName("body"), inside(context, decl));
				return;
			}
			case "enum_item": {
				const visibility = visibilityOf(node);
				const decl = emit(node, "enum", context, visibility);
				if (!decl) return;
				const variants = inside(context, decl, visibility);
				for (const variant of children(node.childForFieldName("body"))) {
					if (variant.type !== "enum_variant") continue;
					const made = emit(variant, "enum_member", variants);
					if (made)
						fields(
							variant.childForFieldName("body"),
							inside(variants, made, visibility),
						);
				}
				return;
			}
			case "trait_item": {
				const visibility = visibilityOf(node);
				const decl = emit(node, "interface", context, visibility);
				if (decl)
					items(
						node.childForFieldName("body"),
						inside(context, decl, visibility),
					);
				return;
			}
			case "impl_item":
				impl(node, context);
				return;
			case "type_item":
			case "associated_type":
				emit(node, "type", context);
				return;
			case "const_item":
			case "static_item":
				emit(node, "variable", context);
				return;
			case "macro_definition":
				emit(
					node,
					"macro",
					context,
					attributesNamed(node, source, "macro_export").length > 0
						? PUBLIC
						: PRIVATE,
				);
				return;
			case "mod_item":
				module(node, context);
				return;
			case "foreign_mod_item":
				items(node.childForFieldName("body"), context);
				return;
			case "use_declaration":
				use(node, context);
				return;
			case "extern_crate_declaration":
				externCrate(node, context);
				return;
			case "ERROR":
				recovered(node, context);
				return;
		}
	}

	function module(node: Node, context: Context): void {
		const body = node.childForFieldName("body");
		const nameNode = node.childForFieldName("name");
		if (!body) {
			if (nameNode)
				out.mods.push({
					modPath: context.modPath,
					name: nameOf(nameNode),
					node,
				});
			return;
		}
		const decl = emit(node, "namespace", context);
		if (!decl) return;
		items(body, {
			modPath: [...context.modPath, decl.name],
			container: decl.symbol.qualifiedName,
		});
	}

	/** The bare name of the type of an `impl`, and whether that name can mean a type of this file. */
	function implType(
		type: Node,
	): { name: string; local: boolean; ofMacro?: true } | null {
		const inner = (node: Node | null) => (node ? implType(node) : null);
		const builtIn = (name: string) => ({ name, local: false });
		switch (type.type) {
			case "type_identifier":
				return { name: nameOf(type), local: true };
			case "primitive_type":
				return builtIn(textOf(type));
			case "scoped_type_identifier": {
				const name = type.childForFieldName("name");
				const path = type.childForFieldName("path");
				return name
					? {
							name: nameOf(name),
							local: path !== null && textOf(path) === "self",
						}
					: null;
			}
			case "generic_type":
			case "reference_type":
				return inner(type.childForFieldName("type"));
			case "dynamic_type":
				return inner(type.childForFieldName("trait"));
			case "function_type": {
				// `dyn Fn(u8)` has a trait, a function pointer `fn(u8)` has none.
				const trait = type.childForFieldName("trait");
				return trait ? implType(trait) : builtIn("fn");
			}
			case "macro_invocation": {
				// The type that it writes is not known, even where a type of this file has the name of the macro.
				const macro = type.childForFieldName("macro");
				const name = macro?.childForFieldName("name") ?? macro;
				return name && { ...builtIn(nameOf(name)), ofMacro: true };
			}
			case "higher_ranked_trait_bound":
				return inner(type.childForFieldName("type"));
			case "bounded_type":
				return inner(boundsIn(type)[0] ?? null);
			case "tuple_type": {
				const items = childrenOf(type);
				// Without a comma the parentheses only group.
				return items.length === 1 &&
					!type.children.some((child) => child?.type === ",")
					? inner(items[0])
					: builtIn("tuple");
			}
			case "unit_type":
				return builtIn("tuple");
			case "array_type":
				return builtIn(type.childForFieldName("length") ? "array" : "slice");
			case "pointer_type":
				return builtIn("pointer");
			case "never_type":
				return builtIn("never");
			default:
				return null;
		}
	}

	function impl(node: Node, context: Context): void {
		const type = node.childForFieldName("type");
		// `impl !Send for X` implements nothing.
		if (!type || node.children.some((child) => child?.type === "!")) return;
		const trait = node.childForFieldName("trait");
		const generics = node.childForFieldName("type_parameters");
		const target = implType(type);
		if (!target) return;
		const isParameter = children(generics).some((parameter) => {
			const name = parameter.childForFieldName("name");
			return name && nameOf(name) === target.name;
		});
		const owner = qualified({ modPath: context.modPath }, target.name);
		const first = out.decls.length;
		items(node.childForFieldName("body"), {
			modPath: context.modPath,
			owner,
			inherited: trait ? PUBLIC : undefined,
		});
		const members = out.decls.slice(first);
		if (target.local && !isParameter)
			implMembers.push(...members.map((decl) => ({ decl, type: owner })));
		out.impls.push({
			modPath: context.modPath,
			type,
			trait,
			generics,
			methods: members.filter((decl) => decl.kind === "method"),
			members,
			ofMacro: target.ofMacro ?? false,
		});
	}

	function use(node: Node, context: Context, into = out.uses): void {
		const argument = node.childForFieldName("argument");
		if (!argument) return;
		const { visibility, exported } = visibilityOf(node);
		const add = (
			path: readonly string[],
			alias: string | null,
			{ glob = false, onlyType = false, nameNode = null as Node | null },
		): void => {
			into.push({
				modPath: context.modPath,
				path,
				alias,
				glob,
				onlyType,
				exported,
				visibility,
				node,
				nameNode,
			});
		};
		const segments = (path: Node): string[] => {
			if (path.type !== "scoped_identifier") return [nameOf(path)];
			const head = path.childForFieldName("path");
			const name = path.childForFieldName("name");
			return [
				...(head ? segments(head) : [""]),
				...(name ? [nameOf(name)] : []),
			];
		};
		// `self` in a list stands for the path in front of the braces.
		const isPrefix = (prefix: readonly string[], path: Node): boolean =>
			path.type === "self" && prefix.length > 0;
		const join = (prefix: readonly string[], path: Node): string[] =>
			isPrefix(prefix, path) ? [...prefix] : [...prefix, ...segments(path)];
		// `self` names what the path in front of the braces ends in.
		const last = (path: Node, named: Node | null): Node | null =>
			path.type === "self" ? named : (path.childForFieldName("name") ?? path);
		const tree = (
			part: Node,
			prefix: readonly string[],
			named: Node | null,
		): void => {
			switch (part.type) {
				case "use_list":
					for (const child of children(part)) tree(child, prefix, named);
					return;
				case "scoped_use_list": {
					const path = part.childForFieldName("path");
					const list = part.childForFieldName("list");
					// A `::` with nothing before it starts a global path.
					const head = path
						? join(prefix, path)
						: textOf(part).startsWith("::")
							? [""]
							: prefix;
					if (list) tree(list, head, path ? last(path, named) : named);
					return;
				}
				case "use_as_clause": {
					const path = part.childForFieldName("path");
					const alias = part.childForFieldName("alias");
					if (path && alias)
						add(join(prefix, path), nameOf(alias), {
							onlyType: isPrefix(prefix, path),
							nameNode: last(path, named),
						});
					return;
				}
				case "use_wildcard": {
					const path = part.namedChildren[0];
					const global = textOf(part).startsWith("::") ? [""] : [];
					add(path ? join(prefix, path) : [...prefix, ...global], null, {
						glob: true,
					});
					return;
				}
				case "identifier":
				case "scoped_identifier":
				case "self":
				case "crate":
				case "super":
				case "metavariable":
					add(join(prefix, part), null, {
						onlyType: isPrefix(prefix, part),
						nameNode: last(part, named),
					});
			}
		};
		tree(argument, [], null);
	}

	function externCrate(node: Node, context: Context, into = out.uses): void {
		const name = node.childForFieldName("name");
		if (!name) return;
		const alias = node.childForFieldName("alias");
		into.push({
			modPath: context.modPath,
			path: textOf(name) === "self" ? ["crate"] : ["", nameOf(name)],
			alias: alias ? nameOf(alias) : null,
			glob: false,
			onlyType: true,
			...visibilityOf(node),
			node,
			nameNode: name,
		});
	}

	/** The `use` and `extern crate` lines that no item walk reaches, because they stand in a block. */
	function blockUses(): void {
		for (const node of nodesOf(
			tree,
			"use_declaration",
			"extern_crate_declaration",
		)) {
			const modPath: string[] = [];
			let inBlock = false;
			for (let up = node.parent; up; up = up.parent) {
				if (up.type === "block") inBlock = true;
				const name = up.type === "mod_item" && up.childForFieldName("name");
				if (name) modPath.unshift(nameOf(name));
			}
			const read = node.type === "use_declaration" ? use : externCrate;
			if (inBlock) read(node, { modPath }, out.localUses);
		}
	}

	const root = tree.rootNode;
	if (root.type === "ERROR") recovered(root, { modPath: [] });
	else items(root, { modPath: [] });
	blockUses();

	// A type may be declared after its `impl`.
	for (const { decl, type } of implMembers) {
		if (declaredTypes.has(type)) decl.symbol.containerQualifiedName = type;
	}
	return out;
}
