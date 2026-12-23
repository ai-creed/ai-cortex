// src/lib/call-graph.ts
import fs from "node:fs";
import path from "node:path";
import { getAdapterForFile, adapterSupports } from "./adapters/index.js";
import { ensureAdapters } from "./adapters/ensure.js";
import { extractImports } from "./import-graph.js";
import { functionsFromSymbols } from "./symbols.js";
import {
	buildCFamilyFunctionIndex,
	buildReexportTable,
	buildSymbolIndex,
	findTargetFile,
	knownFilesFor,
	langOf,
	pickUnique,
	resolveCFamilyFallback,
	resolveName,
	resolvePythonTargetFile,
	resolveRefs,
	resolveSpecifier,
} from "./symbol-resolver.js";
import type {
	RawCallSite,
	RawRefSite,
	ImportBinding,
	RepoAnalysis,
} from "./lang-adapter.js";
import type {
	CallEdge,
	FunctionNode,
	ImportEdge,
	ModuleCall,
	RefEdge,
	ReexportRow,
	SymbolNode,
	TraitImplRow,
} from "./models.js";

export { stripTsExt, resolvePythonTargetFile } from "./symbol-resolver.js";

function makeEdge(from: string, to: string, raw: RawCallSite): CallEdge {
	const edge: CallEdge = { from, to, kind: raw.kind };
	if (raw.site) edge.site = raw.site;
	return edge;
}

