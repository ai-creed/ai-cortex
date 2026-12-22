import path from "node:path";
import type { Node, Tree } from "web-tree-sitter";
import type { ImportEdge, SymbolKind } from "../models.js";
import type { Crate } from "./cargo.js";
import {
	attributesOf,
	type Decl,
	type FileDecls,
	type ImplDecl,
	readVisibility,
	stringValue,
	type UseDecl,
} from "./declarations.js";
import { isIdentifier, lexRust } from "./lexer.js";

export type Resolution =
	| { kind: "decls"; decls: Decl[] } // more than one key = ambiguous
	| { kind: "module"; file: string }
	| { kind: "outside"; path: readonly string[] } // certainly not in the repo; the full path, such as std::fmt::Display
	| { kind: "unknown" };

export type Scope = {
	file: string;
	modPath: readonly string[];
	locals: readonly UseDecl[]; // `use` lines inside the function
};

export type TraitName = { decl: Decl } | { path: readonly string[] }; // a repo trait, or the full path of another one

const NAMESPACES = ["type", "value", "macro"] as const;
type Namespace = (typeof NAMESPACES)[number];

type Target =
	| { kind: "decl"; decl: Decl }
	| { kind: "module"; module: Module }
	| { kind: "outside"; path: readonly string[] }
	| { kind: "unknown" };

type Visibility = Decl["visibility"];

/** An item that a module declares, `mod` included. */
type Entry = {
	target: Target;
	visibility: Visibility;
	conditions: readonly string[];
} & Record<Namespace, boolean>;

type Import = {
	use: UseDecl;
	name: string | null; // what it binds, if anything
	externCrate: boolean;
	conditions: readonly string[];
	// null = not resolved yet, [] = nothing in this namespace
} & Record<Namespace, Target[] | null>;

type Module = {
	id: number;
	crate: CrateContext;
	file: string;
	modPath: readonly string[]; // inline modules within the file
	path: readonly string[]; // from the crate root
	parent: Module | null;
	conditions: ReadonlySet<string>;
	items: Map<string, Entry[]>;
	imports: Import[];
	// null when every name defined here is listed; otherwise the words that an unlisted one may be taken from
	unlisted: ReadonlySet<string> | null;
};

/** One crate, or a file that no crate reaches. */
type CrateContext = {
	crate: Crate | null;
	root: Module;
	macros: Map<string, Target[]>; // every `macro_rules!`, exported or not
	noStd: "no" | "yes" | "maybe";
};

export type ModuleGraph = {
	files: ReadonlyMap<string, FileDecls>;
	modules: Module[];
	byScope: Map<string, Module[]>;
	libraries: Map<string, CrateContext>;
	members: Map<string, Decl[]>;
	modEdges: ImportEdge[];
	frozen: boolean;
	lookups: Map<string, Lookup>;
	inherent: Map<string, Decl[]> | null;
	expanding: Set<Decl>; // the type aliases that a lookup is inside of
	traitMembers: Set<string> | null;
};

/** What else may bring a name, besides what was found. */
type Doubt = {
	unresolved: boolean; // a glob whose source is not known
	hidden: boolean; // the name is there, but private
	macros: Set<string> | null; // item macros that may define it, by the words they were given
	outside: (readonly string[])[]; // globs from outside the repo
};

type Lookup = Doubt & { found: Target[] };

const noDoubt = (): Doubt => ({
	unresolved: false,
	hidden: false,
	macros: null,
	outside: [],
});

function addDoubt(to: Doubt, from: Doubt): void {
	to.unresolved ||= from.unresolved;
	to.hidden ||= from.hidden;
	if (from.macros) to.macros = new Set([...(to.macros ?? []), ...from.macros]);
	to.outside.push(...from.outside);
}

const isOpen = (doubt: Doubt): boolean =>
	doubt.unresolved || doubt.hidden || doubt.macros !== null;

/** An import in effect in a scope that can matter for traits or leads out of the repo. */
type Brought = { conditional: boolean } & (
	| { decl: Decl }
	| { path: readonly string[]; glob: boolean }
	| { unresolved: true }
);

export const PRELUDE_TRAITS: ReadonlyMap<string, string> = new Map(
	[
		"Copy Send Sync Sized Unpin Drop Fn FnMut FnOnce AsyncFn AsyncFnMut AsyncFnOnce Clone PartialEq Eq PartialOrd Ord AsRef AsMut Into From Default Iterator Extend IntoIterator DoubleEndedIterator ExactSizeIterator ToOwned ToString",
		"TryInto TryFrom FromIterator",
		"Future IntoFuture",
	].flatMap((names, group) =>
		names
			.split(" ")
			.map((name) => [name, ["2015", "2021", "2024"][group]] as const),
	),
);

const byModule = (modules: Record<string, string>): [string, string][] =>
	Object.entries(modules).flatMap(([module, names]) =>
		names.split(" ").map((name): [string, string] => [name, module]),
	);

const PRELUDE_TRAIT_MODULES = new Map(
	byModule({
		marker: "Copy Send Sync Sized Unpin",
		ops: "Drop Fn FnMut FnOnce AsyncFn AsyncFnMut AsyncFnOnce",
		clone: "Clone",
		cmp: "PartialEq Eq PartialOrd Ord",
		convert: "AsRef AsMut Into From TryInto TryFrom",
		default: "Default",
		iter: "Iterator Extend IntoIterator DoubleEndedIterator ExactSizeIterator FromIterator",
		borrow: "ToOwned",
		string: "ToString",
		future: "Future IntoFuture",
	}),
);

const PRELUDE: Record<
	"type" | "value",
	ReadonlyMap<string, readonly string[]>
> = {
	type: new Map<string, readonly string[]>([
		["Option", ["std", "option", "Option"]],
		["Result", ["std", "result", "Result"]],
		["Box", ["std", "boxed", "Box"]],
		["String", ["std", "string", "String"]],
		["Vec", ["std", "vec", "Vec"]],
		...[...PRELUDE_TRAIT_MODULES].map(
			([name, module]) => [name, ["std", module, name]] as const,
		),
	]),
	value: new Map<string, readonly string[]>([
		...["drop", "size_of", "size_of_val", "align_of", "align_of_val"].map(
			(name) => [name, ["std", "mem", name]] as const,
		),
		["Some", ["std", "option", "Option", "Some"]],
		["None", ["std", "option", "Option", "None"]],
		["Ok", ["std", "result", "Result", "Ok"]],
		["Err", ["std", "result", "Result", "Err"]],
	]),
};

const PRIMITIVES = new Set(
	"bool char str u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize f16 f32 f64 f128".split(
		" ",
	),
);

