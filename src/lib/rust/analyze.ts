import type { Parser, Tree } from "web-tree-sitter";
import type { RepoAnalysis } from "../lang-adapter.js";
import type { CallEdge, ModuleCall, RefEdge } from "../models.js";
import { readCrates } from "./cargo.js";
import { collectDeclarations, type FileDecls } from "./declarations.js";
import { lexRust, repoMacroNames, type Token } from "./lexer.js";
import { buildMethodIndex, traitImplRows } from "./methods.js";
import { buildModules, importEdges, setContainers } from "./modules.js";
import { maskRust, parseRust } from "./source.js";
import { type TrackedCall, trackFile } from "./tracker.js";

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
		const tracked = files.flatMap((file) => {
			try {
				return trackFile(file, graph, index);
			} catch {
				// The rows of the other files are still good.
				return [];
			}
		});
		return {
			symbols: files.flatMap((f) => f.decls.map((decl) => decl.symbol)),
			...rowsOf(tracked),
			imports: importEdges(graph),
			traitImpls: traitImplRows(index),
		};
	} finally {
		for (const tree of trees) tree.delete();
	}
}

/** A call without a `calls` row keeps only its `refs` row; one outside any symbol goes to `moduleCalls`. */
function rowsOf(tracked: TrackedCall[]): {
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
			...(outcome.kind === "linked" ? { to: outcome.key } : {}),
			...(from ? { from } : {}),
		});
		if (outcome.kind !== "linked" && outcome.kind !== "unproved") continue;
		const row = {
			to: outcome.kind === "linked" ? outcome.key : `::${outcome.name}`,
			kind,
			site,
			...(outcome.kind === "linked" && outcome.traitDispatch
				? { traitDispatch: true }
				: {}),
		};
		if (from) calls.push({ from, ...row });
		else moduleCalls.push({ file, ...row });
	}
	return { calls, refs, moduleCalls };
}
