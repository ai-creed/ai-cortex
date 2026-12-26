/** Reads what each public module and enum of std has. For rust-trait-tables.ts. */
import fs from "node:fs";
import path from "node:path";
import { stringValue } from "../../src/lib/rust/lexer.js";
import { expand, ruleOf, textsOf } from "../../src/lib/rust/macro-expansion.js";
import type { Rule } from "../../src/lib/rust/macro-expansion.js";
import { Tokens } from "../../src/lib/rust/macro-tokens.js";
import { PRIMITIVES } from "../../src/lib/rust/prelude.js";
import {
	ALL_ELSE,
	STD_TYPES,
	type StdKind,
} from "../../src/lib/rust/std-table.js";

/** By the path of a module or an enum without its crate: the names in it, each with what it is, and "macro" if it is one too. */
export type StdItems = Record<string, Record<string, readonly StdKind[]>>;

/** Who sees a name: everyone, the crate (or a part of it), or the module and those in it. */
type Shown = { to: "all" | "crate" | "module" };
type Variants = ReadonlyMap<string, StdKind>;
type Found = {
	kind: StdKind;
	module?: Module;
	variants?: Variants;
	aliasOf?: { module: Module; path: string[] };
};
type Use = Shown & { path: string[]; name: string };
type Module = {
	crate: string;
	parent: Module | null;
	items: Map<string, (Found & Shown)[]>;
	uses: Use[];
	isOpen: boolean;
};
/** Some text of a module, and where the files of its modules are. `source` is not there for what a macro writes. */
type Text = { tokens: Tokens; source?: string; dir: string; own: string };

const QUALIFIERS = new Set("const unsafe async safe default extern".split(" "));
const TYPES = new Set("enum union type trait".split(" "));
const MODULE = { kind: "module" } as const;
// The first letters of the namespaces.
const NAMESPACES: Record<StdKind, string> = {
	module: "t",
	type: "t",
	trait: "t",
	alias: "t",
	both: "tv",
	value: "v",
	macro: "m",
	untold: "",
};
const STARTS = new Set("crate self super".split(" "));
// Each arm or branch of these is there in some build.
const CHOOSING = new Set(["cfg_select", "cfg_if"]);
const MOST_LEVELS = 32;
// Tens of thousands of functions, one for each instruction, and hundreds of types that only a nightly rustc has.
const LEFT_OUT = new Set(["arch", "simd"]);

