// tests/integration/contract-rows.test.ts
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { queryBlastRadiusDb } from "../../src/lib/blast-radius.js";
import { ensureFreshDb } from "../../src/lib/cache-coordinator.js";
import {
	readFromDb,
	transcodeCacheToDb,
} from "../../src/lib/cache-store-sqlite.js";
import type { RepoCache } from "../../src/lib/models.js";
import { resolveRepoIdentity } from "../../src/lib/repo-identity.js";
import { makeTempRoot } from "../helpers/git-repos.js";
import {
	OTHER_LANGUAGE_FIXTURES,
	contractRows,
	indexFixture,
} from "../helpers/index-fixture.js";

const GOLDEN = new URL(
	"../fixtures/golden/contract-3.2-rows.json",
	import.meta.url,
);

let root: string;
let golden: Record<string, Record<string, unknown[]>>;

beforeAll(() => {
	golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
	root = makeTempRoot("rows-");
});
afterAll(() => {
	if (root) fs.rmSync(root, { recursive: true, force: true });
});

function query<T = Record<string, unknown>>(dbPath: string, sql: string): T[] {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db.prepare(sql).all() as T[];
	} finally {
		db.close();
	}
}

function execSql(dbPath: string, sql: string): void {
	const db = new Database(dbPath);
	try {
		db.exec(sql);
	} finally {
		db.close();
	}
}

const columns = (dbPath: string, table: string): string[] =>
	query<{ name: string }>(dbPath, `PRAGMA table_info(${table})`).map(
		(c) => c.name,
	);

const indexedColumns = (dbPath: string, table: string): string[] =>
	query<{ name: string }>(dbPath, `PRAGMA index_list(${table})`)
		.flatMap((index) =>
			query<{ name: string }>(dbPath, `PRAGMA index_info(${index.name})`),
		)
		.map((c) => c.name)
		.sort();

const indexRust = (folder: string) =>
	indexFixture("rust-workspace", path.join(root, folder));

describe("index rows", () => {
	it.each(OTHER_LANGUAGE_FIXTURES)(
		"rows for each other language equal 3.2: %s",
		async (name) => {
			const { dbPath } = await indexFixture(name, root);
			expect(contractRows(dbPath)).toEqual(golden[name]);
			expect(
				query(
					dbPath,
					"SELECT * FROM calls WHERE from_def IS NOT NULL OR to_def IS NOT NULL OR trait_dispatch IS NOT NULL",
				),
			).toEqual([]);
			expect(query(dbPath, "SELECT * FROM trait_impls")).toEqual([]);
			expect(query(dbPath, "SELECT * FROM module_calls")).toEqual([]);
			expect(
				query(dbPath, "SELECT * FROM refs WHERE original IS NOT NULL"),
			).toEqual([]);
		},
	);
});

it.each(OTHER_LANGUAGE_FIXTURES)(
	"existing fields are unchanged for every non-Rust function: %s",
	async (name) => {
		const { dbPath, cache } = await indexFixture(
			name,
			path.join(root, "unchanged"),
		);
		const blast = golden[name].blast;
		expect(cache.functions).toHaveLength(blast.length);
		cache.functions.forEach((fn, i) => {
			const { unprovedCallers, ...rest } = queryBlastRadiusDb(dbPath, fn);
			expect(unprovedCallers).toBeDefined();
			expect(JSON.parse(JSON.stringify(rest))).toEqual(blast[i]);
		});
	},
);

