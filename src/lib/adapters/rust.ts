import { createRequire } from "node:module";
import type { LanguageAdapter } from "../lang-adapter.js";
import { analyzeRust } from "../rust/analyze.js";
import { RUST_REF_KINDS, RUST_SYMBOL_KINDS } from "../symbols.js";

const require = createRequire(import.meta.url);

export async function createRustAdapter(): Promise<LanguageAdapter> {
	const { Parser, Language } = await import("web-tree-sitter");
	await Parser.init();
	const language = await Language.load(
		require.resolve("tree-sitter-rust/tree-sitter-rust.wasm"),
	);
	const parser = new Parser();
	parser.setLanguage(language);

	return {
		extensions: [".rs"],
		capabilities: {
			importExtraction: true,
			callGraph: true,
			symbolIndex: true,
		},
		symbolKinds: RUST_SYMBOL_KINDS,
		referenceKinds: RUST_REF_KINDS,
		// An import needs the module tree of the whole repo, so no file has any on its own.
		async extractImports() {
			return [];
		},
		analyzeRepo: (contents) => analyzeRust(parser, contents),
	};
}
