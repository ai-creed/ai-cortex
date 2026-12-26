import type { Node } from "web-tree-sitter";
import type { ImportEdge, SymbolKind } from "../models.js";
import type { Crate } from "./cargo.js";
import { coversAll, eitherOf, opposite, type Ways } from "./cfg.js";
import type { CrateConditions, Held, Verdict } from "./conditions.js";
import type { Decl, FileDecls, UseDecl } from "./declarations.js";
import type { Entry as ListEntry } from "./lists.js";
import { nameIn } from "./nodes.js";
import { versionFits } from "./std-table.js";

export type Resolution =
	| { kind: "decls"; decls: Decl[] } // more than one key = ambiguous
	| { kind: "module"; file: string }
	| { kind: "outside"; path: readonly string[] } // certainly not in the repo; the full path, such as std::fmt::Display
	| { kind: "body"; items: Node[] } // an item of a function body
	// `absent`: certainly nothing is named so.
	| { kind: "unknown"; mayBeOurs?: true; absent?: true };

export const namesNothing = (found: Resolution): boolean =>
	found.kind === "unknown" && found.absent === true;

/** What a path means. */
export type PathAnswer = {
	always: Resolution;
	// Where that is not certain: what it means in each module that the file is, and the answers by what holds for the code.
	readings: readonly Target[][] | null;
	under: Map<string, Resolution>;
};

/** The declarations of a body that share a name: more than one when `cfg` picks between them. */
export type BodyItem = Record<"type" | "value", ListEntry[]>;

/** What the macros that are statements of a block, or items of a module, may define there. */
export type Generated = {
	names: ReadonlySet<string>;
	alone?: ReadonlySet<string>; // of a block: what a macro of another crate is given alone, for types and modules only
	any: boolean; // any name
	mentioned?: ReadonlySet<string>; // of a block: what macros whose rules are not read are given
	imports: boolean; // through a `use` line, which may bring a trait
};

/** What a block of a function body declares and imports. */
export type BodyBlock = {
	start: number; // where it starts, which tells it from the other blocks of its file
	uses: readonly { use: UseDecl; gated: boolean }[];
	items: ReadonlyMap<string, BodyItem>;
	generated: Generated | null;
};

/**
 * Whether a macro may define `name` in a block. An item that is written there cannot have the name as well, since rustc
 * takes no two of one name. `imports`: those of the block, where they are known.
 */
export const mayGenerate = (
	{
		generated,
		imports = [],
	}: { generated: Generated | null; imports?: readonly Import[] },
	name: string,
	ns: Namespace,
): boolean =>
	generated !== null &&
	(generated.any ||
		generated.names.has(name) ||
		(generated.alone?.has(name) === true &&
			// A struct may be a value too.
			(ns === "type" || /^\p{Lu}/u.test(name)) &&
			!imports.some((imp) => imp.name === name && isTaken(imp, ns))));

/** Whether an import certainly takes its name in a namespace. One that is not known counts as if it did. */
const isTaken = (imp: Import, ns: Namespace): boolean =>
	conditionsIn(imp, ns).length === 0 &&
	(imp[ns]?.length !== 0 || NAMESPACES.every((n) => !imp[n]?.length));

/**
 * The `cfg` conditions under which an import brings `targets`, some of what it does in a namespace. Where its path means
 * something else only, the line compiles without them.
 */
export function conditionsIn(
	imp: Import,
	ns: Namespace,
	targets: readonly Target[] = imp[ns] ?? [],
): readonly string[] {
	const ways: (readonly string[])[] = [];
	// What hides a target may be one of those that are left out.
	const isPart = targets.length < (imp[ns]?.length ?? 0);
	for (const { only, unless } of targets) {
		const hidden = isPart && unless ? [opposite(eitherOf(unless))] : [];
		if (!only && hidden.length === 0) return imp.conditions;
		ways.push(...(only ?? [[]]).map((way) => [...way, ...hidden]));
	}
	const isThere = ({ only = [[]] }: Target): boolean =>
		only.every((way) => coversAll(ways, way));
	return ways.length === 0 ||
		NAMESPACES.every((n) => (imp[n] ?? []).every(isThere))
		? imp.conditions
		: [...imp.conditions, ...eitherOf(ways)];
}

export type Scope = {
	file: string;
	modPath: readonly string[];
	locals: readonly BodyBlock[]; // the blocks around, from the inside out
	at?: number; // an offset in the file under the `cfg` attributes that hold for the code
	under?: readonly string[]; // more of them, for the builds that are looked at
};

