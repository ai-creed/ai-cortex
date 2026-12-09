// src/lib/store-merge.ts
// Merges an old cache store into a project's live one. Other processes may be
// using the live store: the memory CLI, the hooks and session capture do not
// take the migration lock. So nothing in the live store is moved, replaced or
// deleted, and whatever cannot be added next to it is reported as a conflict.
import fs from "node:fs";
import path from "node:path";
import type { Database as DB } from "better-sqlite3";
import { MODEL_NAME } from "./embed-provider.js";
import type { ManifestEntry } from "./history/manifest.js";
import type { SessionRecord } from "./history/types.js";
import { openMemoryIndex } from "./memory/index.js";
import { ensureRegistry, type TypeRegistry } from "./memory/registry.js";
import {
	readVectorIndex,
	writeVectorIndex,
	type VectorIndex,
} from "./vector-sidecar.js";

const BUSY_TIMEOUT_MS = 30_000;
const VECTOR_ATTEMPTS = 5;
const MANIFEST = "manifest.jsonl";
const TRIAGE_MARKER = ".capture-triage-v1.done";
// Entries of a memory folder that are merged by content or can be rebuilt.
// Everything else is moved as it is, or kept as a conflict.
const MERGED_OR_REBUILT = new Set([
	"memories",
	"trash",
	"extractor-runs",
	"index.sqlite",
	"index.sqlite-wal",
	"index.sqlite-shm",
	"types.json",
	"types.merged.json",
	".vectors.bin",
	".vectors.meta.json",
	".vectors-merged",
	".last-auto-sweep",
	TRIAGE_MARKER,
]);

/** Moves a file or folder to `to` unless something is already there. There is
 *  no separate existence check, so another process cannot get in between. */
export function placeNew(from: string, to: string): boolean {
	if (fs.statSync(from).isDirectory()) {
		try {
			fs.renameSync(from, to); // also succeeds over an empty folder
			return true;
		} catch (err) {
			if (fs.existsSync(to)) return false;
			throw err;
		}
	}
	try {
		fs.linkSync(from, to); // unlike rename, never overwrites a file
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		// An interrupted earlier call may have linked it and not unlinked it.
		if (fs.statSync(from).ino !== fs.statSync(to).ino) return false;
	}
	fs.unlinkSync(from);
	return true;
}

/** Adds one top-level entry of an old store to the live one and returns the
 *  paths left in `incoming` because the live store has its own version. Safe
 *  to repeat after an interruption. */
export async function mergeEntry(
	incoming: string,
	repoDir: string,
	entry: string,
): Promise<string[]> {
	const from = path.join(incoming, entry);
	const to = path.join(repoDir, entry);
	if (placeNew(from, to)) return [];
	if (entry === "memory") return mergeMemory(from, to, path.basename(repoDir));
	if (entry === "history") return mergeHistory(from, to);
	return [entry];
}

async function mergeMemory(
	from: string,
	to: string,
	repoKey: string,
): Promise<string[]> {
	const conflicts: string[] = [];
	// Files before rows: a reconcile running now deletes rows without a file.
	for (const location of ["memories", "trash"]) {
		const other = location === "memories" ? "trash" : "memories";
		conflicts.push(
			...moveEntries(from, to, location, (name) =>
				fs.existsSync(path.join(to, other, name)),
			),
		);
	}
	// The project has its own version of these, even if it has no row yet: a
	// memory's file is written before its row.
	const keptIds = new Set(
		conflicts
			.filter((c) => c.endsWith(".md"))
			.map((c) => path.basename(c, ".md")),
	);
	conflicts.push(...moveEntries(from, to, "extractor-runs"));
	conflicts.push(
		...moveEntries(from, to, "", (name) =>
			MERGED_OR_REBUILT.has(name) ? "skip" : false,
		),
	);
	if (!mergeMemoryRows(path.join(from, "index.sqlite"), repoKey, keptIds)) {
		conflicts.push("index.sqlite");
	}
	if (!(await mergeTypes(from, to))) conflicts.push("types.json");
	await mergeVectors(from, to, keptIds);
	// The live store's captures were triaged, but the added ones may not be.
	if (!fs.existsSync(path.join(from, TRIAGE_MARKER))) {
		fs.rmSync(path.join(to, TRIAGE_MARKER), { force: true });
	}
	return conflicts.map((c) => path.join("memory", c));
}

