// tests/unit/lib/memory/reconcile-concurrent-write.test.ts
// Pins what reconcile does today when another process records a memory after
// it has listed the files. Merging an old store for a project alias changes
// this for the memories it adds, and must not change it for any others.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	createMemory,
	openLifecycle,
} from "../../../../src/lib/memory/lifecycle.js";
import { memoryFilePath } from "../../../../src/lib/memory/paths.js";
import { reconcileStore } from "../../../../src/lib/memory/reconcile.js";

const duringEmbed = vi.hoisted(() => ({
	run: null as (() => Promise<unknown>) | null,
}));
vi.mock("../../../../src/lib/embed-provider.js", () => ({
	MODEL_NAME: "test-model",
	EMBEDDING_DIM: 2,
	getProvider: async () => ({
		embed: async (texts: string[]) => {
			const run = duringEmbed.run;
			duringEmbed.run = null;
			await run?.();
			return texts.map(() => new Float32Array([1, 0]));
		},
	}),
}));

const KEY = "aaaaaaaaaaaaaaaa";
let root: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "reconcile-concurrent-"));
	vi.stubEnv("AI_CORTEX_CACHE_HOME", root);
	vi.stubEnv("AI_CORTEX_PROJECT_ALIAS", undefined);
});
afterEach(() => {
	duringEmbed.run = null;
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

async function record(title: string): Promise<string> {
	const lc = await openLifecycle(KEY);
	try {
		return await createMemory(lc, {
			type: "decision",
			title,
			body: `## Rule\n${title}`,
			scope: { files: [], tags: [] },
			source: "explicit",
		});
	} finally {
		lc.close();
	}
}

it("treats a memory recorded after the files were listed as a phantom row, as before", async () => {
	const first = await record("first");
	const lc = await openLifecycle(KEY);
	lc.index.deleteMemoryRow(first); // so that reconcile embeds it, and waits
	lc.close();
	let second = "";
	duringEmbed.run = async () => {
		second = await record("second");
	};

	const report = await reconcileStore(KEY);

	expect(report.adopted).toEqual([first]);
	expect(report.phantomsRemoved).toEqual([second]);
	expect(fs.existsSync(memoryFilePath(KEY, second, "memories"))).toBe(true);
	expect((await reconcileStore(KEY)).adopted).toEqual([second]);
});