/** The scope of what is written in `decl`. */
export const scopeAt = ({ file, modPath, node }: Decl): Scope => ({
	file,
	modPath,
	locals: [],
	at: node.startIndex,
});

export type TraitName = { decl: Decl } | { path: readonly string[] }; // a repo trait, or the full path of another one

export const NAMESPACES = ["type", "value", "macro"] as const;
export type Namespace = (typeof NAMESPACES)[number];

export type Target = (
	| { kind: "decl"; decl: Decl }
	| { kind: "module"; module: Module }
	// `isTrait`: a table of a crate whose source was read says so. `isGuess`: no `Cargo.toml` has the crate, and a glob from
	// another one may bring its name. `cases`: where `cfg` picks between crates, which are alike for a link, all of them,
	// each under its own conditions. Only the first name of their paths counts.
	| {
			kind: "outside";
			path: readonly string[];
			isTrait?: true;
			isGuess?: true;
			cases?: readonly Target[];
	  }
	| { kind: "body"; item: Node } // an item of a function body, or a variant of one
	// `made`: there is a macro that may define the name; "named": what can be read of it does so. `absent`: see `ABSENT`;
	// "likely": a macro would have to define a name of the prelude, and holds no word of it
	| { kind: "unknown"; made?: "any" | "named"; absent?: true | "likely" }
) & {
	only?: Ways; // it is there only where one of these holds
	unless?: Ways; // something of the repo, which has the name where one of these holds, hides it there
};

export type Visibility = Decl["visibility"];

/** An item that a module declares, `mod` included. */
export type Entry = {
	target: Target;
	visibility: Visibility;
	conditions: readonly string[];
} & Record<Namespace, boolean>;

export type Import = {
	use: UseDecl;
	name: string | null; // what it binds, if anything
	externCrate: boolean;
	conditions: readonly string[];
	mayBeType: boolean; // it is taken to bring no type, though it may: then that hides what a glob calls so
	absent: Record<Namespace, boolean | "likely">; // its path names nothing in the namespace, and that is certain or likely
	// null = not resolved yet, [] = nothing in this namespace
} & Record<Namespace, Target[] | null>;

/** A block of a function body with its `use` lines resolved in the module around it. */
export type LocalBlock = Pick<BodyBlock, "items" | "generated"> & {
	imports: readonly Import[];
};

export type Module = {
	id: number;
	crate: CrateContext;
	file: string;
	modPath: readonly string[]; // inline modules within the file
	path: readonly string[]; // from the crate root
	parent: Module | null;
	conditions: readonly string[]; // of all the modules around it too
	held: Held; // what holds for its code then
	items: Map<string, Entry[]>;
	imports: Import[];
	named: Map<string, Import[]>; // the imports by what they bind
	globs: Import[]; // the imports that end in `*`
	// Code here that is not read, such as a macro of another crate, may define any name and import anything: the words
	// that it is given. Null when there is none.
	unread: ReadonlySet<string> | null;
	unseen: boolean; // it, or a macro whose rules are read, may bring what no name shows that it holds, as `include!` does
	generated: Generated | null; // by the macros whose rules are read
	testsOfStd: ReadonlySet<string>; // which of `test` and `bench` are certainly the attributes of std here
};

const locks = new WeakMap<Crate, Map<string, boolean>>();

/** Whether the crate of a module locks the package `name` to versions that the one read stands for. */
export function locksTo(
	{ crate: { crate } }: Module,
	name: string,
	read: string,
): boolean {
	if (!crate) return false;
	let answers = locks.get(crate);
	if (!answers) {
		answers = new Map();
		locks.set(crate, answers);
	}
	const key = `${name} ${read}`;
	let answer = answers.get(key);
	if (answer === undefined) {
		answer = [...crate.outside.values()].some(
			(dep) =>
				dep.package.replaceAll("-", "_") === name &&
				versionFits(read, dep.versions),
		);
		answers.set(key, answer);
	}
	return answer;
}

/** One crate, or a file that no crate reaches. */
export type CrateContext = {
	crate: Crate | null;
	conditions: CrateConditions;
	root: Module;
	macros: Map<string, Target[]>; // every `macro_rules!`, exported or not
	takesMacros: boolean; // `#[macro_use]` brings all those of another crate than std
	noStd: Verdict;
};

/**
 * `by`: the files that each file names, by a `mod` line or an `include!`, also in what macros write. `mayBeOther`: whether
 * one may be named beside those of the repo. `mayBeAny`: whether nothing shows of a name where it leads.
 */
