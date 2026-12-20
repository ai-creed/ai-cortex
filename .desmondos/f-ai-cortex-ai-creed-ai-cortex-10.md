Issue: https://github.com/ai-creed/ai-cortex/issues/10

Only the files listed under the heading `## Scope` may change. Nothing inside another section adds to that list.

## Task

The by-id MCP memory tools in src/mcp/server.ts only open the project store. get_memory (line 892) uses `openRetrieve(repoKey)`. update_memory (1103), update_scope (1138), deprecate_memory (1172), restore_memory (1201) and confirm_memory (1474) use `openLifecycle(repoKey, …)`, and audit_memory (1011) uses `openRetrieve(repoKey)`. A memory recorded with `globalScope: true` lives in the "global" store (`GLOBAL_REPO_KEY`), so every one of these tools answers `memory not found: <id>` for a global id. That error comes from `getMemory` in src/lib/memory/retrieve.ts:29. Because of this, `bumpGetCount` never runs for global memories and their `get_count` stays at 0. get_memory also calls `appendGetEvent(repoKey, …)`, so even a fixed lookup would log the use against the project store. The fix: when an id is not in the project store, these tools fall back to the global store, and get_memory logs its get event against the store that actually holds the memory.

## Approved approach

In src/mcp/server.ts, add a module-level helper `async function resolveMemoryStoreKey(repoKey: string, id: string): Promise<string>`:
1. Open `openRetrieve(repoKey)`. If `rh.index.getMemory(id)` is truthy, close the handle and return `repoKey`. Close it in a `finally`.
2. Otherwise run `await maybeReconcile(GLOBAL_REPO_KEY)`, the same call record_memory makes before using the global store. Then open `openRetrieve(GLOBAL_REPO_KEY)`. If `getMemory(id)` is truthy there, close it and return `GLOBAL_REPO_KEY`.
3. Otherwise return `repoKey`, so the existing `memory not found` error and the `isError` result stay the same for unknown ids.

Call it inside the existing `withRepoIdentity(...)` / `withReconcileForRepoKey(repoKey, ...)` callbacks as `const storeKey = await resolveMemoryStoreKey(repoKey, p.id);`. Then:
- get_memory: use `openRetrieve(storeKey)` and `appendGetEvent(storeKey, {...})`. Leave the rest as it is.
- audit_memory: use `openRetrieve(storeKey)`.
- update_memory, update_scope, deprecate_memory, restore_memory, confirm_memory: use `openLifecycle(storeKey, { agentId: "mcp" })`.

Do not add new input parameters. Leave all other tools unchanged: list/search/trash/pin/merge/link and the rest.

In tests/unit/mcp/memory-tools.test.ts, add a `describe("MCP by-id tools fall back to global store", ...)` block. Use the existing helpers (`makeClient`, `repoRoot`, `repoKey`, the AI_CORTEX_CACHE_HOME tmp setup). Create a global memory either with `record_memory` and `globalScope: true` through the client, as in the existing test at lines 453–493, or with `openLifecycle("global", …)` plus `createMemory`. Then add these tests:
(a) `get_memory` with `{ worktreePath: repoRoot, id }` gives no `isError`, `parsed.frontmatter.id === id`, and afterwards `openRetrieve("global").index.getMemory(id)` has `get_count` 1.
(b) `update_memory` with a new body succeeds ("ok"), and the global record reflects the change.
(c) `deprecate_memory` and then `restore_memory` both succeed, and the status in the global index is `deprecated` and then `active` again.
(d) `confirm_memory` on a global memory with status `candidate` (create it with `source: "extracted"`, or whatever makes it a candidate in createMemory) succeeds and its status becomes `active`. If a global candidate cannot be created simply, check only that the call no longer returns `memory not found`.
(e) `audit_memory` on the global id returns a non-empty array.
Keep the existing `get_memory` nonexistent-id test passing; it must still return `isError`.

## Scope

- `src/mcp/server.ts`
- `tests/unit/mcp/memory-tools.test.ts`

## Acceptance checks

- `npx vitest run tests/unit/mcp/memory-tools.test.ts` passes, including the new global-fallback tests.
- Calling `get_memory` through the MCP client on an id created with `record_memory` and `globalScope: true` returns the record instead of `memory not found`, and the global index row's `get_count` goes from 0 to 1.
- `update_memory`, `deprecate_memory`, `restore_memory`, `update_scope` and `confirm_memory` on a global id return `ok`, and the change shows in `openRetrieve("global")`.
- `get_memory` with a nonexistent id still returns `isError: true`.
- In src/mcp/server.ts, get_memory calls `appendGetEvent` with the key of the store that holds the memory, not always `repoKey`.
- `npx vitest run tests/unit/mcp tests/integration/mcp-server.test.ts tests/integration/get-event-session.test.ts` still passes.
