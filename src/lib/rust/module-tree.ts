import path from "node:path";
import type { Node } from "web-tree-sitter";
import { attributesIn } from "./attributes.js";
import type { Crate } from "./cargo.js";
import { eitherOf, opposite } from "./cfg.js";
import { conditionsOf, CrateConditions, whether } from "./conditions.js";
import {
	attributeOf,
	attributesNamed,
	type Decl,
	type FileDecls,
	readVisibility,
	type UseDecl,
} from "./declarations.js";
import { isIdentifier, lexRust } from "./lexer.js";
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

const dirOf = (file: string): string => {
	const dir = path.posix.dirname(file);
	return dir === "." ? "" : dir;
};

const joinPath = (...parts: string[]): string => {
	const joined = path.posix.join(...parts);
	return joined === "." ? "" : joined;
};

/** The name of the derive macro that a function of a proc-macro crate defines. */
const derivedName = (node: Node, source: string): string | undefined =>
	attributesNamed(node, source, "proc_macro_derive")[0]?.given[0];

/** Under what a macro is exported. An export without `cfg_attr` adds nothing to the conditions of the macro. */
const exportedUnder = (node: Node, source: string): readonly string[] =>
	eitherOf(attributesNamed(node, source, "macro_export").map((a) => a.when));

const wordsIn = (text: string): string[] =>
	lexRust(text)
		.filter(isIdentifier)
		.map((token) => token.text.replace(/^r#/u, ""));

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

/** Where the files of the `mod` lines between two offsets of a file are looked up under `conditions`. */
type Home = {
	from: number;
	to: number;
	dir: string;
	relative: string | null; // added to `dir` for a file such as `a.rs`
	conditions: readonly string[];
};

// Each `cfg_attr` with a `path` doubles the places of all that is in the module.
const MOST_PLACES = 64;

type Position = {
	file: string;
	modPath: readonly string[];
	path: readonly string[];
	parent: Module | null;
	conditions: readonly string[]; // besides those of its parent
	homes: readonly Home[];
};

/** The home of a whole file. */
const homeOf = (dir: string, relative: string | null): Home[] => [
	{ from: 0, to: Infinity, dir, relative, conditions: [] },
];

const homesAt = ({ homes }: Position, { startIndex }: Node): Home[] =>
	homes.filter(({ from, to }) => from <= startIndex && startIndex < to);

/**
 * The `path`s that the attributes of a `mod` may give it, the first that is there counts. The last one is null for the
 * usual place, unless a `path` is always there. Null when they cannot be read.
 */
function pathsOf(
	node: Node,
	source: string,
): { path: string | null; when: readonly string[] }[] | null {
	const written = attributesNamed(node, source, "path");
	if (written.length > MOST_PLACES || written.some((a) => a.value === null))
		return null;
	const found: { path: string | null; when: readonly string[] }[] = [];
	const others: string[] = [];
	for (const { value, when } of written) {
		found.push({ path: value, when: [...others, ...when] });
		if (when.length === 0) return found;
		others.push(opposite(when));
	}
	return [...found, { path: null, when: others }];
}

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
			homes: homeOf(dirOf(root), null),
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
			const homes = decls.flatMap(({ node }) => {
				const { startIndex: from, endIndex: to } = node;
				const paths = pathsOf(node, source) ?? [];
				const around = homesAt(at, node);
				if (around.length * paths.length > MOST_PLACES) return [];
				return around.flatMap(({ dir, relative, conditions }) =>
					paths.map(({ path, when }) => ({
						from,
						to,
						dir: joinPath(dir, path ?? joinPath(relative ?? "", name)),
						relative: null,
						conditions: [...conditions, ...this.crate.conditions.own(when)],
					})),
				);
			});
			const child = this.module({
				file: at.file,
				modPath: [...at.modPath, name],
				path: [...at.path, name],
				parent: module,
				conditions: conditions[0].filter((c) =>
					conditions.every((l) => l.includes(c)),
				),
				homes,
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

		const paths = pathsOf(mod.node, source);
		const homes = homesAt(at, mod.node);
		if (!paths || homes.length === 0) return entry(UNKNOWN);

		type Place = { file: string; dir: string; relative: string | null };
		const read = (
			{ file, dir, relative }: Place,
			under: readonly string[],
		): boolean => {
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
				homes: homeOf(dir, relative),
				modPath: [],
				path: [...at.path, mod.name],
				parent: module,
				conditions: [...conditions, ...inner],
			});
			this.ancestors.delete(file);
			entry({ kind: "module", module: child }, inner);
			return true;
		};

		let isFound = false; // a file that a `path` names
		for (const { dir, relative, conditions: ofHome } of homes) {
			const base = joinPath(dir, relative ?? "");
			const folder = joinPath(base, mod.name);
			for (const { path, when } of paths) {
				const file = path === null ? `${folder}.rs` : joinPath(dir, path);
				// The files that rustc may read.
				const places: Place[] =
					path === null
						? [
								{ file, dir: base, relative: mod.name },
								{ file: `${folder}/mod.rs`, dir: folder, relative: null },
							]
						: [{ file, dir: dirOf(file), relative: null }];
				const under = [...ofHome, ...this.crate.conditions.own(when)];
				if (places.map((place) => read(place, under)).some(Boolean)) {
					isFound ||= path !== null;
					continue;
				}
				// rustc rejects a build without a file, so none is left for the usual places where a `path` names a file.
				const isLeft =
					!isFound ||
					path !== null ||
					places.some((place) => this.graph.files.has(place.file));
				if (isLeft) entry(UNKNOWN, under);
			}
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
	hasUnread: boolean,
): ModuleGraph {
	const graph: ModuleGraph = {
		files,
		hasUnread,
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
