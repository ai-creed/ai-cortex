import type { Parser, Tree } from "web-tree-sitter";
import type { RepoAnalysis } from "../lang-adapter.js";
import type { CallEdge, ModuleCall, RefEdge } from "../models.js";
import { readCrates } from "./cargo.js";
import { collectDeclarations, type FileDecls } from "./declarations.js";
import { definitionNumbers, pickDefinition } from "./definitions.js";
import { lexRust, repoMacroNames, type Token } from "./lexer.js";
import { buildMethodIndex, type Outcome, traitImplRows } from "./methods.js";
import { buildModules, importEdges, setContainers } from "./modules.js";
import { maskRust, parseRust } from "./source.js";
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

/** `contents` holds the `.rs`, `Cargo.toml` and `Cargo.lock` files of one repo, by repo-relative path. */
export function analyzeRust(
	parser: Parser,
	contents: ReadonlyMap<string, string>,
): RepoAnalysis {
	const lexed: {
		file: string;
		source: string;
		tokens: Token[];
		strings: Token[];
	}[] = [];
	// A repo macro with a listed name switches masking off everywhere, so all names come before the first mask.
	const repoMacros = new Set<string>();
	for (const [file, source] of contents) {
		if (!file.endsWith(".rs")) continue;
		try {
			const strings: Token[] = [];
			const tokens = lexRust(source, strings);
			for (const name of repoMacroNames(tokens)) repoMacros.add(name);
			lexed.push({ file, source, tokens, strings });
		} catch {
			continue;
		}
	}

	const trees: Tree[] = [];
	const files: FileDecls[] = [];
	const patterns = new Map<string, ReturnType<typeof maskRust>["patterns"]>();
	try {
		for (const { file, source, tokens } of lexed) {
			try {
				const masked = maskRust(source, tokens, repoMacros);
				const tree = parseRust(parser, masked.text);
				patterns.set(file, masked.patterns);
				if (!tree) continue;
				trees.push(tree);
				files.push(collectDeclarations(file, source, tree));
			} catch {
				continue;
			}
		}
		const graph = buildModules(
			readCrates(contents, new Set(contents.keys())),
			new Map(files.map((f) => [f.file, f])),
		);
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
			try {
				calls = trackFile(file, graph, index, visited, values);
			} catch {
				// The calls of the file are lost, so the sweeps have to see all of it again.
				visited = new Set();
				values = [];
				isUnwalked = true;
			}
			const { tokens, strings } = lexedOf.get(file.file)!;
			const rest = rowsOrNone("call sweep", file.file, () =>
				sweepCalls(file, graph, tokens, visited, repoNames),
			);
			const swept = rowsOrNone("value sweep", file.file, () =>
				sweepValues(
					file,
					graph,
					{
						tokens,
						strings,
						patterns: patterns.get(file.file)!,
						isUnwalked,
					},
					visited,
				),
			);
			const syntax = rowsOrNone("reference pass", file.file, () =>
				syntaxRefs(file, graph),
			);
			for (const ref of [values, swept, syntax].flat()) otherRefs.push(ref);
			return [calls, rest].flat();
		});
		const rows = rowsOf(tracked, definitionNumbers(symbols));
		return {
			symbols,
			...rows,
			refs: onePerPlace([rows.refs, otherRefs].flat()),
			imports: importEdges(graph),
			traitImpls: traitImplRows(index),
		};
	} finally {
		for (const tree of trees) tree.delete();
	}
}

/** A position has one ref: that of the call before any other. */
function onePerPlace(refs: RefEdge[]): RefEdge[] {
	const taken = new Set<string>();
	return refs.filter(({ file, range }) => {
		const place = `${file}:${range.line}:${range.column}`;
		if (taken.has(place)) return false;
		taken.add(place);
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

/** A call without a `calls` row keeps only its `refs` row; one outside any symbol goes to `moduleCalls`. */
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
		const row = {
			to: outcome.kind === "linked" ? outcome.key : `::${outcome.name}`,
			kind,
			site,
			...(outcome.kind === "linked" && outcome.traitDispatch
				? { traitDispatch: true }
				: {}),
			...(toDef === undefined ? {} : { toDef }),
		};
		const fromDef = call.from ? numberOf(call.from) : undefined;
		if (from)
			calls.push({
				from,
				...row,
				...(fromDef === undefined ? {} : { fromDef }),
			});
		else moduleCalls.push({ file, ...row });
	}
	return { calls, refs, moduleCalls };
}