export type FilesNamed = {
	by: ReadonlyMap<string, ReadonlySet<string>>;
	mayBeOther: boolean;
	mayBeAny: boolean;
};

export type ModuleGraph = {
	files: ReadonlyMap<string, FileDecls>;
	hasUnread: boolean; // whether the repo may have code beside `files`
	named: FilesNamed | null; // null until the macros are read for the first time
	modules: Module[];
	byScope: Map<string, Module[]>;
	libraries: Map<string, CrateContext>;
	members: Map<string, Decl[]>;
	modEdges: ImportEdge[];
	frozen: boolean;
	lookups: Map<string, Lookup>;
	paths: Map<string, PathAnswer>; // answers of resolvePath
	blocks: Map<string, LocalBlock[]>; // answers of localBlocks
	inherent: Map<string, Decl[]> | null;
	expanding: Set<Decl>; // the type aliases that a lookup is inside of
	traitMembers: Set<string> | null;
	implOwners: Set<string> | null; // the last names of the types that have an `impl` of a trait
	reading: Set<Import> | null; // gathers the imports that a lookup reads
	crowded: Set<string>; // the files that are more modules of a crate than the tree has
};

/** What else may bring a name, besides what was found. */
export type Doubt = {
	unresolved: boolean; // a glob whose source is not known
	hidden: boolean; // the name is there, but private
	veiled: boolean; // an import may bring it as a type, and then hides it further out
	macros: Set<string> | null; // item macros that may define it, by the words they were given
	unseen: boolean; // a macro may bring it that does not hold it, from a file or through a glob
	outside: (readonly string[])[]; // globs from outside the repo
};

/**
 * `gated`: `cfg` may leave out all that was found. `ways`: under what each part of it is there, if that is certain.
 * `beside`: what the globs of `unresolved` and `outside` may bring, each under the conditions of its glob.
 */
export type Lookup = Doubt & {
	found: Target[];
	gated: boolean;
	ways: Ways;
	beside: Target[];
};

export const KEYWORD_SEGMENTS = new Set(["", "crate", "self", "super", "Self"]);
export const UNKNOWN: Target = { kind: "unknown" };
/**
 * Certainly nothing: rustc would reject the code there, so another reading of it can be the only one. Whatever leaves
 * a doubt is `UNKNOWN`, and that competes with the other readings.
 */
export const ABSENT: Target = { kind: "unknown", absent: true };
/** Unknown because there are too many to list: unlike nothing found, this has to stay with every name that leads here. */
export const TOO_MANY: Target = { kind: "unknown" };
/** Unknown only because no crate reaches the file: nothing in it gives the name. */
export const CRATELESS: Target = { kind: "unknown" };

export const scopeKey = (file: string, modPath: readonly string[]): string =>
	`${file}\0${modPath.join(".")}`;

/** What tells one scope from another. The blocks of a body are all of the same file. */
export const placeOf = ({ file, modPath, locals }: Scope): string =>
	`${scopeKey(file, modPath)}\0${locals.map((block) => block.start)}`;

export const memberKey = (
	file: string,
	modPath: readonly string[],
	owner: string,
): string => `${scopeKey(file, modPath)}\0${owner}`;

export const modulesAt = (
	graph: ModuleGraph,
	file: string,
	modPath: readonly string[],
): Module[] => graph.byScope.get(scopeKey(file, modPath)) ?? [];

export function addTo<K, V>(lists: Map<K, V[]>, key: K, value: V): void {
	const list = lists.get(key);
	if (list) list.push(value);
	else lists.set(key, [value]);
}

export const textIn = (source: string, node: Node): string =>
	source.slice(node.startIndex, node.endIndex);

/** The segments of a written path without generic arguments; null for `<T>::name` and the like. */
export function segmentsIn(node: Node | null, source: string): string[] | null {
	if (!node) return null;
	switch (node.type) {
		case "generic_type":
		case "generic_type_with_turbofish":
		case "generic_function":
			return segmentsIn(
				node.childForFieldName("type") ?? node.childForFieldName("function"),
				source,
			);
		case "identifier":
		case "type_identifier":
		case "primitive_type":
		case "self":
		case "super":
		case "crate":
		case "metavariable":
			return [nameIn(source, node)];
		case "scoped_identifier":
		case "scoped_type_identifier": {
			const head = node.childForFieldName("path");
			const name = node.childForFieldName("name");
			const before = head ? segmentsIn(head, source) : [""];
			return before && name ? [...before, nameIn(source, name)] : null;
		}
		default:
			return null;
	}
}

export function namespacesOf(decl: Decl): Record<Namespace, boolean> {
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
