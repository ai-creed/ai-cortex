// The functions behind a name that a macro brings into a module, where the module tree has no path to them.
import type { Node } from "web-tree-sitter";
import type { FileDecls, UseDecl } from "./declarations.js";
import { lexRust, matchingBrackets, type Token } from "./lexer.js";
import { plain } from "./macro-bindings.js";
import {
	addTo,
	KEYWORD_SEGMENTS,
	type ModuleGraph,
	textIn,
} from "./module-graph.js";
import { writtenModules } from "./modules.js";
import { nodesOf, type NodeType } from "./nodes.js";
import { linePaths } from "./token-paths.js";

/** `onlyType`: see `UseDecl`. `isLocal`: it stands in a body, where no path from a module leads. */
type Kind = { onlyType: boolean; isLocal: boolean };
type Line = Kind & { name: string; path: readonly string[] };

type Renames = {
	originals: ReadonlyMap<string, ReadonlyMap<string, Kind>>; // by the name that some `use` line of the repo gives
	// Names of `use` lines and modules in macros, and of lines whose path has one of them. `*` stands for every name.
	unseen: ReadonlySet<string>;
	unseenInBodies: ReadonlySet<string>;
	answers: Map<string, readonly string[] | null>; // of `namesBehind`
};

const known = new WeakMap<ModuleGraph, Renames>();

/** Reads the `use` lines and modules in the tokens of a macro. */
function readMacro(
	tokens: Token[],
	isLocal: boolean,
	lines: Line[],
	names: Set<string>,
): void {
	const pairs = matchingBrackets(tokens);
	const ends: number[] = [];
	tokens.forEach(({ text }, i) => {
		while (ends.length > 0 && ends.at(-1)! <= i) ends.pop();
		const close = pairs.get(i);
		if (close !== undefined) ends.push(close);
		const next = tokens[i + 1]?.text;
		if (text === "mod" && next) names.add(plain(next));
		// `impl Trait + use<'a>` is no import.
		if (text !== "use" || next === "<") return;
		for (const line of linePaths(tokens, i, ends.at(-1) ?? tokens.length)) {
			lines.push({ ...line, isLocal });
			names.add(line.name);
		}
	});
}

/** The calls and rules of macros that have a `use` line or a module, each with whether it stands in a body. */
function bringing({
	source,
	tree,
}: FileDecls): { text: string; isLocal: boolean }[] {
	const isBringing = (node: Node): boolean =>
		/\b(?:use|mod)\b/u.test(textIn(source, node));
	const macros: readonly NodeType[] = ["macro_invocation", "macro_definition"];
	if (!nodesOf(tree, ...macros).some(isBringing)) return [];
	const found: { text: string; isLocal: boolean }[] = [];
	const around: Node[] = [];
	for (const node of nodesOf(tree, "block", "mod_item", ...macros)) {
		while (around.length > 0 && around.at(-1)!.endIndex <= node.startIndex)
			around.pop();
		if (node.type === "block" || node.type === "mod_item") around.push(node);
		else if (isBringing(node))
			found.push({
				text: textIn(source, node),
				// Rules hold where they are called.
				isLocal:
					node.type === "macro_invocation" && around.at(-1)?.type === "block",
			});
	}
	return found;
}

function readRenames({ files }: ModuleGraph): Renames {
	const lines: Line[] = [];
	const unseen = new Set<string>();
	const unseenInBodies = new Set<string>();
	const take = (uses: readonly UseDecl[], isLocal: boolean): void => {
		for (const { alias, path, glob, onlyType } of uses) {
			const name = glob ? "*" : (alias ?? path.at(-1));
			if (name) lines.push({ name, path, onlyType, isLocal });
		}
	};
	for (const file of files.values()) {
		take(file.uses, false);
		take(file.localUses, true);
		for (const { text, isLocal } of bringing(file)) {
			const names = isLocal ? unseenInBodies : unseen;
			readMacro(lexRust(text), isLocal, lines, names);
		}
	}
	const originals = new Map<string, Map<string, Kind>>();
	const through = new Map<string, Line[]>(); // the lines that have a name in their path
	for (const line of lines) {
		const { name, path, onlyType, isLocal } = line;
		for (const part of path) addTo(through, part, line);
		const last = path.at(-1);
		if (!last || last === name) continue;
		const given = originals.get(name) ?? new Map<string, Kind>();
		originals.set(name, given);
		const before = given.get(last);
		given.set(last, {
			onlyType: onlyType && before?.onlyType !== false,
			isLocal: isLocal && before?.isLocal !== false,
		});
	}
	// The sets grow while they are read.
	for (const name of unseen)
		for (const line of through.get(name) ?? [])
			(line.isLocal ? unseenInBodies : unseen).add(line.name);
	for (const name of unseenInBodies)
		for (const line of through.get(name) ?? [])
			if (line.isLocal) unseenInBodies.add(line.name);
	return { originals, unseen, unseenInBodies, answers: new Map() };
}

// Each call has a row for each name, so a name that is given to all functions would have their square.
const MOST_NAMES = 64;

/** `name` and all that it may stand for by the lines of `kinds`; null for too many. */
function namesBehind(
	{ originals, answers }: Renames,
	name: string,
	kinds: Kind,
): readonly string[] | null {
	const key = `${name}\0${kinds.onlyType}\0${kinds.isLocal}`;
	const known = answers.get(key);
	if (known !== undefined) return known;
	const read = (): string[] | null => {
		const names = new Set([name]);
		for (const own of names)
			for (const [original, line] of originals.get(own) ?? []) {
				if (line.onlyType && !kinds.onlyType) continue;
				if (line.isLocal && !kinds.isLocal) continue;
				names.add(original);
				if (names.size > MOST_NAMES) return null;
			}
		return [...names];
	};
	const answer = read();
	answers.set(key, answer);
	return answer;
}

/**
 * All names that what a path without an answer means may have, when a macro gives a name in the path. Which line holds
 * where is not known then, so each one that gives the last name counts. Too many leave the written one.
 */
export function behindMacros(
	graph: ModuleGraph,
	path: readonly string[],
	ns: "value" | "type",
): readonly string[] {
	let found = known.get(graph);
	if (!found) {
		found = readRenames(graph);
		known.set(graph, found);
	}
	const { unseen, unseenInBodies } = found;
	const [head] = path;
	const isBrought =
		unseen.has("*") ||
		path.some((name) => unseen.has(name)) ||
		(!KEYWORD_SEGMENTS.has(head) &&
			(unseenInBodies.has("*") || unseenInBodies.has(head)));
	if (!isBrought) return [];

	const written = path.slice(-1);
	// A `use` line can give a function of a module another name, and none of a type.
	const owner = path.at(-2);
	if (owner !== undefined && /^\p{Lu}/u.test(owner)) {
		const modules = writtenModules(graph);
		const names = namesBehind(found, owner, { onlyType: true, isLocal: true });
		if (names && ![...names, "$", "#"].some((name) => modules.has(name)))
			return written;
	}
	const kinds = { onlyType: ns === "type", isLocal: path.length === 1 };
	return namesBehind(found, written[0], kinds) ?? written;
}
