import { adapterForFile } from "../../src/lib/adapters/index.js";
import { ensureAdapters } from "../../src/lib/adapters/ensure.js";
import type { RepoAnalysis } from "../../src/lib/lang-adapter.js";
import type { Position, Range, RepoCache } from "../../src/lib/models.js";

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

const before = (a: Position, b: Position): number =>
	a.line - b.line || a.column - b.column;

const holds = (site: Range, range: Range): boolean =>
	before(site, range) <= 0 &&
	(range.endLine - site.endLine || range.endColumn - site.endColumn) <= 0;

const lastName = (to: string): string => to.split(/::|\./u).at(-1)!;

/**
 * Outcomes of the calls to `name` inside `caller` (a key, or null for module scope), in source order: a key, "::name",
 * or "none". Suffix "#n" when to_def is set, "+trait" when trait_dispatch is 1. Pairs a refs row with the smallest site
 * that holds it.
 */
export function targets(
	a: RepoAnalysis | RepoCache,
	caller: string | null,
	name: string,
): string[] {
	const refs = (a.refs ?? []).filter((r) => ["call", "new"].includes(r.kind));
	return refs
		.filter((r) => r.name === name && (r.from ?? null) === caller)
		.sort((x, y) => before(x.range, y.range))
		.map((ref) => {
			const rows =
				caller === null
					? (a.moduleCalls ?? []).filter((c) => c.file === ref.file)
					: a.calls.filter((c) => c.from === caller);
			const [row] = rows
				.filter((c) => c.site && holds(c.site, ref.range))
				.sort((x, y) => before(y.site!, x.site!));
			// The smallest site may be that of a call around this one, which then names its own callee.
			const ofAnother =
				row &&
				lastName(row.to) !== name &&
				refs.some(
					(r) =>
						r.file === ref.file &&
						r.name === lastName(row.to) &&
						holds(row.site!, r.range),
				);
			if (!row || ofAnother) return "none";
			const def = row.toDef === undefined ? "" : `#${row.toDef}`;
			return `${row.to}${def}${row.traitDispatch ? "+trait" : ""}`;
		});
}

/** `targets` of the analysis of `files`. */
export const callsOf = async (
	files: Record<string, string>,
	caller: string | null,
	name: string,
): Promise<string[]> => targets(await analyze(files), caller, name);
