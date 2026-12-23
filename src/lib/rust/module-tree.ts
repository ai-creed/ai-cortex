import path from "node:path";
import type { Node, Tree } from "web-tree-sitter";
import type { Crate } from "./cargo.js";
import { conditionsFrom, withFeatures } from "./cfg.js";
import {
	attributedIn,
	attributesOf,
	type Decl,
	type FileDecls,
	parentsOf,
	readVisibility,
	stringValue,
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
import { around, nest, type Nested } from "./nested.js";
import { heldBy, isTooDeep } from "./source.js";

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

function attributeHead(attribute: Node, source: string): string {
	const head = attribute.namedChildren[0];
	return head ? textIn(source, head) : "";
}

/** The name of the derive macro that a function of a proc-macro crate defines. */
function derivedName(node: Node, source: string): string | undefined {
	const attribute = attributesOf(node).find(
		(a) => attributeHead(a, source) === "proc_macro_derive",
	);
	return attribute && wordsIn(textIn(source, attribute))[1];
}

const cfgText = (attributes: readonly Node[], source: string): string[] =>
	attributes.flatMap((attribute) => conditionsFrom(textIn(source, attribute)));

/** The range of a node that has `cfg` attributes, in front of it or at the start of its content. */
interface Gate extends Nested<Gate> {
	conditions: string[];
}

const gates = new WeakMap<Tree, readonly Gate[]>();

function gatesIn(tree: Tree, source: string): readonly Gate[] {
	const known = gates.get(tree);
	if (known) return known;
	const found: Gate[] = [];
	const add = (node: Node, attributes: readonly Node[]): void => {
		const conditions = cfgText(attributes, source);
		const { startIndex: from, endIndex: to } = node;
		if (conditions.length > 0)
			found.push({ from, to, conditions, outer: null });
	};
	// Of two nodes with one range, the one with attributes in front of it is the outer one.
	for (const { node, attributes } of attributedIn(tree).values()) {
		// The attributes of a match arm are inside the arm, in front of its pattern.
		const arm = node.type === "match_pattern" ? node.parent : null;
		add(arm ?? node, attributes);
	}
	for (const node of parentsOf(tree, "inner_attribute_item")) {
		const inner = node.namedChildren.filter(
			(child) => child?.type === "inner_attribute_item",
		);
		add(
			node,
			inner.flatMap((child) => child?.namedChildren[0] ?? []),
		);
	}
	const nested = nest(found);
	gates.set(tree, nested);
	return nested;
}

/** The offset of the function around a node, or one before the file. */
const functionStart = (node: Node): number => {
	let up = node.parent;
	while (up && up.type !== "function_item") up = up.parent;
	return up?.startIndex ?? -1;
};

/** The `cfg` attributes on `node` and on everything around it, up to the function around it when `inFunction`. */
export function conditionsOf(
	node: Node,
	source: string,
	inFunction = false,
): string[] {
	const found: string[] = [];
	const start = inFunction ? functionStart(node) : -1;
	let gate = around(gatesIn(node.tree, source), node.startIndex + 1);
	for (; gate && gate.from > start; gate = gate.outer)
		found.push(...gate.conditions);
	return found;
}

/** The `cfg` attributes on everything around the code at `offset`. */
export function conditionsAt(
	{ tree, source }: FileDecls,
	offset: number,
): string[] {
	const found: string[] = [];
	let gate = around(gatesIn(tree, source), offset + 1);
	for (; gate; gate = gate.outer) found.push(...gate.conditions);
	return found;
}

const wordsIn = (text: string): string[] =>
	lexRust(text)
		.filter(isIdentifier)
		.map((token) => token.text.replace(/^r#/u, ""));

type MacroBody = { words: string[]; texts: string[] };

/** The words of every `macro_rules!` of the repo, by the name of the macro. */
function macroBodies(
	files: ReadonlyMap<string, FileDecls>,
): Map<string, MacroBody> {
	const bodies = new Map<string, MacroBody>();
	for (const file of files.values()) {
		for (const decl of file.decls) {
			if (decl.kind !== "macro") continue;
			const text = textIn(file.source, decl.node);
			const body = bodies.get(decl.name) ?? { words: [], texts: [] };
			body.words.push(...wordsIn(text));
			body.texts.push(text.replace(/^\s*macro_rules\s*!/u, ""));
			bodies.set(decl.name, body);
		}
	}
	return bodies;
}

/**
 * The words from which the items that `container` holds but the index does not list can take their names: those of
 * its item macros and of what they expand to, and those of what does not parse. Null when there are none.
 */
function unlistedNames(
	container: Node,
	source: string,
	bodies: ReadonlyMap<string, MacroBody>,
): Set<string> | null {
	if (container.type === "ERROR")
		return new Set(wordsIn(textIn(source, container)));
	let names: Set<string> | null = null;
	for (const child of container.namedChildren) {
		const item =
			child?.type === "expression_statement" ? child.namedChildren[0] : child;
		if (item?.type === "ERROR") {
			names ??= new Set();
			for (const word of wordsIn(textIn(source, item))) names.add(word);
		} else if (item?.type === "macro_invocation") {
			names ??= new Set();
			const called = item.childForFieldName("macro");
			const given = heldBy(item);
			const queue = given ? wordsIn(textIn(source, given)) : [];
			for (const word of queue) names.add(word);
			if (called) queue.push(...wordsIn(textIn(source, called)).slice(-1));
			const expanded = new Set<string>();
			// The queue grows while it is read.
			for (const word of queue) {
				const body = bodies.get(word)?.words;
				if (!body || expanded.has(word)) continue;
				expanded.add(word);
				for (const inner of body) {
					names.add(inner);
					queue.push(inner);
				}
			}
		}
	}
	return names;
}

// Macros of std that add no import, whatever they are given. `include!` adds what its file holds.
const NO_IMPORT_MACROS = new Set([
	"thread_local",
	"compile_error",
	"assert",
	"assert_eq",
	"assert_ne",
	"debug_assert",
	"debug_assert_eq",
	"debug_assert_ne",
	"concat",
	"stringify",
]);

/** The names of the macros that a text calls; "" for one that a metavariable names. */
const macrosIn = (text: string): string[] =>
	[...text.matchAll(/(\$?)(?:r#)?\b(\w+)\s*!(?!=)/gu)].map(
		([, dollar, name]) => (dollar && name !== "crate" ? "" : name),
	);

/** Whether a macro of the repo, or what it is given, may write a `use` line. */
function writesUse(
	texts: readonly string[],
	bodies: ReadonlyMap<string, MacroBody>,
	seen: Set<string> = new Set(),
): boolean {
	return texts.some(
		(text) =>
			/\buse\b/u.test(text) ||
			macrosIn(text).some((name) => {
				const body = bodies.get(name);
				if (!body) return !NO_IMPORT_MACROS.has(name);
				if (seen.has(name)) return false;
				seen.add(name);
				return writesUse(body.texts, bodies, seen);
			}),
	);
}

/** Whether an item macro or an unparsed region of `container` may add an import. */
function mayImport(
	container: Node,
	source: string,
	bodies: ReadonlyMap<string, MacroBody>,
): boolean {
	if (container.type === "ERROR") return true;
	return container.namedChildren.some((child) => {
		const item =
			child?.type === "expression_statement" ? child.namedChildren[0] : child;
		if (item?.type === "ERROR") return true;
		if (item?.type !== "macro_invocation") return false;
		if (isTooDeep(item)) return true;
		const called = item.childForFieldName("macro");
		const name = called ? wordsIn(textIn(source, called)).at(-1)! : "";
		const given = heldBy(item);
		const texts = given ? [textIn(source, given)] : [];
		const body = bodies.get(name);
		if (!body) return !NO_IMPORT_MACROS.has(name);
		return writesUse([...body.texts, ...texts], bodies, new Set([name]));
	});
}

/** The items of one inline module of a file, the file itself included. */
type Block = {
	items: Decl[];
	macros: Decl[];
	namespaces: Decl[];
	unlisted: Set<string> | null;
	mayImport: boolean;
};

function blocksOf(
	file: FileDecls,
	members: Map<string, Decl[]>,
	bodies: ReadonlyMap<string, MacroBody>,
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
				unlisted: null,
				mayImport: false,
			};
			blocks.set(key, block);
		}
		return block;
	};
	const root = file.tree.rootNode;
	blockAt([]).unlisted = unlistedNames(root, file.source, bodies);
	blockAt([]).mayImport = mayImport(root, file.source, bodies);
	for (const decl of file.decls) {
		const qualified = decl.symbol.qualifiedName;
		if (decl.kind === "namespace") {
			blockAt(decl.modPath).namespaces.push(decl);
			const body = decl.node.childForFieldName("body");
			const names = body && unlistedNames(body, file.source, bodies);
			const block = blockAt([...decl.modPath, decl.name]);
			block.mayImport ||= body !== null && mayImport(body, file.source, bodies);
			if (names) {
				block.unlisted = new Set([...(block.unlisted ?? []), ...names]);
			}
		} else if (qualified === [...decl.modPath, decl.name].join(".")) {
			const { items, macros } = blockAt(decl.modPath);
			(decl.kind === "macro" ? macros : items).push(decl);
		} else {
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
	modPath: readonly string[];
	path: readonly string[];
	parent: Module | null;
	conditions: readonly string[]; // besides those of its parent
	dir: string; // where the files of its `mod` lines are looked up
	relative: string | null; // added to `dir` for a file such as `a.rs`
};

class Builder {
	private readonly blocks = new Map<string, Map<string, Block>>();
	private crate!: CrateContext;
	private ancestors = new Set<string>();
	private instances = new Map<string, number>();
	private bodies: Map<string, MacroBody> | undefined;

	constructor(readonly graph: ModuleGraph) {}

	addCrate(crate: Crate | null, root: string): CrateContext {
		const file = this.graph.files.get(root)!;
		const inner = file.tree.rootNode.namedChildren
			.filter((child) => child?.type === "inner_attribute_item")
			.map((child) => textIn(file.source, child!).replace(/\s/gu, ""));
		this.crate = {
			crate,
			root: undefined as unknown as Module,
			macros: new Map(),
			noStd: inner.includes("#![no_std]")
				? "yes"
				: inner.some((a) => a.includes("no_std"))
					? "maybe"
					: "no",
		};
		this.instances = new Map();
		this.ancestors = new Set([root]);
		this.module({
			file: root,
			modPath: [],
			path: [],
			parent: null,
			conditions: conditionsOf(file.tree.rootNode, file.source),
			dir: dirOf(root),
			relative: null,
		});
		return this.crate;
	}

	private module(at: Position): Module {
		const file = this.graph.files.get(at.file)!;
		let blocks = this.blocks.get(at.file);
		if (!blocks) {
			this.bodies ??= macroBodies(this.graph.files);
			blocks = blocksOf(file, this.graph.members, this.bodies);
			this.blocks.set(at.file, blocks);
		}
		const key = at.modPath.join(".");
		const block = blocks.get(key);
		const module: Module = {
			id: this.graph.modules.length,
			crate: this.crate,
			file: at.file,
			modPath: at.modPath,
			path: at.path,
			parent: at.parent,
			conditions: withFeatures(
				[...(at.parent?.conditions ?? []), ...at.conditions],
				this.crate.crate?.features,
			),
			items: new Map(),
			imports: [],
			named: new Map(),
			globs: [],
			unlisted: block?.unlisted ?? null,
			generated: null,
			mayImport: block?.mayImport ?? false,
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
				conditions: conditionsOf(decl.node, file.source),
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
					conditions: conditionsOf(decl.node, file.source),
				});
		}
		for (const use of file.uses) {
			if (use.modPath.join(".") !== key) continue;
			const imp = importOf(use, conditionsOf(use.node, file.source));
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
				conditionsOf(d.node.childForFieldName("body") ?? d.node, source),
			);
			const attribute = attributesOf(decls[0].node).find(
				(a) => attributeHead(a, source) === "path",
			);
			const value = attribute?.childForFieldName("value");
			const moved = value ? stringValue(textIn(source, value)) : null;
			const child = this.module({
				file: at.file,
				modPath: [...at.modPath, name],
				path: [...at.path, name],
				parent: module,
				conditions: conditions[0].filter((c) =>
					conditions.every((l) => l.includes(c)),
				),
				dir:
					moved === null
						? joinPath(at.dir, at.relative ?? "", name)
						: joinPath(at.dir, moved),
				relative: null,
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
		const conditions = conditionsOf(mod.node, source);
		const entry = (target: Target, inner: readonly string[] = []): void =>
			add(mod.name, {
				target,
				...MODULE,
				visibility: readVisibility(mod.node, source).visibility,
				conditions: [...conditions, ...inner],
			});
		// Without a crate the rules for finding the file do not apply.
		if (!this.crate.crate) return entry(UNKNOWN);

		const moved: string[] = [];
		if (mod.pathAttribute !== null) moved.push(mod.pathAttribute);
		for (const attribute of attributesOf(mod.node)) {
			if (attributeHead(attribute, source) !== "cfg_attr") continue;
			for (const match of textIn(source, attribute).matchAll(
				/\bpath\s*=\s*r?#*"([^"]*)"/gu,
			))
				moved.push(match[1]);
		}
		const found = moved.map((relative) => {
			const file = joinPath(at.dir, relative);
			return { file, dir: dirOf(file), relative: null as string | null };
		});
		if (mod.pathAttribute === null) {
			const base = joinPath(at.dir, at.relative ?? "");
			found.push(
				{
					file: joinPath(base, `${mod.name}.rs`),
					dir: base,
					relative: mod.name,
				},
				{
					file: joinPath(base, mod.name, "mod.rs"),
					dir: joinPath(base, mod.name),
					relative: null,
				},
			);
		}

		let any = false;
		for (const next of found) {
			if (!this.graph.files.has(next.file) || this.ancestors.has(next.file))
				continue;
			this.graph.modEdges.push({ from: at.file, to: next.file });
			const count = this.instances.get(next.file) ?? 0;
			if (count >= MAX_MODULES_PER_FILE) {
				this.graph.crowded.add(next.file);
				continue;
			}
			any = true;
			this.instances.set(next.file, count + 1);
			this.ancestors.add(next.file);
			const { tree, source: text } = this.graph.files.get(next.file)!;
			const inner = conditionsOf(tree.rootNode, text);
			const child = this.module({
				...next,
				modPath: [],
				path: [...at.path, mod.name],
				parent: module,
				conditions: [...conditions, ...inner],
			});
			this.ancestors.delete(next.file);
			entry({ kind: "module", module: child }, inner);
		}
		if (!any) entry(UNKNOWN);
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
