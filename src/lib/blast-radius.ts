import fs from "node:fs";
import Database from "better-sqlite3";
import { rustFromDb, rustInMemory } from "./blast-rust.js";
import {
	countHits,
	isRust,
	rowRange,
	splitKey,
	tiersOf,
} from "./blast-common.js";
import {
	type Unproved,
	dbUnproved,
	memoryUnproved,
	unprovedCallers,
} from "./blast-unproved.js";
import type {
	BlastHit,
	CallEdge,
	FunctionNode,
	Range,
	RepoCache,
} from "./models.js";

export type BlastRadiusResult = {
	target: {
		qualifiedName: string;
		file: string;
		exported: boolean;
		range?: Range;
	};
	totalAffected: number;
	unresolvedEdges: number;
	confidence: "full" | "partial";
	tiers: BlastTier[];
	overloadCount?: number;
	// Rust only: callers that may run the target, because they call a trait's method.
	callersViaTrait?: { totalAffected: number; tiers: BlastTier[] };
	// The sites that could reach the target and are not proved to. In memory it takes `extra`.
	unprovedCallers?: Unproved;
	// Rust only: the repo's methods behind a trait's method.
	implementations?: Implementation[];
	// Rust only: traits from outside the repo that the target implements a method of. Outside code may call it.
	externalTraits?: string[];
};

export type Implementation = { qualifiedName: string; file: string };

type RustAnswer = ReturnType<typeof rustFromDb>;

/**
 * For a Rust target `full` says that nothing is open: no site, path or outside caller that the lists leave out. For
 * other languages it says only that there is no unproved caller, and many of their calls are in no list at all.
 */
const confidenceOf = (
	unresolvedEdges: number,
	rust: RustAnswer | undefined,
): BlastRadiusResult["confidence"] =>
	unresolvedEdges === 0 &&
	!rust?.callersViaTrait &&
	!rust?.sections.externalTraits &&
	(rust?.canBeFull ?? true)
		? "full"
		: "partial";

export type BlastExtra = Pick<
	RepoCache,
	"symbols" | "refs" | "imports" | "traitImpls" | "moduleCalls"
> & { worktreePath?: string };

const NOTHING_SHARED = { keys: [], calls: [], isUnclear: () => false };

export type BlastTier = {
	hop: number;
	label: string;
	hits: BlastHit[];
};

function keyWalkInMemory(
	targetKey: string,
	calls: CallEdge[],
	functions: FunctionNode[],
	maxHops: number,
) {
	// Build reverse adjacency: callee -> callers
	const reverseAdj = new Map<string, Set<string>>();
	for (const edge of calls) {
		if (edge.to.startsWith("::")) continue;
		let callers = reverseAdj.get(edge.to);
		if (!callers) {
			callers = new Set();
			reverseAdj.set(edge.to, callers);
		}
		callers.add(edge.from);
	}

	// BFS from target
	const visited = new Set<string>();
	visited.add(targetKey);
	const hits: BlastHit[] = [];
	let frontier = [targetKey];
	let hop = 0;

	while (frontier.length > 0 && hop < maxHops) {
		hop++;
		const nextFrontier: string[] = [];
		for (const key of frontier) {
			const callers = reverseAdj.get(key);
			if (!callers) continue;
			for (const caller of callers) {
				if (visited.has(caller)) continue;
				visited.add(caller);
				nextFrontier.push(caller);

				const { file, name } = splitKey(caller);
				const callerFunc = functions.find(
					(f) => f.file === file && f.qualifiedName === name,
				);
				hits.push({
					qualifiedName: name,
					file,
					hop,
					exported: callerFunc?.exported ?? false,
				});
			}
		}
		frontier = nextFrontier;
	}

	const tiers = tiersOf(hits, "callers");
	return { tiers, totalAffected: countHits(tiers) };
}

