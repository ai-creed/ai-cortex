#!/usr/bin/env bash
# Release gate for the Rust call graph: scores the links of a repo's index against rust-analyzer's and times a
# refresh. Exits non-zero on any failed criterion.
#
# Make the answers file on a clean clone of the commit that is scored, with the standard library source
# available (rustup component add rust-src):
#
#   cd <clone> && rust-analyzer scip .        # writes index.scip
#
# That command runs the project's build scripts and proc macros, so use it only on a repo you trust.
#
# The gate needs a repo whose .rs files with calls all belong to a crate that is built on this machine: rust-analyzer
# has no answers for the others, and the gate fails on a file without answers.
set -euo pipefail

REPO="${1:-}"
ANSWERS="${2:-}"
if [[ -z "$REPO" || -z "$ANSWERS" || ! -e "$REPO/.git" || ! -f "$ANSWERS" ]]; then
  echo "usage: scripts/acceptance-rust.sh <repo> <answers.scip>" >&2
  exit 2
fi
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="$(cd "$REPO" && pwd)"
ANSWERS="$(cd "$(dirname "$ANSWERS")" && pwd)/$(basename "$ANSWERS")"
CLI="$ROOT/dist/src/cli.js"

# The gate never touches ~/.cache/ai-cortex.
SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT

# Always rebuild: a stale dist would let the gate certify code it never ran. Only the tests of this script skip
# it, since a build under them would change dist while other tests run it.
if [[ "${AI_CORTEX_ACCEPTANCE_SKIP_BUILD:-}" == "1" ]]; then
  echo "== build skipped: dist may be stale"
elif ! (cd "$ROOT" && pnpm build >"$SCRATCH/build.log" 2>&1); then
  cat "$SCRATCH/build.log" >&2
  echo "acceptance-rust: the build failed" >&2
  exit 1
fi
export AI_CORTEX_CACHE_HOME="$SCRATCH/cache"
mkdir -p "$AI_CORTEX_CACHE_HOME"

# The hash of git's index file, and the state of every path. Ignored paths are included, so that the last check sees
# every path that a step adds, or whose state it changes. Without optional locks, since `git status` would otherwise
# write to the index itself.
snapshot() {
  (cd "$REPO" && git hash-object "$(git rev-parse --git-path index)")
  git --no-optional-locks -C "$REPO" status --porcelain --ignored=matching --untracked-files=all
}
BEFORE="$(snapshot)"

# Runs one refresh and prints its wall time in seconds; the JSON of the command goes to the file.
timed_refresh() {
  node -e '
const { execFileSync } = require("node:child_process");
const [cli, repo, out] = process.argv.slice(1);
const start = performance.now();
const json = execFileSync(process.execPath, [cli, "index", "--refresh", "--json", repo], { maxBuffer: 1 << 28 });
console.log(((performance.now() - start) / 1000).toFixed(3));
require("node:fs").writeFileSync(out, json);
' "$CLI" "$REPO" "$SCRATCH/index.json"
}

TIMES=()
for run in 1 2 3; do
  SECONDS_TAKEN="$(timed_refresh)"
  echo "== index --refresh ($run/3): ${SECONDS_TAKEN} s"
  TIMES+=("$SECONDS_TAKEN")
done
DB="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).dbPath)' "$SCRATCH/index.json")"

fail=0
(cd "$ROOT" && pnpm exec tsx scripts/lib/rust-acceptance.ts "$REPO" "$ANSWERS" "$DB" "${TIMES[@]}") |
  tee "$SCRATCH/score.txt" || fail=1
# A scorer that ends without a verdict has not scored.
if [[ $fail == 0 ]] && ! grep -q '^acceptance-rust: OK' "$SCRATCH/score.txt"; then
  echo "FAIL  the scorer gave no verdict"
  fail=1
fi

if [[ "$(snapshot)" != "$BEFORE" ]]; then
  echo "FAIL  the repo changed while the gate ran"
  fail=1
fi
exit "$fail"
