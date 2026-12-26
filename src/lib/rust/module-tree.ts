import type { Node } from "web-tree-sitter";
import { attributesIn } from "./attributes.js";
import type { Crate } from "./cargo.js";
import { eitherOf } from "./cfg.js";
import { conditionsOf, CrateConditions, whether } from "./conditions.js";
import {
	attributeOf,
	attributesNamed,
	type Decl,
	type FileDecls,
	readVisibility,
	type UseDecl,
} from "./declarations.js";
import { isIdentifier, lexRust, plain } from "./lexer.js";
import {
	choicesOf,
	type Home,
	homeOf,
	homeOfRoot,
	homesAt,
	pathsOf,
	type Place,
} from "./module-files.js";
import {
	addTo,
	type CrateContext,
	type Entry,
	type Import,
	KEYWORD_SEGMENTS,
	memberKey,
	type Module,
	type ModuleGraph,
	type Namespace,
	namespacesOf,
	scopeKey,
	type Target,
	textIn,
	UNKNOWN,
} from "./module-graph.js";
import { STD_CRATES } from "./prelude.js";

// A file that several `mod` lines name is one module for each. Files that name one another so could multiply without end.
const MAX_MODULES_PER_FILE = 64;

/** The name of the derive macro that a function of a proc-macro crate defines. */
const derivedName = (node: Node, source: string): string | undefined =>
	attributesNamed(node, source, "proc_macro_derive")[0]?.given[0];

/** Under what a macro is exported. An export without `cfg_attr` adds nothing to the conditions of the macro. */
const exportedUnder = (node: Node, source: string): readonly string[] =>
	eitherOf(attributesNamed(node, source, "macro_export").map((a) => a.when));

const wordsIn = (text: string): string[] =>
	lexRust(text)
		.filter(isIdentifier)
		.map((token) => plain(token.text));

/** The words of what does not parse among the items of `container`; null when all of it does. */
function unparsedWords(container: Node, source: string): Set<string> | null {
	const items =
		container.type === "ERROR"
			? [container]
			: container.namedChildren.map((child) =>
					child?.type === "expression_statement"
						? child.namedChildren[0]
						: child,
				);
	const regions = items.filter((item) => item?.type === "ERROR");
	if (regions.length === 0) return null;
	return new Set(regions.flatMap((node) => wordsIn(textIn(source, node!))));
}

/** The items of one inline module of a file, the file itself included. */
type Block = {
	items: Decl[];
	macros: Decl[];
	namespaces: Decl[];
	unparsed: Set<string> | null;
};

function blocksOf(
	file: FileDecls,
	members: Map<string, Decl[]>,
): Map<string, Block> {
	const blocks = new Map<string, Block>();
	const blockAt = (modPath: readonly string[]): Block => {
		const key = modPath.join(".");
		let block = blocks.get(key);
		if (!block) {
			block = {
				items: [],
				macros: [],
				namespaces: [],
				unparsed: null,
			};
			blocks.set(key, block);
		}
		return block;
	};
	const root = file.tree.rootNode;
	blockAt([]).unparsed = unparsedWords(root, file.source);
	// An item of the file may have the name of the macro, and does not have these.
	const ofMacros = new Set(
		file.impls.flatMap(({ ofMacro, members }) => (ofMacro ? members : [])),
	);
	for (const decl of file.decls) {
		const qualified = decl.symbol.qualifiedName;
		if (decl.kind === "namespace") {
			blockAt(decl.modPath).namespaces.push(decl);
			const body = decl.node.childForFieldName("body");
			const words = body && unparsedWords(body, file.source);
			const block = blockAt([...decl.modPath, decl.name]);
			if (words)
				block.unparsed = new Set([...(block.unparsed ?? []), ...words]);
		} else if (qualified === [...decl.modPath, decl.name].join(".")) {
			const { items, macros } = blockAt(decl.modPath);
			(decl.kind === "macro" ? macros : items).push(decl);
		} else if (!ofMacros.has(decl)) {
			const owner = qualified.slice(0, -decl.name.length - 1);
			const key = memberKey(decl.file, decl.modPath, owner);
			const list = members.get(key);
			if (list) list.push(decl);
			else members.set(key, [decl]);
		}
	}
	return blocks;
}

const MODULE: Record<Namespace, boolean> = {
	type: true,
	value: false,
	macro: false,
};
const MACRO: Record<Namespace, boolean> = {
	type: false,
	value: false,
	macro: true,
};

type Position = {
	file: string;
	home: Home; // of the file
	modPath: readonly string[];
	path: readonly string[];
	parent: Module | null;
	conditions: readonly string[]; // besides those of its parent
};

