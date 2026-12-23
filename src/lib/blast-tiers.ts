// What the key walks and the Rust walk share in putting their hits together.
import type { BlastTier } from "./blast-radius.js";
import type { BlastHit } from "./models.js";

export function tiersOf(hits: BlastHit[], callers: string): BlastTier[] {
	const byHop = new Map<number, BlastHit[]>();
	for (const hit of hits) {
		const atHop = byHop.get(hit.hop);
		if (atHop) atHop.push(hit);
		else byHop.set(hit.hop, [hit]);
	}
	return [...byHop.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([hop, atHop]) => ({
			hop,
			label:
				hop === 1 ? `direct ${callers}` : `transitive ${callers} (${hop} hops)`,
			hits: atHop.sort(
				(a, b) =>
					a.file.localeCompare(b.file) ||
					a.qualifiedName.localeCompare(b.qualifiedName),
			),
		}));
}

export const countHits = (tiers: BlastTier[]): number =>
	tiers.reduce((sum, t) => sum + t.hits.length, 0);

export function splitKey(key: string): { file: string; name: string } {
	const i = key.indexOf("::");
	return { file: key.slice(0, i), name: key.slice(i + 2) };
}
