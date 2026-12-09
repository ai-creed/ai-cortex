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
  memories when it does not.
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
hooks). The change lives there and nowhere else.

1. Derive the identity exactly as today.
2. If the variable is unset, return it. No other code runs.
3. Otherwise compare the folder's top-level path with each alias key. Both
   sides are compared as real paths, so `/tmp` and `/private/tmp` match.
4. No key matches: return the identity from step 1, unchanged.
5. A key matches: derive the target folder's identity the normal way, with
   no alias applied to the target, and return:
   - `repoKey`: the target's;
   - `worktreeKey`: the aliased folder's own, from step 1;
   - `worktreePath` and `gitCommonDir`: the aliased folder's own, from
     step 1.

A path inside an aliased folder resolves to that folder's top level, so it
matches too.

Targets are never aliased themselves, so there are no chains and no loops.

### 4.3 Errors

Each of these throws `RepoIdentityError` with a message that names
`AI_CORTEX_PROJECT_ALIAS`:

- the value is not valid JSON, or not an object of string to string;
- a key or a value is not an absolute path;
- the key that matched points at a target that does not exist or is not a
  git repository.

A malformed value is an error for every lookup in that process, not only for
aliased folders, so the mistake is seen at once **(my call)**. A target is
checked only when its key matches.

### 4.4 What follows from an alias

These are consequences, not extra work. The spec states them so nobody is
surprised:

- The aliased folder's code index is stored in the target project's cache
  folder under its own `worktreeKey`, the same as a git worktree's.
- Memory reads and writes from the aliased folder go to the target project.
  A caller that wants read-only access must enforce that itself.
- Anything else keyed by `repoKey` (history, stats, the startup reconcile of
  the memory store) treats the aliased folder as part of the target project.
- The startup reconcile (`reconcileStore`) works on memory files only. It
  does not touch code indexes, so it does not remove the aliased folder's
  index. Checked in the code on 2026-12-09.

### 4.5 Proof that nothing changes when the variable is unset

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
- a target is not aliased even when it is also listed as a key;
- each error in 4.3.

One integration test through the MCP server: a memory recorded in a project
is recalled from an aliased clone, and `suggest_files` on the clone returns
the clone's files.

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
- One line in the reference docs for the variable.
- To check: that no stats or migration code misbehaves when a project's
  cache folder holds an index whose checkout is not one of the project's
  git worktrees. `cache-store-migrate.ts` and `stats/query.ts` list that
  folder.
