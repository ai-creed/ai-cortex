#!/usr/bin/env bash
# Installs a packed ai-cortex tarball the way an npm user would and checks the result.
# Usage: consumer-install-check.sh <tarball> <default|skip> <repo>
set -euo pipefail

fail() {
	echo "FAIL: $*"
	exit 1
}

if [ "$#" -ne 3 ]; then
	fail "usage: consumer-install-check.sh <tarball> <default|skip> <repo>"
fi

tarball="$1"
mode="$2"
repo="$3"

[ -f "$tarball" ] || fail "tarball not found: $tarball"
[ -d "$repo" ] || fail "repo directory not found: $repo"
case "$mode" in
default | skip) ;;
*) fail "mode must be 'default' or 'skip' (got '$mode')" ;;
esac

# Resolve both paths now; the install below runs from another directory.
tarball="$(cd "$(dirname "$tarball")" && pwd)/$(basename "$tarball")"
repo="$(cd "$repo" && pwd)"

# One root for everything this run writes, removed on every exit. The template is
# needed because macOS mktemp ignores TMPDIR without one.
tmp_parent="${TMPDIR:-/tmp}"
root="$(mktemp -d "${tmp_parent%/}/consumer-install.XXXXXX")"
trap 'rm -rf "$root"' EXIT
workdir="$root/work"
mkdir "$workdir"
echo "workdir: $workdir"
cd "$workdir"
npm init -y >/dev/null

# Make "default" really the default.
unset ONNXRUNTIME_NODE_INSTALL ONNXRUNTIME_NODE_INSTALL_CUDA \
	npm_config_onnxruntime_node_install npm_config_onnxruntime_node_install_cuda

if [ "$mode" = "skip" ]; then
	ONNXRUNTIME_NODE_INSTALL=skip npm install "$tarball" || fail "npm install failed (skip)"
else
	# The runtime's install script downloads from nuget.org and does not retry, so
	# a brief network problem fails the install. Retry that case only.
	log="$workdir/install.log"
	attempt=1
	until npm install "$tarball" 2>&1 | tee "$log"; do
		if [ "$attempt" -ge 3 ] ||
			! grep -q 'npm error path .*/onnxruntime-node$' "$log" ||
			! grep -qE 'ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|socket hang up' "$log"; then
			fail "npm install failed (default)"
		fi
		echo "::warning::npm install try $attempt of 3 failed: onnxruntime-node could not download from nuget.org"
		attempt=$((attempt + 1))
		rm -rf node_modules
		sleep "${CONSUMER_INSTALL_RETRY_DELAY:-15}"
	done
fi

# Provider files exist only on Linux x64 and only when the install script ran.
if [ "$(uname -s)" = "Linux" ] && [ "$(uname -m)" = "x86_64" ]; then
	matches="$(find node_modules -type d -path '*/onnxruntime-node/bin/napi-v6/linux/x64')"
	count="$(printf '%s' "$matches" | grep -c . || true)"
	if [ "$count" -ne 1 ]; then
		fail "expected exactly one onnxruntime-node linux/x64 directory, found $count"
	fi
	for lib in libonnxruntime_providers_cuda.so libonnxruntime_providers_shared.so libonnxruntime_providers_tensorrt.so; do
		if [ "$mode" = "default" ]; then
			[ -e "$matches/$lib" ] || fail "$lib missing in default mode ($matches)"
		else
			[ ! -e "$matches/$lib" ] || fail "$lib present in skip mode ($matches)"
		fi
	done
else
	echo "provider-file check skipped: not linux x64"
fi

# Semantic query against $repo with a fresh cache.
out="$workdir/suggest.json"
cache="$root/cache"
mkdir "$cache"
AI_CORTEX_CACHE_HOME="$cache" ./node_modules/.bin/ai-cortex suggest-semantic \
	"embedding model and vector index" --path "$repo" --json >"$out" ||
	fail "suggest-semantic exited non-zero"

node -e '
const fs = require("fs");
const path = require("path");
const [file, repo] = process.argv.slice(1);
let r;
try { r = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {
	console.log("FAIL: suggest-semantic output is not valid JSON: " + e.message);
	process.exit(1);
}
if (r.mode !== "semantic") {
	console.log("FAIL: suggest-semantic mode is " + JSON.stringify(r.mode) + ", expected \"semantic\"");
	process.exit(1);
}
if (!Array.isArray(r.results) || r.results.length === 0) {
	console.log("FAIL: suggest-semantic returned no results");
	process.exit(1);
}
const found = r.results.some((x) => {
	if (!x || typeof x.path !== "string") return false;
	try { return fs.statSync(path.join(repo, x.path)).isFile(); } catch { return false; }
});
if (!found) {
	console.log("FAIL: no suggest-semantic result path exists as a file under " + repo);
	process.exit(1);
}
' "$out" "$repo" || exit 1

if [ "$mode" = "default" ]; then
	npm audit --json >audit.json || true
	node -e '
const fs = require("fs");
let a;
try { a = JSON.parse(fs.readFileSync("audit.json", "utf8")); } catch (e) {
	console.log("FAIL: npm audit output is not valid JSON: " + e.message);
	process.exit(1);
}
if (a.error) {
	console.log("FAIL: npm audit reported an error: " + JSON.stringify(a.error));
	process.exit(1);
}
const bad = ["sharp", "protobufjs"].filter((k) => Object.prototype.hasOwnProperty.call(a.vulnerabilities || {}, k));
if (bad.length > 0) {
	console.log("FAIL: npm audit lists vulnerable packages: " + bad.join(", "));
	process.exit(1);
}
' || exit 1
fi

echo "OK: consumer install ($mode)"
