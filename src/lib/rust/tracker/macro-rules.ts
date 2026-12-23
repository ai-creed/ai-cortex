import type { FileDecls } from "../declarations.js";
import { lexRust } from "../lexer.js";
import {
	KEYWORD_SEGMENTS,
	type ModuleGraph,
	modulesAt,
	type Scope,
} from "../module-graph.js";
import { LISTED_MACROS } from "../source.js";
import { words } from "../std-table.js";
import { isWord, LOGGING, plain } from "./macro-bindings.js";

/**
 * Which of the names that its arguments write a macro may bind when it is a statement: none, those that the arguments
 * bind where they stand, or any of them.
 */
export type Effect = "none" | "written" | "any";

/** What the rules of a macro do on their own, and the macros of the repo that they hand names to. */
type Rules = { effect: Effect; calls: ReadonlySet<string> };

type Names = ReadonlyMap<string, ReadonlySet<string>>;

/** `own`: the macros of the repo. `aliases`: what is behind the names that `use` lines give. */
type Known = { own: ReadonlySet<string>; aliases: Names };

type Macros = Known & {
	rules: ReadonlyMap<string, Rules>;
	files: Names; // those that define a macro, by its name
	effects: Map<string, Effect>;
};

const EFFECTS: readonly Effect[] = ["none", "written", "any"];

const stronger = (a: Effect, b: Effect): Effect =>
	EFFECTS.indexOf(a) > EFFECTS.indexOf(b) ? a : b;

const CLOSERS = new Map([
	["(", ")"],
	["[", "]"],
	["{", "}"],
]);

// What these stand for is no name that something else can bind, and no `let`.
const WITHOUT_NAMES = words("expr ty literal block path lifetime vis meta");
const ITEMS = words("fn const static mut struct enum union type mod trait");
const LOOP_OR_BRANCH = words("if while & |");
const BEFORE_EXPRESSION = words("= return break if match while in & | !");

// Macros of std that bind nothing, beside those whose arguments are read as code.
const READING_MACROS = words(
	"concat stringify env option_env include_str include_bytes compile_error format_args line column file module_path cfg",
);

const isReading = (macro: string): boolean =>
	LISTED_MACROS.has(macro) || READING_MACROS.has(macro) || LOGGING.has(macro);

/** The place of the bracket that closes the one at `open`; -1 when there is none. */
function closing(tokens: readonly string[], open: number): number {
	const waiting: string[] = [];
	for (let i = open; i < tokens.length; i++) {
		const closer = CLOSERS.get(tokens[i]);
		if (closer) waiting.push(closer);
		else if (waiting.at(-1) === tokens[i]) waiting.pop();
		if (waiting.length === 0) return i > open ? i : -1;
	}
	return -1;
}

/** Collects what one rule does from the tokens that it writes. */
class RuleReader {
	effect: Effect = "none";

	/** `kinds`: what each metavariable stands for. `calls` takes the macros that names are handed to. */
	constructor(
		private readonly kinds: ReadonlyMap<string, string>,
		private readonly known: Known,
		private readonly calls: Set<string>,
	) {}

	private add(effect: Effect): void {
		this.effect = stronger(this.effect, effect);
	}

	/** Whether a metavariable stands at `i` that may be a name or hold one. */
	private holdsName(tokens: readonly string[], i: number): boolean {
		const name = tokens[i + 1];
		return (
			tokens[i] === "$" &&
			isWord(name) &&
			name !== "crate" &&
			!WITHOUT_NAMES.has(this.kinds.get(plain(name)) ?? "")
		);
	}

	private holdNames(tokens: readonly string[]): boolean {
		return tokens.some((_, i) => this.holdsName(tokens, i));
	}

