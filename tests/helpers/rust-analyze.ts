import { adapterForFile } from "../../src/lib/adapters/index.js";
import { ensureAdapters } from "../../src/lib/adapters/ensure.js";
import type { RepoAnalysis } from "../../src/lib/lang-adapter.js";

const MANIFEST =
	'[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n';

/** Runs the Rust repo analysis on in-memory files, as a one-package repo unless a Cargo.toml is given. */
export async function analyze(
	files: Record<string, string>,
): Promise<RepoAnalysis> {
	await ensureAdapters();
	const hasManifest = Object.keys(files).some((f) => f.endsWith("Cargo.toml"));
	const contents = new Map(
		Object.entries(hasManifest ? files : { "Cargo.toml": MANIFEST, ...files }),
	);
	return adapterForFile("lib.rs")!.analyzeRepo!(contents);
}
