import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("per-run TMPDIR from the vitest global setup", () => {
	it("points os.tmpdir() at an existing ai-cortex-test-run-* folder", () => {
		expect(path.basename(os.tmpdir()).startsWith("ai-cortex-test-run-")).toBe(
			true,
		);
		expect(fs.existsSync(os.tmpdir())).toBe(true);
	});

	it.skipIf(process.platform === "win32")(
		"puts the run folder directly under /tmp",
		() => {
			expect(path.dirname(os.tmpdir())).toBe(fs.realpathSync("/tmp"));
		},
	);

	it("keeps AI_CORTEX_CACHE_HOME inside the run folder, not the real cache", () => {
		const cacheHome = process.env.AI_CORTEX_CACHE_HOME;
		expect(cacheHome).toBeDefined();
		expect(cacheHome!.startsWith(os.tmpdir() + path.sep)).toBe(true);
		expect(
			cacheHome!.startsWith(path.join(os.homedir(), ".cache", "ai-cortex")),
		).toBe(false);
	});

	it("creates mkdtemp folders inside the run folder", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-cortex-x-"));
		try {
			expect(dir.startsWith(os.tmpdir())).toBe(true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
