# Design: Project alias — let a separate clone use a project's memories

- **Date:** 2026-12-09
- **Repo:** ai-cortex
- **Status:** Draft; waiting for the operator's approval
- **Author:** Vu Phan (with Claude)

Lines marked **(my call)** were chosen by the author of this document, not by
the operator.

---

## 1. Context and problem

ai-cortex identifies a project by the path of its git folder.
`resolveRepoIdentity` (`src/lib/repo-identity.ts`) returns two keys:

- `repoKey`, a hash of the `git rev-parse --git-common-dir` path. It selects
  the project's folder in the cache, which holds the memories.
- `worktreeKey`, a hash of the checkout's top-level path. It selects that
  checkout's own code index inside the project's folder.

A git worktree shares its repo's git folder, so it gets the same `repoKey`
and sees the project's memories. A separate clone has its own git folder, so
ai-cortex treats it as an unrelated project with no memories.

desmondos (the coding factory) triages issues in a clone it owns, kept apart
from the operator's checkout on purpose. Its triage sessions therefore cannot
recall the project's memories, and ai-cortex is switched off there. This was
found in a live check on 2026-12-09.

## 2. Goals, non-goals, anti-goals

**Goal.** A caller can tell one ai-cortex process: "treat folder A as the
same project as folder B". Folder A then reads and writes B's memories and
keeps a code index of its own files.

**Non-goals.**

- A persistent alias registry or a CLI command to manage aliases.
- Deriving identity from the git remote URL.
- Checking that A and B really are the same repository. A shallow or sparse
  clone may not have the history to prove it **(my call)**.
- The desmondos side (section 6).

**Anti-goals.** These make the change a failure even if it works:

- Any change in behaviour when the variable is not set. This is the
  operator's stated condition.
- A repository's own content being able to claim another project's
  memories.
- A bad alias being ignored without an error, so a caller believes it has
  memories when it does not. "Bad" means the cases listed in 4.3. A key that
  matches no folder is not one of them (4.2).
- ai-cortex writing into either folder. The existing no-write rule holds.

## 3. Approaches

- **An environment variable read by `resolveRepoIdentity`.** Chosen by the
  operator. Nothing persists, only the process that sets it is affected, and
  with it unset the function runs the code it runs today.
- **An alias file in the cache, managed by a CLI command.** More general,
  but it adds a command, a file format and state that every lookup reads.
  Too much surface for "must not change current behaviour".
- **A marker file inside the clone.** Dropped: a repo's content could claim
  another project's memories.
- **Identity from the git remote URL.** Dropped: it changes the key of every
  existing project and needs a migration.

## 4. Design

### 4.1 The variable

`AI_CORTEX_PROJECT_ALIAS` holds a JSON object **(my call: name and format)**.
Each key is a folder to alias and each value is the folder of the project it
belongs to:

    AI_CORTEX_PROJECT_ALIAS='{"/Users/me/.local/share/desmondos/clones/ai-whisper":"/Users/me/Dev/ai-whisper"}'

JSON avoids a separator that could appear in a path, and allows several
aliases in one process.

- Unset, empty or only whitespace: no alias. This is today's behaviour.
- Both paths must be absolute.

### 4.2 Resolution

`resolveRepoIdentity(inputPath)` is the only place identity is derived, and
every caller goes through it (MCP server, CLI, indexer, rehydrate, suggest,
hooks). Resolution changes there and nowhere else. The only other code
changes are:

- the six callers that hide or misreport identity errors today (4.4);
- `withRepoIdentity` in the MCP server, which gives the store migration the
  target's folder (4.5);
- the store migration in `src/lib/cache-store-migrate.ts`, which has a new
  `keepIndexes` option (4.5);
- `src/lib/store-merge.ts`, a new file the migration uses to merge an old
  store into one that is in use (4.5);
- `reconcileStore` and `readManifest`, which treat memories and manifest
  lines added by the alias migration specially (4.5). In a store that never
  had such a migration they give the same results as before;
- `src/lib/project-alias.ts`, a new file that parses the variable (4.3);
- `src/lib/models.ts`, which defines `ProjectAliasError` and the
  `aliasTargetPath` field, and lets both identity errors carry a cause;
- `src/lib/index.ts`, which exports `ProjectAliasError` (4.3).

