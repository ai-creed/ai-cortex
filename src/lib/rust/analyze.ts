import type { Parser, Tree } from "web-tree-sitter";
import { emptyAnalysis, type RepoAnalysis } from "../lang-adapter.js";
import type { CallEdge, ModuleCall, RefEdge } from "../models.js";
import { readCrates } from "./cargo.js";
import { collectDeclarations, type FileDecls } from "./declarations.js";
import { definitionNumbers, pickDefinition } from "./definitions.js";
import { callTokens, lexRust, type Token, withPlainNames } from "./lexer.js";
import { listedMacrosMade } from "./macro-calls.js";
import { buildMethodIndex, type Outcome, traitImplRows } from "./methods.js";
import type { FilesNamed } from "./module-graph.js";
import { buildModules, importEdges, setContainers } from "./modules.js";
import { dropNodes } from "./nodes.js";
import { withRawStarts } from "./raw-names.js";
import { maskRust, parseRust, type RepoMacros } from "./source.js";
import { syntaxRefs } from "./refs.js";
import { sweepCalls } from "./sweep.js";
import { type TrackedCall, trackFile } from "./tracker.js";
import { sweepValues } from "./values.js";

type NumberOf = ReturnType<typeof definitionNumbers>;

/** A defect that one file sets off must not cost the rows of the other files. */
function rowsOrNone<T>(name: string, file: string, step: () => T[]): T[] {
	try {
		return step();
	} catch (err) {
		process.stderr.write(
			`ai-cortex: Rust ${name} failed in ${file}: ${String(err)}\n`,
		);
		return [];
	}
}

type LexedFile = {
	file: string;
	source: string;
	tokens: Token[];
	strings: Token[];
};

// The trees of all files are held at once, in the 2 GB of memory of a parser that all languages share: when it runs
// out, every later index of the process comes out empty. That memory follows the tokens, of which code without spaces
// has many in few bytes. Just below the limits, code and tables of numbers leave half of it free, and a third of the
// default heap.
export const rustLimit = { bytes: 15_000_000, tokens: 4_000_000 };

/** The `.rs` files in tokens. Above a limit there are none, and a line on stderr says so. */
function lexFiles(contents: ReadonlyMap<string, string>): LexedFile[] {
	const skip = (held: string, limit: number): LexedFile[] => {
		process.stderr.write(
			`ai-cortex: Rust is not indexed: the .rs files hold ${held}, above the limit of ${limit}\n`,
		);
		return [];
	};
	const sources = [...contents].filter(([file]) => file.endsWith(".rs"));
	let bytes = 0;
	for (const [, source] of sources) bytes += Buffer.byteLength(source);
	if (bytes > rustLimit.bytes) return skip(`${bytes} bytes`, rustLimit.bytes);

	const lexed: LexedFile[] = [];
	const size = { tokens: 0, most: rustLimit.tokens };
	for (const [file, written] of sources) {
		try {
			let strings: Token[] = [];
			let tokens = lexRust(written, strings, size);
			// Names are read only below the limit, since that takes the tokens a second time.
			const source =
				size.tokens > size.most ? written : withPlainNames(written, tokens);
			if (source !== written) {
				strings = [];
				tokens = lexRust(source, strings);
			}
			lexed.push({ file, source, tokens, strings });
		} catch {
			continue;
		}
		if (size.tokens > size.most)
			return skip(`at least ${size.tokens} tokens`, size.most);
	}
	return lexed;
}