describe("contract 3.3", () => {
	let dbPath: string;
	let cache: RepoCache;

	beforeAll(async () => {
		({ dbPath, cache } = await indexRust("a"));
	});

	it("writes schema 3.3 and store format 2", () => {
		expect(
			query(dbPath, "SELECT value FROM meta WHERE key = 'schemaVersion'"),
		).toEqual([{ value: "3.3" }]);
		expect(query(dbPath, "PRAGMA user_version")).toEqual([{ user_version: 2 }]);
	});

	it("creates the 3.3 tables, columns and indexes", () => {
		expect(columns(dbPath, "trait_impls")).toEqual([
			"method_key",
			"method_def",
			"trait_name",
			"trait_method_key",
		]);
		expect(columns(dbPath, "module_calls")).toEqual([
			"file",
			"to_key",
			"to_def",
			"kind",
			"trait_dispatch",
			"site_line",
			"site_col",
			"site_end_line",
			"site_end_col",
		]);
		expect(columns(dbPath, "calls").slice(-3)).toEqual([
			"from_def",
			"to_def",
			"trait_dispatch",
		]);
		expect(columns(dbPath, "refs").at(-1)).toBe("original");
		expect(indexedColumns(dbPath, "refs")).toEqual([
			"file",
			"line",
			"name",
			"original",
			"to_key",
		]);
		expect(indexedColumns(dbPath, "trait_impls")).toEqual([
			"method_key",
			"trait_method_key",
		]);
		expect(indexedColumns(dbPath, "module_calls")).toEqual(["to_key"]);
	});

	it("round-trips the new rows", () => {
		const site = { line: 3, column: 2, endLine: 3, endColumn: 9 };
		const input: RepoCache = {
			...cache,
			calls: [
				{ from: "a.rs::f", to: "a.rs::g", kind: "call", toDef: 0 },
				{
					from: "a.rs::f",
					to: "a.rs::T.m",
					kind: "method",
					site,
					fromDef: 1,
					toDef: 2,
					traitDispatch: true,
				},
				{ from: "a.rs::f", to: "::h", kind: "call" },
			],
			moduleCalls: [
				{
					file: "a.rs",
					to: "a.rs::g",
					kind: "call",
					toDef: 0,
					traitDispatch: true,
					site,
				},
				{ file: "a.rs", to: "::h", kind: "call" },
			],
			traitImpls: [
				{
					methodKey: "a.rs::S.m",
					methodDef: 2,
					traitName: "T",
					traitMethodKey: "a.rs::T.m",
				},
				{ methodKey: "a.rs::S.fmt", traitName: "Display" },
			],
		};
		const stored = path.join(root, "trip.db");
		transcodeCacheToDb(input, stored);
		const read = readFromDb(stored)!;
		expect(read).toEqual(input);
		expect(read.calls).toStrictEqual(input.calls);
		expect(read.moduleCalls).toStrictEqual(input.moduleCalls);
		expect(read.traitImpls).toStrictEqual(input.traitImpls);
	});

	it("keeps the Rust rows through a refresh that touches no Rust file", async () => {
		const repo = await indexRust("b");
		execSql(
			repo.dbPath,
			`INSERT INTO calls (from_key, to_key, kind, from_def, to_def, trait_dispatch)
			  VALUES ('a.rs::f', 'a.rs::T.m', 'method', 1, 0, 1);
			INSERT INTO trait_impls VALUES ('a.rs::S.fmt', NULL, 'Display', NULL);
			INSERT INTO module_calls VALUES ('a.rs', '::h', 0, 'call', 1, 3, 2, 3, 9);
			INSERT INTO refs VALUES
			  ('a.rs', 'p', 'value', 4, 2, 4, 2, NULL, NULL, 'one'),
			  ('a.rs', 'p', 'value', 4, 2, 4, 2, NULL, NULL, 'two');`,
		);
		const rustRows = () => ({
			calls: query(
				repo.dbPath,
				"SELECT * FROM calls WHERE from_key LIKE '%.rs::%' ORDER BY rowid",
			),
			traitImpls: query(repo.dbPath, "SELECT * FROM trait_impls"),
			moduleCalls: query(repo.dbPath, "SELECT * FROM module_calls"),
			refs: query(
				repo.dbPath,
				"SELECT * FROM refs WHERE file LIKE '%.rs' ORDER BY rowid",
			),
		});
		const before = rustRows();
		expect(before.refs.at(-1)).toMatchObject({ name: "p", original: "two" });
		expect(before.calls).not.toEqual([]);
		expect(before.traitImpls).not.toEqual([]);
		expect(before.moduleCalls).not.toEqual([]);
		fs.appendFileSync(
			path.join(repo.dir, "web/top.ts"),
			"\nexport function touched() {}\n",
		);

		const { cacheStatus } = await ensureFreshDb(
			resolveRepoIdentity(repo.dir),
			{},
		);

		expect(cacheStatus).toBe("reindexed");
		expect(
			query(repo.dbPath, "SELECT file FROM symbols WHERE name = 'touched'"),
		).toEqual([{ file: "web/top.ts" }]);
		expect(rustRows()).toEqual(before);
	});

	it("rebuilds a 3.2 cache on first use", async () => {
		const repo = await indexRust("c");
		execSql(
			repo.dbPath,
			`DROP TABLE trait_impls;
			DROP TABLE module_calls;
			ALTER TABLE calls DROP COLUMN from_def;
			ALTER TABLE calls DROP COLUMN to_def;
			ALTER TABLE calls DROP COLUMN trait_dispatch;
			UPDATE meta SET value = '3.2' WHERE key = 'schemaVersion';`,
		);

		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		try {
			const { cacheStatus, dbPath: rebuilt } = await ensureFreshDb(
				resolveRepoIdentity(repo.dir),
				{},
			);

			expect(cacheStatus).toBe("reindexed");
			expect(columns(rebuilt, "trait_impls")).toHaveLength(4);
			expect(stderr).toHaveBeenCalledWith(
				expect.stringContaining("cache schema updated, reindexing"),
			);
		} finally {
			stderr.mockRestore();
		}
	});
});