/** Moves the entries of one folder and returns the paths that stay because the
 *  live store has its own. `rule` can skip an entry or make it a conflict. */
function moveEntries(
	from: string,
	to: string,
	folder: string,
	rule: (name: string) => boolean | "skip" = () => false,
): string[] {
	const conflicts: string[] = [];
	for (const name of list(path.join(from, folder))) {
		const verdict = rule(name);
		if (verdict === "skip" || name.endsWith(".tmp")) continue;
		const rel = path.join(folder, name);
		fs.mkdirSync(path.join(to, folder), { recursive: true });
		if (verdict || !placeNew(path.join(from, rel), path.join(to, rel))) {
			conflicts.push(rel);
		}
	}
	return conflicts;
}

/** Copies the old index's rows, except those of `keptIds`, in one transaction,
 *  so a write in progress finishes first. Returns false when the old index
 *  cannot be read; reconcile then rebuilds its rows from the files.
 *
 *  A reconcile can index a moved file before this runs. Such a memory already
 *  has a row but is still the old store's, so its history is added to it. */
function mergeMemoryRows(
	oldDb: string,
	repoKey: string,
	keptIds: Set<string>,
): boolean {
	if (!fs.existsSync(oldDb)) return true;
	const index = openMemoryIndex(repoKey);
	try {
		const db = index.rawDb();
		db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
		db.prepare("ATTACH DATABASE ? AS old").run(oldDb);
		db.transaction(() => {
			db.exec("CREATE TEMP TABLE kept (id TEXT PRIMARY KEY)");
			const keep = db.prepare("INSERT INTO kept VALUES (?)");
			for (const id of keptIds) keep.run(id);
			db.exec(
				"CREATE TEMP TABLE added AS SELECT id FROM old.memories WHERE id NOT IN (SELECT id FROM main.memories) AND id NOT IN (SELECT id FROM kept)",
			);
			const isAdded = "memory_id IN (SELECT id FROM added)";
			const isOld = "memory_id NOT IN (SELECT id FROM kept)";
			copyRows(db, "memories", "id IN (SELECT id FROM added)");
			const merged = db
				.prepare(
					"SELECT id FROM old.memories WHERE id NOT IN (SELECT id FROM kept)",
				)
				.pluck()
				.all() as string[];
			index.markMerged(merged);
			copyRows(db, "memory_scope", isAdded);
			copyRows(db, "memory_fts", isAdded);
			copyRows(db, "memory_dismissals", isOld);
			// Reconcile's note that it found the file takes the version number of
			// the old store's own entry.
			db.exec(
				`DELETE FROM main.memory_audit WHERE ${isOld} AND change_type = 'reconcile' AND reason = 'adopted from disk' AND EXISTS (SELECT 1 FROM old.memory_audit o WHERE o.memory_id = main.memory_audit.memory_id AND o.version = main.memory_audit.version)`,
			);
			copyRows(db, "memory_audit", isOld);
			copyRows(
				db,
				"memory_links",
				"src_id NOT IN (SELECT id FROM kept) AND src_id IN (SELECT id FROM main.memories) AND dst_id IN (SELECT id FROM main.memories)",
			);
			copyRows(db, "dismissal_reconciled_sessions", "1");
			copyUsage(db);
		}).immediate();
		return true;
	} catch (err) {
		const code = String((err as { code?: string }).code);
		// A busy or full disk may pass: fail, so that the next call tries again.
		if (/^SQLITE_(BUSY|LOCKED|FULL|IOERR)/.test(code)) throw err;
		if (!code.startsWith("SQLITE_")) throw err;
		return false;
	} finally {
		index.close();
	}
}