export function resolveCallSites(
	rawCalls: RawCallSite[],
	allFunctions: FunctionNode[],
	bindingsByFile: Map<string, ImportBinding[]>,
	includesByFile: Map<string, ImportEdge[]>,
	symbols: SymbolNode[] = [],
	reexports: ReexportRow[] = [],
): CallEdge[] {
	const funcsByFile = new Map<string, Map<string, FunctionNode[]>>();
	for (const fn of allFunctions) {
		let fileMap = funcsByFile.get(fn.file);
		if (!fileMap) {
			fileMap = new Map();
			funcsByFile.set(fn.file, fileMap);
		}
		const list = fileMap.get(fn.qualifiedName) ?? [];
		list.push(fn);
		fileMap.set(fn.qualifiedName, list);
	}

	const allFileNodes = new Map<string, FunctionNode[]>();
	for (const fn of allFunctions) {
		const list = allFileNodes.get(fn.file) ?? [];
		list.push(fn);
		allFileNodes.set(fn.file, list);
	}

	const symIdx = buildSymbolIndex(symbols);
	const reexportTable = buildReexportTable(reexports);
	const known = knownFilesFor(symIdx, reexportTable, includesByFile);

	const cIdx = buildCFamilyFunctionIndex(allFunctions);

	const edges: CallEdge[] = [];

	for (const raw of rawCalls) {
		const fromKey = `${raw.callerFile}::${raw.callerQualifiedName}`;
		const bindings = bindingsByFile.get(raw.callerFile) ?? [];

		// Shared resolver first (A5 steps 1 to 4, including aliased re-exports).
		if (symbols.length > 0) {
			const dot = raw.rawCallee.lastIndexOf(".");
			const site =
				dot === -1
					? {
							file: raw.callerFile,
							name: raw.rawCallee,
							enclosingClass: raw.enclosingClass,
						}
					: {
							file: raw.callerFile,
							name: raw.rawCallee.slice(dot + 1),
							receiver: raw.rawCallee.slice(0, dot),
							enclosingClass: raw.enclosingClass,
						};
			const hit = resolveName(
				symIdx,
				site,
				bindings,
				reexportTable,
				includesByFile,
				known,
			);
			if (hit) {
				edges.push(makeEdge(fromKey, hit, raw));
				continue;
			}
		}

		if (langOf(raw.callerFile) === "cfamily") {
			const hit = resolveCFamilyFallback(
				cIdx,
				raw.callerFile,
				raw.rawCallee,
				includesByFile,
			);
			if (hit) {
				edges.push(makeEdge(fromKey, hit, raw));
				continue;
			}
		}

		let resolved = false;

		const dotIndex = raw.rawCallee.indexOf(".");
		if (dotIndex !== -1) {
			const receiver = raw.rawCallee.slice(0, dotIndex);
			const member = raw.rawCallee.slice(dotIndex + 1);
			const binding = bindings.find((b) => b.localName === receiver);
			if (binding) {
				let targetFile: string | null;
				if (langOf(raw.callerFile) === "python") {
					targetFile = resolvePythonTargetFile(
						binding.fromSpecifier,
						raw.callerFile,
						allFileNodes,
						includesByFile,
					);
				} else {
					const specifier = resolveSpecifier(
						binding.fromSpecifier,
						raw.callerFile,
					);
					targetFile = findTargetFile(
						specifier,
						allFileNodes,
						langOf(raw.callerFile),
					);
				}
				if (targetFile && binding.bindingKind === "namespace") {
					const targetFunc = pickUnique(
						funcsByFile.get(targetFile)?.get(member),
					);
					if (targetFunc) {
						edges.push(
							makeEdge(
								fromKey,
								`${targetFile}::${targetFunc.qualifiedName}`,
								raw,
							),
						);
						resolved = true;
					}
				}
			}
			if (!resolved) {
				// Try full qualified name in same file before falling back to ::member.
				// Handles self.method() → ClassName.method where rawCallee = "ClassName.method".
				const sameFileQual = pickUnique(
					funcsByFile.get(raw.callerFile)?.get(raw.rawCallee),
				);
				if (sameFileQual) {
					edges.push(
						makeEdge(
							fromKey,
							`${raw.callerFile}::${sameFileQual.qualifiedName}`,
							raw,
						),
					);
					resolved = true;
				}
			}
			if (!resolved) {
				edges.push(makeEdge(fromKey, `::${member}`, raw));
				resolved = true;
			}
		}

		if (resolved) continue;

		const binding = bindings.find((b) => b.localName === raw.rawCallee);
		if (binding) {
			let targetFile: string | null;
			if (langOf(raw.callerFile) === "python") {
				targetFile = resolvePythonTargetFile(
					binding.fromSpecifier,
					raw.callerFile,
					allFileNodes,
					includesByFile,
				);
			} else {
				const specifier = resolveSpecifier(
					binding.fromSpecifier,
					raw.callerFile,
				);
				targetFile = findTargetFile(
					specifier,
					allFileNodes,
					langOf(raw.callerFile),
				);
			}
			if (targetFile) {
				if (binding.bindingKind === "default") {
					const defaultFunc = allFunctions.find(
						(f) => f.file === targetFile && f.isDefaultExport,
					);
					if (defaultFunc) {
						edges.push(
							makeEdge(
								fromKey,
								`${targetFile}::${defaultFunc.qualifiedName}`,
								raw,
							),
						);
						resolved = true;
					}
				} else {
					const targetFunc = pickUnique(
						funcsByFile.get(targetFile)?.get(binding.importedName),
					);
					if (targetFunc) {
						edges.push(
							makeEdge(
								fromKey,
								`${targetFile}::${targetFunc.qualifiedName}`,
								raw,
							),
						);
						resolved = true;
					}
				}
			}
		}

		if (resolved) continue;

		const sameFile = funcsByFile.get(raw.callerFile);
		if (sameFile) {
			const match = pickUnique(sameFile.get(raw.rawCallee));
			if (match) {
				edges.push(
					makeEdge(fromKey, `${raw.callerFile}::${match.qualifiedName}`, raw),
				);
				continue;
			}
		}

		edges.push(makeEdge(fromKey, `::${raw.rawCallee}`, raw));
	}

	return edges;
}

export type ExtractResult = {
	rawCalls: RawCallSite[];
	rawRefs: RawRefSite[];
	symbols: SymbolNode[];
	functions: FunctionNode[];
	reexports: ReexportRow[];
	bindingsByFile: Map<string, ImportBinding[]>;
};

export async function extractCallGraphRaw(
	worktreePath: string,
	filePaths: string[],
	contentMap?: Map<string, string>,
): Promise<ExtractResult> {
	await ensureAdapters();
	const allSymbols: SymbolNode[] = [];
	const allRawCalls: RawCallSite[] = [];
	const allRawRefs: RawRefSite[] = [];
	const allReexports: ReexportRow[] = [];
	const bindingsByFile = new Map<string, ImportBinding[]>();

	for (const filePath of filePaths) {
		if (!adapterSupports(filePath, "callGraph")) continue;
		const adapter = getAdapterForFile(filePath);
		if (!adapter?.extractCallGraph) continue;

		const content = contentMap?.get(filePath);
		if (contentMap && content === undefined) continue;

		try {
			const result = await adapter.extractCallGraph(
				worktreePath,
				filePath,
				content,
			);
			allSymbols.push(...result.symbols);
			allRawCalls.push(...result.rawCalls);
			allRawRefs.push(...result.rawRefs);
			allReexports.push(...result.reexports);
			if (result.importBindings.length > 0) {
				bindingsByFile.set(filePath, result.importBindings);
			}
		} catch {
			continue;
		}
	}

	return {
		rawCalls: allRawCalls,
		rawRefs: allRawRefs,
		symbols: allSymbols,
		functions: functionsFromSymbols(allSymbols),
		reexports: allReexports,
		bindingsByFile,
	};
}

