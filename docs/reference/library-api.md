# Library API Reference

Use this page when embedding ai-cortex's structural indexing layer in Node.js code.

The public library API currently covers indexing, rehydration, file suggestion, call graph extraction, and blast-radius analysis. History and memory are not public library APIs; use the CLI or MCP tools for those.

## Install

From npm:

```bash
npm install ai-cortex
```

For local development against the repository:

```bash
pnpm add github:ai-creed/ai-cortex
```

## Imports

```ts
import {
	indexRepo,
	getCachedIndex,
	rehydrateRepo,
	suggestRepo,
	queryBlastRadius,
	extractCallGraph,
} from "ai-cortex";
```

Common exported types:

```ts
import type {
	RepoCache,
	RehydrateResult,
	SuggestOptions,
	SuggestResult,
	FastSuggestResult,
	DeepSuggestResult,
	BlastRadiusResult,
	CallEdge,
	FunctionNode,
	LangAdapter,
} from "ai-cortex";
```

## `indexRepo(repoPath)`

Build or refresh the structural cache for a git repository.

```ts
const cache = await indexRepo("/path/to/repo");

console.log(cache.files.length);
console.log(cache.functions.length);
console.log(cache.calls.length);
```

Returns `Promise<RepoCache>`.

The cache includes:

- files and hashes
- docs
- package metadata
- imports
- functions
- call edges
- symbols and references

## `getCachedIndex(repoPath, options?)`

Load an existing cached index when available. Returns `Promise<RepoCache | null>`: the same data that `indexRepo` returned, or `null` when nothing is stored for the current commit. Uncommitted changes since then are not noticed.

Use this when you explicitly want cached structural data and do not need a fresh index.

Options:

```ts
type ReadOptions = {
	nav?: boolean; // false leaves `symbols`, `refs` and `reexports` empty, which is faster; true by default
};
```

## `rehydrateRepo(repoPath, options?)`

Load cache with freshness detection and generate a rehydration briefing.

```ts
const result = await rehydrateRepo("/path/to/repo");

console.log(result.cacheStatus);
console.log(result.briefingPath);
console.log(result.cache.files.length);
```

Options:

```ts
type RehydrateOptions = {
	stale?: boolean;
	notice?: string | null;
};
```

Returns:

```ts
type RehydrateResult = {
	briefingPath: string;
	cacheStatus: "fresh" | "reindexed" | "stale";
	cache: RepoCache;
};
```

When the status is `fresh` or `stale`, `symbols`, `refs` and `reexports` of this `cache` are empty, because the briefing does not need them. Use `getCachedIndex` for a cache that has them.

## `suggestRepo(repoPath, task, options?)`

Rank files by relevance to a task.

```ts
const result = await suggestRepo(
	"/path/to/repo",
	"authentication middleware",
	{
		mode: "deep",
		from: "src/server.ts",
		limit: 5,
	},
);
```

Options:

```ts
type SuggestOptions = {
	from?: string;
	limit?: number;
	stale?: boolean;
	mode?: "fast" | "deep" | "semantic";
	poolSize?: number;
	verbose?: boolean;
};
```

Modes:

| Mode | Use |
|---|---|
| `fast` | Path, symbol, import, and call graph ranking |
| `deep` | Adds trigram fuzzy matching and content snippets |
| `semantic` | Uses local embeddings for conceptual path matching |

The library default is `fast`. The MCP `suggest_files` tool defaults to deep ranking.

## `queryBlastRadius(target, calls, functions, options?, extra?)`

Run a synchronous reverse call-graph traversal from a target function or method.

```ts
const cache = await indexRepo("/path/to/repo");

const result = queryBlastRadius(
	{ qualifiedName: "loadConfig", file: "src/config.ts" },
	cache.calls,
	cache.functions,
	{ maxHops: 3 },
	cache,
);

console.log(result.totalAffected);
console.log(result.confidence);
console.log(result.unprovedCallers?.entries);
```

`extra` is optional, and the `RepoCache` from `indexRepo` or `getCachedIndex` can be passed as it is. A cache whose `symbols` and `refs` were left out, such as the one from `rehydrateRepo`, misses callers:

```ts
type BlastExtra = Pick<RepoCache, "symbols" | "refs" | "imports" | "traitImpls" | "moduleCalls"> & {
	worktreePath?: string; // needed for the `text` of unproved entries
};
```

