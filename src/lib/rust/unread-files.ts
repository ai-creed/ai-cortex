// Whether the repo has code that is not read: the file of a `mod` line or of an `include!` that is not there as Rust.
import path from "node:path";
import { type Attribute, attributesAt, runsMacro } from "./attributes.js";
import type { Crate } from "./cargo.js";
import type { FileDecls } from "./declarations.js";
import { stringValue } from "./lexer.js";
import { knownAt, type Macros, macrosOf, writtenBy } from "./macro-calls.js";
import { budgetFor } from "./macro-expansion.js";
import {
	type Known,
	mayBeHanded,
	mayInclude,
	meaningsOf,
	modifiersTo,
	namesBehind,
	pathTo,
} from "./macro-statements.js";
import { Tokens } from "./macro-tokens.js";
import {
	choicesOf,
	type Home,
	homeOf,
	homeOfModule,
	homeOfRoot,
	homesAt,
	homesInside,
	type ModulePath,
	pathsFrom,
	pathsOf,
} from "./module-files.js";
import type { ModuleGraph } from "./module-graph.js";
import { nameIn, nodesOf, unparsedIn } from "./nodes.js";

/** A file that is read, and where its modules are looked up. */
type Read = { file: string; home: Home };

/**
 * What a macro is given or writes, an attribute, or a part of a file that did not parse. `isForeign`: it is given to a
 * macro of another crate.
 */
type Text = { tokens: Tokens; homes: readonly Home[]; isForeign?: boolean };

/** The `path`s that the attributes in front of the `mod` at `i` give it; null where they cannot be read. */
function pathsBefore(tokens: Tokens, i: number): ModulePath[] | null {
	const written: Attribute[] = [];
	for (let at = modifiersTo(tokens, i); at < i; at++) {
		const close = tokens.closers.get(at + 1);
		if (tokens.text(at) !== "#" || close === undefined) continue;
		if (tokens.list.slice(at, close).some(({ text }) => text === "$"))
			return null;
		written.push(...attributesAt(tokens, at + 1));
		at = close;
	}
	return pathsFrom(written);
}

const hasPath = (paths: readonly ModulePath[] | null): boolean =>
	!paths || paths.some(({ path }) => path !== null);

/** Reads which files the `mod` lines and the `include!`s of a file name. */
class Reader {
	private readonly all: Macros;
	private readonly words: RegExp; // what a text holds that may name a file
	private found: Read[] = [];

	constructor(private readonly graph: ModuleGraph) {
		this.all = macrosOf(graph);
		const { aliases, bringing } = this.all;
		const names = [...bringing, ...aliases.keys()].filter(
			(name) => /^[\p{L}\p{N}_]+$/u.test(name) && this.brings(name),
		);
		this.words = new RegExp(["\\bmod\\b", "include", ...names].join("|"), "u");
	}

	/** Whether a macro of this name may be `include!`, or one of the repo that writes it or a `mod` line. */
	private brings(name: string): boolean {
		const { aliases, bringing } = this.all;
		return [...namesBehind(aliases, name)].some(
			(behind) => behind === "include" || bringing.has(behind),
		);
	}

	private add(file: string, home: Home): boolean {
		const isRead = this.graph.files.has(file);
		if (isRead) this.found.push({ file, home });
		return isRead;
	}

	/** The files that a file names; null where one of them is not read. */
	filesOf({ file: name, home }: Read): Read[] | null {
		const file = this.graph.files.get(name);
		if (!file) return null;
		this.found = [];
		const { source, tree, hidden } = file;
		for (const mod of nodesOf(tree, "mod_item")) {
			const name = mod.childForFieldName("name");
			if (!name || mod.childForFieldName("body")) continue;
			const homes = homesAt(home, mod, source);
			if (!this.readModule(homes, nameIn(source, name), pathsOf(mod, source)))
				return null;
		}
		if (!this.words.test(source)) return this.found;
		const nodes = [
			...nodesOf(
				tree,
				"macro_invocation",
				"attribute_item",
				"inner_attribute_item",
			),
			...unparsedIn(tree.rootNode),
		];
		const parts = nodes.map((n) => ({ from: n.startIndex, to: n.endIndex }));
		for (const { from, to } of [...parts, ...hidden]) {
			const text = source.slice(from, to);
			if (!this.words.test(text)) continue;
			const around = tree.rootNode.descendantForIndex(from, to);
			const homes = around ? homesAt(home, around, source) : [];
			const known = knownAt(this.all, file, from);
			if (!this.readText(file, known, { tokens: Tokens.of(text), homes }))
				return null;
		}
		return this.found;
	}

	/** Reads a `mod` line. Like the others that read, it tells whether each file is there. */
	private readModule(
		homes: readonly Home[],
		name: string,
		paths: readonly ModulePath[] | null,
	): boolean {
		const isThere = (file: string): boolean => this.graph.files.has(file);
		const choices = choicesOf(homes, name, paths, isThere);
		return (
			choices !== null &&
			choices.every(({ places }) =>
				places
					.map((place) => this.add(place.file, homeOf(place)))
					.some(Boolean),
			)
		);
	}

