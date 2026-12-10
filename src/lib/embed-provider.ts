// src/lib/embed-provider.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EmbeddingInferenceError, ModelLoadError } from "./models.js";

export const MODEL_NAME = "Xenova/all-MiniLM-L6-v2";
export const EMBEDDING_DIM = 384;

export type EmbedProvider = {
	embed(texts: string[]): Promise<Float32Array[]>;
};

export function modelLoadFailureMessage(
	modelName: string,
	err: unknown,
	platform: string = process.platform,
	arch: string = process.arch,
): string {
	const msg = err instanceof Error ? err.message : String(err);
	const base = `failed to load embedding model ${modelName}: `;
	if (platform === "darwin" && arch === "x64") {
		return `${base}Intel Macs (darwin x64) are not supported from ai-cortex 0.20.0. The last release line that supports them is 0.19.x (npm install -g ai-cortex@0.19). On an Apple Silicon Mac, this means Node.js is an x64 build running under Rosetta: install an arm64 build of Node.js. Original error: ${msg}`;
	}
	return `${base}${msg}`;
}

function isWritableDir(dir: string): boolean {
	try {
		if (!fs.statSync(dir).isDirectory()) return false;
		fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

// The library can create `dir` itself when it exists and is writable, or when
// its nearest existing ancestor is writable.
function canCreateOrWrite(dir: string): boolean {
	let current = path.resolve(dir);
	for (;;) {
		try {
			fs.statSync(current);
			return isWritableDir(current);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false;
		}
		const parent = path.dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

// @huggingface/transformers fails to load a model when its cache folder cannot
// be written (the default sits inside the installed package, so a root-owned
// global install breaks). Returns the ai-cortex model folder in that case,
// otherwise null. Never throws.
//
// AI_CORTEX_CACHE_HOME can name any folder (`/tmp`, a folder in a repo), so
// the fallback stays inside it; its parent may be unwritable or not ours.
export function fallbackModelCacheDir(defaultDir: string): string | null {
	try {
		if (canCreateOrWrite(defaultDir)) return null;
	} catch {
		// Treat any unexpected error as not writable.
	}
	const cacheHome = process.env.AI_CORTEX_CACHE_HOME;
	return cacheHome
		? path.resolve(cacheHome, "models")
		: path.join(os.homedir(), ".cache", "ai-cortex", "models");
}

function applyModelCacheFallback(env: { cacheDir: string | null }): void {
	if (typeof env.cacheDir !== "string") return;
	const fallback = fallbackModelCacheDir(env.cacheDir);
	if (fallback !== null) env.cacheDir = fallback;
}

let providerPromise: Promise<EmbedProvider> | null = null;

export async function getProvider(): Promise<EmbedProvider> {
	if (!providerPromise) providerPromise = _loadProvider();
	return providerPromise;
}

async function _loadProvider(): Promise<EmbedProvider> {
	let pipe: (text: string) => Promise<{ data: Float32Array; dims: number[] }>;
	try {
		const { pipeline, env } = await import("@huggingface/transformers");
		env.allowLocalModels = false;
		env.useBrowserCache = false;
		applyModelCacheFallback(env);
		pipe = (await pipeline("feature-extraction", MODEL_NAME, {
			dtype: "q8",
		})) as typeof pipe;
	} catch (err) {
		throw new ModelLoadError(modelLoadFailureMessage(MODEL_NAME, err));
	}

	return {
		async embed(texts: string[]): Promise<Float32Array[]> {
			const results: Float32Array[] = [];
			for (const text of texts) {
				let output: { data: Float32Array; dims: number[] };
				try {
					output = await pipe(text);
				} catch (err) {
					throw new EmbeddingInferenceError(
						`embedding inference failed: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
				if (output.data.length < EMBEDDING_DIM) {
					throw new EmbeddingInferenceError(
						`model returned ${output.data.length} dims, expected ${EMBEDDING_DIM}`,
					);
				}
				const vec = l2Normalize(output.data.slice(0, EMBEDDING_DIM));
				results.push(vec);
			}
			return results;
		},
	};
}

function l2Normalize(vec: Float32Array): Float32Array {
	let norm = 0;
	for (let i = 0; i < vec.length; i++) {
		norm += vec[i]! * vec[i]!;
	}
	norm = Math.sqrt(norm);
	if (norm === 0) return vec;
	const out = new Float32Array(vec.length);
	for (let i = 0; i < vec.length; i++) {
		out[i] = vec[i]! / norm;
	}
	return out;
}

// --- Additive: model-parametric, mean-pooled provider for the library module ---
// Separate from getProvider() so existing sidecar vectors and the suggest ranker
// keep their exact current behavior. Output length is the model's true dim.
const pooledProviders = new Map<string, Promise<EmbedProvider>>();

export async function getPooledProvider(
	modelName: string,
): Promise<EmbedProvider> {
	let p = pooledProviders.get(modelName);
	if (!p) {
		p = _loadPooledProvider(modelName);
		pooledProviders.set(modelName, p);
	}
	return p;
}

async function _loadPooledProvider(modelName: string): Promise<EmbedProvider> {
	let pipe: (
		text: string,
		opts: { pooling: "mean"; normalize: boolean },
	) => Promise<{ data: Float32Array }>;
	try {
		const { pipeline, env } = await import("@huggingface/transformers");
		env.allowLocalModels = false;
		env.useBrowserCache = false;
		applyModelCacheFallback(env);
		pipe = (await pipeline("feature-extraction", modelName, {
			dtype: "q8",
		})) as typeof pipe;
	} catch (err) {
		throw new ModelLoadError(modelLoadFailureMessage(modelName, err));
	}
	return {
		async embed(texts: string[]): Promise<Float32Array[]> {
			const out: Float32Array[] = [];
			for (const text of texts) {
				let r: { data: Float32Array };
				try {
					r = await pipe(text, { pooling: "mean", normalize: true });
				} catch (err) {
					throw new EmbeddingInferenceError(
						`embedding inference failed: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
				out.push(Float32Array.from(r.data));
			}
			return out;
		},
	};
}
