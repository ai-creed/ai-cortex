Issue: https://github.com/ai-creed/ai-cortex/issues/8

Only the files listed under the heading `## Scope` may change. Nothing inside another section adds to that list.

## Task

Running the test suite leaves `ai-cortex-*` temp folders behind on every run. The issue reports 6,453 of them on one Mac after about three hours. `tests/helpers/isolate-cache-home.ts` creates an `ai-cortex-test-cache-*` folder under `os.tmpdir()` for each test file and removes it only in `process.on("exit")`, and that cleanup often doesn't run. Several tests in `tests/unit/lib/memory/` also call `mkdtemp` and never clean up. Add a Vitest `globalSetup` that creates one temp folder per run, points `TMPDIR` at it so every `os.tmpdir()` call in workers and their child processes lands inside it, and removes the whole folder when the run ends. Add a test that checks `os.tmpdir()` is inside the run folder.

## Approved approach

1. Create `tests/helpers/global-setup-tmpdir.ts` from the issue's proposed code. It default-exports `setup()`, which does the following:
   - Saves the current `process.env.TMPDIR`, plus `TEMP` and `TMP` on Windows.
   - Picks the base folder: `os.tmpdir()` when `process.platform === "win32"`, else `/tmp`. Using `/tmp` keeps Unix socket paths under the 104-character limit on macOS.
   - Creates the run folder with `realpathSync(mkdtempSync(join(base, "ai-cortex-test-run-")))`.
   - Sets `process.env.TMPDIR` to the run folder. On win32 it also sets `process.env.TEMP` and `process.env.TMP`.
   - Returns a teardown function. The teardown restores each saved variable (it deletes the variable if it was `undefined` before), then runs `rmSync(root, { recursive: true, force: true })`.
2. In `vitest.config.ts`, add `globalSetup: ["./tests/helpers/global-setup-tmpdir.ts"]` to the `test` block next to the existing `setupFiles`. Leave `setupFiles` and `fileParallelism: false` unchanged.
3. Leave `tests/helpers/isolate-cache-home.ts` in place. It still sets `AI_CORTEX_CACHE_HOME` from `os.tmpdir()`, which now resolves inside the run folder. Update its header comment to say the folder now sits under the per-run TMPDIR from the global setup, and that the global setup's teardown is the cleanup that is guaranteed to run. Keep the `process.on("exit")` cleanup as a best-effort extra.
4. Add `tests/unit/helpers/test-run-tmpdir.test.ts` with these vitest tests:
   - (a) `path.basename(os.tmpdir())` starts with `"ai-cortex-test-run-"`, and `fs.existsSync(os.tmpdir())` is true.
   - (b) On non-win32, `path.dirname(os.tmpdir())` equals `fs.realpathSync("/tmp")`.
   - (c) `process.env.AI_CORTEX_CACHE_HOME` is defined, starts with `os.tmpdir() + path.sep`, and does not start with `path.join(os.homedir(), ".cache", "ai-cortex")`.
   - (d) A folder made with `fs.mkdtempSync(path.join(os.tmpdir(), "ai-cortex-x-"))` starts with `os.tmpdir()`. Remove that folder afterwards.
5. Do not edit the individual memory test files. The run-folder teardown covers them.

## Scope

- `tests/helpers/global-setup-tmpdir.ts` (new)
- `vitest.config.ts`
- `tests/helpers/isolate-cache-home.ts`
- `tests/unit/helpers/test-run-tmpdir.test.ts` (new)

## Acceptance checks

- `npx vitest run tests/unit/helpers/test-run-tmpdir.test.ts` passes. It checks that `os.tmpdir()` is inside an `ai-cortex-test-run-*` folder and that `AI_CORTEX_CACHE_HOME` sits under it, not under `~/.cache/ai-cortex`.
- Count the `ai-cortex-*` entries in `/tmp` and in the default `os.tmpdir()` (on macOS, `$TMPDIR` from a fresh shell) before and after a full `npm test` (`vitest run`). The counts are the same, with no `ai-cortex-test-run-*`, `ai-cortex-test-cache-*`, `ai-cortex-lc-*`, `ai-cortex-store-*` or other new `ai-cortex-*` folders, whether the run passes or fails.
- `vitest.config.ts` has a `globalSetup` entry pointing at `./tests/helpers/global-setup-tmpdir.ts`, and its `setupFiles` still include `./tests/helpers/isolate-cache-home.ts`.