/** Restores the usage counters of memories that a reconcile indexed first. The
 *  larger value is kept, so repeating this changes nothing. */
function copyUsage(db: DB): void {
	const old = new Set(columnsOf(db, "old", "memories"));
	for (const column of ["get_count", "re_extract_count", "last_accessed_at"]) {
		if (!old.has(column)) continue;
		db.exec(
			`UPDATE main.memories SET ${column} = o.${column} FROM old.memories o WHERE o.id = main.memories.id AND o.id NOT IN (SELECT id FROM kept) AND o.${column} IS NOT NULL AND (main.memories.${column} IS NULL OR o.${column} > main.memories.${column})`,
		);
	}
}

function columnsOf(db: DB, schema: "main" | "old", table: string): string[] {
	return (
		db.pragma(`${schema}.table_info(${table})`) as { name: string }[]
	).map((c) => c.name);
}

/** Copies the columns both versions of the table have. OR IGNORE is limited to
 *  tables where an existing row means the same thing, so that a real failure
 *  in the others is not hidden. */
function copyRows(db: DB, table: string, where: string): void {
	const live = new Set(columnsOf(db, "main", table));
	const shared = columnsOf(db, "old", table).filter((c) => live.has(c));
	if (shared.length === 0) return; // the old index predates this table
	const orIgnore = [
		"memory_audit",
		"memory_links",
		"memory_dismissals",
		"dismissal_reconciled_sessions",
	].includes(table);
	db.exec(
		`INSERT ${orIgnore ? "OR IGNORE " : ""}INTO main.${table} (${shared.join(", ")}) SELECT ${shared.join(", ")} FROM old.${table} WHERE ${where}`,
	);
}

/** Adds the old store's memory types. Returns false when the live store
 *  defines one of them differently; its own definition stays. */
async function mergeTypes(from: string, to: string): Promise<boolean> {
	const oldFile = path.join(from, "types.json");
	if (!fs.existsSync(oldFile)) return true;
	const read = (file: string) =>
		JSON.parse(fs.readFileSync(file, "utf8")) as TypeRegistry;
	await ensureRegistry(from); // both at the current registry version
	await ensureRegistry(to);
	let old: TypeRegistry["types"];
	try {
		old = read(oldFile).types;
	} catch {
		return false; // damaged: keep it in the quarantine, do not fail the call
	}
	const liveFile = path.join(to, "types.json");
	const live = read(liveFile);
	const merged = { ...old, ...live.types };
	const agree = Object.keys(old).every(
		(name) => JSON.stringify(old[name]) === JSON.stringify(merged[name]),
	);
	if (Object.keys(merged).length === Object.keys(live.types).length) {
		return agree;
	}
	const tmp = path.join(from, "types.merged.json");
	fs.writeFileSync(
		tmp,
		JSON.stringify({ ...live, types: merged }, null, 2) + "\n",
	);
	fs.renameSync(tmp, liveFile);
	return agree;
}

/** Vectors have no lock and are rewritten whole, so check the result and try
 *  again if another process wrote at the same time. */
async function mergeVectors(
	from: string,
	to: string,
	keptIds: Set<string>,
): Promise<void> {
	const old = await readVectors(from);
	if (!old) return;
	const known = new Map<string, { hash: string; vector: Float32Array }>();
	const add = (index: VectorIndex) => {
		const { dim, entries } = index.meta;
		entries.forEach((e, i) =>
			known.set(e.path, {
				hash: e.hash,
				vector: index.matrix.slice(i * dim, (i + 1) * dim),
			}),
		);
	};
	add(old);
	for (const id of keptIds) known.delete(`memory:${id}`);
	const { modelName, dim } = old.meta;
	const staged = path.join(from, ".vectors-merged");
	fs.mkdirSync(staged, { recursive: true });
	for (let attempt = 0; attempt < VECTOR_ATTEMPTS; attempt++) {
		const live = await readVectors(to);
		if (live) {
			const present = new Set(live.meta.entries.map((e) => e.path));
			add(live);
			if ([...known.keys()].every((key) => present.has(key))) return;
		}
		const matrix = new Float32Array(known.size * dim);
		[...known.values()].forEach((v, i) => matrix.set(v.vector, i * dim));
		const entries = [...known].map(([key, v]) => ({ path: key, hash: v.hash }));
		await writeVectorIndex(staged, {
			matrix,
			meta: { modelName, dim, count: entries.length, entries },
		});
		for (const name of fs.readdirSync(staged)) {
			fs.renameSync(path.join(staged, name), path.join(to, name));
		}
	}
}

