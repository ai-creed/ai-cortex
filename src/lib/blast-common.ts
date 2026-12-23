// What the parts of `blast_radius` share.
import type { BlastTier } from "./blast-radius.js";
import type { BlastHit, Range } from "./models.js";

export const isRust = (file: string): boolean => file.endsWith(".rs");

/** The range of a row that has all four of its columns. */
export const rowRange = (
	line: number | null,
	column: number | null,
	endLine: number | null,
	endColumn: number | null,
): Range | undefined =>
	line === null || column === null || endLine === null || endColumn === null
		? undefined
		: { line, column, endLine, endColumn };

/** The rows under each key, grouped when the first one is asked for. */
export function grouped<T>(
	rows: readonly T[],
	keyOf: (row: T) => string | undefined,
): (key: string) => T[] {
	let groups: Map<string, T[]> | undefined;
	return (key) => {
		if (!groups) {
			groups = new Map();
			for (const row of rows) {
				const own = keyOf(row);
				if (own === undefined) continue;
				const group = groups.get(own);
				if (group) group.push(row);
				else groups.set(own, [row]);
			}
		}
		return groups.get(key) ?? [];
	};
}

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