The steps are:

1. Derive the identity exactly as today.
2. If the variable is unset, return it. No other code runs.
3. Otherwise parse and validate the whole value (4.3), then compare the
   folder's top-level path with every alias key. Both sides are compared as
   real paths, so `/tmp` and `/private/tmp` match. A key whose real path
   cannot be resolved, for example because the folder does not exist, does
   not match and is not an error.
4. No key matches: return the identity from step 1, unchanged.
5. One or more keys match: derive the target folder's identity the normal
   way, with no alias applied to the target, and return:
   - `repoKey`: the target's;
   - `worktreeKey`: the aliased folder's own, from step 1;
   - `worktreePath` and `gitCommonDir`: the aliased folder's own, from
     step 1;
   - `aliasTargetPath`: the target folder's top-level path. It is set only
     when an alias applies. The store migration uses it (4.5).

A path inside an aliased folder resolves to that folder's top level, so it
matches too.

Targets are never aliased themselves, so there are no chains and no loops.

**Keys that do not exist (my call).** One value can list several clones, and
some may not be created yet or may have been removed. Failing on them would
break lookups in unrelated folders. The cost is that a mistyped key is not
reported: it looks the same as an alias for some other folder.

**Several keys for one folder (my call).** Two different keys can have the
same real path, for example a symlink and the folder it points to. All
matching keys are evaluated, so their order never matters:

- every target resolves to the same `repoKey`: the alias applies;
- the targets resolve to different `repoKey`s: error (4.3);
- any of the targets is invalid: error (4.3).

A conflict between keys that do not match the current folder is not checked,
the same as a target. The same key text written twice in the JSON is not
detected: `JSON.parse` keeps the last one.

### 4.3 Errors

Each of these throws `ProjectAliasError`, a new subclass of
`RepoIdentityError`, with a message that names `AI_CORTEX_PROJECT_ALIAS`.
Callers that handle `RepoIdentityError` keep working, and a caller can tell
a bad alias from a folder that is not a git repository:

- the value is not valid JSON, or not an object of string to string;
- a key or a value is not an absolute path;
- a key that matched points at a target that does not exist or is not a
  git repository;
- several keys match the folder and their targets are different projects.
  The message names the conflicting keys.

A malformed value is an error for every identity lookup in that process, not
only for aliased folders **(my call)**. Targets, and conflicts between them,
are checked only for keys that match. A folder that is not a git repository
fails in step 1 with today's error, before the variable is read.

### 4.4 Where the errors are seen

Every other caller already lets the error through: MCP tools return it as a
tool error (`isError`), and CLI commands print it and exit non-zero. Six
callers catch every identity error and either carry on or report the wrong
cause. They must handle `ProjectAliasError` separately, and keep today's
behaviour for every other error **(my call)**:

| Caller | Today | With a bad alias |
|---|---|---|
| Edit-time hook (`memory/cli/surface-hook.ts`) | allows the edit, says nothing | still allows the edit and exits 0, with the same `permissionDecision` as today; `additionalContext` carries the error message |
| Session-start rules (`memory/cli/list-workflow-rules.ts`) | prints an empty result, exits 0 | `hook` format: exits 0, `additionalContext` carries the error message; `text` and `json` formats: the message on stderr, exit 1 |
| Library registration (`library/source-registry.ts`) | registers the folder as a plain directory | fails and registers nothing |
| `library_search` in the MCP server | searches without a current project | returns a tool error |
| `search_history` (`handleSearchHistory` in the MCP server) | returns normal text saying "not in a git repo", with no `isError` | lets the error through, so the tool returns a tool error with the alias message and without the "not in a git repo" text |
| `history` and `memory` CLI commands (`resolveRepoKeyOrExit` in `cli.ts`) | print "not in a git repo" on stderr, exit 1 | print the alias message on stderr without the "not in a git repo" text, exit 1 |

The hooks use `additionalContext` because it is the field that reaches the
agent. The message says the alias is wrong and that project memories are not
available. The edit-time hook repeats it on each edit: the file that records
what was already shown is stored by `repoKey`, and here there is none. When
`AI_CORTEX_SURFACE=0`, or the tool call edits no file, the hook returns
before it looks up the identity and stays silent, as today.

