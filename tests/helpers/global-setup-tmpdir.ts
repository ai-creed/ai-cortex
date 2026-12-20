import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";

// Wired via vitest.config.ts globalSetup. Every os.tmpdir() call in workers
// and their child processes resolves through TMPDIR (TEMP/TMP on Windows), so
// pointing it at one folder per run lets a single teardown remove everything
// the suite creates, including folders whose own cleanup never ran.
export default function setup(): () => void {
	const isWindows = process.platform === "win32";
	const vars = isWindows ? ["TMPDIR", "TEMP", "TMP"] : ["TMPDIR"];
	const saved = new Map(vars.map((name) => [name, process.env[name]]));

	// macOS caps Unix socket paths at 104 bytes and its default TMPDIR under
	// /var/folders is already long, so the run folder sits under /tmp instead.
	const base = isWindows ? os.tmpdir() : "/tmp";
	// realpath because /tmp is a symlink on macOS and tests compare resolved paths.
	const root = realpathSync(mkdtempSync(join(base, "ai-cortex-test-run-")));

	for (const name of vars) process.env[name] = root;

	return () => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(root, { recursive: true, force: true });
	};
}