class Builder {
	private readonly blocks = new Map<string, Map<string, Block>>();
	private crates = 0;
	private crate!: CrateContext;
	private ancestors = new Set<string>();
	private instances = new Map<string, number>();

	constructor(readonly graph: ModuleGraph) {}

	addCrate(crate: Crate | null, root: string): CrateContext {
		const file = this.graph.files.get(root)!;
		const conditions = new CrateConditions(crate, `c${this.crates++}`);
		const noStd = file.tree.rootNode.namedChildren
			.filter((child) => child?.type === "inner_attribute_item")
			.flatMap((child) => attributeOf(child!))
			.flatMap((attribute) => attributesIn(textIn(file.source, attribute)))
			.filter(({ name }) => name === "no_std")
			.map(({ when }) => conditions.own(when));
		this.crate = {
			crate,
			conditions,
			root: undefined as unknown as Module,
			macros: new Map(),
			takesMacros: file.uses.some(
				({ node, path: [, name] }) =>
					node.type === "extern_crate_declaration" &&
					!STD_CRATES.has(name) &&
					attributesNamed(node, file.source, "macro_use").length > 0,
			),
			noStd: whether([conditions.hold([])], noStd),
		};
		this.instances = new Map();
		this.ancestors = new Set([root]);
		this.module({
			file: root,
			modPath: [],
			path: [],
			parent: null,
			conditions: this.conditionsOf(file.tree.rootNode, file.source),
			home: homeOfRoot(root),
		});
		return this.crate;
	}

	private conditionsOf(node: Node, source: string): readonly string[] {
		return this.crate.conditions.own(conditionsOf(node, source));
	}

	private module(at: Position): Module {
		const file = this.graph.files.get(at.file)!;
		let blocks = this.blocks.get(at.file);
		if (!blocks) {
			blocks = blocksOf(file, this.graph.members);
			this.blocks.set(at.file, blocks);
		}
		const key = at.modPath.join(".");
		const block = blocks.get(key);
		const conditions = [
			...new Set([...(at.parent?.conditions ?? []), ...at.conditions]),
		];
		const module: Module = {
			id: this.graph.modules.length,
			crate: this.crate,
			file: at.file,
			modPath: at.modPath,
			path: at.path,
			parent: at.parent,
			conditions,
			held: this.crate.conditions.hold(conditions),
			items: new Map(),
			imports: [],
			named: new Map(),
			globs: [],
			unread: block?.unparsed ?? null,
			unseen: Boolean(block?.unparsed),
			generated: null,
			testsOfStd: new Set(),
		};
		this.crate.root ??= module;
		this.graph.modules.push(module);
		const scope = scopeKey(at.file, at.modPath);
		const here = this.graph.byScope.get(scope);
		if (here) here.push(module);
		else this.graph.byScope.set(scope, [module]);

		const add = (name: string, entry: Entry): void =>
			addTo(module.items, name, entry);
		for (const decl of block?.items ?? []) {
			const entry = {
				target: { kind: "decl" as const, decl },
				visibility: decl.visibility,
				conditions: this.conditionsOf(decl.node, file.source),
			};
			add(decl.name, { ...entry, ...namespacesOf(decl) });
			const derived =
				decl.kind === "function" && derivedName(decl.node, file.source);
			if (derived) add(derived, { ...entry, ...MACRO });
		}
		for (const decl of block?.macros ?? []) {
			const target: Target = { kind: "decl", decl };
			addTo(this.crate.macros, decl.name, target);
			// `#[macro_export]` puts a macro at the root of its crate, whatever module it is in.
			if (decl.visibility === "pub")
				addTo(this.crate.root.items, decl.name, {
					target,
					...MACRO,
					visibility: "pub",
					conditions: [
						...this.conditionsOf(decl.node, file.source),
						...this.crate.conditions.own(exportedUnder(decl.node, file.source)),
					],
				});
		}
		for (const use of file.uses) {
			if (use.modPath.join(".") !== key) continue;
			const imp = importOf(use, this.conditionsOf(use.node, file.source));
			module.imports.push(imp);
			if (imp.name) addTo(module.named, imp.name, imp);
			if (use.glob) module.globs.push(imp);
		}
		this.inlineModules(module, at, block?.namespaces ?? [], add);
		for (const mod of file.mods) {
			if (mod.modPath.join(".") === key) this.fileModules(module, at, mod, add);
		}
		return module;
	}

