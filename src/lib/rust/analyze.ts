import type { Parser, Tree } from "web-tree-sitter";
import type { RepoAnalysis } from "../lang-adapter.js";
import { collectDeclarations, type FileDecls } from "./declarations.js";
import { lexRust, repoMacroNames, type Token } from "./lexer.js";
import { maskRust } from "./source.js";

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
				const tree = parser.parse(maskRust(source, tokens, repoMacros).text);
				if (!tree) continue;
				trees.push(tree);
				files.push(collectDeclarations(file, source, tree));
			} catch {
				continue;
			}
		}
		return {
			symbols: files.flatMap((f) => f.decls.map((decl) => decl.symbol)),
			calls: [],
			refs: [],
			imports: [],
			traitImpls: [],
			moduleCalls: [],
		};
	} finally {
		for (const tree of trees) tree.delete();
	}
}
