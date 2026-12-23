// src/lib/index.ts
export { indexRepo, getCachedIndex } from "./indexer.js";
export { rehydrateRepo } from "./rehydrate.js";
export type { RehydrateOptions, RehydrateResult } from "./rehydrate.js";
export { suggestRepo } from "./suggest.js";
export type {
	SuggestOptions,
	SuggestItem,
	DeepSuggestItem,
	SuggestResult,
	FastSuggestResult,
	DeepSuggestResult,
} from "./suggest.js";
export { RepoIdentityError, ProjectAliasError, IndexError } from "./models.js";
export type {
	RepoCache,
	RepoIdentity,
	PackageMeta,
	FileNode,
	ImportEdge,
	DocInput,
	CallEdge,
	FunctionNode,
	BlastHit,
} from "./models.js";
export { queryBlastRadius } from "./blast-radius.js";
export type {
	Unproved,
	UnprovedCaller,
	UnprovedReason,
} from "./blast-unproved.js";
export type {
	BlastExtra,
	BlastRadiusResult,
	BlastTier,
	Implementation,
} from "./blast-radius.js";
export { extractCallGraph } from "./call-graph.js";
export type {
	LangAdapter,
	FileExtractionResult,
	RawCallSite,
	ImportBinding,
} from "./lang-adapter.js";
