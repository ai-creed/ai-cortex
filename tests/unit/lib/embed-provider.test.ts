// tests/unit/lib/embed-provider.test.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMBEDDING_DIM, MODEL_NAME } from "../../../src/lib/embed-provider.js";

// Opt out of the global embed-provider mock declared in
// tests/helpers/mock-embed-provider.ts — this test exercises the real
// provider against a mocked @huggingface/transformers below.
vi.unmock("../../../src/lib/embed-provider.js");

// We mock @huggingface/transformers so we don't download ~23MB during unit tests
vi.mock("@huggingface/transformers", () => {
	const mockPipeline = vi.fn();
	return {
		pipeline: mockPipeline,
		env: {
			allowLocalModels: true,
			useBrowserCache: false,
			cacheDir: null as string | null,
		},
	};
});

describe("embed-provider", () => {
	beforeEach(() => {
		vi.resetModules();
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("exports MODEL_NAME and EMBEDDING_DIM constants", () => {
		expect(MODEL_NAME).toBe("Xenova/all-MiniLM-L6-v2");
		expect(EMBEDDING_DIM).toBe(384);
	});

	it("getProvider requests dtype q8 from @huggingface/transformers", async () => {
		const { pipeline } = await import("@huggingface/transformers");
		(pipeline as ReturnType<typeof vi.fn>).mockResolvedValue(vi.fn());
		const { getProvider } = await import("../../../src/lib/embed-provider.js");
		await getProvider();
		expect(pipeline).toHaveBeenCalledWith(
			"feature-extraction",
			"Xenova/all-MiniLM-L6-v2",
			{ dtype: "q8" },
		);
	});

	it("getPooledProvider requests dtype q8 and mean pooling", async () => {
		const { pipeline } = await import("@huggingface/transformers");
		const pipe = vi.fn().mockResolvedValue({ data: new Float32Array([1, 2]) });
		(pipeline as ReturnType<typeof vi.fn>).mockResolvedValue(pipe);
		const { getPooledProvider } =
			await import("../../../src/lib/embed-provider.js");
		const provider = await getPooledProvider("Xenova/gte-small");
		const [vec] = await provider.embed(["hello"]);
		expect(pipeline).toHaveBeenCalledWith(
			"feature-extraction",
			"Xenova/gte-small",
			{ dtype: "q8" },
		);
		expect(pipe).toHaveBeenCalledWith("hello", {
			pooling: "mean",
			normalize: true,
		});
		expect(Array.from(vec!)).toEqual([1, 2]);
	});

	it("getProvider returns an object with embed function", async () => {
		const { pipeline } = await import("@huggingface/transformers");
		const mockEmbed = vi.fn().mockResolvedValue({
			data: new Float32Array(384).fill(0.1),
			dims: [1, 384],
		});
		(pipeline as ReturnType<typeof vi.fn>).mockResolvedValue(mockEmbed);

		const { getProvider } = await import("../../../src/lib/embed-provider.js");
		const provider = await getProvider();
		expect(provider).toHaveProperty("embed");
		expect(typeof provider.embed).toBe("function");
	});

	it("embed returns L2-normalized Float32Array for each input", async () => {
		const { pipeline } = await import("@huggingface/transformers");
		// Raw vector: [3, 4] (norm = 5), normalized = [0.6, 0.8] + 382 zeros
		const rawVec = new Float32Array(384).fill(0);
		rawVec[0] = 3;
		rawVec[1] = 4;
		const mockEmbed = vi.fn().mockResolvedValue({
			data: rawVec,
			dims: [1, 384],
		});
		(pipeline as ReturnType<typeof vi.fn>).mockResolvedValue(mockEmbed);

		const { getProvider } = await import("../../../src/lib/embed-provider.js");
		const provider = await getProvider();
		const results = await provider.embed(["hello world"]);

		expect(results).toHaveLength(1);
		expect(results[0]).toBeInstanceOf(Float32Array);
		expect(results[0]!.length).toBe(384);
		// Check L2-normalized values: [3,4] / 5 = [0.6, 0.8]
		expect(results[0]![0]).toBeCloseTo(0.6, 5);
		expect(results[0]![1]).toBeCloseTo(0.8, 5);
	});

	it("wraps pipeline load failure in ModelLoadError", async () => {
		const { pipeline } = await import("@huggingface/transformers");
		(pipeline as ReturnType<typeof vi.fn>).mockRejectedValue(
			new Error("model not found"),
		);

		const { getProvider } = await import("../../../src/lib/embed-provider.js");
		const { ModelLoadError: FreshModelLoadError } =
			await import("../../../src/lib/models.js");
		await expect(getProvider()).rejects.toThrow(FreshModelLoadError);
	});

	describe("modelLoadFailureMessage", () => {
		it("other platforms keep the current message", async () => {
			const { modelLoadFailureMessage } =
				await import("../../../src/lib/embed-provider.js");
			for (const [platform, arch] of [
				["linux", "x64"],
				["darwin", "arm64"],
				["win32", "x64"],
			] as const) {
				expect(
					modelLoadFailureMessage("m", new Error("boom"), platform, arch),
				).toBe("failed to load embedding model m: boom");
			}
		});

		it("darwin x64 gets the Intel Mac message", async () => {
			const { modelLoadFailureMessage } =
				await import("../../../src/lib/embed-provider.js");
			const msg = modelLoadFailureMessage(
				"m",
				new Error("boom"),
				"darwin",
				"x64",
			);
			expect(msg).toContain("failed to load embedding model m");
			expect(msg).toContain("Intel Macs");
			expect(msg).toContain("not supported");
			expect(msg).toContain("0.19.x");
		});

		it("darwin x64 message is the exact copy", async () => {
			const { modelLoadFailureMessage } =
				await import("../../../src/lib/embed-provider.js");
			expect(
				modelLoadFailureMessage("m", new Error("boom"), "darwin", "x64"),
			).toBe(
				"failed to load embedding model m: Intel Macs (darwin x64) are not supported from ai-cortex 0.20.0. The last release line that supports them is 0.19.x (npm install -g ai-cortex@0.19). On an Apple Silicon Mac, this means Node.js is an x64 build running under Rosetta: install an arm64 build of Node.js. Original error: boom",
			);
		});

		it("intel message tells Apple Silicon users to install arm64 Node", async () => {
			const { modelLoadFailureMessage } =
				await import("../../../src/lib/embed-provider.js");
			const msg = modelLoadFailureMessage(
				"m",
				new Error("boom"),
				"darwin",
				"x64",
			);
			expect(msg).toContain("Apple Silicon");
			expect(msg).toContain("arm64");
		});

		it("intel message keeps the original error text", async () => {
			const { modelLoadFailureMessage } =
				await import("../../../src/lib/embed-provider.js");
			expect(
				modelLoadFailureMessage(
					"m",
					new Error("fetch failed"),
					"darwin",
					"x64",
				),
			).toContain("fetch failed");
		});

		it("non-Error failures are stringified", async () => {
			const { modelLoadFailureMessage } =
				await import("../../../src/lib/embed-provider.js");
			expect(modelLoadFailureMessage("m", "plain", "linux", "x64")).toBe(
				"failed to load embedding model m: plain",
			);
			expect(modelLoadFailureMessage("m", "plain", "darwin", "x64")).toContain(
				"plain",
			);
		});
	});

	describe("on darwin x64", () => {
		const platformDesc = Object.getOwnPropertyDescriptor(process, "platform")!;
		const archDesc = Object.getOwnPropertyDescriptor(process, "arch")!;

		beforeEach(() => {
			Object.defineProperty(process, "platform", {
				value: "darwin",
				configurable: true,
			});
			Object.defineProperty(process, "arch", {
				value: "x64",
				configurable: true,
			});
		});

		afterEach(() => {
			Object.defineProperty(process, "platform", platformDesc);
			Object.defineProperty(process, "arch", archDesc);
		});

		it("getProvider reports the Intel Mac message on darwin x64", async () => {
			const { pipeline } = await import("@huggingface/transformers");
			(pipeline as ReturnType<typeof vi.fn>).mockRejectedValue(
				new Error("boom"),
			);
			const { getProvider } =
				await import("../../../src/lib/embed-provider.js");
			const { ModelLoadError: FreshModelLoadError } =
				await import("../../../src/lib/models.js");
			const result = getProvider();
			await expect(result).rejects.toThrow(FreshModelLoadError);
			await expect(result).rejects.toThrow(/Intel Macs/);
		});

		it("getPooledProvider reports the Intel Mac message on darwin x64", async () => {
			const { pipeline } = await import("@huggingface/transformers");
			(pipeline as ReturnType<typeof vi.fn>).mockRejectedValue(
				new Error("boom"),
			);
			const { getPooledProvider } =
				await import("../../../src/lib/embed-provider.js");
			const { ModelLoadError: FreshModelLoadError } =
				await import("../../../src/lib/models.js");
			const result = getPooledProvider("Xenova/gte-small");
			await expect(result).rejects.toThrow(FreshModelLoadError);
			await expect(result).rejects.toThrow(/Intel Macs/);
		});
	});

	describe("model cache fallback", () => {
		const isRoot = process.getuid?.() === 0;
		const savedCacheHome = process.env.AI_CORTEX_CACHE_HOME;
		let tmpDirs: string[] = [];

		function makeTmpDir(mode?: number): string {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "embed-cache-"));
			tmpDirs.push(dir);
			if (mode !== undefined) fs.chmodSync(dir, mode);
			return dir;
		}

		function setCacheHome(): string {
			const home = makeTmpDir();
			process.env.AI_CORTEX_CACHE_HOME = home;
			return path.join(home, "models");
		}

		afterEach(async () => {
			const { env } = await import("@huggingface/transformers");
			Object.defineProperty(env, "cacheDir", {
				configurable: true,
				writable: true,
				value: null,
			});
			for (const dir of tmpDirs) {
				fs.chmodSync(dir, 0o755);
				fs.rmSync(dir, { recursive: true, force: true });
			}
			tmpDirs = [];
			if (savedCacheHome === undefined) {
				delete process.env.AI_CORTEX_CACHE_HOME;
			} else {
				process.env.AI_CORTEX_CACHE_HOME = savedCacheHome;
			}
		});

		it("returns null for an existing writable directory", async () => {
			const { fallbackModelCacheDir } =
				await import("../../../src/lib/embed-provider.js");
			expect(fallbackModelCacheDir(makeTmpDir())).toBeNull();
		});

		it("returns null for a missing directory under a writable parent", async () => {
			const { fallbackModelCacheDir } =
				await import("../../../src/lib/embed-provider.js");
			const dir = path.join(makeTmpDir(), "missing", ".cache");
			expect(fallbackModelCacheDir(dir)).toBeNull();
		});

		it.skipIf(isRoot)(
			"returns the fallback for an existing read-only directory",
			async () => {
				const { fallbackModelCacheDir } =
					await import("../../../src/lib/embed-provider.js");
				const expected = setCacheHome();
				expect(fallbackModelCacheDir(makeTmpDir(0o555))).toBe(expected);
			},
		);

		it.skipIf(isRoot)(
			"returns the fallback for a missing directory under a read-only parent",
			async () => {
				const { fallbackModelCacheDir } =
					await import("../../../src/lib/embed-provider.js");
				const expected = setCacheHome();
				const dir = path.join(makeTmpDir(0o555), ".cache");
				expect(fallbackModelCacheDir(dir)).toBe(expected);
			},
		);

		// AI_CORTEX_CACHE_HOME may name any folder, not only one called `v1`.
		// The fallback must stay inside it: a sibling of `/tmp` would be
		// `/models`, which is neither writable nor part of the cache.
		for (const leaf of ["v1", "ai-cortex-cache"]) {
			it(`keeps the fallback inside AI_CORTEX_CACHE_HOME (${leaf})`, async () => {
				const { fallbackModelCacheDir } =
					await import("../../../src/lib/embed-provider.js");
				const cacheHome = path.join(makeTmpDir(), leaf);
				process.env.AI_CORTEX_CACHE_HOME = cacheHome;
				// A file path can never be written as a directory, so the
				// fallback is chosen regardless of the user's permissions.
				const file = path.join(makeTmpDir(), "not-a-dir");
				fs.writeFileSync(file, "");
				expect(fallbackModelCacheDir(file)).toBe(
					path.join(cacheHome, "models"),
				);
			});
		}

		it("uses ~/.cache/ai-cortex/models when AI_CORTEX_CACHE_HOME is unset", async () => {
			const { fallbackModelCacheDir } =
				await import("../../../src/lib/embed-provider.js");
			delete process.env.AI_CORTEX_CACHE_HOME;
			const file = path.join(makeTmpDir(), "not-a-dir");
			fs.writeFileSync(file, "");
			const result = fallbackModelCacheDir(file);
			expect(result).toBe(
				path.join(os.homedir(), ".cache", "ai-cortex", "models"),
			);
			expect(result!.endsWith(path.join(".cache", "ai-cortex", "models"))).toBe(
				true,
			);
		});

		type Loader = "getProvider" | "getPooledProvider";
		const loaders: Loader[] = ["getProvider", "getPooledProvider"];

		async function loadWith(loader: Loader, cacheDir: string) {
			const transformers = await import("@huggingface/transformers");
			(transformers.pipeline as ReturnType<typeof vi.fn>).mockResolvedValue(
				vi.fn(),
			);
			let value: string | null = cacheDir;
			const sets: (string | null)[] = [];
			Object.defineProperty(transformers.env, "cacheDir", {
				configurable: true,
				get: () => value,
				set: (v: string | null) => {
					sets.push(v);
					value = v;
				},
			});
			const mod = await import("../../../src/lib/embed-provider.js");
			if (loader === "getProvider") await mod.getProvider();
			else await mod.getPooledProvider("Xenova/gte-small");
			return { value: () => value, sets };
		}

		for (const loader of loaders) {
			it.skipIf(isRoot)(
				`${loader} switches env.cacheDir to the fallback when the default is read-only`,
				async () => {
					const expected = setCacheHome();
					const result = await loadWith(loader, makeTmpDir(0o555));
					expect(result.value()).toBe(expected);
					expect(result.sets).toEqual([expected]);
				},
			);

			it(`${loader} leaves env.cacheDir untouched when the default is writable`, async () => {
				setCacheHome();
				const writable = makeTmpDir();
				const result = await loadWith(loader, writable);
				expect(result.value()).toBe(writable);
				expect(result.sets).toEqual([]);
			});
		}
	});

	it("wraps inference failure in EmbeddingInferenceError", async () => {
		const { pipeline } = await import("@huggingface/transformers");
		const mockEmbed = vi
			.fn()
			.mockRejectedValue(new Error("ONNX runtime failed"));
		(pipeline as ReturnType<typeof vi.fn>).mockResolvedValue(mockEmbed);

		const { getProvider } = await import("../../../src/lib/embed-provider.js");
		const { EmbeddingInferenceError: FreshEmbeddingInferenceError } =
			await import("../../../src/lib/models.js");
		const provider = await getProvider();
		await expect(provider.embed(["test"])).rejects.toThrow(
			FreshEmbeddingInferenceError,
		);
	});

	it("l2Normalize passes through zero vector unchanged", async () => {
		const { pipeline } = await import("@huggingface/transformers");
		const zeroVec = new Float32Array(384).fill(0);
		const mockEmbed = vi.fn().mockResolvedValue({
			data: zeroVec,
			dims: [1, 384],
		});
		(pipeline as ReturnType<typeof vi.fn>).mockResolvedValue(mockEmbed);

		const { getProvider } = await import("../../../src/lib/embed-provider.js");
		const provider = await getProvider();
		const results = await provider.embed(["empty"]);

		expect(results[0]).toBeInstanceOf(Float32Array);
		// Zero vector remains zero (norm = 0 → unchanged)
		expect(results[0]![0]).toBe(0);
	});
});
