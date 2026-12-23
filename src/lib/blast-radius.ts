import fs from "node:fs";
import Database from "better-sqlite3";
import {
	type EdgeSource,
	type LinkedCall,
	type Reached,
	walkRustCallers,
} from "./blast-walk.js";
import type {
	BlastHit,
	CallEdge,
	FunctionNode,
	Range,
	RepoCache,
	SymbolNode,
	TraitImplRow,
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
};

export type BlastExtra = Pick<
	RepoCache,
	"symbols" | "refs" | "imports" | "traitImpls" | "moduleCalls"
> & { worktreePath?: string };

export type BlastTier = {
	hop: number;
	label: string;
	hits: BlastHit[];
};

const isRustTarget = ({ file }: { file: string }): boolean =>
	file.endsWith(".rs");

function tiersOf(hits: BlastHit[], callers: string): BlastTier[] {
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

const countHits = (tiers: BlastTier[]): number =>
	tiers.reduce((sum, t) => sum + t.hits.length, 0);

/** The tiers of a Rust walk, and those via a trait, which are left out when there are none. */
function rustTiers(
	proved: Reached[],
	viaTrait: Reached[],
	hitOf: (reached: Reached) => BlastHit,
): Pick<BlastRadiusResult, "tiers" | "totalAffected" | "callersViaTrait"> {
	const tiers = tiersOf(proved.map(hitOf), "callers");
	const via = tiersOf(viaTrait.map(hitOf), "callers via trait");
	return {
		tiers,
		totalAffected: countHits(tiers),
		...(via.length > 0
			? { callersViaTrait: { totalAffected: countHits(via), tiers: via } }
			: {}),
	};
}

function hitOf(reached: Reached, exported: boolean): BlastHit {
	const { file, name } = splitKey(reached.key);
	return {
		qualifiedName: name,
		file,
		hop: reached.hop,
		exported,
		...(reached.via ? { via: reached.via } : {}),
	};
}

function grouped<T>(rows: readonly T[], keyOf: (row: T) => string | undefined) {
	const groups = new Map<string, T[]>();
	for (const row of rows) {
		const key = keyOf(row);
		if (key === undefined) continue;
		const group = groups.get(key);
		if (group) group.push(row);
		else groups.set(key, [row]);
	}
	return groups;
}

function memorySource(
	calls: CallEdge[],
	traitImpls: TraitImplRow[],
): EdgeSource {
	const callsByCallee = grouped(calls, (c) => c.to);
	const implsByMethod = grouped(traitImpls, (t) => t.methodKey);
	return {
		callsTo: (key) =>
			(callsByCallee.get(key) ?? []).map((c) => ({
				from: c.from,
				fromDef: c.fromDef,
				to: c.to,
				toDef: c.toDef,
				traitDispatch: c.traitDispatch === true,
				site: c.site,
			})),
		traitImplsOf: (key) => implsByMethod.get(key) ?? [],
	};
}

/** The symbol of one definition under a key, which counts the definitions in the order of their names. */
function memoryDefinitions(symbols: SymbolNode[]) {
	const byKey = grouped(symbols, (s) => `${s.file}::${s.qualifiedName}`);
	return ({ key, def }: Reached): SymbolNode | undefined =>
		[...(byKey.get(key) ?? [])].sort(
			(a, b) =>
				a.nameRange.line - b.nameRange.line ||
				a.nameRange.column - b.nameRange.column,
		)[(def ?? 1) - 1];
}

/**
 * Without `extra` there are no traits to walk through, and the calls that the Rust walk keeps out of `tiers` count as
 * unresolved.
 */
function rustInMemory(
	targetKey: string,
	calls: CallEdge[],
	functions: FunctionNode[],
	maxHops: number,
	extra: BlastExtra | undefined,
) {
	const walk = walkRustCallers(
		targetKey,
		memorySource(calls, extra?.traitImpls ?? []),
		maxHops,
	);
	const definitionOf = memoryDefinitions(extra?.symbols ?? []);
	const toHit = (reached: Reached): BlastHit => {
		const { file, name } = splitKey(reached.key);
		const fn = functions.find(
			(f) => f.file === file && f.qualifiedName === name,
		);
		return hitOf(
			reached,
			fn?.exported ?? definitionOf(reached)?.exported ?? false,
		);
	};
	return {
		...rustTiers(walk.proved, extra ? walk.viaTrait : [], toHit),
		keptOut: walk.sharedName.length + (extra ? 0 : walk.keptOut.length),
	};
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
	const rust = isRustTarget(target)
		? rustInMemory(targetKey, calls, functions, maxHops, extra)
		: undefined;

	const matchingFns = functions.filter(
		(f) => f.file === target.file && f.qualifiedName === target.qualifiedName,
	);
	const exported = matchingFns.some((f) => f.exported);
	const overloadCount = matchingFns.length > 1 ? matchingFns.length : undefined;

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
	const hitsByHop = new Map<number, BlastHit[]>();
	let frontier = [targetKey];
	let hop = 0;

	while (!rust && frontier.length > 0 && hop < maxHops) {
		hop++;
		const nextFrontier: string[] = [];
		for (const key of frontier) {
			const callers = reverseAdj.get(key);
			if (!callers) continue;
			for (const caller of callers) {
				if (visited.has(caller)) continue;
				visited.add(caller);
				nextFrontier.push(caller);

				const sepIdx = caller.indexOf("::");
				const callerFile = caller.slice(0, sepIdx);
				const callerName = caller.slice(sepIdx + 2);
				const callerFunc = functions.find(
					(f) => f.file === callerFile && f.qualifiedName === callerName,
				);

				const hit: BlastHit = {
					qualifiedName: callerName,
					file: callerFile,
					hop,
					exported: callerFunc?.exported ?? false,
				};

				const hitsAtHop = hitsByHop.get(hop) ?? [];
				hitsAtHop.push(hit);
				hitsByHop.set(hop, hitsAtHop);
			}
		}
		frontier = nextFrontier;
	}

	const tiers =
		rust?.tiers ?? tiersOf([...hitsByHop.values()].flat(), "callers");
	const totalAffected = countHits(tiers);

	// Count unresolved edges that could plausibly match target
	const targetMethodPortion = target.qualifiedName.includes(".")
		? target.qualifiedName.slice(target.qualifiedName.lastIndexOf(".") + 1)
		: null;

	let unresolvedEdges = rust?.keptOut ?? 0;
	for (const edge of calls) {
		if (!edge.to.startsWith("::")) continue;
		const unresolvedName = edge.to.slice(2);
		if (unresolvedName === target.qualifiedName) {
			unresolvedEdges++;
		} else if (targetMethodPortion && unresolvedName === targetMethodPortion) {
			unresolvedEdges++;
		}
	}

	return {
		target: {
			qualifiedName: target.qualifiedName,
			file: target.file,
			exported,
		},
		totalAffected,
		unresolvedEdges,
		confidence:
			unresolvedEdges === 0 && !rust?.callersViaTrait ? "full" : "partial",
		tiers,
		overloadCount,
		...(rust?.callersViaTrait ? { callersViaTrait: rust.callersViaTrait } : {}),
	};
}

function sqlSource(db: Database.Database): EdgeSource {
	const calls = db.prepare(
		`SELECT from_key, from_def, to_key, to_def, trait_dispatch, site_line, site_col, site_end_line, site_end_col
		 FROM calls WHERE to_key = ?`,
	);
	const impls = db.prepare(
		"SELECT method_def, trait_name, trait_method_key FROM trait_impls WHERE method_key = ?",
	);
	return {
		callsTo: (key) =>
			(
				calls.all(key) as Array<{
					from_key: string;
					from_def: number | null;
					to_key: string;
					to_def: number | null;
					trait_dispatch: number | null;
					site_line: number | null;
					site_col: number;
					site_end_line: number;
					site_end_col: number;
				}>
			).map(
				(r): LinkedCall => ({
					from: r.from_key,
					fromDef: r.from_def ?? undefined,
					to: r.to_key,
					toDef: r.to_def ?? undefined,
					traitDispatch: r.trait_dispatch === 1,
					site:
						r.site_line === null
							? undefined
							: {
									line: r.site_line,
									column: r.site_col,
									endLine: r.site_end_line,
									endColumn: r.site_end_col,
								},
				}),
			),
		traitImplsOf: (key) =>
			(
				impls.all(key) as Array<{
					method_def: number | null;
					trait_name: string;
					trait_method_key: string | null;
				}>
			).map((r) => ({
				methodKey: key,
				methodDef: r.method_def ?? undefined,
				traitName: r.trait_name,
				traitMethodKey: r.trait_method_key ?? undefined,
			})),
	};
}

function rustFromDb(db: Database.Database, targetKey: string, maxHops: number) {
	const walk = walkRustCallers(targetKey, sqlSource(db), maxHops);
	const exportedFn = db.prepare(
		"SELECT MAX(exported) AS e FROM functions WHERE file = ? AND qualified_name = ?",
	);
	const definitions = db.prepare(
		"SELECT exported, line, col, end_line, end_col FROM symbols WHERE key = ? ORDER BY name_line, name_col",
	);
	const toHit = (reached: Reached): BlastHit => {
		const { file, name } = splitKey(reached.key);
		const fn = exportedFn.get(file, name) as { e: number | null };
		const symbol = definitions.all(reached.key)[(reached.def ?? 1) - 1] as
			| {
					exported: number;
					line: number;
					col: number;
					end_line: number;
					end_col: number;
			  }
			| undefined;
		const hit = hitOf(reached, (fn.e ?? symbol?.exported) === 1);
		if (symbol)
			hit.range = {
				line: symbol.line,
				column: symbol.col,
				endLine: symbol.end_line,
				endColumn: symbol.end_col,
			};
		if (reached.site) hit.callSite = reached.site;
		return hit;
	};
	return {
		...rustTiers(walk.proved, walk.viaTrait, toHit),
		keptOut: walk.sharedName.length,
	};
}

function splitKey(key: string): { file: string; name: string } {
	const i = key.indexOf("::");
	return { file: key.slice(0, i), name: key.slice(i + 2) };
}

/**
 * SQL-native blast radius: a readonly recursive CTE over the per-worktree .db
 * that walks reverse call edges from the target, never materializing the full
 * calls/functions arrays. Preserves queryBlastRadius's exact result semantics and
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
		const exported = tfns.some((r) => r.exported === 1);
		const overloadCount = tfns.length > 1 ? tfns.length : undefined;

		const rust = isRustTarget(target)
			? rustFromDb(db, targetKey, maxHops)
			: undefined;

		// reachable callers + min hop via recursive CTE (cycles bounded by maxHops).
		// Seed/recursed keys are always resolved (file::name), so an unresolved
		// ('::'-prefixed) to_key can never match to_key = b.key -> excluded naturally.
		const rows = (
			rust
				? []
				: db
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
						.all(targetKey, maxHops, targetKey)
		) as Array<{
			key: string;
			hop: number;
		}>;

		const expStmt = db.prepare(
			"SELECT MAX(exported) AS e FROM functions WHERE file = ? AND qualified_name = ?",
		);
		const rangeStmt = db.prepare(
			"SELECT line, col, end_line, end_col FROM functions WHERE file = ? AND qualified_name = ? LIMIT 1",
		);
		const rangeOf = (file: string, name: string): Range | undefined => {
			const r = rangeStmt.get(file, name) as
				| {
						line: number;
						col: number | null;
						end_line: number | null;
						end_col: number | null;
				  }
				| undefined;
			if (!r || r.col === null || r.end_line === null || r.end_col === null)
				return undefined;
			return {
				line: r.line,
				column: r.col,
				endLine: r.end_line,
				endColumn: r.end_col,
			};
		};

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
			if (!row) return undefined;
			return {
				line: row.site_line,
				column: row.site_col,
				endLine: row.site_end_line,
				endColumn: row.site_end_col,
			};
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

		// unresolved edge count (confidence). Method-portion clause only for dotted names.
		const methodPortion = target.qualifiedName.includes(".")
			? target.qualifiedName.slice(target.qualifiedName.lastIndexOf(".") + 1)
			: null;
		const unknownTargets = methodPortion
			? (
					db
						.prepare(
							"SELECT COUNT(*) AS c FROM calls WHERE to_key = ? OR to_key = ?",
						)
						.get(`::${target.qualifiedName}`, `::${methodPortion}`) as {
						c: number;
					}
				).c
			: (
					db
						.prepare("SELECT COUNT(*) AS c FROM calls WHERE to_key = ?")
						.get(`::${target.qualifiedName}`) as { c: number }
				).c;

		const unresolvedEdges = unknownTargets + (rust?.keptOut ?? 0);

		const tiers = rust?.tiers ?? tiersOf(hits, "callers");
		const totalAffected = countHits(tiers);

		const targetRange = rangeOf(target.file, target.qualifiedName);
		return {
			target: {
				qualifiedName: target.qualifiedName,
				file: target.file,
				exported,
				...(targetRange ? { range: targetRange } : {}),
			},
			totalAffected,
			unresolvedEdges,
			confidence:
				unresolvedEdges === 0 && !rust?.callersViaTrait ? "full" : "partial",
			tiers,
			overloadCount,
			...(rust?.callersViaTrait
				? { callersViaTrait: rust.callersViaTrait }
				: {}),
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