export const CARGO_FILES: ReadonlySet<string> = new Set([
	"Cargo.toml",
	"Cargo.lock",
]);

// One parse of all files has to fit in the parser's 2 GB of memory and in the heap: more than this keeps less than
// 1.5 times of room on dense code, and an abort of the parser would cost the later indexes of every language.
export const rustLimit = { bytes: 15_000_000 };

/** Rust resolves names across the whole repo, so its files are analyzed together. Needs the adapters loaded. */
export function analyzeRustRepo(
	worktreePath: string,
	filePaths: string[],
	contentMap?: Map<string, string>,
): RepoAnalysis {
	const empty: RepoAnalysis = {
		symbols: [],
		calls: [],
		refs: [],
		imports: [],
		traitImpls: [],
		moduleCalls: [],
	};
	const rustFile = filePaths.find((f) => f.endsWith(".rs"));
	const adapter = rustFile ? getAdapterForFile(rustFile) : null;
	if (!adapter?.analyzeRepo) return empty;

	const contents = new Map<string, string>();
	for (const filePath of filePaths) {
		if (!filePath.endsWith(".rs") && !CARGO_FILES.has(path.basename(filePath)))
			continue;
		try {
			const content = contentMap
				? contentMap.get(filePath)
				: fs.readFileSync(path.join(worktreePath, filePath), "utf8");
			if (content !== undefined) contents.set(filePath, content);
		} catch {
			continue;
		}
	}

	let size = 0;
	for (const [file, content] of contents)
		if (file.endsWith(".rs")) size += Buffer.byteLength(content);
	if (size > rustLimit.bytes) {
		process.stderr.write(
			`ai-cortex: Rust is not indexed: the .rs files hold ${size} bytes, above the limit of ${rustLimit.bytes}\n`,
		);
		return empty;
	}

	try {
		return adapter.analyzeRepo(contents);
	} catch (err) {
		// The index of the other languages is still good, so it is kept.
		process.stderr.write(`ai-cortex: Rust analysis failed: ${String(err)}\n`);
		return empty;
	}
}

export async function extractCallGraph(
	worktreePath: string,
	filePaths: string[],
	contentMap?: Map<string, string>,
): Promise<{
	calls: CallEdge[];
	functions: FunctionNode[];
	symbols: SymbolNode[];
	refs: RefEdge[];
	reexports: ReexportRow[];
	imports: ImportEdge[];
	traitImpls: TraitImplRow[];
	moduleCalls: ModuleCall[];
}> {
	const { rawCalls, rawRefs, functions, symbols, reexports, bindingsByFile } =
		await extractCallGraphRaw(worktreePath, filePaths, contentMap);
	const importEdges = await extractImports(
		worktreePath,
		filePaths,
		filePaths,
		contentMap,
	);
	const includesByFile = new Map<string, ImportEdge[]>();
	for (const edge of importEdges) {
		const list = includesByFile.get(edge.from) ?? [];
		list.push(edge);
		includesByFile.set(edge.from, list);
	}
	const calls = resolveCallSites(
		rawCalls,
		functions,
		bindingsByFile,
		includesByFile,
		symbols,
		reexports,
	);
	const refs = resolveRefs(
		rawRefs,
		symbols,
		bindingsByFile,
		reexports,
		includesByFile,
	);
	// Added after the resolution above, so that no name of another language can resolve to a Rust symbol.
	const rust = analyzeRustRepo(worktreePath, filePaths, contentMap);
	return {
		calls: calls.concat(rust.calls),
		functions: functions.concat(functionsFromSymbols(rust.symbols)),
		symbols: symbols.concat(rust.symbols),
		refs: refs.concat(rust.refs),
		reexports,
		imports: rust.imports,
		traitImpls: rust.traitImpls,
		moduleCalls: rust.moduleCalls,
	};
}