	/** Reads statements. What is inside brackets binds nothing for the code behind the macro. */
	read(tokens: readonly string[]): void {
		for (let i = 0; i < tokens.length; i++) {
			const text = tokens[i];
			if (CLOSERS.has(text)) {
				const end = closing(tokens, i);
				if (end < 0) return this.add("any");
				// A repetition writes what it holds as statements.
				if (tokens[i - 1] === "$") this.read(tokens.slice(i + 1, end));
				i = end;
			} else if (text === "let") {
				if (!LOOP_OR_BRANCH.has(tokens[i - 1])) i = this.pattern(tokens, i);
			} else if (text === "use") {
				const end = tokens.indexOf(";", i);
				const line = tokens.slice(i, end < 0 ? undefined : end);
				if (line.some((t, at) => t === "$" && line[at + 1] !== "crate"))
					this.add("any");
				i += line.length - 1;
			} else if (isWord(text) && CLOSERS.has(tokens[i + 2])) {
				if (tokens[i + 1] === "!") i = this.macro(tokens, i);
			} else if (this.holdsName(tokens, i)) {
				if (ITEMS.has(tokens[i - 1])) this.add("any");
				else if (tokens[i + 2] !== "!") this.fragment(tokens, i);
			}
		}
	}

	/** Reads the pattern of a `let`, and gives the place of its last token. */
	private pattern(tokens: readonly string[], at: number): number {
		let end = at + 1;
		while (end < tokens.length && !["=", ";", ":"].includes(tokens[end]))
			end = CLOSERS.has(tokens[end])
				? closing(tokens, end) + 1 || tokens.length
				: end + 1;
		if (this.holdNames(tokens.slice(at, end))) this.add("any");
		return end - 1;
	}

	/** Reads the call of the macro whose name is at `at`, and gives the place of its last token. */
	private macro(tokens: readonly string[], at: number): number {
		const end = closing(tokens, at + 2);
		const given = tokens.slice(at + 3, end < 0 ? undefined : end);
		const isNamed = tokens[at - 1] !== "$";
		let start = isNamed ? at : at - 1;
		while (tokens[start - 1] === "::")
			start -= tokens[start - 3] === "$" ? 3 : 2;
		if (!BEFORE_EXPRESSION.has(tokens[start - 1]) && this.holdNames(given)) {
			if (isNamed) this.handTo(plain(tokens[at]), given);
			else this.add("any");
		}
		return end < 0 ? tokens.length : end;
	}

	private handTo(name: string, given: readonly string[]): void {
		const { own, aliases } = this.known;
		const behind = [...(aliases.get(name) ?? [])];
		for (const macro of [name, ...behind]) {
			if (own.has(macro)) {
				this.calls.add(macro);
				// The other macro may write its arguments as they are.
				this.read(given);
			} else if (macro !== name || (behind.length === 0 && !isReading(name)))
				this.add("any");
		}
	}

	/** Reads a metavariable that is no part of a `let` or an item of the macro itself. */
	private fragment(tokens: readonly string[], i: number): void {
		const kind = this.kinds.get(plain(tokens[i + 1]));
		if (kind === "pat" || kind === "pat_param") return;
		// A word binds something only behind another one, which may be `let`.
		const follows = isWord(tokens[i - 1]) && this.holdsName(tokens, i - 2);
		if (kind !== "ident" || follows) this.add("written");
	}
}

/** What the text of a macro does that starts behind its name. */
function rulesIn(text: string, known: Known): Rules {
	const calls = new Set<string>();
	const unread: Rules = { effect: "any", calls };
	const all = lexRust(text).map((token) => token.text);
	const end = closing(all, 0);
	if (end < 0) return unread;
	const tokens = all.slice(1, end);
	let effect: Effect = "none";
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i] === ";") continue;
		const matched = closing(tokens, i);
		const written = matched < 0 ? -1 : closing(tokens, matched + 2);
		if (written < 0 || tokens[matched + 1] !== "=>") return unread;
		const kinds = new Map<string, string>();
		for (let at = i; at < matched; at++)
			if (tokens[at] === "$" && tokens[at + 2] === ":")
				kinds.set(plain(tokens[at + 1]), tokens[at + 3]);
		const rule = new RuleReader(kinds, known, calls);
		rule.read(tokens.slice(matched + 3, written));
		effect = stronger(effect, rule.effect);
		i = written;
	}
	return { effect, calls };
}