export function queryBlastRadius(
	target: { qualifiedName: string; file: string },
	calls: CallEdge[],
	functions: FunctionNode[],
	options?: { maxHops?: number },
	extra?: BlastExtra,
): BlastRadiusResult {
	const maxHops = options?.maxHops ?? 5;
	const targetKey = `${target.file}::${target.qualifiedName}`;
	const rust = isRust(target.file)
		? rustInMemory(targetKey, calls, functions, maxHops, extra)
		: undefined;

	const matchingFns = functions.filter(
		(f) => f.file === target.file && f.qualifiedName === target.qualifiedName,
	);
	// What is no function has no row there.
	const own = matchingFns.length === 0 ? rust?.target : undefined;
	const exported = own?.exported ?? matchingFns.some((f) => f.exported);
	const overloadCount = matchingFns.length > 1 ? matchingFns.length : undefined;

	const { tiers, totalAffected } =
		rust ?? keyWalkInMemory(targetKey, calls, functions, maxHops);

	const unproved = unprovedCallers(
		target,
		memoryUnproved(calls, extra),
		rust?.shared ?? NOTHING_SHARED,
		extra?.worktreePath,
	);
	const unresolvedEdges = unproved.total + (rust?.keptOut ?? 0);

	return {
		target: {
			qualifiedName: target.qualifiedName,
			file: target.file,
			exported,
			...(own?.range ? { range: own.range } : {}),
		},
		totalAffected,
		unresolvedEdges,
		confidence: confidenceOf(unresolvedEdges, rust),
		tiers,
		overloadCount,
		...(rust?.callersViaTrait ? { callersViaTrait: rust.callersViaTrait } : {}),
		...(extra ? { unprovedCallers: unproved } : {}),
		...rust?.sections,
	};
}

function functionRanges(db: Database.Database) {
	const rangeStmt = db.prepare(
		"SELECT line, col, end_line, end_col FROM functions WHERE file = ? AND qualified_name = ? LIMIT 1",
	);
	return (file: string, name: string): Range | undefined => {
		const r = rangeStmt.get(file, name) as
			| {
					line: number;
					col: number | null;
					end_line: number | null;
					end_col: number | null;
			  }
			| undefined;
		return r && rowRange(r.line, r.col, r.end_line, r.end_col);
	};
}

function keyWalkFromDb(
	db: Database.Database,
	targetKey: string,
	maxHops: number,
) {
	// reachable callers + min hop via recursive CTE (cycles bounded by maxHops).
	// Seed/recursed keys are always resolved (file::name), so an unresolved
	// ('::'-prefixed) to_key can never match to_key = b.key -> excluded naturally.
	const rows = db
		.prepare(
			`WITH RECURSIVE blast(key, hop) AS (
		   SELECT ?, 0
		   UNION
		   SELECT c.from_key, b.hop + 1
		   FROM blast b JOIN calls c ON c.to_key = b.key
		   WHERE b.hop < ?
		 )
		 SELECT key, MIN(hop) AS hop FROM blast WHERE key <> ? GROUP BY key`,
		)
		.all(targetKey, maxHops, targetKey) as Array<{
		key: string;
		hop: number;
	}>;

	const expStmt = db.prepare(
		"SELECT MAX(exported) AS e FROM functions WHERE file = ? AND qualified_name = ?",
	);
	const rangeOf = functionRanges(db);

	// keys present at each hop (hop 0 == the target) for callSite resolution
	const hopKeys = new Map<number, string[]>([[0, [targetKey]]]);
	for (const r of rows) {
		const arr = hopKeys.get(r.hop) ?? [];
		arr.push(r.key);
		hopKeys.set(r.hop, arr);
	}
	const callSiteOf = (callerKey: string, hop: number): Range | undefined => {
		const callees = hopKeys.get(hop - 1) ?? [];
		if (callees.length === 0) return undefined;
		const placeholders = callees.map(() => "?").join(",");
		const row = db
			.prepare(
				`SELECT site_line, site_col, site_end_line, site_end_col
				 FROM calls
				 WHERE from_key = ? AND to_key IN (${placeholders}) AND site_line IS NOT NULL
				 ORDER BY site_line, site_col LIMIT 1`,
			)
			.get(callerKey, ...callees) as
			| {
					site_line: number;
					site_col: number;
					site_end_line: number;
					site_end_col: number;
			  }
			| undefined;
		return (
			row &&
			rowRange(row.site_line, row.site_col, row.site_end_line, row.site_end_col)
		);
	};

	const hits: BlastHit[] = [];
	for (const r of rows) {
		const { file, name } = splitKey(r.key);
		const e = expStmt.get(file, name) as { e: number | null } | undefined;
		const hit: BlastHit = {
			qualifiedName: name,
			file,
			hop: r.hop,
			exported: (e?.e ?? 0) === 1,
		};
		const range = rangeOf(file, name);
		if (range) hit.range = range;
		const callSite = callSiteOf(r.key, r.hop);
		if (callSite) hit.callSite = callSite;
		hits.push(hit);
	}

	const tiers = tiersOf(hits, "callers");
	return { tiers, totalAffected: countHits(tiers) };
}

