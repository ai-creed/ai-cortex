import type { Parser, Tree } from "web-tree-sitter";
import type { RepoAnalysis } from "../lang-adapter.js";
import { readCrates } from "./cargo.js";
import { collectDeclarations, type FileDecls } from "./declarations.js";
import { lexRust, repoMacroNames, type Token } from "./lexer.js";
import { buildModules, importEdges, setContainers } from "./modules.js";
import { maskRust, parseRust } from "./source.js";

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
		return {
			symbols: files.flatMap((f) => f.decls.map((decl) => decl.symbol)),
			calls: [],
			refs: [],
			imports: importEdges(graph),
			traitImpls: [],
			moduleCalls: [],
		};
	} finally {
		for (const tree of trees) tree.delete();
	}
}