Without it the result has no `unprovedCallers`, `implementations` or `externalTraits`, and no `callersViaTrait`. For a Rust target, the calls that are not proved and would have been listed via a trait are then counted in `unresolvedEdges`. Its `confidence` also rests on the calls alone: a Rust target that implements a trait from outside the repo, that is a struct or an enum variant, or that does not exist can give no callers and `full`. Pass the cache.

Target format:

```ts
{
	qualifiedName: "Class.method",
	file: "src/file.ts"
}
```

Returns:

```ts
type BlastRadiusResult = {
	target: {
		qualifiedName: string;
		file: string;
		exported: boolean;
		range?: Range; // with `extra`, for a Rust target that is no function or method
	};
	totalAffected: number;
	unresolvedEdges: number;
	confidence: "full" | "partial";
	tiers: BlastTier[];
	overloadCount?: number;
	callersViaTrait?: { totalAffected: number; tiers: BlastTier[] }; // Rust only
	unprovedCallers?: {
		total: number;
		entries: Array<{
			qualifiedName?: string;
			file: string;
			callSite?: Range;
			text?: string;
			reason: "unknown target" | "passed by name" | "module scope" | "shared name";
		}>;
	};
	implementations?: Array<{ qualifiedName: string; file: string }>; // Rust only
	externalTraits?: string[]; // Rust only
};

type BlastTier = {
	hop: number;
	label: string;
	hits: Array<{
		qualifiedName: string;
		file: string;
		hop: number;
		exported: boolean;
		via?: string; // the trait method, in `callersViaTrait`
	}>;
};
```

What the lists mean is described under [`blast_radius`](./mcp-tools.md#blast_radius).

## `extractCallGraph(...)`

Lower-level call graph extraction utility used by the indexer.

Most consumers should use `indexRepo` and then inspect `cache.calls` and `cache.functions` rather than calling this directly.

## Core Types

```ts
type RepoCache = {
	schemaVersion: string;
	repoKey: string;
	worktreeKey: string;
	worktreePath: string;
	indexedAt: string;
	fingerprint: string;
	dirtyAtIndex?: boolean;
	indexSeq: number;
	contentFingerprint: string;
	packageMeta: PackageMeta;
	entryFiles: string[];
	files: FileNode[];
	docs: DocInput[];
	imports: ImportEdge[];
	calls: CallEdge[];
	functions: FunctionNode[];
	symbols: SymbolNode[]; // empty in a cache that was read without them
	refs: RefEdge[]; // the same
	reexports: ReexportRow[]; // the same
	traitImpls?: TraitImplRow[]; // Rust only
	moduleCalls?: ModuleCall[]; // Rust only
};
```

```ts
type CallEdge = {
	from: string;
	to: string; // a symbols key, or "::name" when the target could not be settled
	kind: "call" | "new" | "method";
	site?: Range; // where the call is, in the file of `from`
	// Set for Rust only.
	fromDef?: number; // which of several definitions under one key makes the call
	toDef?: number; // which one is called; 0 when that is not known
	traitDispatch?: boolean; // the call goes to a trait's method
};
```

```ts
type FunctionNode = {
	qualifiedName: string;
	file: string;
	exported: boolean;
	isDefaultExport: boolean;
	line: number;
	isDeclarationOnly?: boolean;
};
```

## Error Types

The library exports:

```ts
RepoIdentityError
ProjectAliasError
IndexError
```

Use `RepoIdentityError` for invalid or non-git paths. Use `ProjectAliasError`, a subclass of `RepoIdentityError`, for a bad [`AI_CORTEX_PROJECT_ALIAS`](./config.md#project-alias) value. Use `IndexError` for indexing, parsing, and command-level failures.

## Boundary

The library API is intentionally smaller than the CLI and MCP surfaces.

Use CLI or MCP for:

- session history capture
- `search_history`
- memory recall and lifecycle operations
- memory extraction and cleanup
- prompt guide installation
- stats dashboard

## Related Docs

- [CLI reference](./cli.md): command-line surface.
- [MCP tools](./mcp-tools.md): agent-facing tool surface.
- [Language support](./language-support.md): parser-backed language coverage and call graph limits.
- [Benchmarking](./benchmarking.md): performance and ranking-quality benchmark suites.
- [Architecture overview](../architecture/overview.md): where the library fits.
- [Storage reference](./storage.md): cache layout and derived state.
