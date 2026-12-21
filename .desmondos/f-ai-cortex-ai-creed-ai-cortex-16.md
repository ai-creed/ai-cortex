Issue: https://github.com/ai-creed/ai-cortex/issues/16

Only the files listed under the heading `## Scope` may change. Nothing inside another section adds to that list.

## Task

When `ai-cortex history capture` runs as a Claude Code SessionEnd/PreCompact hook (a JSON payload on stdin, so `hookMode` is true) from a folder that is not a git repo, it fails. In `src/cli.ts` (around lines 766-780), the `capture` case catches the `resolveRepoIdentity(cwd)` failure and falls back to `resolveRepoKeyFromFlagOrCwd`. That calls `resolveRepoKeyOrExit` (lines 472-487), which writes `history: not in a git repo (...). Use --repo-key to override.` to stderr and exits with code 1. Claude reports this as a failed hook, which adds noise to scheduled-job logs. Ending a session outside a repo is normal. In hook mode the command should exit 0 quietly, printing the usual `{"continue":true}`. It should also respect `memory.ignoreWorktreePrefixes`, the same way `src/lib/memory/extract.ts:118` already does. Non-hook (manual CLI) behaviour stays as it is.

## Approved approach

In `src/cli.ts`, in the `history` → `capture` case:
1. In the `else` branch (no `--repo-key` flag), change the `catch` around `resolveRepoIdentity(cwd)`. If `hookMode` is true and the caught error is not a `ProjectAliasError`, do three things: optionally write a debug line to stderr only when `process.env.AI_CORTEX_DEBUG` is set (keep it short, e.g. `ai-cortex: history capture skipped: not in a git repo`); write `JSON.stringify({ continue: true }) + "\n"` to stdout; then `break` out of the case so the process exits 0. If `hookMode` is false, or the error is a `ProjectAliasError`, keep the current fallback `repoKey = await resolveRepoKeyFromFlagOrCwd(rest, cwd);` so the manual CLI error and the alias error are unchanged.
2. After the repo resolves (both branches) and before the `!sessionId || !transcript` usage check, add the ignore-prefix check, in hook mode only:
   - `const { loadMemoryConfig } = await import("./lib/memory/config.js"); const cfg = await loadMemoryConfig(repoKey);`
   - `const origin = worktreePath ?? cwd;`
   - If `cfg.ignoreWorktreePrefixes.some((p) => origin.startsWith(p))`, write `{"continue":true}` to stdout and `break`, with no capture.
   This matches the `extract.ts:118` check, which compares `worktreePath` against the prefixes. Do not apply this check in non-hook mode.
3. Tests, in `tests/integration/history-hook.test.ts`:
   - The default prefixes are `["/tmp/", "/private/tmp/"]`, and on Linux `os.tmpdir()` is `/tmp`. So the existing test "installed command captures via stdin hook JSON + git repoKey auto-discovery" must first write `path.join(home, ".config", "ai-cortex", "config.json")` containing `{"memory":{"ignoreWorktreePrefixes":[]}}`. Otherwise capture would now be skipped. `HOME` is set to `home`, so `os.homedir()` picks this file up.
   - Add a test: make a non-git dir with `fs.mkdtempSync(path.join(os.tmpdir(), "ai-cortex-history-hook-nonrepo-"))`. Run `runCli(["history","capture"], { cwd: dir, input: JSON.stringify({ session_id: "nonrepo-sess" }) })`. Assert that it does not throw (exit 0) and that `JSON.parse(out)` equals `{ continue: true }`. Clean up the dir.
   - Add a test: set up a git repo via `setupGitRepo()` and realpath it. Write the user config with `ignoreWorktreePrefixes: [repoCwd]`, then place the transcript with `placeTranscriptForHookSim`. Run the hook with stdin `{session_id}`. Assert the output is `{ continue: true }` and that the `session.json` path (built as in the existing test from `resolveRepoIdentity(repoCwd).repoKey`) does NOT exist.
   - Keep the existing `tests/integration/history-cli.test.ts` "errors when no --repo-key and cwd is not a git repo" test as it is. It covers the non-hook path, which keeps failing.

## Scope

- `src/cli.ts`
- `tests/integration/history-hook.test.ts`

## Acceptance checks

- `npm run build && npx vitest run tests/integration/history-hook.test.ts tests/integration/history-cli.test.ts` passes.
- Running `node dist/src/cli.js history capture` with stdin `{"session_id":"x"}` from a non-git directory exits with code 0, prints `{"continue":true}` to stdout, and writes no `history: not in a git repo` message to stderr.
- In hook mode, when the cwd or worktree path matches a `memory.ignoreWorktreePrefixes` entry, the command prints `{"continue":true}` and writes no session record.
- Running `history capture --session <id>` without a hook payload or `--repo-key` from a non-git directory still exits 1 with the `history: not in a git repo` error (the existing history-cli.test.ts test stays green).