	/** Reads a text, and what the macros of the repo write that it calls. One of another crate writes what it is given. */
	private readText(file: FileDecls, known: Known, first: Text): boolean {
		const budget = budgetFor(first.tokens.list.length);
		const texts = [first];
		// The list grows while it is read.
		for (const { tokens, homes: outer, isForeign } of texts) {
			const around: { end: number; homes: readonly Home[] }[] = [];
			// The end of what a macro is given whose rules are not read.
			let foreignUntil = isForeign ? tokens.list.length : 0;
			for (let i = 0; i < tokens.list.length; i++) {
				while (around.length > 0 && around.at(-1)!.end <= i) around.pop();
				const homes = around.at(-1)?.homes ?? outer;
				if (tokens.text(i) === "macro_rules" && tokens.text(i + 1) === "!") {
					const open = tokens.isVariable(i + 2) ? i + 4 : i + 3;
					i = tokens.closers.get(open) ?? i;
				}
				const module = tokens.moduleAt(i);
				if (module) {
					const { name = "", open, isFile, mayBeFile } = module;
					const written = pathsBefore(tokens, i);
					const paths = name === "" ? null : written;
					// The macro may write the `;`. Without a `path` the file is one of Rust, or rustc rejects the line.
					const isGiven = i < foreignUntil && mayBeFile && hasPath(written);
					if ((isFile || isGiven) && !this.readModule(homes, name, paths))
						return false;
					const end = tokens.closers.get(open ?? -1);
					if (end !== undefined)
						around.push({ end, homes: homesInside(homes, name, paths) });
				}
				if (tokens.opensAttribute(i))
					for (const attribute of attributesAt(tokens, i))
						if (runsMacro(attribute)) {
							const given = Tokens.of(attribute.list);
							texts.push({ tokens: given, homes, isForeign: true });
						}
				const name = tokens.name(i);
				if (name === undefined) continue;
				const given = tokens.givenBehind(i + 1);
				if (!given) {
					// A macro whose rules are not read may run one that it is given.
					if (i < foreignUntil && mayBeHanded(tokens, i) && this.brings(name))
						return false;
					continue;
				}
				const { path } = pathTo(tokens, i);
				if (mayInclude(known, path)) {
					if (!this.readIncluded(file, tokens, given)) return false;
					i = given.last;
					continue;
				}
				const { own, isUnread } = meaningsOf(known, path);
				const isBringing = own.some((macro) => this.all.bringing.has(macro));
				let isShown = !isUnread;
				if (isBringing || (own.length > 0 && this.mayName(tokens, given))) {
					const written = writtenBy(this.all, own, tokens, given, budget);
					if (!written && isBringing) return false;
					texts.push(...(written ?? []).map((tokens) => ({ tokens, homes })));
					isShown &&= written !== null;
				}
				if (own.length > 0 && isShown) i = given.last;
				else if (!isShown) foreignUntil = Math.max(foreignUntil, given.to);
			}
		}
		return true;
	}

	/** Whether what a macro is given may name a file. */
	private mayName(
		tokens: Tokens,
		given: { from: number; to: number },
	): boolean {
		return tokens.list
			.slice(given.from, given.to)
			.some(({ text }) => text === "mod" || this.brings(text));
	}

	private readIncluded(
		{ file }: FileDecls,
		tokens: Tokens,
		{ from, to }: { from: number; to: number },
	): boolean {
		const isAlone = to - from === 1 || tokens.text(from + 1) === ",";
		const value = isAlone ? stringValue(tokens.text(from).slice(1)) : null;
		if (value === null) return false;
		const place = path.posix.join(path.posix.dirname(file), value);
		return this.add(place, homeOfRoot(place));
	}
}

/** Whether the repo has code beside the files of `graph`. */
export function hasUnreadFiles(
	graph: ModuleGraph,
	crates: readonly Pick<Crate, "root">[],
): boolean {
	const reader = new Reader(graph);
	const reached = new Set<string>();
	const seen = new Set<string>();
	const isRead = (first: readonly Read[]): boolean => {
		const queue = [...first];
		// The queue grows while it is read.
		for (const at of queue) {
			const key = `${at.file}\0${at.home.dir}\0${at.home.relative}`;
			if (seen.has(key)) continue;
			seen.add(key);
			reached.add(at.file);
			const files = reader.filesOf(at);
			if (!files) return false;
			queue.push(...files);
		}
		return true;
	};
	if (
		!isRead(crates.map(({ root: file }) => ({ file, home: homeOfRoot(file) })))
	)
		return true;
	// What nothing names is the root of a crate that no manifest shows, or a module that no line shows. rustc would reject
	// the one of both that lacks a file.
	const left = [...graph.files.keys()]
		.filter((file) => !reached.has(file))
		.map((file) => {
			const homes = [homeOfRoot(file), homeOfModule(file)];
			const ways = homes.map((home) => ({ file, home }));
			return ways.find((way) => reader.filesOf(way)) ?? ways[0];
		});
	const named = new Set(
		left.flatMap((at) =>
			(reader.filesOf(at) ?? [])
				.map(({ file }) => file)
				.filter((file) => file !== at.file),
		),
	);
	return !isRead(left.filter(({ file }) => !named.has(file)));
}