/**
 * SQL-native blast radius: reads the per-worktree .db readonly and walks reverse
 * call edges from the target, with a recursive CTE or, for Rust, definition by
 * definition, never materializing the full calls/functions arrays. Preserves queryBlastRadius's exact result semantics and
 * enriches hits/target with v3.1 function ranges and the deterministic call-site.
 */
export function queryBlastRadiusDb(
	dbPath: string,
	target: { qualifiedName: string; file: string },
	options?: { maxHops?: number },
): BlastRadiusResult {
	const maxHops = options?.maxHops ?? 5;
	const targetKey = `${target.file}::${target.qualifiedName}`;
	const db = new Database(dbPath, { readonly: true });
	try {
		// target export visibility + overload count
		const tfns = db
			.prepare(
				"SELECT exported FROM functions WHERE file = ? AND qualified_name = ?",
			)
			.all(target.file, target.qualifiedName) as Array<{ exported: number }>;
		const overloadCount = tfns.length > 1 ? tfns.length : undefined;

		const worktree = db
			.prepare("SELECT value FROM meta WHERE key = 'worktreePath'")
			.get() as { value: string } | undefined;

		const rust = isRust(target.file)
			? rustFromDb(db, targetKey, maxHops)
			: undefined;
		const own = tfns.length === 0 ? rust?.target : undefined;
		const exported = own?.exported ?? tfns.some((r) => r.exported === 1);

		const { tiers, totalAffected } =
			rust ?? keyWalkFromDb(db, targetKey, maxHops);

		const unproved = unprovedCallers(
			target,
			dbUnproved(db),
			rust?.shared ?? NOTHING_SHARED,
			worktree?.value,
		);
		const unresolvedEdges = unproved.total;

		const targetRange =
			own?.range ?? functionRanges(db)(target.file, target.qualifiedName);
		return {
			target: {
				qualifiedName: target.qualifiedName,
				file: target.file,
				exported,
				...(targetRange ? { range: targetRange } : {}),
			},
			totalAffected,
			unresolvedEdges,
			confidence: confidenceOf(unresolvedEdges, rust),
			tiers,
			overloadCount,
			...(rust?.callersViaTrait
				? { callersViaTrait: rust.callersViaTrait }
				: {}),
			unprovedCallers: unproved,
			...rust?.sections,
		};
	} finally {
		db.close();
		// A readonly open of a WAL-mode db creates regenerable -wal/-shm artifacts.
		// They never hold committed data here (writers replace the .db by atomic
		// rename, never by opening dbPath in WAL), so removing them after the read
		// keeps the cache dir clean and avoids stale sidecars next to the file.
		for (const sfx of ["-wal", "-shm"]) {
			fs.rmSync(dbPath + sfx, { force: true });
		}
	}
}