/** Null when missing, made by another model, or damaged. Search by text does
 *  not need vectors, so none of these may stop the merge. */
async function readVectors(dir: string): Promise<VectorIndex | null> {
	try {
		return await readVectorIndex(dir, MODEL_NAME);
	} catch {
		return null;
	}
}

function mergeHistory(from: string, to: string): string[] {
	completeManifest(from);
	const conflicts = [
		...moveEntries(from, to, "sessions"),
		...moveEntries(from, to, "", (name) =>
			name === "sessions" || name === MANIFEST ? "skip" : false,
		),
	];
	appendManifest(from, to);
	return conflicts.map((c) => path.join("history", c));
}

function manifestEntries(dir: string): ManifestEntry[] {
	const file = path.join(dir, MANIFEST);
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.flatMap((line) => {
			try {
				const entry = JSON.parse(line) as ManifestEntry;
				return entry.id ? [entry] : [];
			} catch {
				return []; // blank or damaged, as in readManifest
			}
		});
}

/** Entries for the sessions in a history folder, as a directory scan finds
 *  them, made from each session's own record. */
function scanSessions(dir: string): ManifestEntry[] {
	const entries: ManifestEntry[] = [];
	for (const id of list(path.join(dir, "sessions"))) {
		const file = path.join(dir, "sessions", id, "session.json");
		if (!fs.existsSync(file)) continue;
		let startedAt = "";
		let endedAt: string | undefined;
		try {
			const rec = JSON.parse(fs.readFileSync(file, "utf8")) as SessionRecord;
			startedAt = rec.startedAt ?? "";
			endedAt = rec.endedAt ?? undefined;
		} catch {
			// list it anyway, as a directory scan would
		}
		entries.push({ id, startedAt, endedAt });
	}
	return entries;
}

function toLines(entries: ManifestEntry[]): string {
	return entries.map((e) => JSON.stringify(e) + "\n").join("");
}

/** Completes the old manifest before its sessions move, so that a repeated
 *  call still knows about the ones already moved. */
function completeManifest(from: string): void {
	const listed = new Set(manifestEntries(from).map((e) => e.id));
	const missing = scanSessions(from).filter((e) => !listed.has(e.id));
	if (missing.length === 0) return;
	fs.appendFileSync(path.join(from, MANIFEST), "\n" + toLines(missing));
}

/** Lists the moved sessions in the live manifest. Without one, search scans the
 *  folders, and it stops doing so as soon as a manifest exists. So the
 *  project's own sessions are listed in the same write.
 *
 *  A capture can add its own line at any moment. The lines added here are
 *  marked, and readManifest never lets a marked line replace another. */
function appendManifest(from: string, to: string): void {
	const live = manifestEntries(to);
	const listed = new Set(live.map((e) => e.id));
	const moved = manifestEntries(from).filter(
		({ id }) =>
			!listed.has(id) &&
			!fs.existsSync(path.join(from, "sessions", id)) &&
			fs.existsSync(path.join(to, "sessions", id)),
	);
	if (moved.length === 0) return;
	const movedIds = new Set(moved.map((e) => e.id));
	const own =
		live.length === 0
			? scanSessions(to).filter((e) => !movedIds.has(e.id))
			: [];
	fs.appendFileSync(
		path.join(to, MANIFEST),
		toLines([...own, ...moved].map((e) => ({ ...e, merged: true as const }))),
	);
}

function list(dir: string): string[] {
	return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}
