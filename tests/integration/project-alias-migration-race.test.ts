// tests/integration/project-alias-migration-race.test.ts
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	runRepoKeyMigrationIfNeeded,
	SENTINEL_NAME,
	setMigrationTestHooks,
} from "../../src/lib/cache-store-migrate.js";
import { getCacheDbFilePath } from "../../src/lib/cache-store.js";
import {
	readFromDb,
	setTranscodeTestHooks,
	transcodeCacheToDb,
} from "../../src/lib/cache-store-sqlite.js";
import { SCHEMA_VERSION, type RepoCache } from "../../src/lib/models.js";
import { seqDbPathFor } from "../../src/lib/seq-lock.js";
import { initRepo, makeTempRoot } from "../helpers/git-repos.js";

const REPO_KEY = "aaaaaaaaaaaaaaaa";
const WORKTREE = "bbbbbbbbbbbbbbbb";
const NEW_WORKTREE = "cccccccccccccccc";

let root: string;
let cache: string;
let project: string;
let repoDir: string;

beforeEach(() => {
	root = makeTempRoot("alias-race-");
	cache = path.join(root, "cache");
	vi.stubEnv("AI_CORTEX_CACHE_HOME", cache);
	project = initRepo(path.join(root, "project"));
	repoDir = path.join(cache, REPO_KEY);
	seedOldStore();
	publish(WORKTREE, "first");
});