const STD_CRATES = new Set(["std", "core", "alloc"]);
// The public modules of std 1.100, at any depth: what a glob from std can bring under the name of a crate.
const STD_MODULES = new Set(
	"aix alloc android any arch arm array ascii assert_matches async_iter atomic autodiff aarch64 backtrace binary_heap borrow boxed bstr btree_map btree_set c_str cell char clone cmp collections convert cygwin darwin default dragonfly emscripten env error espidf f128 f16 f32 f64 fd ffi field fmt fortanix_sgx freebsd from fs fuchsia future gpu haiku hash hash_map hash_set hermit hint horizon hurd i128 i16 i32 i64 i8 illumos intrinsics io ios isize iter l4re linked_list linux macos marker mem motor mpmc mpsc net netbsd nonpoison nto num nuttx offload oneshot openbsd ops option os os_str panic pat path pattern pin pipe poison prelude primitive process ptr random range raw rc redox result riscv32 riscv64 rtems rust_2015 rust_2018 rust_2021 rust_2024 simd slice solaris solid str string sync task thread time u128 u16 u32 u64 u8 uefi unix unsafe_binder unstable usize v1 vec vec_deque view vita vxworks wasi wasip2 wasm32 windows x86 x86_64 xous".split(
		" ",
	),
);
const BUILT_IN_CRATES = new Set([...STD_CRATES, "proc_macro"]);
const KEYWORD_SEGMENTS = new Set(["", "crate", "self", "super", "Self"]);
const UNKNOWN: Target = { kind: "unknown" };
// A file that several `mod` lines name is one module for each; more than this is not real code.
const MAX_MODULES_PER_FILE = 4;
const MAX_ROUNDS = 20;

const scopeKey = (file: string, modPath: readonly string[]): string =>
	`${file}\0${modPath.join(".")}`;

const memberKey = (
	file: string,
	modPath: readonly string[],
	owner: string,
): string => `${scopeKey(file, modPath)}\0${owner}`;

const dirOf = (file: string): string => {
	const dir = path.posix.dirname(file);
	return dir === "." ? "" : dir;
};

const joinPath = (...parts: string[]): string => {
	const joined = path.posix.join(...parts);
	return joined === "." ? "" : joined;
};

const textIn = (source: string, node: Node): string =>
	source.slice(node.startIndex, node.endIndex);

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

// Reading the children of a node once per item in it takes quadratic time in a large file.
const innerConditions = new WeakMap<Tree, Map<number, string[]>>();

function cfgText(attributes: Node[], source: string): string[] {
	return attributes
		.filter((attribute) => attributeHead(attribute, source) === "cfg")
		.map((attribute) => textIn(source, attribute).replace(/\s/gu, ""));
}

function innerConditionsOf(node: Node, source: string): string[] {
	let known = innerConditions.get(node.tree);
	if (!known) {
		known = new Map();
		for (const inner of node.tree.rootNode.descendantsOfType(
			"inner_attribute_item",
		)) {
			const id = inner?.parent?.id;
			const attribute = inner?.namedChildren[0];
			if (id === undefined || !attribute) continue;
			known.set(id, [
				...(known.get(id) ?? []),
				...cfgText([attribute], source),
			]);
		}
		innerConditions.set(node.tree, known);
	}
	return known.get(node.id) ?? [];
}

/** The `cfg` attributes on `node` and on everything around it, up to the function around it when `inFunction`. */
function conditionsOf(
	node: Node,
	source: string,
	inFunction = false,
): string[] {
	const found: string[] = [];
	for (let current: Node | null = node; current; current = current.parent) {
		if (inFunction && current.type === "function_item") break;
		found.push(
			...cfgText(attributesOf(current), source),
			...innerConditionsOf(current, source),
		);
	}
	return found;
}