The key lookups used only for usage statistics in the MCP server
(`rkFromPath`, `rkFromWorktree`, `rkFromOptionalWorktree`) still return
`null` on any error. Statistics must not fail a tool call. `library_search`
also uses one of them for its real work, so it needs its own lookup there.

### 4.5 What follows from an alias

The two bullets on the first-use store migration describe code that had to
change. The others are consequences that needed no extra code. The spec
states them all so nobody is surprised:

- The aliased folder's code index is stored in the target project's cache
  folder under its own `worktreeKey`, the same as a git worktree's.
- Memory reads and writes from the aliased folder go to the target project.
  A caller that wants read-only access must enforce that itself.
- Anything else keyed by `repoKey` (history, stats, the startup reconcile of
  the memory store) treats the aliased folder as part of the target project.
- The startup reconcile (`reconcileStore`) works on memory files only. It
  does not touch code indexes, so it does not remove the aliased folder's
  index. Checked in the code on 2026-12-09.
- The first-use store migration (`runRepoKeyMigrationIfNeeded` in
  `cache-store-migrate.ts`) would have moved the wrong store, because it
  looked for old stores by the aliased folder's names. `withRepoIdentity`
  now passes it the target's folder (`aliasTargetPath`).
- The migration deletes the project's cache folder, with any indexes in it,
  in one case: it finds a populated old store and the project's own store is
  empty (no memories, captured sessions or extractor runs). With an alias
  (`keepIndexes`, `moveStoreInto`) the folder stays in place and the old
  store's contents are moved into it:
  - Index files, their sequence locks and builds in progress are never
    touched, so an index can be built or published at any point during the
    migration. No lock is shared with index writers.
  - Index files in the old store are not carried over. They are rebuilt on
    the next lookup if they are needed.
  - Nothing in the project's store is moved, replaced or deleted, because the
    memory CLI, the hooks and session capture write to it without taking the
    migration lock. A folder the project does not have yet is put in place
    with one rename. An existing `memory` or `history` folder is merged into
    (`src/lib/store-merge.ts`).
  - Memory rows are copied in one SQLite transaction, which waits for a write
    in progress. Memories written before, during and after the move are
    recalled together with the old ones.
  - Where both stores have their own version (the same memory or session id,
    `memory/config.json`, a memory type defined differently, or a `stats` or
    `adoption` folder), the project's version stays and the old one is
    quarantined. This is decided by the files: a memory file the project has
    keeps the old row, history and vector of that id out of the index, even if
    the project's row is not written yet. A session the project has keeps its
    own manifest entry.
  - Every other file in the old `memory` and `history` folders is moved or
    quarantined, except temporary files and ones that can be rebuilt.
  - `reconcileStore` can run at the same time. The merge records the ids it
    adds in a `merged_memories` table, in the same transaction as the rows.
    For those ids only, reconcile checks that the file is really gone before
    it deletes the row, and does not index a file whose row the merge has just
    added. All other memories are reconciled as before, also when another
    process records one meanwhile: its row can be removed until the next
    reconcile, as today. If reconcile indexes a moved file first, the merge
    still adds the old history, dismissals and usage counts.
  - Manifest lines added by the merge are marked `merged`. A line written by a
    session capture always wins over a marked one, in any order. If the
    project has sessions but no manifest, the merge lists them too, because
    search stops scanning the folders once a manifest exists.
  - Memory vectors have no lock. The merge checks its result and retries, but a
    write at the same moment can still drop a vector. The memory itself and
    text search are not affected.
  - The old store is first renamed into the project's folder. If the move
    stops half way, the next migration call finishes it, with or without an
    alias.

  Without an alias it behaves as before. So if the target's own first
  migration runs in a process without the variable, and that case applies, it
  still drops the clone's index, and the next lookup in the clone rebuilds it.
- `stats/query.ts` (`cacheMeta`) shows the name and path of the newest index
  in the project's folder. That can be the clone's, as it can be a git
  worktree's today. No change.
- The graph server does not have the variable unless it is started with it.
  If it picks the clone's index, its suggest endpoint resolves the clone
  under the clone's own key. No change.

### 4.6 Proof that nothing changes when the variable is unset

- A test fixes the expected `repoKey` and `worktreeKey` for a plain checkout
  and for a git worktree, computed from their paths, and asserts them with
  the variable unset.