afterEach(() => {
	setTranscodeTestHooks(null);
	setMigrationTestHooks(null);
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

function writeFile(file: string, text: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}

const OLD_MEMORY = path.join("memory", "memories", "old.md");
const OLD_SESSION = path.join("history", "sessions", "s1", "session.json");

function seedOldStore(): void {
	writeFile(path.join(cache, "project", OLD_MEMORY), "old memory");
	writeFile(path.join(cache, "project", OLD_SESSION), "{}");
}

function publish(worktreeKey: string, fingerprint: string): void {
	const index: RepoCache = {
		schemaVersion: SCHEMA_VERSION,
		repoKey: REPO_KEY,
		worktreeKey,
		worktreePath: "/repo",
		indexedAt: "2026-12-10T00:00:00.000Z",
		fingerprint,
		indexSeq: 0,
		contentFingerprint: "content",
		packageMeta: { name: "demo", version: "1.0.0", framework: null },
		entryFiles: [],
		files: [],
		docs: [],
		imports: [],
		calls: [],
		functions: [],
		symbols: [],
		refs: [],
		reexports: [],
	};
	transcodeCacheToDb(index, getCacheDbFilePath(REPO_KEY, worktreeKey));
}

function published(worktreeKey: string): { fingerprint: string; seq: number } {
	const index = readFromDb(getCacheDbFilePath(REPO_KEY, worktreeKey));
	if (!index) throw new Error(`no readable index for ${worktreeKey}`);
	return { fingerprint: index.fingerprint, seq: index.indexSeq };
}

function sequenceSidecar(worktreeKey: string): number {
	const db = new Database(
		seqDbPathFor(getCacheDbFilePath(REPO_KEY, worktreeKey)),
		{ readonly: true },
	);
	try {
		return (db.prepare("SELECT n FROM seq").get() as { n: number }).n;
	} finally {
		db.close();
	}
}

const migrate = () =>
	runRepoKeyMigrationIfNeeded(REPO_KEY, project, { keepIndexes: true });

/** Runs a whole migration in another process while this one is blocked. */
function migrateInChild(): void {
	const script = path.join(root, "migrate.mts");
	const source = pathToFileURL(
		path.resolve("src/lib/cache-store-migrate.ts"),
	).href;
	fs.writeFileSync(
		script,
		`import { runRepoKeyMigrationIfNeeded } from ${JSON.stringify(source)};
await runRepoKeyMigrationIfNeeded(process.argv[2], process.argv[3], { keepIndexes: true });
`,
	);
	const r = spawnSync(
		path.resolve("node_modules/.bin/tsx"),
		[script, REPO_KEY, project],
		{ encoding: "utf8" },
	);
	if (r.status !== 0) throw new Error(`migration child failed: ${r.stderr}`);
}

function expectOldStoreInPlace(): void {
	expect(fs.readFileSync(path.join(repoDir, OLD_MEMORY), "utf8")).toBe(
		"old memory",
	);
	expect(fs.existsSync(path.join(repoDir, OLD_SESSION))).toBe(true);
	expect(fs.existsSync(path.join(cache, "project"))).toBe(false);
}

function leftovers(): string[] {
	return fs
		.readdirSync(repoDir)
		.filter((name) => name.startsWith(".") && name !== SENTINEL_NAME);
}

describe("an index published while the alias migration runs", () => {
	it.each([
		["is being built", "beforeLock"],
		["has been renamed but its sequence is not committed", "afterRename"],
	] as const)(
		"survives a migration that runs while it %s",
		(_name, hook) => {
			let ran = 0;
			setTranscodeTestHooks({
				[hook]: () => {
					ran++;
					migrateInChild();
				},
			});
			publish(WORKTREE, "second");
			setTranscodeTestHooks(null);

			expect(ran).toBe(1);
			expect(published(WORKTREE)).toEqual({ fingerprint: "second", seq: 2 });
			expect(sequenceSidecar(WORKTREE)).toBe(2);
			expectOldStoreInPlace();
			expect(leftovers()).toEqual([]);

			publish(WORKTREE, "third");
			expect(published(WORKTREE).seq).toBe(3);
		},
		30_000,
	);

	it("survives when it is published in the middle of the migration", async () => {
		let ran = false;
		setMigrationTestHooks({
			beforePlace: () => {
				if (ran) return;
				ran = true;
				publish(WORKTREE, "second");
				publish(NEW_WORKTREE, "new");
			},
		});
		const r = await migrate();

		expect(ran).toBe(true);
		expect(r.outcome).toBe("renamed");
		expect(published(WORKTREE)).toEqual({ fingerprint: "second", seq: 2 });
		expect(published(NEW_WORKTREE)).toEqual({ fingerprint: "new", seq: 1 });
		expectOldStoreInPlace();
		expect(leftovers()).toEqual([]);
	});

	it("is not replaced by an index file from the old store", async () => {
		writeFile(path.join(cache, "project", `${WORKTREE}.db`), "stale");
		await migrate();
		expect(published(WORKTREE).fingerprint).toBe("first");
	});
});

describe("an alias migration that stops half way", () => {
	it("is finished by the next call, with or without the alias", async () => {
		let placed = 0;
		setMigrationTestHooks({
			beforePlace: () => {
				if (++placed === 2) throw new Error("disk full");
			},
		});
		await expect(migrate()).rejects.toThrow("disk full");
		expect(fs.existsSync(path.join(repoDir, SENTINEL_NAME))).toBe(false);
		setMigrationTestHooks(null);

		await runRepoKeyMigrationIfNeeded(REPO_KEY, project);

		expectOldStoreInPlace();
		expect(published(WORKTREE).fingerprint).toBe("first");
		expect(leftovers()).toEqual([]);
	});
});

it("quarantines a memory written to the project during the migration", async () => {
	let ran = false;
	setMigrationTestHooks({
		beforePlace: (entry) => {
			if (entry !== "memory") return;
			ran = true;
			writeFile(path.join(repoDir, "memory", "memories", "new.md"), "new");
		},
	});
	const r = await migrate();

	expect(ran).toBe(true);
	expectOldStoreInPlace();
	expect(r.details.map((d) => d.action)).toEqual(["renamed", "quarantined"]);
	const quarantine = path.join(cache, ".quarantine");
	const [kept] = fs.readdirSync(quarantine);
	expect(
		fs.readFileSync(
			path.join(quarantine, kept, "memory", "memories", "new.md"),
			"utf8",
		),
	).toBe("new");
	expect(leftovers()).toEqual([]);
});