/** Each `macro_rules!` of a file, those in bodies too: its name, and the text behind it. */
function* definitionsIn({ tree, source }: FileDecls): Generator<string[]> {
	for (const node of tree.rootNode.descendantsOfType("macro_definition")) {
		const name = node?.childForFieldName("name");
		if (!node || !name) continue;
		yield [
			plain(source.slice(name.startIndex, name.endIndex)),
			source.slice(name.endIndex, node.endIndex),
		];
	}
}

const macros = new WeakMap<ModuleGraph, Macros>();

function macrosOf(graph: ModuleGraph): Macros {
	const done = macros.get(graph);
	if (done) return done;
	const texts = new Map<string, string[]>();
	const files = new Map<string, Set<string>>();
	const aliases = new Map<string, Set<string>>();
	const counts = new Map<string, number>();
	for (const file of graph.files.values()) {
		for (const [, name] of file.source.matchAll(
			/\bmacro_rules\s*!\s*(?:r#)?(\w+)/gu,
		))
			counts.set(name, (counts.get(name) ?? 0) + 1);
		for (const [name, text] of definitionsIn(file)) {
			texts.set(name, [...(texts.get(name) ?? []), text]);
			files.set(name, (files.get(name) ?? new Set()).add(file.file));
		}
		for (const { alias, path } of [...file.uses, ...file.localUses]) {
			const original = path.at(-1);
			if (alias && original && alias !== original)
				aliases.set(alias, (aliases.get(alias) ?? new Set()).add(original));
		}
	}
	const own = new Set(counts.keys());
	const rules = new Map<string, Rules>();
	for (const [name, count] of counts) {
		const read = (texts.get(name) ?? []).map((text) =>
			rulesIn(text, { own, aliases }),
		);
		// One that another macro writes is not read, and one in a comment looks the same.
		if (read.length < count) read.push({ effect: "any", calls: new Set() });
		rules.set(name, {
			effect: read.map((r) => r.effect).reduce(stronger),
			calls: new Set(read.flatMap((r) => [...r.calls])),
		});
	}
	const found = { own, aliases, rules, files, effects: new Map() };
	macros.set(graph, found);
	return found;
}

/** What a macro of the repo does, with those that it hands names to. */
function effectOf({ rules, effects }: Macros, name: string): Effect {
	const known = effects.get(name);
	if (known) return known;
	let effect: Effect = "none";
	const reached = new Set([name]);
	// The set grows while it is read.
	for (const at of reached) {
		const { effect: own, calls } = rules.get(at)!;
		effect = stronger(effect, own);
		for (const next of calls) reached.add(next);
	}
	effects.set(name, effect);
	return effect;
}

/** Whether a path, or a `use` line of the file, takes the macro from somewhere else than the crate. */
function isTaken(file: FileDecls, path: readonly string[]): boolean {
	const leaves = (from: readonly string[]): boolean =>
		from.length > 1 && !KEYWORD_SEGMENTS.has(from[0]);
	const name = path.at(-1);
	return (
		leaves(path) ||
		[...file.uses, ...file.localUses].some(
			(use) => (use.alias ?? use.path.at(-1)) === name && leaves(use.path),
		)
	);
}

/** What the macro at `path` does. One that is not of the repo is taken to write its arguments as they are. */
export function macroEffect(
	graph: ModuleGraph,
	scope: Scope,
	path: readonly string[],
): Effect {
	const name = path.at(-1)!;
	const known = macrosOf(graph);
	const effect = [name, ...(known.aliases.get(name) ?? [])]
		.filter((macro) => known.own.has(macro))
		.map((macro) => effectOf(known, macro))
		.reduce(stronger, "none");
	const modules = modulesAt(graph, scope.file, scope.modPath);
	const isOwn =
		known.files.get(name)?.has(scope.file) ||
		(modules.length > 0 && modules.every((m) => m.crate.macros.has(name)));
	return isOwn && !isTaken(graph.files.get(scope.file)!, path)
		? effect
		: stronger(effect, "written");
}