- The same test asserts them with the variable set to an alias for some
  other folder.
- The existing test suite passes with no test edited.

## 5. Testing

Tests are written first. Unit tests on `resolveRepoIdentity` with temporary
git repositories:

- unset, empty and whitespace values give today's identity;
- an aliased clone gets the target's `repoKey` and keeps its own
  `worktreeKey`, `worktreePath` and `gitCommonDir`;
- a sub-folder of an aliased clone resolves the same way;
- a folder that is not aliased is unaffected while an alias is set;
- a symlinked path matches its real path;
- a key that does not exist is ignored: an unrelated folder gets today's
  identity, and a second, matching key still applies;
- two keys with the same real path and the same target project apply the
  alias;
- two keys with the same real path and different target projects throw, in
  both key orders; an unrelated folder is unaffected by the same value;
- two keys with the same real path, one with an invalid target, throw;
- a target is not aliased even when it is also listed as a key;
- each error in 4.3, as a `ProjectAliasError`.

Tests for the callers in 4.4, each with a malformed value and with a matched
key whose target is invalid:

- the edit-time hook exits 0 and prints an allow response with the message in
  `additionalContext`, for a Claude edit tool (with `permissionDecision`) and
  for `apply_patch` (without it);
- the session-start command exits 0 with the message in `hook` format, and
  exits 1 with the message on stderr in `text` and `json` formats;
- library registration fails and leaves the source list unchanged;
- `library_search` returns a tool error;
- `search_history`, called through the registered MCP tool, returns a result
  with `isError` set, whose text names `AI_CORTEX_PROJECT_ALIAS` and does not
  say "not in a git repo";
- a `history` and a `memory` CLI command exit 1, with the same two conditions
  on stderr;
- with the variable unset, in a folder that is not a git repository, all six
  callers behave as they do today. For `search_history` that is the normal
  "not in a git repo" text without `isError`.

One integration test through the MCP server: a memory recorded in a project
is recalled from an aliased clone, and `suggest_files` on the clone returns
the clone's files.

Tests for the store migration (4.5):

- a migration started from the clone moves the target's old store and leaves
  an old store with the clone's name where it is;
- with an alias, indexes that exist before the migration survive it byte for
  byte, the clone's and the target's;
- with `keepIndexes`, an old store with a WAL-mode memory database is moved,
  its row can still be read, and the index is kept;
- without `keepIndexes`, existing indexes are dropped as before;
- with `keepIndexes`, existing indexes survive when the old store is busy and
  is quarantined;
- with `keepIndexes`, an index survives with its sequence number when the
  migration runs, in another process, while the index is being built or
  published, and when it is published in the middle of the migration;
- an index file in the old store does not replace the project's own;
- a move that stops half way is finished by the next call;
- a memory written while the migration runs is recalled together with the old
  ones, whether the writer opened the store before or during the migration,
  and also when its transaction is still open in another process;
- an old memory with the same id as one in the project is quarantined, and is
  not indexed when the project's row is not written yet;
- a reconcile that listed the files before the migration does not drop the old
  memories, and one that indexes a moved file first does not lose its history;
- the old `memory/config.json` is moved, or quarantined if the project has one;
- a session both stores have keeps the project's manifest entry, also when its
  capture writes the line just before the merge writes the old one;
- the project's sessions stay searchable when it had no manifest;
- without an alias, a reconcile treats a memory recorded while it runs the same
  as before this change;
- trashed memories stay trashed and custom memory types stay registered;
- an old session and one captured during the migration are both listed;
- a `stats` or `adoption` folder created just before the old one is moved in
  does not fail the migration.

## 6. Out of scope: the desmondos side

A separate, small change in desmondos once this is released:

- an optional path to the operator's checkout per project;
- its ai-cortex proxy sets `AI_CORTEX_PROJECT_ALIAS` for the clone;
- ai-cortex is switched back on for triage, and a replay run compares triage
  with and without it.

desmondos needs a released ai-cortex. The release is the operator's step,
through `scripts/release.sh`.

## 7. Left to the builder

- Whether to parse the variable once per process or on each call. It must
  not change the result.
- Where the new tests live among the existing test files.
- One line in the reference docs for the variable. It must say that a key
  that does not exist is ignored.
