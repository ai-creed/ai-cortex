import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve("scripts/consumer-install-check.sh");

const RUNTIME_TIMEOUT = [
	"npm error path /tmp/x/node_modules/onnxruntime-node",
	"npm error command sh -c node ./script/install",
	"npm error   code: 'ETIMEDOUT',",
].join("\n");
const RUNTIME_OTHER = [
	"npm error path /tmp/x/node_modules/onnxruntime-node",
	"npm error Error: Invalid installation",
].join("\n");
const REGISTRY_TIMEOUT = "npm error code ETIMEDOUT\nnpm error network";

// Fails the first FAKE_FAILURES installs, then lays out what the check expects.
const FAKE_NPM = `#!/usr/bin/env bash
case "$1" in
init) echo '{}' >package.json ;;
audit) echo '{"vulnerabilities":{}}' ;;
install)
	echo x >>"$FAKE_COUNT"
	if [ "$(grep -c x "$FAKE_COUNT")" -le "$FAKE_FAILURES" ]; then
		echo "$FAKE_ERROR" >&2
		exit 1
	fi
	libs=node_modules/onnxruntime-node/bin/napi-v6/linux/x64
	mkdir -p "$libs" node_modules/.bin
	if [ "\${ONNXRUNTIME_NODE_INSTALL:-}" != skip ]; then
		for lib in cuda shared tensorrt; do touch "$libs/libonnxruntime_providers_$lib.so"; done
	fi
	printf '#!/bin/sh\\necho %s\\n' "'{\\"mode\\":\\"semantic\\",\\"results\\":[{\\"path\\":\\"a.ts\\"}]}'" >node_modules/.bin/ai-cortex
	chmod +x node_modules/.bin/ai-cortex
	;;
esac
`;

describe.skipIf(process.platform === "win32")(
	"consumer-install-check.sh",
	() => {
		let dir: string;

		beforeEach(() => {
			dir = fs.mkdtempSync(path.join(os.tmpdir(), "consumer-install-"));
			fs.mkdirSync(path.join(dir, "bin"));
			fs.mkdirSync(path.join(dir, "repo"));
			fs.mkdirSync(path.join(dir, "tmp"));
			fs.writeFileSync(path.join(dir, "repo", "a.ts"), "");
			fs.writeFileSync(path.join(dir, "pkg.tgz"), "");
			fs.writeFileSync(path.join(dir, "bin", "npm"), FAKE_NPM, { mode: 0o755 });
		});

		afterEach(() => {
			fs.rmSync(dir, { recursive: true, force: true });
		});

		function run(mode: "default" | "skip", failures: number, error: string) {
			const count = path.join(dir, "count");
			const result = spawnSync(
				"bash",
				[SCRIPT, path.join(dir, "pkg.tgz"), mode, path.join(dir, "repo")],
				{
					encoding: "utf8",
					env: {
						...process.env,
						PATH: `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH}`,
						TMPDIR: path.join(dir, "tmp"),
						CONSUMER_INSTALL_RETRY_DELAY: "0",
						FAKE_COUNT: count,
						FAKE_FAILURES: String(failures),
						FAKE_ERROR: error,
					},
				},
			);
			const installs = fs.readFileSync(count, "utf8").trim().split("\n").length;
			return {
				status: result.status,
				output: result.stdout + result.stderr,
				installs,
			};
		}

		function expectNothingLeft(output: string) {
			const workdir = /^workdir: (.+)$/m.exec(output)?.[1];
			expect(workdir).toBeDefined();
			// macOS mktemp ignores TMPDIR unless it is given a template, so check the
			// folder it really used and not only the one it was told to use.
			expect(fs.realpathSync(path.dirname(path.dirname(workdir!)))).toBe(
				fs.realpathSync(path.join(dir, "tmp")),
			);
			expect(fs.existsSync(workdir!)).toBe(false);
			expect(fs.readdirSync(path.join(dir, "tmp"))).toEqual([]);
		}

		it("installs once when the install works", () => {
			const r = run("default", 0, "");
			expect(r.output).toContain("OK: consumer install (default)");
			expect(r).toMatchObject({ status: 0, installs: 1 });
			expect(r.output).not.toContain("::warning::");
		});

		it("retries a runtime download timeout and logs each failed try", () => {
			const r = run("default", 2, RUNTIME_TIMEOUT);
			expect(r).toMatchObject({ status: 0, installs: 3 });
			expect(r.output.match(/^::warning::/gm)).toHaveLength(2);
			expect(r.output).toContain("ETIMEDOUT");
		});

		it("fails after three runtime download timeouts", () => {
			const r = run("default", 3, RUNTIME_TIMEOUT);
			expect(r).toMatchObject({ status: 1, installs: 3 });
			expect(r.output).toContain("FAIL: npm install failed (default)");
		});

		it.each([
			["a runtime script error that is not a connection error", RUNTIME_OTHER],
			["a connection error outside the runtime script", REGISTRY_TIMEOUT],
		])("does not retry %s", (_name, error) => {
			expect(run("default", 1, error)).toMatchObject({
				status: 1,
				installs: 1,
			});
		});

		it.each(["default", "skip"] as const)(
			"leaves no temp folder behind after a %s install that works",
			(mode) => {
				const r = run(mode, 0, "");
				expect(r.status).toBe(0);
				expectNothingLeft(r.output);
			},
		);

		it("leaves no temp folder behind after an install that fails", () => {
			const r = run("default", 1, RUNTIME_OTHER);
			expect(r.status).toBe(1);
			expectNothingLeft(r.output);
		});

		it("does not retry in skip mode, where nothing should be downloaded", () => {
			expect(run("skip", 1, RUNTIME_TIMEOUT)).toMatchObject({
				status: 1,
				installs: 1,
			});
		});
	},
);
