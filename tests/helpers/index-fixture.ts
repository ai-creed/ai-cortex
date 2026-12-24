// tests/helpers/index-fixture.ts
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import {
	queryBlastRadius,
	queryBlastRadiusDb,
} from "../../src/lib/blast-radius.js";
import { getCacheDbFilePath } from "../../src/lib/cache-store.js";
import { indexRepo } from "../../src/lib/indexer.js";
import type { RepoCache } from "../../src/lib/models.js";
import { initRepo } from "./git-repos.js";

const FIXTURES = fileURLToPath(new URL("../fixtures", import.meta.url));

/** Copies tests/fixtures/<name> into `root`, commits it with initRepo and indexes it. */
export async function indexFixture(
	name: string,
	root: string,
): Promise<{ dir: string; dbPath: string; cache: RepoCache }> {
	const dir = path.join(root, name);
	fs.cpSync(path.join(FIXTURES, name), dir, { recursive: true });
	initRepo(dir);
	const cache = await indexRepo(dir);
	const dbPath = getCacheDbFilePath(cache.repoKey, cache.worktreeKey);
	return { dir, dbPath, cache };
}

/** A repo of `files` in `dir`, indexed, with the blast radius of a function from the store and from memory. */
export async function indexFiles(dir: string, files: Record<string, string>) {
	const cache = await indexRepo(initRepo(dir, files));
	const dbPath = getCacheDbFilePath(cache.repoKey, cache.worktreeKey);
	const lib = "src/lib.rs";
	const blast = (qualifiedName: string, file = lib, maxHops?: number) =>
		queryBlastRadiusDb(dbPath, { file, qualifiedName }, { maxHops });
	const inMemory = (qualifiedName: string, file = lib) =>
		queryBlastRadius(
			{ file, qualifiedName },
			cache.calls,
			cache.functions,
			{},
			cache,
		);
	return { dir, cache, blast, inMemory };
}

// Columns are listed by name so that a column added later does not change these rows.
const COLUMNS = {
	imports: "from_path, to_path",
	functions:
		"qualified_name, file, exported, is_default_export, line, is_declaration_only, col, end_line, end_col, id",
	calls:
		"from_key, to_key, kind, site_line, site_col, site_end_line, site_end_col",
	symbols:
		"key, file, qualified_name, name, kind, container_key, exported, is_default_export, is_declaration_only, " +
		"line, col, end_line, end_col, name_line, name_col, name_end_line, name_end_col",
	refs: "file, name, kind, line, col, end_line, end_col, to_key, from_key",
	reexports: "file, exported_name, source_name, specifier",
};

/** Keys: imports, functions, calls, symbols, refs, reexports (every 3.2 column under its SQL name, rows in rowid order)
 *  and blast (queryBlastRadiusDb for each functions row, in that order). */
export function contractRows(dbPath: string): Record<string, unknown[]> {
	const rows: Record<string, unknown[]> = {};
	const db = new Database(dbPath, { readonly: true });
	try {
		for (const [table, columns] of Object.entries(COLUMNS)) {
			rows[table] = db
				.prepare(`SELECT ${columns} FROM ${table} ORDER BY rowid`)
				.all();
		}
	} finally {
		db.close();
	}
	const functions = rows.functions as Array<{
		qualified_name: string;
		file: string;
	}>;
	// The rows of 3.2 have no `unprovedCallers`.
	rows.blast = functions.map((fn) => {
		const { unprovedCallers: _, ...rest } = queryBlastRadiusDb(dbPath, {
			qualifiedName: fn.qualified_name,
			file: fn.file,
		});
		return rest;
	});
	return rows;
}

export const OTHER_LANGUAGE_FIXTURES = [
	"symbols",
	"nav-acceptance",
	"c-cpp-mixed",
	"python-basic",
] as const;