	private inlineModules(
		module: Module,
		at: Position,
		namespaces: Decl[],
		add: (name: string, entry: Entry) => void,
	): void {
		const { source } = this.graph.files.get(at.file)!;
		const byName = new Map<string, Decl[]>();
		for (const decl of namespaces) {
			const list = byName.get(decl.name);
			if (list) list.push(decl);
			else byName.set(decl.name, [decl]);
		}
		// Modules of one name under different `cfg`s are one module here.
		for (const [name, decls] of byName) {
			// Also those of an inner attribute, which stands in the body.
			const conditions = decls.map((d) =>
				this.conditionsOf(d.node.childForFieldName("body") ?? d.node, source),
			);
			const child = this.module({
				file: at.file,
				home: at.home,
				modPath: [...at.modPath, name],
				path: [...at.path, name],
				parent: module,
				conditions: conditions[0].filter((c) =>
					conditions.every((l) => l.includes(c)),
				),
			});
			decls.forEach((decl, i) => {
				add(name, {
					target: { kind: "module", module: child },
					...MODULE,
					visibility: decl.visibility,
					conditions: conditions[i],
				});
			});
		}
	}

	private fileModules(
		module: Module,
		at: Position,
		mod: FileDecls["mods"][number],
		add: (name: string, entry: Entry) => void,
	): void {
		const { source } = this.graph.files.get(at.file)!;
		const conditions = this.conditionsOf(mod.node, source);
		const entry = (target: Target, inner: readonly string[] = []): void =>
			add(mod.name, {
				target,
				...MODULE,
				visibility: readVisibility(mod.node, source).visibility,
				conditions: [...conditions, ...inner],
			});
		// Without a crate the rules for finding the file do not apply.
		if (!this.crate.crate) return entry(UNKNOWN);

		const choices = choicesOf(
			homesAt(at.home, mod.node, source),
			mod.name,
			pathsOf(mod.node, source),
			(file) => this.graph.files.has(file),
		);
		if (!choices) return entry(UNKNOWN);

		const read = (place: Place, under: readonly string[]): boolean => {
			const { file } = place;
			if (!this.graph.files.has(file) || this.ancestors.has(file)) return false;
			this.graph.modEdges.push({ from: at.file, to: file });
			const count = this.instances.get(file) ?? 0;
			if (count >= MAX_MODULES_PER_FILE) {
				this.graph.crowded.add(file);
				return false;
			}
			this.instances.set(file, count + 1);
			this.ancestors.add(file);
			const { tree, source: text } = this.graph.files.get(file)!;
			const inner = [...under, ...this.conditionsOf(tree.rootNode, text)];
			const child = this.module({
				file,
				home: homeOf(place),
				modPath: [],
				path: [...at.path, mod.name],
				parent: module,
				conditions: [...conditions, ...inner],
			});
			this.ancestors.delete(file);
			entry({ kind: "module", module: child }, inner);
			return true;
		};

		for (const { places, when } of choices) {
			const under = this.crate.conditions.own(when);
			if (!places.map((place) => read(place, under)).some(Boolean))
				entry(UNKNOWN, under);
		}
	}
}

export function importOf(use: UseDecl, conditions: readonly string[]): Import {
	const last = use.path.at(-1) ?? "";
	return {
		use,
		name:
			use.glob ||
			use.alias === "_" ||
			(use.alias === null && KEYWORD_SEGMENTS.has(last))
				? null
				: (use.alias ?? last),
		externCrate: use.node.type === "extern_crate_declaration",
		conditions,
		mayBeType: false,
		absent: { type: false, value: false, macro: false },
		type: null,
		value: null,
		macro: null,
	};
}

/** Every module of every crate with its items. The imports are listed, but not resolved. */
export function buildTree(
	crates: Crate[],
	files: ReadonlyMap<string, FileDecls>,
): ModuleGraph {
	const graph: ModuleGraph = {
		files,
		hasUnread: false,
		named: null,
		modules: [],
		byScope: new Map(),
		libraries: new Map(),
		members: new Map(),
		modEdges: [],
		frozen: false,
		lookups: new Map(),
		paths: new Map(),
		blocks: new Map(),
		inherent: null,
		expanding: new Set(),
		traitMembers: null,
		implOwners: null,
		reading: null,
		crowded: new Set(),
	};
	const builder = new Builder(graph);
	for (const crate of crates) {
		if (!files.has(crate.root)) continue;
		const context = builder.addCrate(crate, crate.root);
		if (crate.kind === "lib") graph.libraries.set(crate.root, context);
	}
	const reached = new Set(graph.modules.map((m) => m.file));
	for (const file of files.keys()) {
		if (!reached.has(file)) builder.addCrate(null, file);
	}
	return graph;
}
