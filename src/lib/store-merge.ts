// src/lib/store-merge.ts
// Merges an old cache store into a project's live one. Other processes may be
// using the live store: the memory CLI, the hooks and session capture do not
// take the migration lock. So nothing in the live store is moved, replaced or
// deleted, and whatever cannot be added next to it is reported as a conflict.
import fs from "node:fs";
import path from "node:path";
import type { Database as DB } from "better-sqlite3";
import { MODEL_NAME } from "./embed-provider.js";
import { openMemoryIndex } from "./memory/index.js";
import { ensureRegistry, type TypeRegistry } from "./memory/registry.js";
import {
	readVectorIndex,
	writeVectorIndex,
	type VectorIndex,
} from "./vector-sidecar.js";

const BUSY_TIMEOUT_MS = 30_000;
const VECTOR_ATTEMPTS = 5;
const TRIAGE_MARKER = ".capture-triage-v1.done";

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
		for (const name of list(path.join(from, location))) {
			if (!name.endsWith(".md")) continue;
			const other = location === "memories" ? "trash" : "memories";
			fs.mkdirSync(path.join(to, location), { recursive: true });
			if (
				fs.existsSync(path.join(to, other, name)) ||
				!placeNew(path.join(from, location, name), path.join(to, location, name))
			) {
				conflicts.push(path.join("memory", location, name));
			}
		}
	}
	for (const name of list(path.join(from, "extractor-runs"))) {
		fs.mkdirSync(path.join(to, "extractor-runs"), { recursive: true });
		const rel = path.join("extractor-runs", name);
		if (!placeNew(path.join(from, rel), path.join(to, rel))) {
			conflicts.push(path.join("memory", rel));
		}
	}
	if (!mergeMemoryRows(path.join(from, "index.sqlite"), repoKey)) {
		conflicts.push(path.join("memory", "index.sqlite"));
	}
	await mergeTypes(from, to);
	await mergeVectors(from, to);
	// The live store's captures were triaged, but the added ones may not be.
	if (!fs.existsSync(path.join(from, TRIAGE_MARKER))) {
		fs.rmSync(path.join(to, TRIAGE_MARKER), { force: true });
	}
	return conflicts;
}

/** Copies the rows of memories the live index does not have, in one
 *  transaction, so a write in progress finishes first. Returns false when the
 *  old index cannot be read; reconcile then rebuilds its rows from the files. */
function mergeMemoryRows(oldDb: string, repoKey: string): boolean {
	if (!fs.existsSync(oldDb)) return true;
	const index = openMemoryIndex(repoKey);
	try {
		const db = index.rawDb();
		db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
		db.prepare("ATTACH DATABASE ? AS old").run(oldDb);
		db.transaction(() => {
			db.exec(
				"CREATE TEMP TABLE live AS SELECT id FROM main.memories; CREATE TEMP TABLE added AS SELECT id FROM old.memories WHERE id NOT IN (SELECT id FROM live)",
			);
			const isAdded = "memory_id IN (SELECT id FROM added)";
			copyRows(db, "memories", "id IN (SELECT id FROM added)");
			copyRows(db, "memory_scope", isAdded);
			copyRows(db, "memory_fts", isAdded);
			copyRows(db, "memory_dismissals", isAdded);
			// Purged memories keep their audit rows but have no row of their own.
			copyRows(db, "memory_audit", "memory_id NOT IN (SELECT id FROM live)");
			copyRows(
				db,
				"memory_links",
				"src_id IN (SELECT id FROM main.memories) AND dst_id IN (SELECT id FROM main.memories)",
			);
			copyRows(db, "dismissal_reconciled_sessions", "1");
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

/** Copies the columns both versions of the table have. OR IGNORE is limited to
 *  tables where an existing row means the same thing, so that a real failure
 *  in the others is not hidden. */
function copyRows(db: DB, table: string, where: string): void {
	const columns = (schema: string) =>
		(
			db.pragma(`${schema}.table_info(${table})`) as { name: string }[]
		).map((c) => c.name);
	const live = new Set(columns("main"));
	const shared = columns("old").filter((c) => live.has(c));
	if (shared.length === 0) return; // the old index predates this table
	const orIgnore = [
		"memory_audit",
		"memory_links",
		"dismissal_reconciled_sessions",
	].includes(table);
	db.exec(
		`INSERT ${orIgnore ? "OR IGNORE " : ""}INTO main.${table} (${shared.join(", ")}) SELECT ${shared.join(", ")} FROM old.${table} WHERE ${where}`,
	);
}

async function mergeTypes(from: string, to: string): Promise<void> {
	const oldFile = path.join(from, "types.json");
	if (!fs.existsSync(oldFile)) return;
	const read = (file: string) =>
		JSON.parse(fs.readFileSync(file, "utf8")) as TypeRegistry;
	await ensureRegistry(to);
	const liveFile = path.join(to, "types.json");
	const live = read(liveFile);
	const merged = { ...read(oldFile).types, ...live.types };
	if (Object.keys(merged).length === Object.keys(live.types).length) return;
	const tmp = path.join(from, "types.merged.json");
	fs.writeFileSync(
		tmp,
		JSON.stringify({ ...live, types: merged }, null, 2) + "\n",
	);
	fs.renameSync(tmp, liveFile);
}

/** Vectors have no lock and are rewritten whole, so check the result and try
 *  again if another process wrote at the same time. */
async function mergeVectors(from: string, to: string): Promise<void> {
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
	const conflicts: string[] = [];
	const oldSessions = path.join(from, "sessions");
	fs.mkdirSync(path.join(to, "sessions"), { recursive: true });
	appendManifest(from, to);
	for (const id of list(oldSessions)) {
		if (
			!placeNew(path.join(oldSessions, id), path.join(to, "sessions", id))
		) {
			conflicts.push(path.join("history", "sessions", id));
		}
	}
	return conflicts;
}

/** Lists the old sessions in the live manifest, because search reads only the
 *  listed ones. Readers drop duplicates, so repeating this is harmless. */
function appendManifest(from: string, to: string): void {
	const oldManifest = path.join(from, "manifest.jsonl");
	const lines = fs.existsSync(oldManifest)
		? fs.readFileSync(oldManifest, "utf8").split("\n").filter(Boolean)
		: [];
	for (const id of list(path.join(from, "sessions"))) {
		const file = path.join(from, "sessions", id, "session.json");
		if (lines.some((l) => l.includes(`"${id}"`)) || !fs.existsSync(file)) {
			continue;
		}
		let startedAt = "";
		try {
			startedAt = JSON.parse(fs.readFileSync(file, "utf8")).startedAt ?? "";
		} catch {
			// list it anyway: the session's text may still be readable
		}
		lines.push(JSON.stringify({ id, startedAt }));
	}
	if (lines.length === 0) return;
	fs.appendFileSync(path.join(to, "manifest.jsonl"), lines.join("\n") + "\n");
}

function list(dir: string): string[] {
	return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}