/** `contents` holds the `.rs`, `Cargo.toml` and `Cargo.lock` files of one repo, by repo-relative path. */
export function analyzeRust(
	parser: Parser,
	contents: ReadonlyMap<string, string>,
): RepoAnalysis {
	const lexed = lexFiles(contents);
	if (lexed.length === 0) return emptyAnalysis();
	const crates = readCrates(contents, new Set(contents.keys()));

	const trees: Tree[] = [];
	let files: FileDecls[] = [];
	const maskedOf = new Map<
		string,
		Pick<ReturnType<typeof maskRust>, "macros" | "patterns">
	>();
	const freeTrees = (): void => {
		for (const tree of trees.splice(0)) tree.delete();
	};
	// A repo macro with a listed name switches masking off everywhere, so all names come before the first mask.
	const readFiles = (repoMacros: RepoMacros, named?: FilesNamed | null) => {
		// Two trees of each file at once may not fit in the parser's memory.
		freeTrees();
		files = [];
		for (const { file, source, tokens } of lexed) {
			try {
				const masked = maskRust(source, tokens, repoMacros);
				const { text, typeStarts, macros, patterns } = masked;
				const hidden = [...patterns];
				const tree = parseRust(parser, text, typeStarts, hidden);
				maskedOf.set(file, { macros, patterns });
				if (!tree) continue;
				trees.push(tree);
				files.push(collectDeclarations(file, source, tree, hidden));
			} catch {
				continue;
			}
		}
		const byName = new Map(files.map((f) => [f.file, f]));
		return buildModules(crates, byName, named);
	};
	try {
		const shown = listedMacrosMade(lexed, crates);
		let graph = readFiles(shown);
		if (graph.hasUnread) {
			// Only the modules tell whether all code is read. What is not read may give more macros a listed name.
			const all = listedMacrosMade(lexed, crates, true);
			if (!areSameMacros(all, shown)) graph = readFiles(all, graph.named);
		}
		setContainers(graph);
		const index = buildMethodIndex(graph.files, graph);
		const symbols = files.flatMap((f) => f.decls.map((decl) => decl.symbol));
		const repoNames = new Set(
			symbols
				.filter((s) => s.kind === "function" || s.kind === "method")
				.map((s) => s.name),
		);
		const lexedOf = new Map(lexed.map((l) => [l.file, l]));
		const otherRefs: RefEdge[] = [];
		const tracked = files.flatMap((file) => {
			let visited = new Set<number>();
			let calls: TrackedCall[] = [];
			let values: RefEdge[] = [];
			let isUnwalked = false;
			const { tokens, strings } = lexedOf.get(file.file)!;
			const { macros, patterns } = maskedOf.get(file.file)!;
			const called = callTokens(tokens);
			const calledAt = new Set(called.map((call) => call.start));
			try {
				calls = trackFile(file, graph, index, {
					visited,
					values,
					called: calledAt,
					macros,
				});
			} catch {
				// The calls of the file are lost, so the sweeps have to see all of it again.
				visited = new Set();
				values = [];
				isUnwalked = true;
			}
			const rest = rowsOrNone("call sweep", file.file, () =>
				sweepCalls(file, graph, tokens, called, visited, repoNames),
			);
			const swept = rowsOrNone("value sweep", file.file, () =>
				sweepValues(
					file,
					graph,
					{
						tokens,
						strings,
						patterns,
						isUnwalked,
					},
					visited,
				),
			);
			const syntax = rowsOrNone("reference pass", file.file, () =>
				syntaxRefs(file, graph),
			);
			for (const ref of [values, swept, syntax].flat()) otherRefs.push(ref);
			// What the other files ask of this one has been asked for all files at once.
			dropNodes(file.tree);
			return [calls, rest].flat();
		});
		const rows = rowsOf(tracked, definitionNumbers(symbols));
		const refs = onePerPlace([rows.refs, otherRefs].flat());
		return {
			...withRawStarts({ symbols, ...rows, refs }, lexed),
			imports: importEdges(graph),
			traitImpls: traitImplRows(index),
		};
	} finally {
		freeTrees();
	}
}

const areSameMacros = (a: RepoMacros, b: RepoMacros): boolean =>
	(["everywhere", "imported", "stdCrates"] as const).every(
		(kind) =>
			a[kind].size === b[kind].size &&
			[...a[kind]].every((name) => b[kind].has(name)),
	);

/**
 * A position has one ref: that of the call before any other. Only a value without a target has one for each original name
 * that it may have.
 */
function onePerPlace(refs: RefEdge[]): RefEdge[] {
	const taken = new Map<string, Set<string> | null>();
	return refs.filter(({ file, range, kind, to, name, original = name }) => {
		const place = `${file}:${range.line}:${range.column}`;
		const isOpen = kind === "value" && to === undefined;
		const names = taken.get(place);
		if (names === undefined) {
			taken.set(place, isOpen ? new Set([original]) : null);
			return true;
		}
		if (!isOpen || !names || names.has(original)) return false;
		names.add(original);
		return true;
	});
}

/** The `to_def` of a linked call: 0 when the source does not show which definition of the key runs. */
function calledDefinition(
	numberOf: NumberOf,
	{ candidates, mixedSelf }: Outcome & { kind: "linked" },
): number | undefined {
	if (numberOf(candidates[0]) === undefined) return undefined;
	const one = mixedSelf ? null : pickDefinition(candidates);
	return one ? numberOf(one) : 0;
}

/**
 * A call without a `calls` row keeps only its `refs` row; one outside any symbol goes to `moduleCalls`. An unproved one
 * has a row for each original name that it may have.
 */
function rowsOf(
	tracked: TrackedCall[],
	numberOf: NumberOf,
): {
	calls: CallEdge[];
	refs: RefEdge[];
	moduleCalls: ModuleCall[];
} {
	const calls: CallEdge[] = [];
	const refs: RefEdge[] = [];
	const moduleCalls: ModuleCall[] = [];
	for (const call of tracked) {
		const { outcome, kind, site, file } = call;
		const from = call.from?.key;
		refs.push({
			file,
			name: call.writtenName,
			kind: kind === "new" ? "new" : "call",
			range: call.nameRange,
			to: outcome.kind === "linked" ? outcome.key : undefined,
			...(from ? { from } : {}),
		});
		if (outcome.kind !== "linked" && outcome.kind !== "unproved") continue;
		const toDef =
			outcome.kind === "linked"
				? calledDefinition(numberOf, outcome)
				: undefined;
		const targets =
			outcome.kind === "linked"
				? [outcome.key]
				: [...new Set(outcome.names)].map((name) => `::${name}`);
		const row = {
			kind,
			site,
			...(outcome.kind === "linked" && outcome.traitDispatch
				? { traitDispatch: true }
				: {}),
			...(toDef === undefined ? {} : { toDef }),
		};
		const fromDef = call.from ? numberOf(call.from) : undefined;
		for (const to of targets)
			if (from)
				calls.push({
					from,
					to,
					...row,
					...(fromDef === undefined ? {} : { fromDef }),
				});
			else moduleCalls.push({ file, to, ...row });
	}
	return { calls, refs, moduleCalls };
}