const wordsIn = (text: string): string[] =>
	lexRust(text)
		.filter(isIdentifier)
		.map((token) => token.text.replace(/^r#/u, ""));

/** The words of every `macro_rules!` of the repo, by the name of the macro. */
function macroBodies(
	files: ReadonlyMap<string, FileDecls>,
): Map<string, string[]> {
	const bodies = new Map<string, string[]>();
	for (const file of files.values()) {
		for (const decl of file.decls) {
			if (decl.kind !== "macro") continue;
			const words = wordsIn(textIn(file.source, decl.node));
			bodies.set(decl.name, [...(bodies.get(decl.name) ?? []), ...words]);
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
	bodies: ReadonlyMap<string, string[]>,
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
			const given = item.namedChildren.find((c) => c?.type === "token_tree");
			const queue = given ? wordsIn(textIn(source, given)) : [];
			for (const word of queue) names.add(word);
			if (called) queue.push(...wordsIn(textIn(source, called)).slice(-1));
			const expanded = new Set<string>();
			// The queue grows while it is read.
			for (const word of queue) {
				const body = bodies.get(word);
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

/** The segments of a type that is a path, with generic arguments dropped. */
function typeSegments(node: Node | null, source: string): string[] | null {
	if (!node) return null;
	switch (node.type) {
		case "generic_type":
		case "generic_type_with_turbofish":
			return typeSegments(node.childForFieldName("type"), source);
		case "type_identifier":
		case "identifier":
		case "primitive_type":
		case "crate":
		case "self":
		case "super":
			return [textIn(source, node).replace(/^r#/u, "")];
		case "scoped_type_identifier":
		case "scoped_identifier": {
			const head = node.childForFieldName("path");
			const name = node.childForFieldName("name");
			const before = head ? typeSegments(head, source) : [""];
			return before && name
				? [...before, textIn(source, name).replace(/^r#/u, "")]
				: null;
		}
		default:
			return null;
	}
}

// --- building ---

/** The items of one inline module of a file, the file itself included. */
type Block = {
	items: Decl[];
	macros: Decl[];
	namespaces: Decl[];
	unlisted: Set<string> | null;
};

function blocksOf(
	file: FileDecls,
	members: Map<string, Decl[]>,
	bodies: ReadonlyMap<string, string[]>,
): Map<string, Block> {
	const blocks = new Map<string, Block>();
	const blockAt = (modPath: readonly string[]): Block => {
		const key = modPath.join(".");
		let block = blocks.get(key);
		if (!block) {
			block = { items: [], macros: [], namespaces: [], unlisted: null };
			blocks.set(key, block);
		}
		return block;
	};
	const root = file.tree.rootNode;
	blockAt([]).unlisted = unlistedNames(root, file.source, bodies);
	for (const decl of file.decls) {
		const qualified = decl.symbol.qualifiedName;
		if (decl.kind === "namespace") {
			blockAt(decl.modPath).namespaces.push(decl);
			const body = decl.node.childForFieldName("body");
			const names = body && unlistedNames(body, file.source, bodies);
			if (names) {
				const block = blockAt([...decl.modPath, decl.name]);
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

function namespacesOf(decl: Decl): Record<Namespace, boolean> {
	const byKind: Partial<Record<SymbolKind, [boolean, boolean]>> = {
		struct: [true, false],
		enum: [true, false],
		interface: [true, false],
		type: [true, false],
		enum_member: [true, true],
		function: [false, true],
		method: [false, true],
		variable: [false, true],
	};
	const [type, value] = byKind[decl.kind] ?? [false, false];
	// A tuple struct and a unit struct are also the value that makes them.
	const constructs =
		decl.node.type === "struct_item" &&
		decl.node.childForFieldName("body")?.type !== "field_declaration_list";
	return { type, value: value || constructs, macro: decl.kind === "macro" };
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

function addTo<T>(map: Map<string, T[]>, name: string, value: T): void {
	const list = map.get(name);
	if (list) list.push(value);
	else map.set(name, [value]);
}

type Position = {
	file: string;
	modPath: readonly string[];
	path: readonly string[];
	parent: Module | null;
	conditions: ReadonlySet<string>;
	dir: string; // where the files of its `mod` lines are looked up
	relative: string | null; // added to `dir` for a file such as `a.rs`
};

class Builder {
	private readonly blocks = new Map<string, Map<string, Block>>();
	private crate!: CrateContext;
	private ancestors = new Set<string>();
	private instances = new Map<string, number>();
	private bodies: Map<string, string[]> | undefined;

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
			conditions: new Set(conditionsOf(file.tree.rootNode, file.source)),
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
			conditions: at.conditions,
			items: new Map(),
			imports: [],
			unlisted: block?.unlisted ?? null,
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
			if (use.modPath.join(".") === key)
				module.imports.push(importOf(use, conditionsOf(use.node, file.source)));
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
			const conditions = decls.map((d) => conditionsOf(d.node, source));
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
				conditions: new Set(
					conditions[0].filter((c) => conditions.every((l) => l.includes(c))),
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
		const entry = (target: Target): void =>
			add(mod.name, {
				target,
				...MODULE,
				visibility: readVisibility(mod.node, source).visibility,
				conditions,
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
			const count = this.instances.get(next.file) ?? 0;
			if (
				!this.graph.files.has(next.file) ||
				this.ancestors.has(next.file) ||
				count >= MAX_MODULES_PER_FILE
			)
				continue;
			any = true;
			this.instances.set(next.file, count + 1);
			this.ancestors.add(next.file);
			const { tree, source: text } = this.graph.files.get(next.file)!;
			const child = this.module({
				...next,
				modPath: [],
				path: [...at.path, mod.name],
				parent: module,
				conditions: new Set([
					...module.conditions,
					...conditions,
					...conditionsOf(tree.rootNode, text),
				]),
			});
			this.ancestors.delete(next.file);
			this.graph.modEdges.push({ from: at.file, to: next.file });
			entry({ kind: "module", module: child });
		}
		if (!any) entry(UNKNOWN);
	}
}

function importOf(use: UseDecl, conditions: readonly string[]): Import {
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
		type: null,
		value: null,
		macro: null,
	};
}

export function buildModules(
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
		inherent: null,
		expanding: new Set(),
		traitMembers: null,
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
	resolveImports(graph);
	graph.frozen = true;
	return graph;
}

const signature = (targets: Target[] | null): string =>
	(targets ?? [])
		.map((t) =>
			t.kind === "decl"
				? `d${t.decl.file}:${t.decl.node.startIndex}`
				: t.kind === "module"
					? `m${t.module.id}`
					: t.kind === "outside"
						? `o${t.path.join("::")}`
						: "u",
		)
		.join(",") + (targets ? "" : "?");

/** Resolves an import again, and gives the namespaces in which that changed what it brings. */
function settle(
	imp: Import,
	resolve: (ns: Namespace) => Target[],
): Namespace[] {
	return NAMESPACES.filter((ns) => {
		const before = signature(imp[ns]);
		imp[ns] = imp.use.glob && ns !== "type" ? [] : resolve(ns);
		return before !== signature(imp[ns]);
	});
}

/** Imports depend on each other in any order and in cycles, so they are resolved again until nothing changes. */
function resolveImports(graph: ModuleGraph): void {
	let unsettled: [Import, Namespace[]][] = [];
	for (let round = 0; round < MAX_ROUNDS; round++) {
		unsettled = [];
		for (const module of graph.modules) {
			for (const imp of module.imports) {
				const changed = settle(imp, (ns) => resolveUse(graph, module, imp, ns));
				if (changed.length > 0) unsettled.push([imp, changed]);
			}
		}
		if (unsettled.length === 0) return;
	}
	// A name can be settled as a type while its value goes on changing.
	for (const [imp, changing] of unsettled)
		for (const ns of changing) imp[ns] = [UNKNOWN];
}

/** An outside path that is certainly a type or a module: a crate, or a module at the root of a std crate. */
const isOutsideModule = (path: readonly string[]): boolean =>
	path.length === 1 ||
	(path.length === 2 && STD_CRATES.has(path[0]) && STD_MODULES.has(path[1]));

/**
 * Whether an import brings what an outside crate calls by its own name, such as `anyhow::anyhow`. rustc accepts
 * `use anyhow::{anyhow, Context}` either way: a module or a type would hide the crate from `Context`, a macro or a
 * function does not. Crates give their name to a macro or a function, so the crate stays visible. Both readings leave
 * the repo, so this never makes a link.
 */
function hasNameOfItsCrate(
	graph: ModuleGraph,
	module: Module,
	{ name }: Import,
	target: Target,
): boolean {
	if (
		name === null ||
		target.kind !== "outside" ||
		target.path.at(-1) !== name ||
		isOutsideModule(target.path)
	)
		return false;
	const crate = crateNamed(graph, module.crate, name);
	if (crate && crate.kind !== "outside") return false;
	return target.path[0] === (crate?.path[0] ?? name);
}

/** What an import brings into a namespace in which its path means `targets`. */
function broughtBy(
	graph: ModuleGraph,
	module: Module,
	imp: Import,
	ns: Namespace,
	targets: Target[],
): Target[] {
	if (targets.every((t) => t.kind === "unknown")) return [];
	return ns === "type"
		? targets.filter((t) => !hasNameOfItsCrate(graph, module, imp, t))
		: targets;
}

function resolveUse(
	graph: ModuleGraph,
	module: Module,
	imp: Import,
	ns: Namespace,
): Target[] {
	const { path: segments } = imp.use;
	if (imp.externCrate && segments[0] === "") {
		const found = crateNamed(graph, module.crate, segments[1]);
		return [
			found ??
				(module.crate.crate
					? { kind: "outside", path: [segments[1]] }
					: UNKNOWN),
		];
	}
	const targets = resolveSegments(
		graph,
		useBase(module, segments),
		[],
		segments,
		ns,
		imp,
		true,
	);
	return broughtBy(graph, module, imp, ns, targets);
}

// --- lookup ---

const isConditional = (conditions: readonly string[], scope: Module): boolean =>
	conditions.some((c) => !scope.conditions.has(c));

/** The module path that a visibility limits an item of `owner` to. */
function restriction(
	owner: Module,
	visibility: readonly string[],
): readonly string[] {
	const [first, ...rest] = visibility;
	if (first === "crate") return rest;
	if (first === "self") return [...owner.path, ...rest];
	if (first !== "super") return visibility;
	let supers = 1;
	while (visibility[supers] === "super") supers++;
	return [
		...owner.path.slice(0, Math.max(0, owner.path.length - supers)),
		...visibility.slice(supers),
	];
}

function visible(
	viewer: Module,
	visibility: Visibility,
	owner: Module,
): boolean {
	if (visibility === "pub") return true;
	return (
		viewer.crate === owner.crate &&
		restriction(owner, visibility).every((name, i) => viewer.path[i] === name)
	);
}

/** The members of a trait or the variants of an enum. */
function membersOf(graph: ModuleGraph, owner: Decl, name: string): Decl[] {
	const key = memberKey(owner.file, owner.modPath, owner.symbol.qualifiedName);
	return (graph.members.get(key) ?? []).filter((d) => d.name === name);
}

/** An enum's members also hold its associated items, which a `use` cannot name. */
const variantsOf = (graph: ModuleGraph, owner: Decl, name: string): Target[] =>
	membersOf(graph, owner, name)
		.filter((decl) => decl.kind === "enum_member")
		.map((decl) => ({ kind: "decl", decl }));

/** Whether nothing that an import names was found, in any namespace. */
const isUnresolved = (imp: Import): boolean =>
	!imp.type?.length && !imp.value?.length && !imp.macro?.length;

/** What `name` means in `module`, seen from `viewer`: its items and imports, then what its globs bring. */
function lookup(
	graph: ModuleGraph,
	module: Module,
	name: string,
	ns: Namespace,
	viewer: Module,
	exclude?: Import,
): Lookup {
	// What `exclude` may not see, every other question may.
	const cacheKey =
		graph.frozen && !exclude && `${module.id}\0${name}\0${ns}\0${viewer.id}`;
	const cached = cacheKey ? graph.lookups.get(cacheKey) : undefined;
	if (cached) return cached;

	const result: Lookup = { found: [], ...noDoubt() };
	let generated = false;
	const queue: [Module, Module][] = [[module, viewer]];
	const seen = new Set([`${module.id}:${viewer.id}`]);
	// The queue grows while it is read.
	for (const [at, from] of queue) {
		let taken = false;
		const take = (
			targets: Target[],
			visibility: Visibility,
			conditions: readonly string[],
		): void => {
			if (visible(from, visibility, at)) result.found.push(...targets);
			else result.hidden = true;
			// An outside import may bring no name of this namespace, so the globs still count.
			if (
				!isConditional(conditions, at) &&
				!targets.every((t) => t.kind === "outside")
			)
				taken = true;
		};
		for (const entry of at.items.get(name) ?? []) {
			if (entry[ns]) take([entry.target], entry.visibility, entry.conditions);
		}
		for (const imp of at.imports) {
			if (imp === exclude || imp.name !== name) continue;
			const targets = imp[ns];
			if (targets === null) taken = true;
			else if (isUnresolved(imp))
				take([UNKNOWN], imp.use.visibility, imp.conditions);
			else if (targets.length > 0)
				take(targets, imp.use.visibility, imp.conditions);
		}
		if (taken) continue;
		if (at.unlisted) {
			result.macros = new Set([...(result.macros ?? []), ...at.unlisted]);
			generated = true;
		}
		for (const imp of at.imports) {
			if (
				!imp.use.glob ||
				imp === exclude ||
				!visible(from, imp.use.visibility, at)
			)
				continue;
			if (imp.type?.length === 0) result.unresolved = true;
			for (const source of imp.type ?? []) {
				if (source.kind === "module") {
					const key = `${source.module.id}:${at.id}`;
					if (seen.has(key)) continue;
					seen.add(key);
					queue.push([source.module, at]);
				} else if (source.kind === "outside") {
					result.outside.push([...source.path, name]);
				} else if (source.kind === "decl" && source.decl.kind === "enum") {
					result.found.push(...variantsOf(graph, source.decl, name));
				} else {
					result.unresolved = true;
				}
			}
		}
	}
	// A macro may define the name, and then it would win over what a glob brings.
	if (generated && result.found.length > 0) result.found.push(UNKNOWN);
	result.hidden &&= result.found.length === 0;
	if (cacheKey) graph.lookups.set(cacheKey, result);
	return result;
}

/** What `name` means as the name of a crate; null when no manifest declares it. */
function crateNamed(
	graph: ModuleGraph,
	context: CrateContext,
	name: string,
): Target | null {
	const root = context.crate?.names.get(name);
	if (root !== undefined) {
		const library = graph.libraries.get(root);
		return library ? { kind: "module", module: library.root } : UNKNOWN;
	}
	const external = context.crate?.outside.get(name);
	if (external)
		return { kind: "outside", path: [external.package.replaceAll("-", "_")] };
	if (context.crate?.unclear.has(name)) return UNKNOWN;
	return BUILT_IN_CRATES.has(name) ? { kind: "outside", path: [name] } : null;
}

/**
 * Whether what is not known can hide the crate that a path in an expression or a type names. rustc rejects a `use`
 * line that such a thing would make ambiguous, but not every other path.
 */
function mayHide(name: string, crate: Target, doubt: Doubt): boolean {
	if (doubt.unresolved) return true;
	// A repo crate would become a link, so any item macro or dependency glob is enough.
	if (crate.kind === "module")
		return (
			doubt.macros !== null ||
			doubt.outside.some(
				([from]) => !STD_CRATES.has(from) || STD_MODULES.has(name),
			)
		);
	// Another crate leaves the repo whether or not a glob from outside brings the name. Limit: a dependency prelude
	// that exports a module named `std`, `core` or `alloc` is taken not to exist.
	return doubt.macros?.has(name) ?? false;
}

/** The first segment of a path: names in scope, then crate names, then the prelude. `block`: the body's `use` lines. */
function resolveFirst(
	graph: ModuleGraph,
	module: Module,
	block: readonly Import[],
	name: string,
	ns: Namespace,
	length: number,
	exclude: Import | undefined,
	inUse: boolean,
): Target[] {
	const declared = crateNamed(graph, module.crate, name);
	// What comes from outside may be a macro or a function only, and then a path starts at the crate of the repo. An
	// import of the bare name is in doubt as a whole, or its other half would hide that.
	const mayMeanCrate = (targets: Target[]): boolean =>
		(ns === "type" || inUse) &&
		declared?.kind === "module" &&
		targets.every((t) => t.kind === "outside" && !isOutsideModule(t.path));

	const settled = block.filter((imp) => imp.type !== null);
	const named = settled.filter((imp) => imp.name === name);
	if (named.length > 0) {
		if (named.every(isUnresolved)) return [UNKNOWN];
		const targets = named.flatMap((imp) => imp[ns]!);
		if (targets.length > 0) {
			// An outside item may have no value of this name, and then the one of the module is meant.
			const shared =
				ns === "value" &&
				targets.every((t) => t.kind === "outside") &&
				lookup(graph, module, name, ns, module, exclude).found.some(
					(t) => t.kind !== "outside",
				);
			return shared || mayMeanCrate(targets) ? [UNKNOWN] : targets;
		}
	}
	const body = noDoubt();
	const globbed: Target[] = [];
	for (const imp of settled) {
		if (!imp.use.glob || imp === exclude) continue;
		if (imp.type!.length === 0) body.unresolved = true;
		for (const source of imp.type!) {
			if (source.kind === "module") {
				const found = lookup(graph, source.module, name, ns, module);
				globbed.push(...found.found);
				addDoubt(body, found);
			} else if (source.kind === "outside") {
				body.outside.push([...source.path, name]);
			} else if (source.kind === "decl" && source.decl.kind === "enum") {
				globbed.push(...variantsOf(graph, source.decl, name));
			} else {
				body.unresolved = true;
			}
		}
	}
	if (globbed.length > 0) return globbed;

	const inModule = lookup(graph, module, name, ns, module, exclude);
	if (inModule.found.length > 0) {
		// A glob of the body ranks above the items of the module.
		const outranked =
			!inUse &&
			(body.unresolved || body.macros !== null || body.outside.length > 0);
		return outranked || mayMeanCrate(inModule.found)
			? [UNKNOWN]
			: inModule.found;
	}
	// The bare name of a `macro_rules!` counts from its line on, in the modules below too and through `#[macro_use]`.
	// rustc rejects a `use` of it from anywhere else, so its name in the crate is enough.
	if (ns === "macro") return module.crate.macros.get(name) ?? [UNKNOWN];
	const doubt = noDoubt();
	addDoubt(doubt, body);
	addDoubt(doubt, inModule);

	if (ns === "type") {
		// `extern crate` at the root of a crate names it for all of its modules.
		const renamed = module.crate.root.imports
			.filter((imp) => imp !== exclude && imp.externCrate && imp.name === name)
			.flatMap((imp) => imp.type ?? []);
		const crates = renamed.length > 0 ? renamed : declared ? [declared] : [];
		if (crates.length > 0)
			return !inUse && crates.some((c) => mayHide(name, c, doubt))
				? [UNKNOWN]
				: crates;
	}
	const prelude = PRELUDE[ns].get(name);
	// Many modules have an item macro, and hardly any defines `Vec`, so here it must hold the name to count.
	if (prelude && !doubt.macros?.has(name)) doubt.macros = null;
	if (isOpen(doubt)) return [UNKNOWN];

	const { outside } = doubt;
	// Any other crate name is external.
	const crateLike =
		length > 1 && /^[a-z_]/u.test(name) && !PRIMITIVES.has(name);
	if (crateLike && module.crate.crate)
		return [{ kind: "outside", path: [name] }];
	if (outside.length > 0) {
		const [glob] = outside;
		// The globs of std shadow almost nothing of the prelude.
		const shadows =
			!STD_CRATES.has(glob[0]) ||
			(name === "Result" && ["fmt", "io", "thread"].includes(glob[1]));
		if (prelude && !shadows) return [{ kind: "outside", path: prelude }];
		if (outside.every((p) => p.join() === glob.join()))
			return [{ kind: "outside", path: glob }];
		return [UNKNOWN];
	}
	if (prelude) return [{ kind: "outside", path: prelude }];
	if (PRIMITIVES.has(name))
		return length === 1 && ns === "type"
			? [{ kind: "outside", path: [name] }]
			: [UNKNOWN];
	// A capital letter is a type or a parameter that is not listed here.
	return [UNKNOWN];
}

/** The `use` lines of a function body, resolved in the module around it. */
function localImports(
	graph: ModuleGraph,
	module: Module,
	locals: readonly UseDecl[],
): Import[] {
	if (locals.length === 0) return [];
	const { source } = graph.files.get(module.file)!;
	const block = locals.map((use) =>
		importOf(use, conditionsOf(use.node, source, true)),
	);
	const resolve = (imp: Import, ns: Namespace): Target[] => {
		const targets = resolveSegments(
			graph,
			useBase(module, imp.use.path),
			block.filter((other) => other !== imp),
			imp.use.path,
			ns,
			undefined,
			true,
		);
		return broughtBy(graph, module, imp, ns, targets);
	};
	// They may name each other in any order, so each round sees what the one before found.
	for (let round = 0; round <= block.length; round++) {
		let changed = false;
		for (const imp of block)
			if (settle(imp, (ns) => resolve(imp, ns)).length > 0) changed = true;
		if (!changed) break;
	}
	return block;
}

/** In edition 2015 a `use` path starts at the crate root. */
const useBase = (module: Module, segments: readonly string[]): Module =>
	module.crate.crate?.edition === "2015" &&
	!KEYWORD_SEGMENTS.has(segments[0] ?? "")
		? module.crate.root
		: module;

/**
 * What the start of a path means when it is `::`, `crate`, `self` or `super`, and the index of the segment after it;
 * null when the path starts with a name.
 */
function anchor(
	graph: ModuleGraph,
	module: Module,
	segments: readonly string[],
	ns: Namespace,
	exclude: Import | undefined,
): { targets: Target[]; next: number } | null {
	const [head] = segments;
	if (head === undefined || head === "Self")
		return { targets: [UNKNOWN], next: segments.length };
	if (head === "") {
		const name = segments[1];
		if (name === undefined) return { targets: [UNKNOWN], next: 1 };
		const inRoot =
			module.crate.crate?.edition === "2015"
				? lookup(
						graph,
						module.crate.root,
						name,
						segments.length === 2 ? ns : "type",
						module,
						exclude,
					).found
				: [];
		const found =
			crateNamed(graph, module.crate, name) ??
			(module.crate.crate
				? { kind: "outside" as const, path: [name] }
				: UNKNOWN);
		return { targets: inRoot.length ? inRoot : [found], next: 2 };
	}
	if (head === "crate") {
		return {
			targets: module.crate.crate
				? [{ kind: "module", module: module.crate.root }]
				: [UNKNOWN],
			next: 1,
		};
	}
	if (head !== "self" && head !== "super") return null;
	let at: Module | null = module;
	let next = head === "self" ? 1 : 0;
	while (at && segments[next] === "super") {
		at = at.parent;
		next++;
	}
	return { targets: at ? [{ kind: "module", module: at }] : [UNKNOWN], next };
}

/** The names that a repo trait, or a repo `impl` of any trait, gives to a type. */
function traitMembers(graph: ModuleGraph): Set<string> {
	if (graph.traitMembers) return graph.traitMembers;
	const names = new Set<string>();
	for (const file of graph.files.values()) {
		for (const impl of file.impls) {
			if (impl.trait) for (const member of impl.members) names.add(member.name);
		}
		for (const decl of file.decls) {
			if (decl.kind !== "interface") continue;
			const key = memberKey(decl.file, decl.modPath, decl.symbol.qualifiedName);
			for (const member of graph.members.get(key) ?? []) names.add(member.name);
		}
	}
	graph.traitMembers = names;
	return names;
}

/** Whether a path that leads out of the repo may still end in repo code: a repo trait on an outside type. */
function mayBeRepoMember(graph: ModuleGraph, path: readonly string[]): boolean {
	const owner = path.at(-2);
	return (
		owner !== undefined &&
		// By convention a module is lower case and a type is not.
		(/^[A-Z]/u.test(owner) || PRIMITIVES.has(owner)) &&
		traitMembers(graph).has(path.at(-1)!)
	);
}

/**
 * `exclude` is the import being resolved, which must not answer for itself. `inUse`: the path is that of a `use`
 * line.
 */
function resolveSegments(
	graph: ModuleGraph,
	module: Module,
	block: readonly Import[],
	segments: readonly string[],
	ns: Namespace,
	exclude: Import | undefined,
	inUse: boolean,
): Target[] {
	const nsAt = (i: number): Namespace =>
		i === segments.length - 1 ? ns : "type";
	const start = anchor(graph, module, segments, ns, exclude);
	let targets =
		start?.targets ??
		resolveFirst(
			graph,
			module,
			block,
			segments[0],
			nsAt(0),
			segments.length,
			exclude,
			inUse,
		);
	for (let i = start?.next ?? 1; i < segments.length; i++) {
		const steps = targets.map((target) =>
			step(
				graph,
				target,
				segments[i],
				nsAt(i),
				module,
				i === segments.length - 1,
			),
		);
		// Like crates, the `cfg` branches where the path fails are ignored.
		const found = steps.filter(
			(list) => !list.every((t) => t.kind === "unknown"),
		);
		targets = found.length > 0 ? unique(found.flat()) : [UNKNOWN];
	}
	if (inUse) return targets;
	return targets.map((t) =>
		t.kind === "outside" && mayBeRepoMember(graph, t.path) ? UNKNOWN : t,
	);
}

function unique(targets: Target[]): Target[] {
	const found = new Map<unknown, Target>();
	for (const target of targets) {
		const key =
			target.kind === "decl"
				? target.decl
				: target.kind === "module"
					? target.module
					: target.kind === "outside"
						? target.path.join("::")
						: target.kind;
		found.set(key, target);
	}
	return [...found.values()];
}

/** `target::name` */
function step(
	graph: ModuleGraph,
	target: Target,
	name: string,
	ns: Namespace,
	viewer: Module,
	last: boolean,
): Target[] {
	if (target.kind === "outside")
		return [{ kind: "outside", path: [...target.path, name] }];
	if (target.kind === "unknown") return [UNKNOWN];
	if (target.kind === "module") {
		const member = lookup(graph, target.module, name, ns, viewer);
		if (member.found.length > 0) return member.found;
		// A glob from outside may bring the last name of a path, but not a module on the way to it.
		return last && !isOpen(member) && member.outside.length === 1
			? [{ kind: "outside", path: member.outside[0] }]
			: [UNKNOWN];
	}
	const { decl } = target;
	const asDecls = (decls: Decl[]): Target[] =>
		decls.length > 0
			? decls.map((d) => ({ kind: "decl", decl: d }))
			: [UNKNOWN];
	if (decl.kind === "type") {
		if (graph.expanding.has(decl)) return [UNKNOWN];
		graph.expanding.add(decl);
		const found = aliased(graph, decl).flatMap((t) =>
			t.kind === "module" ? [UNKNOWN] : step(graph, t, name, ns, viewer, last),
		);
		graph.expanding.delete(decl);
		return found;
	}
	if (decl.kind === "interface")
		return asDecls(
			membersOf(graph, decl, name).filter((d) => namespacesOf(d)[ns]),
		);
	if (decl.kind !== "struct" && decl.kind !== "enum") return [UNKNOWN];
	if (decl.kind === "enum") {
		const variants = variantsOf(graph, decl, name);
		if (variants.length > 0) return variants;
	}
	// Imports cannot name what an `impl` holds, and the impls are read through the imports.
	if (!graph.frozen) return [UNKNOWN];
	return asDecls(
		(inherentMembers(graph).get(decl.key) ?? []).filter(
			(d) =>
				d.name === name &&
				namespacesOf(d)[ns] &&
				modulesAt(graph, d.file, d.modPath).some((owner) =>
					visible(viewer, d.visibility, owner),
				),
		),
	);
}

/** What a type alias stands for. The caller guards against aliases that name each other. */
function aliased(graph: ModuleGraph, decl: Decl): Target[] {
	const { source } = graph.files.get(decl.file)!;
	const segments = typeSegments(decl.node.childForFieldName("type"), source);
	if (!segments) return [UNKNOWN];
	return modulesAt(graph, decl.file, decl.modPath).flatMap((module) =>
		resolveSegments(graph, module, [], segments, "type", undefined, false),
	);
}

const modulesAt = (
	graph: ModuleGraph,
	file: string,
	modPath: readonly string[],
): Module[] => graph.byScope.get(scopeKey(file, modPath)) ?? [];

// --- impls ---

const TYPE_KINDS = new Set<SymbolKind>(["struct", "enum", "interface", "type"]);

/** The repo types that the type of an `impl` names; aliases are followed. */
function implTypes(
	graph: ModuleGraph,
	file: FileDecls,
	impl: ImplDecl,
): Decl[] {
	const segments = typeSegments(impl.type, file.source);
	if (!segments) return [];
	const isParameter =
		segments.length === 1 &&
		(impl.generics?.namedChildren ?? []).some((parameter) => {
			const name = parameter?.childForFieldName("name");
			return name && textIn(file.source, name) === segments[0];
		});
	if (isParameter) return [];
	let targets = modulesAt(graph, file.file, impl.modPath).flatMap((module) =>
		resolveSegments(graph, module, [], segments, "type", undefined, false),
	);
	const found = new Map<string, Decl>();
	const followed = new Set<Decl>();
	while (targets.length > 0) {
		const later: Target[] = [];
		for (const target of targets) {
			if (target.kind !== "decl" || !TYPE_KINDS.has(target.decl.kind)) continue;
			if (target.decl.kind !== "type") found.set(target.decl.key, target.decl);
			else if (!followed.has(target.decl)) {
				followed.add(target.decl);
				later.push(...aliased(graph, target.decl));
			}
		}
		targets = later;
	}
	return [...found.values()];
}

/** Members of the inherent impls, by the key of their type. */
function inherentMembers(graph: ModuleGraph): Map<string, Decl[]> {
	if (graph.inherent) return graph.inherent;
	const inherent = new Map<string, Decl[]>();
	// Set first: resolving the type of an `impl` can ask for a member of another one.
	graph.inherent = inherent;
	for (const file of graph.files.values()) {
		for (const impl of file.impls) {
			if (impl.trait) continue;
			for (const type of implTypes(graph, file, impl)) {
				const list = inherent.get(type.key);
				if (list) list.push(...impl.members);
				else inherent.set(type.key, [...impl.members]);
			}
		}
	}
	return inherent;
}

/** Names the container of the members whose `impl` writes its type in a way that the file alone does not show. */
export function setContainers(graph: ModuleGraph): void {
	for (const file of graph.files.values()) {
		for (const impl of file.impls) {
			const [type, ...others] = implTypes(graph, file, impl);
			if (!type || others.length > 0 || type.file !== file.file) continue;
			for (const member of impl.members) {
				member.symbol.containerQualifiedName ??= type.symbol.qualifiedName;
			}
		}
	}
}

// --- queries ---

function resolutionOf(targets: Target[]): Resolution {
	const list = unique(targets);
	const [first] = list;
	if (first?.kind === "decl" && list.every((t) => t.kind === "decl"))
		return { kind: "decls", decls: list.map((t) => t.decl) };
	if (
		first?.kind === "module" &&
		list.every(
			(t) => t.kind === "module" && t.module.file === first.module.file,
		)
	)
		return { kind: "module", file: first.module.file };
	if (first?.kind === "outside" && list.length === 1)
		return { kind: "outside", path: first.path };
	return { kind: "unknown" };
}

export function resolvePath(
	graph: ModuleGraph,
	scope: Scope,
	segments: readonly string[],
	ns: "type" | "value",
): Resolution {
	// A file is one module in each crate that reaches it.
	const perCrate = modulesAt(graph, scope.file, scope.modPath).map((module) =>
		resolveSegments(
			graph,
			module,
			localImports(graph, module, scope.locals),
			segments,
			ns,
			undefined,
			false,
		),
	);
	const resolved = perCrate.filter(
		(targets) => resolutionOf(targets).kind !== "unknown",
	);
	const all = resolved.flat();
	// "Outside" says that no crate has it in the repo, so no crate may be in doubt.
	if (
		resolved.length < perCrate.length &&
		all.every((t) => t.kind === "outside")
	)
		return { kind: "unknown" };
	return resolutionOf(all);
}

/** Whether code in `scope` may name a method or field with this visibility. */
export function canSee(
	graph: ModuleGraph,
	scope: Scope,
	item: {
		file: string;
		modPath: readonly string[];
		visibility: Decl["visibility"];
	},
): boolean {
	if (item.visibility === "pub") return true;
	const owners = modulesAt(graph, item.file, item.modPath);
	return modulesAt(graph, scope.file, scope.modPath).some((viewer) =>
		owners.some((owner) => visible(viewer, item.visibility, owner)),
	);
}

/** The traits and outside paths that the imports of `scope` bring, through repo globs, in source order. */
function broughtInto(
	graph: ModuleGraph,
	scope: Module,
	locals: readonly UseDecl[],
): Brought[] {
	const found: Brought[] = [];
	const seen = new Set<string>();
	const walk = (
		at: Module,
		viewer: Module,
		shadowed: ReadonlySet<string>,
		conditional: boolean,
		imports: Import[],
	): void => {
		const key = `${at.id}:${viewer.id}:${conditional}`;
		if (seen.has(key)) return;
		seen.add(key);
		for (const [name, entries] of at.items) {
			for (const entry of entries) {
				if (
					entry.target.kind === "decl" &&
					entry.target.decl.kind === "interface" &&
					!shadowed.has(name) &&
					visible(viewer, entry.visibility, at)
				)
					found.push({
						decl: entry.target.decl,
						conditional: conditional || isConditional(entry.conditions, at),
					});
			}
		}
		for (const imp of imports) {
			if (at !== scope && !visible(viewer, imp.use.visibility, at)) continue;
			const uncertain = conditional || isConditional(imp.conditions, at);
			const unresolved = (): void => {
				found.push({ unresolved: true, conditional: uncertain });
			};
			if (isUnresolved(imp)) {
				unresolved();
			} else if (!imp.use.glob) {
				for (const target of imp.type ?? []) {
					if (target.kind === "unknown") unresolved();
					else if (target.kind === "outside")
						found.push({
							path: target.path,
							glob: false,
							conditional: uncertain,
						});
					else if (
						target.kind === "decl" &&
						target.decl.kind === "interface" &&
						!(imp.name && shadowed.has(imp.name))
					)
						found.push({ decl: target.decl, conditional: uncertain });
				}
				// An outside import has a value half as well, which names the same thing.
				if (!imp.type?.length)
					for (const target of imp.value ?? []) {
						if (target.kind === "outside")
							found.push({
								path: target.path,
								glob: false,
								conditional: uncertain,
							});
					}
			} else {
				for (const source of imp.type ?? []) {
					if (source.kind === "module") {
						const names = new Set(shadowed);
						for (const [name, entries] of at.items) {
							if (entries.some((e) => e.type)) names.add(name);
						}
						for (const other of at.imports) {
							if (other.name && other.type?.length) names.add(other.name);
						}
						walk(source.module, at, names, uncertain, source.module.imports);
					} else if (source.kind === "outside") {
						found.push({
							path: source.path,
							glob: true,
							conditional: uncertain,
						});
					} else if (source.kind === "unknown") {
						unresolved();
					}
				}
			}
		}
		if (at.unlisted) found.push({ unresolved: true, conditional });
	};
	walk(scope, scope, new Set(), false, [
		...localImports(graph, scope, locals),
		...scope.imports,
	]);
	return found;
}

/** Two std paths name one trait when the last names are equal and so are the modules, `prelude` standing for any. */
function sameTrait(a: readonly string[], b: readonly string[]): boolean {
	if (!STD_CRATES.has(a[0]) || !STD_CRATES.has(b[0]))
		return a.join("::") === b.join("::");
	return (
		a.at(-1) === b.at(-1) &&
		(a[1] === b[1] || a[1] === "prelude" || b[1] === "prelude")
	);
}

function traitIn(
	graph: ModuleGraph,
	module: Module,
	locals: readonly UseDecl[],
	trait: TraitName,
): "in" | "out" | "unknown" {
	let unsure = false;
	if ("path" in trait && STD_CRATES.has(trait.path[0])) {
		const name = trait.path.at(-1)!;
		const since = PRELUDE_TRAITS.get(name);
		const prelude = since
			? ["std", PRELUDE_TRAIT_MODULES.get(name)!, name]
			: null;
		if (prelude && sameTrait(trait.path, prelude)) {
			const { crate, noStd } = module.crate;
			const inEdition = since === "2015" || (crate && crate.edition >= since!);
			// A `no_std` crate has the prelude of core, without these two.
			const std = name === "ToOwned" || name === "ToString" ? noStd : "no";
			if (inEdition && std === "no") return "in";
			unsure = std === "maybe" || !crate;
		}
	}
	for (const brought of broughtInto(graph, module, locals)) {
		let hit = false;
		if ("unresolved" in brought) {
			unsure = true;
		} else if ("decl" in brought) {
			hit = "decl" in trait && brought.decl === trait.decl;
		} else if ("path" in trait) {
			const std = STD_CRATES.has(brought.path[0]);
			if (brought.glob) {
				// A glob of std brings std only; one of a dependency may re-export anything.
				if (!std || STD_CRATES.has(trait.path[0])) unsure = true;
			} else if (sameTrait(brought.path, trait.path)) {
				hit = true;
			} else if (!std && brought.path.at(-1) === trait.path.at(-1)) {
				unsure = true;
			}
		}
		if (hit && !brought.conditional) return "in";
		if (hit) unsure = true;
	}
	return unsure ? "unknown" : "out";
}

export function traitScope(
	graph: ModuleGraph,
	scope: Scope,
	trait: TraitName,
): "in" | "out" | "unknown" {
	const answers = new Set(
		modulesAt(graph, scope.file, scope.modPath).map((module) =>
			traitIn(graph, module, scope.locals, trait),
		),
	);
	const [answer] = answers;
	return answers.size === 1 ? answer : "unknown";
}

/** The imports in effect in a scope that lead out of the repo; null for one that does not resolve. */
export function outsideImports(
	graph: ModuleGraph,
	scope: Scope,
): Array<{ path: readonly string[]; glob: boolean } | null> {
	const found = new Map<
		string,
		{ path: readonly string[]; glob: boolean } | null
	>();
	for (const module of modulesAt(graph, scope.file, scope.modPath)) {
		for (const brought of broughtInto(graph, module, scope.locals)) {
			if ("decl" in brought) continue;
			const entry =
				"path" in brought ? { path: brought.path, glob: brought.glob } : null;
			found.set(JSON.stringify(entry), entry);
		}
	}
	return [...found.values()];
}

// --- import edges ---

const childModules = (module: Module, name: string): Module[] =>
	(module.items.get(name) ?? []).flatMap((entry) =>
		entry.target.kind === "module" ? [entry.target.module] : [],
	);

/**
 * The deepest module that the path of a `use` names. The first name is looked up as in any path; after it only the
 * modules declared in one another are followed, so that the edge does not go behind a re-export.
 */
function namedModules(
	graph: ModuleGraph,
	module: Module,
	use: UseDecl,
	block: readonly Import[],
	exclude: Import | undefined,
): Module[] {
	const segments = use.path;
	const from = useBase(module, segments);
	// `extern crate` names a crate, and would find itself in the root of an edition 2015 crate.
	const external = exclude?.externCrate && segments[0] === "";
	const start = external
		? { targets: [], next: 2 }
		: anchor(graph, from, segments, "type", exclude);
	const crate = external ? crateNamed(graph, module.crate, segments[1]) : null;
	const targets = crate
		? [crate]
		: (start?.targets ??
			resolveFirst(
				graph,
				from,
				block,
				segments[0],
				"type",
				segments.length,
				exclude,
				true,
			));
	let modules = targets.flatMap((t) => (t.kind === "module" ? [t.module] : []));
	for (let i = start?.next ?? 1; i < segments.length; i++) {
		const deeper = modules.flatMap((m) => childModules(m, segments[i]));
		if (deeper.length === 0) break;
		modules = deeper;
	}
	return modules;
}

/** One edge per file that a file reaches by `use` or `mod`. */
export function importEdges(graph: ModuleGraph): ImportEdge[] {
	const edges = new Map<string, ImportEdge>();
	const add = (from: string, to: string): void => {
		if (from !== to) edges.set(`${from}\0${to}`, { from, to });
	};
	for (const { from, to } of graph.modEdges) add(from, to);
	for (const module of graph.modules) {
		if (!module.crate.crate) continue;
		const key = module.modPath.join(".");
		const reach = (modules: Module[]): void => {
			for (const target of modules) add(module.file, target.file);
		};
		for (const imp of module.imports)
			reach(namedModules(graph, module, imp.use, [], imp));
		const locals = graph.files
			.get(module.file)!
			.localUses.filter((use) => use.modPath.join(".") === key);
		for (const use of locals) {
			// The `use` lines of its own block and of the blocks around it.
			const around = locals.filter((other) => {
				const block = other.node.parent!;
				return (
					other !== use &&
					block.startIndex <= use.node.startIndex &&
					block.endIndex >= use.node.endIndex
				);
			});
			const block = localImports(graph, module, around);
			reach(namedModules(graph, module, use, block, undefined));
		}
	}
	return [...edges.values()];
}