export function itemsOfStd(
	library: string,
	crates: readonly string[],
): StdItems {
	const roots = new Map<string, Module>();
	const macros = new Map<string, { rules: Rule[]; isPublic: boolean }[]>();
	/** Whether some text may make a public item. What is public in an `impl` is none. */
	function holdsPublic(tokens: Tokens, from: number, to: number): boolean {
		for (let i = from; i < to; i++) {
			const text = tokens.text(i);
			if (text === "pub" || text === "vis") return true;
			if (text === "impl") i = endOf(tokens, i, true) - 1;
		}
		return false;
	}
	const newModule = (crate: string, parent: Module | null): Module => ({
		crate,
		parent,
		items: new Map(),
		uses: [],
		isOpen: false,
	});

	const rootOf = (m: Module): Module => (m.parent ? rootOf(m.parent) : m);

	function readFile(module: Module, file: string, isRoot: boolean): void {
		const source = fs.readFileSync(file, "utf8");
		const dir = path.dirname(file);
		const stem = path.basename(file, ".rs");
		const own = isRoot || stem === "mod" ? dir : path.join(dir, stem);
		const tokens = Tokens.of(source);
		readItems(module, { tokens, source, dir, own }, 0, tokens.list.length, 0);
	}

	function readMod(
		module: Module,
		text: Text,
		name: string,
		body: number,
		attribute: string | undefined,
		level: number,
	): Module {
		const child = newModule(module.crate, module);
		const { tokens, own, dir } = text;
		const end = tokens.closers.get(body);
		if (tokens.text(body) === "{" && end !== undefined) {
			const inner = { ...text, own: path.join(own, name) };
			readItems(child, inner, body + 1, end, level);
			return child;
		}
		const files = attribute
			? [path.join(dir, attribute)]
			: [path.join(own, `${name}.rs`), path.join(own, name, "mod.rs")];
		const file = files.find((f) => fs.existsSync(f));
		if (file) readFile(child, file, attribute?.endsWith("mod.rs") ?? false);
		else child.isOpen = true;
		return child;
	}

	/** The end of the item at `i`: behind its `;`, or behind its body if it can have one. */
	function endOf(tokens: Tokens, i: number, hasBody: boolean): number {
		let at = i;
		while (at < tokens.list.length && tokens.text(at) !== ";") {
			const close = tokens.closers.get(at);
			if (hasBody && tokens.text(at) === "{") return (close ?? at) + 1;
			at = (close ?? at) + 1;
		}
		return at + 1;
	}

	/** Whether the constructor of the struct named at `i` can be used outside. */
	function hasConstructor({ tokens }: Text, i: number): boolean {
		let at = i + 1;
		if (tokens.text(at) === "<") {
			let depth = 0;
			do {
				if (tokens.text(at) === "<") depth++;
				if (tokens.text(at) === ">" && tokens.text(at - 1) !== "-") depth--;
				at++;
			} while (depth > 0 && at < tokens.list.length);
		}
		if (tokens.text(at) === ";") return true;
		const end = tokens.closers.get(at);
		if (tokens.text(at) !== "(" || end === undefined) return false;
		let isStart = true;
		for (let k = at + 1; k < end; k++) {
			if (tokens.text(k) === "#") {
				k = tokens.closers.get(k + 1) ?? k;
				continue;
			}
			const isPublic = tokens.text(k) === "pub" && tokens.text(k + 1) !== "(";
			if (isStart && !isPublic) return false;
			isStart = tokens.text(k) === ",";
			k = tokens.closers.get(k) ?? k;
		}
		return true;
	}

	/** The variants of the enum in `from..to`. One with named fields is no value. */
	function variantsIn(tokens: Tokens, from: number, to: number): Variants {
		const found = new Map<string, StdKind>();
		let isStart = true;
		let i = from;
		while (i < to && tokens.text(i) !== "{") i++;
		for (i++; i < to - 1; i++) {
			if (tokens.text(i) === "#") {
				i = tokens.closers.get(i + 1) ?? i;
				continue;
			}
			const name = tokens.name(i);
			if (isStart && name)
				found.set(name, tokens.text(i + 1) === "{" ? "type" : "both");
			isStart = tokens.text(i) === ",";
			i = tokens.closers.get(i) ?? i;
		}
		return found;
	}

	/** What the `type` in `from..to` is. */
	function aliasIn(
		module: Module,
		tokens: Tokens,
		from: number,
		to: number,
	): Found {
		const kind = "alias";
		let i = from;
		while (i < to && tokens.text(i) !== "=") i++;
		// The type `!` has no name.
		if (tokens.text(i + 1) === "!") return { kind: "type" };
		const path: string[] = [];
		do {
			const text = tokens.text(++i);
			const segment = STARTS.has(text) ? text : tokens.name(i);
			if (!segment) return { kind };
			path.push(segment);
		} while (tokens.text(++i) === "::" && tokens.text(i + 1) !== "<");
		const isPath = ["<", ";"].includes(tokens.text(i));
		return isPath ? { kind, aliasOf: { module, path } } : { kind };
	}

	function readUse(
		module: Module,
		tokens: Tokens,
		from: number,
		to: number,
		before: readonly string[],
		shown: Shown,
	): void {
		const segments = [...before];
		for (let i = from; i < to; i++) {
			const text = tokens.text(i);
			const word = STARTS.has(text) ? text : tokens.name(i);
			const end = tokens.closers.get(i);
			if (tokens.text(i) === "{" && end !== undefined) {
				for (let k = i + 1; k < end; ) {
					let stop = k;
					while (stop < end && tokens.text(stop) !== ",")
						stop = (tokens.closers.get(stop) ?? stop) + 1;
					readUse(module, tokens, k, stop, segments, shown);
					k = stop + 1;
				}
				return;
			}
			if (tokens.text(i) === "*") {
				module.uses.push({ path: segments, name: "*", ...shown });
				return;
			}
			if (tokens.text(i) === "as") {
				const name = tokens.name(i + 1);
				if (segments.at(-1) === "self" && segments.length > 1) segments.pop();
				if (name && name !== "_")
					module.uses.push({ path: segments, name, ...shown });
				return;
			}
			if (word) segments.push(word);
		}
		if (segments.at(-1) === "self") segments.pop();
		const name = segments.at(-1);
		if (name) module.uses.push({ path: segments, name, ...shown });
	}

	function readCall(
		module: Module,
		text: Text,
		name: string,
		open: number,
		level: number,
	): void {
		const { tokens } = text;
		const end = tokens.closers.get(open) ?? tokens.list.length;
		if (CHOOSING.has(name)) {
			for (let i = open + 1; i < end; i++) {
				const close = tokens.closers.get(i);
				if (tokens.text(i) === "{" && close !== undefined)
					readItems(module, text, i + 1, close, level);
				i = close ?? i;
			}
			return;
		}
		const known = macros.get(name);
		if (level > MOST_LEVELS || !known) {
			module.isOpen ||= name !== "compile_error";
			return;
		}
		let isRead = false;
		for (const { rules } of known) {
			const budget = { left: 1e8 };
			const written = expand(rules, tokens, open + 1, end, budget, "all");
			if (written === "no" || !written) continue;
			isRead = true;
			const inner = { tokens: written, dir: text.dir, own: text.own };
			readItems(module, inner, 0, written.list.length, level + 1);
		}
		module.isOpen ||=
			!isRead &&
			(holdsPublic(tokens, open, end) || known.some((m) => m.isPublic));
	}

	function readItems(
		module: Module,
		text: Text,
		from: number,
		end: number,
		level: number,
	): void {
		const { tokens, source } = text;
		let to: Shown["to"] = "module";
		let isLimited = false; // `#[non_exhaustive]`
		let isExported = false; // `#[macro_export]`
		let file: string | undefined;
		const add = (name: string | undefined, found: Found): void => {
			if (!name || name === "_") return;
			const place = isExported ? rootOf(module) : module;
			const known = place.items.get(name) ?? [];
			const shown = { ...found, to: isExported ? ("all" as const) : to };
			place.items.set(name, [...known, shown]);
		};
		for (let i = from; i < end; ) {
			const start = i;
			if (tokens.text(i) === "#") {
				const open = tokens.text(i + 1) === "!" ? i + 2 : i + 1;
				const word = tokens.text(open + 1);
				if (word === "non_exhaustive") isLimited = true;
				if (word === "macro_export") isExported = true;
				if (word === "path" && source) {
					const value = tokens.list[open + 3];
					file = stringValue(source.slice(value.start, value.end)) ?? undefined;
				}
				i = (tokens.closers.get(open) ?? open) + 1;
				continue;
			}
			if (tokens.text(i) === "pub") {
				to = tokens.text(i + 1) === "(" ? "crate" : "all";
				i = to === "all" ? i + 1 : (tokens.closers.get(i + 1) ?? i) + 1;
				// `pub impl(self) trait` tells where the trait may be implemented.
				if (tokens.text(i) === "impl" && tokens.text(i + 1) === "(")
					i = (tokens.closers.get(i + 1) ?? i) + 1;
				continue;
			}
			let isExtern = false;
			let at = i;
			while (
				QUALIFIERS.has(tokens.text(at)) &&
				!(
					tokens.text(at) === "const" &&
					[":", "_"].includes(tokens.text(at + 2))
				)
			) {
				isExtern ||= tokens.text(at) === "extern";
				at++;
				if (tokens.isLiteral(at)) at++;
			}
			const word = tokens.text(at);
			const name = tokens.name(at + 1);
			if (isExtern && word === "{") {
				const close = tokens.closers.get(at) ?? end;
				readItems(module, text, at + 1, close, level);
				i = close + 1;
			} else if (isExtern && word === "crate") {
				const alias = tokens.text(at + 2) === "as" ? tokens.name(at + 3) : name;
				if (alias && name)
					module.uses.push({
						path: name === "self" ? ["crate"] : ["", name],
						name: alias,
						to,
					});
				i = endOf(tokens, at, false);
			} else if (word === "fn") {
				add(name, { kind: "value" });
				i = endOf(tokens, at, true);
			} else if (word === "const" || word === "static") {
				const isMutable = tokens.text(at + 1) === "mut";
				add(isMutable ? tokens.name(at + 2) : name, { kind: "value" });
				i = endOf(tokens, at, false);
			} else if (word === "struct") {
				const isBoth = !isLimited && hasConstructor(text, at + 1);
				add(name, { kind: isBoth ? "both" : "type" });
				i = endOf(tokens, at, true);
			} else if (TYPES.has(word) && name) {
				i = endOf(tokens, at, word !== "type");
				if (word === "type") add(name, aliasIn(module, tokens, at, i));
				else {
					const isEnum = word === "enum";
					const variants = isEnum ? variantsIn(tokens, at, i) : undefined;
					add(name, { kind: word === "trait" ? "trait" : "type", variants });
				}
			} else if (word === "auto" && tokens.text(at + 1) === "trait") {
				add(tokens.name(at + 2), { kind: "trait" });
				i = endOf(tokens, at, true);
			} else if (word === "mod" && name) {
				const child = readMod(module, text, name, at + 2, file, level);
				add(name, { ...MODULE, module: child });
				i = endOf(tokens, at, true);
			} else if (word === "use") {
				i = endOf(tokens, at, false);
				readUse(module, tokens, at + 1, i - 1, [], { to });
			} else if (word === "macro_rules") {
				add(tokens.name(at + 2), { kind: "macro" });
				i = endOf(tokens, at, true);
			} else if (word === "impl" || word === "macro") {
				if (word === "macro") add(name, { kind: "macro" });
				i = endOf(tokens, at, true);
			} else {
				// A macro call by a path or a name, or a token that is no start of an item.
				let bang = at;
				while (tokens.name(bang) || tokens.text(bang) === "::") bang++;
				const open = bang + 1;
				const called = tokens.name(bang - 1);
				if (bang > at && tokens.text(bang) === "!" && called) {
					readCall(module, text, called, open, level);
					i = (tokens.closers.get(open) ?? open) + 1;
				} else i = at + 1;
			}
			if (i <= start) i = start + 1;
			to = "module";
			isLimited = false;
			isExported = false;
			file = undefined;
		}
	}

	function collectMacros(dir: string): void {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) collectMacros(full);
			if (!entry.name.endsWith(".rs")) continue;
			const tokens = Tokens.of(fs.readFileSync(full, "utf8"));
			for (let i = 0; i < tokens.list.length; i++) {
				// The rules of a `macro name {..}` are not read, only whether they may write something public.
				const isOld = tokens.text(i) === "macro_rules";
				if (!isOld && tokens.text(i) !== "macro") continue;
				const name = tokens.name(isOld ? i + 2 : i + 1);
				if (!name) continue;
				const texts = isOld ? textsOf(tokens, i + 3) : [];
				const rules = (texts ?? []).map((rule) =>
					ruleOf(rule.matcher, tokens, rule.body),
				);
				const definition = {
					rules: rules.filter((rule) => rule !== null),
					isPublic: holdsPublic(tokens, i, endOf(tokens, i, true)),
				};
				macros.set(name, [...(macros.get(name) ?? []), definition]);
			}
		}
	}

	function resolve(
		module: Module,
		segments: string[],
		seen: Set<Use>,
	): Found[] {
		let [first, ...rest] = segments;
		let found: Found[] = [];
		if (first === "crate") found = [{ ...MODULE, module: rootOf(module) }];
		else if (first === "self") found = [{ ...MODULE, module }];
		else if (first === "super" && module.parent)
			found = [{ ...MODULE, module: module.parent }];
		else {
			const isRooted = first === "";
			if (isRooted) [first, ...rest] = rest;
			if (!isRooted) found = named(module, first, seen, module);
			// `extern crate` in the root gives a name to every module.
			const crate = rootOf(module).uses.find(
				(use) => use.name === first && use.path[0] === "",
			);
			const root = roots.get(crate?.path[1] ?? first);
			if (found.length === 0 && root) found = [{ ...MODULE, module: root }];
			if (found.length === 0 && rest.length === 0 && PRIMITIVES.has(first))
				found = [{ kind: "alias" }];
		}
		for (const segment of rest)
			found = found.flatMap((f): Found[] => {
				const variant = f.variants?.get(segment);
				if (variant) return [{ kind: variant }];
				if (!f.module) return [];
				const { parent } = f.module;
				if (segment === "super")
					return parent ? [{ ...MODULE, module: parent }] : [];
				return named(f.module, segment, seen, module);
			});
		return found;
	}

	const isIn = (module: Module | null, outer: Module): boolean =>
		module !== null && (module === outer || isIn(module.parent, outer));

	/** Whether the two are in one namespace. */
	const isBeside = (a: StdKind, b: StdKind): boolean => {
		const [x, y] = [a, b].map((kind) => NAMESPACES[kind]);
		return [...x].some((ns) => y.includes(ns));
	};

	/** What a module has under a name for the module `viewer`, or for another crate if that is null. */
	function named(
		module: Module,
		name: string,
		seen: Set<Use>,
		viewer: Module | null,
	): Found[] {
		const isOwn = isIn(viewer, module);
		const isNear = isIn(viewer, rootOf(module));
		const shows = ({ to }: Shown): boolean =>
			to === "all" || (to === "crate" ? isNear : isOwn);
		const found: Found[] = (module.items.get(name) ?? []).filter(shows);
		// One that is being followed names something else than itself.
		const sources = module.uses
			.filter((use) => shows(use) && !seen.has(use))
			.filter((use) => use.name === name || use.name === "*");
		const follow = (use: Use): Found[] => {
			seen.add(use);
			const all = resolve(module, use.path, seen);
			const brought =
				use.name === "*"
					? all.flatMap((f) =>
							f.module ? named(f.module, name, seen, viewer && module) : [],
						)
					: all;
			seen.delete(use);
			return brought;
		};
		const explicit = sources.filter((use) => use.name === name);
		found.push(...explicit.flatMap(follow));
		if (found.length > 0) return found;
		if (explicit.length > 0) return [{ kind: "untold" }];
		// What the viewer does not see here still hides what a glob brings.
		const hidden = (module.items.get(name) ?? []).map(({ kind }) => kind);
		return sources
			.flatMap(follow)
			.filter(({ kind }) => !hidden.some((own) => isBeside(own, kind)));
	}

	/** The names that a module shows outside, and whether that is all of them. */
	function shown(
		module: Module,
		seen = new Set<Module>(),
	): { names: Set<string>; isOpen: boolean } {
		const names = new Set<string>();
		if (seen.has(module)) return { names, isOpen: false };
		seen.add(module);
		let { isOpen } = module;
		for (const [name, all] of module.items)
			if (all.some((item) => item.to === "all")) names.add(name);
		for (const use of module.uses) {
			if (use.to !== "all") continue;
			if (use.name !== "*") {
				names.add(use.name);
				continue;
			}
			const targets = resolve(module, use.path, new Set());
			isOpen ||= targets.length === 0;
			for (const target of targets) {
				const more = target.module && shown(target.module, seen);
				isOpen ||= more?.isOpen ?? true;
				for (const name of more?.names ?? []) names.add(name);
			}
		}
		return { names, isOpen };
	}

	/** The types of std that std-table.ts lists. */
	const listed = new Set<Found>();

	/** The kind of what was found. An alias of a type that is certainly not listed is a type like another. */
	function kindOf({ kind, aliasOf }: Found, level = 0): StdKind {
		if (!aliasOf || level > MOST_LEVELS) return kind;
		const targets = resolve(aliasOf.module, aliasOf.path, new Set());
		const isOther = targets.every(
			(target) =>
				!listed.has(target) &&
				["type", "both"].includes(kindOf(target, level + 1)),
		);
		return targets.length > 0 && isOther ? "type" : "alias";
	}

	/** What a name is that is found as each of `kinds`: in several crates, or under several `cfg`. */
	function together(kinds: ReadonlySet<StdKind>): StdKind[] {
		// A macro may have the name of something else.
		const macro = kinds.has("macro") ? (["macro"] as const) : [];
		const others = [...kinds].filter((kind) => kind !== "macro");
		if (others.length < 2) return [...others, ...macro];
		const isType = others.every((k) => k === "alias" || k === "type");
		return [isType ? "alias" : "untold", ...macro];
	}

	const items: StdItems = {};
	function write(
		module: Module,
		at: string[],
		around: readonly Module[],
	): void {
		const own = (items[at.join("::")] ??= {});
		if (LEFT_OUT.has(at[0])) {
			own[ALL_ELSE] = ["untold"];
			return;
		}
		const { names, isOpen } = shown(module);
		if (isOpen) own[ALL_ELSE] = ["untold"];
		for (const name of names) {
			const found = named(module, name, new Set(), null);
			const kinds = found.map((f) => kindOf(f));
			own[name] = together(new Set([...kinds, ...(own[name] ?? [])]));
			for (const { module: inner, variants } of found) {
				if (inner && !around.includes(inner))
					write(inner, [...at, name], [...around, inner]);
				if (variants)
					items[[...at, name].join("::")] = Object.fromEntries(
						[...variants].map(([variant, kind]) => [variant, [kind]]),
					);
			}
		}
	}

	for (const crate of crates) collectMacros(`${library}/${crate}/src`);
	for (const crate of crates) {
		const root = newModule(crate, null);
		roots.set(crate, root);
		readFile(root, `${library}/${crate}/src/lib.rs`, true);
	}
	for (const root of roots.values())
		for (const type of STD_TYPES.keys())
			for (const found of resolve(root, type.split("::"), new Set()))
				listed.add(found);
	for (const root of roots.values()) write(root, [], [root]);
	return items;
}
