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
import { sweepCalls } from "./sweep.js";
import { type TrackedCall, trackFile } from "./tracker.js";

type NumberOf = ReturnType<typeof definitionNumbers>;

/** `contents` holds the `.rs`, `Cargo.toml` and `Cargo.lock` files of one repo, by repo-relative path. */
export function analyzeRust(
	parser: Parser,
	contents: ReadonlyMap<string, string>,
): RepoAnalysis {
	const lexed: { file: string; source: string; tokens: Token[] }[] = [];
	// A repo macro with a listed name switches masking off everywhere, so all names come before the first mask.
	const repoMacros = new Set<string>();
	for (const [file, source] of contents) {
		if (!file.endsWith(".rs")) continue;
		try {
			const tokens = lexRust(source);
			for (const name of repoMacroNames(tokens)) repoMacros.add(name);
			lexed.push({ file, source, tokens });
		} catch {
			continue;
		}
	}

	const trees: Tree[] = [];
	const files: FileDecls[] = [];
	try {
		for (const { file, source, tokens } of lexed) {
			try {
				const tree = parseRust(
					parser,
					maskRust(source, tokens, repoMacros).text,
				);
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
		const tokensOf = new Map(lexed.map((l) => [l.file, l.tokens]));
		const tracked = files.flatMap((file) => {
			let visited = new Set<number>();
			let calls: TrackedCall[] = [];
			try {
				calls = trackFile(file, graph, index, visited);
			} catch {
				// The calls of the file are lost, so the sweep has to see all of them again.
				visited = new Set();
			}
			const rest = sweepCalls(
				file,
				graph,
				tokensOf.get(file.file)!,
				visited,
				repoNames,
			);
			return [calls, rest].flat();
		});
		return {
			symbols,
			...rowsOf(tracked, definitionNumbers(symbols)),
			imports: importEdges(graph),
			traitImpls: traitImplRows(index),
		};
	} finally {
		for (const tree of trees) tree.delete();
	}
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
