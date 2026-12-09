// tests/integration/project-alias-migration-race.test.ts
import { spawn, spawnSync } from "node:child_process";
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
import {
	appendManifestEntry,
	pruneManifest,
	readManifest,
} from "../../src/lib/history/manifest.js";
import { searchHistory } from "../../src/lib/history/search.js";
import {
	HISTORY_SCHEMA_VERSION,
	type SessionRecord,
} from "../../src/lib/history/types.js";
import {
	createMemory,
	openLifecycle,
	trashMemory,
	updateMemory,
} from "../../src/lib/memory/lifecycle.js";
import { readMemoryVector } from "../../src/lib/memory/embed.js";
import {
	reconcileStore,
	type ReconcileReport,
} from "../../src/lib/memory/reconcile.js";
import {
	auditMemory,
	getMemory,
	openRetrieve,
	searchMemories,
} from "../../src/lib/memory/retrieve.js";
import { SCHEMA_VERSION, type RepoCache } from "../../src/lib/models.js";
import { seqDbPathFor } from "../../src/lib/seq-lock.js";
import { initRepo, makeTempRoot } from "../helpers/git-repos.js";

const duringEmbed = vi.hoisted(() => ({
	run: null as (() => Promise<unknown>) | null,
}));
vi.mock("../../src/lib/embed-provider.js", () => ({
	MODEL_NAME: "test-model",
	EMBEDDING_DIM: 2,
	getProvider: async () => ({
		embed: async (texts: string[]) => {
			const run = duringEmbed.run;
			duringEmbed.run = null;
			await run?.();
			return texts.map((text) => new Float32Array([text.length, 1]));
		},
	}),
}));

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
	duringEmbed.run = null;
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
	expectOldSessionInPlace();
	expect(fs.existsSync(path.join(cache, "project"))).toBe(false);
}

function expectOldSessionInPlace(): void {
	expect(fs.existsSync(path.join(repoDir, OLD_SESSION))).toBe(true);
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

async function record(repoKey: string, title: string): Promise<string> {
	const lc = await openLifecycle(repoKey);
	try {
		return await createMemory(lc, {
			type: "decision",
			title,
			body: `## Rule\n${title}`,
			scope: { files: ["src/a.ts"], tags: ["alias"] },
			source: "explicit",
		});
	} finally {
		lc.close();
	}
}

/** Edits the old store under a valid project key, then puts it back. */
async function inOldStore<T>(fn: (repoKey: string) => Promise<T>): Promise<T> {
	const key = "dddddddddddddddd";
	fs.renameSync(path.join(cache, "project"), path.join(cache, key));
	try {
		return await fn(key);
	} finally {
		fs.renameSync(path.join(cache, key), path.join(cache, "project"));
	}
}

/** Titles found by search, each with its file readable at the same time. */
async function recallTitles(query: string): Promise<string[]> {
	const rh = openRetrieve(REPO_KEY);
	try {
		const hits = searchMemories(rh, query);
		const found = await Promise.all(hits.map((h) => getMemory(rh, h.id)));
		return found.map((m) => m.frontmatter.title).sort();
	} finally {
		rh.close();
	}
}

function quarantined(): string[] {
	const dir = path.join(cache, ".quarantine");
	return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

describe("a memory written while the alias migration runs", () => {
	let oldId: string;
	beforeEach(async () => {
		fs.rmSync(path.join(cache, "project", OLD_MEMORY));
		oldId = await inOldStore((key) => record(key, "widget from the old store"));
	});

	it.each(["before", "during"] as const)(
		"is recalled together with the old ones when the store was opened %s the migration",
		async (opened) => {
			const early = opened === "before" ? await openLifecycle(REPO_KEY) : null;
			let newId = "";
			setMigrationTestHooks({
				beforePlace: async (entry) => {
					if (entry !== "memory") return;
					newId = await record(REPO_KEY, "widget written meanwhile");
				},
			});
			const r = await migrate();
			early?.close();

			expect(r.outcome).toBe("renamed");
			await reconcileStore(REPO_KEY);
			expect(await recallTitles("widget")).toEqual([
				"widget from the old store",
				"widget written meanwhile",
			]);
			for (const id of [oldId, newId]) {
				expect(await readMemoryVector(REPO_KEY, id)).not.toBeNull();
				const rh = openRetrieve(REPO_KEY);
				expect(auditMemory(rh, id).map((a) => a.changeType)).toEqual([
					"create",
				]);
				expect(rh.index.scopeRows(id)).toHaveLength(2);
				rh.close();
			}
			expect(quarantined()).toEqual([]);
			expect(leftovers()).toEqual([]);
		},
	);

	it("is kept when its transaction is still open in another process", async () => {
		const src = (file: string) =>
			JSON.stringify(pathToFileURL(path.resolve("src/lib", file)).href);
		const script = path.join(root, "writer.mts");
		const go = path.join(root, "go");
		fs.writeFileSync(
			script,
			`import fs from "node:fs";
import { openMemoryIndex } from ${src("memory/index.ts")};
import { writeMemoryFile } from ${src("memory/store.ts")};
const [repoKey, go] = process.argv.slice(2);
const now = new Date().toISOString();
const frontmatter = {
	id: "mem-in-flight", type: "decision", status: "active", title: "widget in flight",
	version: 1, createdAt: now, updatedAt: now, source: "explicit", confidence: 1,
	pinned: false, scope: { files: [], tags: [] }, provenance: [], supersedes: [],
	mergedInto: null, deprecationReason: null, promotedFrom: [], rewrittenAt: null,
};
const body = "## Rule\\nwidget in flight";
const index = openMemoryIndex(repoKey);
index.rawDb().exec("BEGIN IMMEDIATE");
index.upsertMemory(frontmatter, { bodyHash: "h", bodyExcerpt: body, body });
process.stdout.write("open\\n");
while (!fs.existsSync(go)) await new Promise((r) => setTimeout(r, 10));
await new Promise((r) => setTimeout(r, 500));
await writeMemoryFile(repoKey, { frontmatter, body });
index.rawDb().exec("COMMIT");
index.close();
`,
		);
		const child = spawn(
			path.resolve("node_modules/.bin/tsx"),
			[script, REPO_KEY, go],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		const exited = new Promise<number | null>((resolve) =>
			child.on("close", resolve),
		);
		await new Promise<void>((resolve, reject) => {
			child.stdout.once("data", () => resolve());
			void exited.then((code) => reject(new Error(`writer exited ${code}`)));
		});
		setMigrationTestHooks({
			beforePlace: (entry) => {
				if (entry === "memory") fs.writeFileSync(go, "");
			},
		});

		await migrate();

		expect(await exited).toBe(0);
		expect(await recallTitles("widget")).toEqual([
			"widget from the old store",
			"widget in flight",
		]);
		expect(quarantined()).toEqual([]);
	}, 30_000);

	it("does not stop a half-finished merge from being completed", async () => {
		let placed = 0;
		setMigrationTestHooks({
			beforePlace: async (entry) => {
				if (entry === "memory") await record(REPO_KEY, "widget meanwhile");
				if (++placed === 2) throw new Error("disk full");
			},
		});
		await expect(migrate()).rejects.toThrow("disk full");
		setMigrationTestHooks(null);
		await migrate();
		expect(await recallTitles("widget")).toEqual([
			"widget from the old store",
			"widget meanwhile",
		]);
		expectOldSessionInPlace();
	});

	it("keeps trashed memories in the trash and custom types registered", async () => {
		const typesFile = path.join(cache, "project", "memory", "types.json");
		const types = JSON.parse(fs.readFileSync(typesFile, "utf8"));
		types.types.recipe = { builtIn: false };
		fs.writeFileSync(typesFile, JSON.stringify(types));
		await inOldStore(async (key) => {
			const old = await openLifecycle(key);
			await trashMemory(old, oldId, "test");
			old.close();
		});
		(await openLifecycle(REPO_KEY)).close(); // leaves an empty memory folder

		await migrate();

		expect(
			fs.existsSync(path.join(repoDir, "memory", "trash", `${oldId}.md`)),
		).toBe(true);
		const lc = await openLifecycle(REPO_KEY);
		expect(lc.index.getMemory(oldId)?.status).toBe("trashed");
		expect(lc.registry.types).toHaveProperty("recipe");
		lc.close();
	});

	const audit = (id: string) => {
		const rh = openRetrieve(REPO_KEY);
		try {
			return auditMemory(rh, id).map((a) => a.changeType);
		} finally {
			rh.close();
		}
	};

	it("does not let a reconcile that started earlier drop the old ones", async () => {
		const file = path.join("memory", "memories", `${oldId}.md`);
		(await openLifecycle(REPO_KEY)).close();
		const text = fs
			.readFileSync(path.join(cache, "project", file), "utf8")
			.replaceAll(oldId, "mem-unindexed")
			.replaceAll("from the old store", "without a row");
		setMigrationTestHooks({
			beforePlace: async (entry) => {
				if (entry !== "memory") return;
				writeFile(
					path.join(repoDir, "memory", "memories", "mem-unindexed.md"),
					text,
				);
				// The reconcile lists the files, then stops while it embeds this one
				// until the migration is done.
				await new Promise<void>((listed) => {
					duringEmbed.run = () => {
						listed();
						return migrated;
					};
					reconciling = reconcileStore(REPO_KEY);
				});
			},
		});
		let finish = () => {};
		const migrated = new Promise<void>((resolve) => {
			finish = resolve;
		});
		let reconciling: Promise<ReconcileReport> | null = null;
		await migrate();
		finish();
		const report = await reconciling!;
		expect(report.adopted).toEqual(["mem-unindexed"]);
		expect(report.phantomsRemoved).toEqual([]);
		expect(await recallTitles("widget")).toEqual([
			"widget from the old store",
			"widget without a row",
		]);
		expect(audit(oldId)).toEqual(["create"]);
	});

	it("keeps the old history of a memory that a reconcile indexed first", async () => {
		const file = path.join("memory", "memories", `${oldId}.md`);
		await inOldStore(async (key) => {
			const rh = openRetrieve(key);
			rh.index.recordDismissal(oldId, "src/a.ts", 1, 1);
			rh.index.bumpGetCount(oldId);
			rh.close();
		});
		(await openLifecycle(REPO_KEY)).close();
		setMigrationTestHooks({
			beforePlace: async (entry) => {
				if (entry !== "memory") return;
				const incoming = path.join(repoDir, ".migration-incoming-project");
				fs.mkdirSync(path.join(repoDir, "memory", "memories"), {
					recursive: true,
				});
				fs.renameSync(path.join(incoming, file), path.join(repoDir, file));
				expect((await reconcileStore(REPO_KEY)).adopted).toEqual([oldId]);
			},
		});
		await migrate();

		expect(audit(oldId)).toEqual(["create"]);
		const lc = await openLifecycle(REPO_KEY);
		expect(lc.index.isDismissed(oldId, "src/a.ts", 1, 1)).toBe(true);
		expect(lc.index.getMemory(oldId)?.get_count).toBe(1);
		await updateMemory(lc, oldId, { title: "widget edited later" });
		lc.close();
		expect(await recallTitles("widget")).toEqual(["widget edited later"]);
		expect(audit(oldId)).toEqual(["create", "update"]);
	});

	it("is the version recalled when an old one has its id and its row is not written yet", async () => {
		const file = path.join("memory", "memories", `${oldId}.md`);
		(await openLifecycle(REPO_KEY)).close();
		setMigrationTestHooks({
			beforePlace: (entry) => {
				if (entry !== "memory") return;
				const old = fs.readFileSync(
					path.join(repoDir, ".migration-incoming-project", file),
					"utf8",
				);
				writeFile(
					path.join(repoDir, file),
					old.replaceAll("from the old store", "of the project"),
				);
			},
		});
		await migrate();

		const rh = openRetrieve(REPO_KEY);
		expect(rh.index.getMemory(oldId)).toBeUndefined();
		rh.close();
		expect(audit(oldId)).toEqual([]);
		expect(await readMemoryVector(REPO_KEY, oldId)).toBeNull();
		await reconcileStore(REPO_KEY);
		expect(await recallTitles("widget")).toEqual(["widget of the project"]);
		expect(quarantined()).toHaveLength(1);
	});

	it.each([
		["missing", false],
		["present", true],
	] as const)(
		"keeps the old memory settings when the project's are %s",
		async (_name, hasOwn) => {
			const old = path.join(cache, "project", "memory");
			writeFile(path.join(old, "config.json"), "old settings");
			writeFile(path.join(old, "notes", "other.txt"), "other file");
			(await openLifecycle(REPO_KEY)).close();
			const live = path.join(repoDir, "memory");
			if (hasOwn) writeFile(path.join(live, "config.json"), "own settings");

			await migrate();

			const read = (dir: string) =>
				fs.readFileSync(path.join(dir, "config.json"), "utf8");
			expect(read(live)).toBe(hasOwn ? "own settings" : "old settings");
			expect(fs.existsSync(path.join(live, "notes", "other.txt"))).toBe(true);
			expect(
				quarantined().map((q) =>
					read(path.join(cache, ".quarantine", q, "memory")),
				),
			).toEqual(hasOwn ? ["old settings"] : []);
		},
	);

	it.each([
		["is damaged", "{"],
		[
			"defines a type differently",
			JSON.stringify({
				version: 3,
				types: { decision: { builtIn: true, bodySections: ["Own"] } },
			}),
		],
	])("quarantines the old types.json when it %s", async (_name, text) => {
		writeFile(path.join(cache, "project", "memory", "types.json"), text);
		const live = await openLifecycle(REPO_KEY);
		live.close();
		await migrate();
		const after = await openLifecycle(REPO_KEY);
		expect(after.registry).toEqual(live.registry);
		after.close();
		const [kept] = quarantined();
		expect(
			fs.readFileSync(
				path.join(cache, ".quarantine", kept, "memory", "types.json"),
				"utf8",
			),
		).toBe(text);
		expect(await recallTitles("widget")).toEqual(["widget from the old store"]);
	});

	it("wins over an old memory with the same id, which is quarantined", async () => {
		const name = `${oldId}.md`;
		setMigrationTestHooks({
			beforePlace: (entry) => {
				if (entry !== "memory") return;
				writeFile(path.join(repoDir, "memory", "memories", name), "newer");
			},
		});
		const r = await migrate();
		expect(r.details.map((d) => d.action)).toEqual(["renamed", "quarantined"]);
		expect(
			fs.readFileSync(path.join(repoDir, "memory", "memories", name), "utf8"),
		).toBe("newer");
		const [kept] = quarantined();
		expect(
			fs.readFileSync(
				path.join(cache, ".quarantine", kept, "memory", "memories", name),
				"utf8",
			),
		).toContain("widget from the old store");
	});
});

it("finds old sessions next to one captured while the alias migration runs", async () => {
	const session = (dir: string, id: string) => {
		writeFile(
			path.join(dir, "history", "sessions", id, "session.json"),
			JSON.stringify({ id, startedAt: "2026-12-10T00:00:00.000Z" }),
		);
	};
	session(path.join(cache, "project"), "s1");
	setMigrationTestHooks({
		beforePlace: (entry) => {
			if (entry !== "history") return;
			session(repoDir, "s2");
			writeFile(
				path.join(repoDir, "history", "manifest.jsonl"),
				`${JSON.stringify({ id: "s2", startedAt: "2026-12-10T00:00:00.000Z" })}\n`,
			);
		},
	});
	const r = await migrate();
	expect(r.outcome).toBe("renamed");
	expectOldSessionInPlace();
	expect((await readManifest(REPO_KEY)).map((e) => e.id).sort()).toEqual([
		"s1",
		"s2",
	]);
});

it("keeps the project's manifest entry for a session both stores have", async () => {
	const line = (id: string, year: number) =>
		`${JSON.stringify({ id, startedAt: `${year}-01-01T00:00:00.000Z` })}\n`;
	const old = path.join(cache, "project", "history");
	writeFile(path.join(old, "manifest.jsonl"), line("s1", 2020) + line("s3", 2020));
	writeFile(path.join(old, "sessions", "s3", "session.json"), "{}");
	setMigrationTestHooks({
		beforePlace: (entry) => {
			if (entry !== "history") return;
			writeFile(path.join(repoDir, OLD_SESSION), '{"own":true}');
			writeFile(
				path.join(repoDir, "history", "manifest.jsonl"),
				line("s1", 2026),
			);
		},
	});
	await migrate();
	expect(await readManifest(REPO_KEY)).toEqual([
		{ id: "s1", startedAt: "2026-01-01T00:00:00.000Z" },
		{ id: "s3", startedAt: "2020-01-01T00:00:00.000Z", merged: true },
	]);
	expect(fs.readFileSync(path.join(repoDir, OLD_SESSION), "utf8")).toBe(
		'{"own":true}',
	);
	expect(quarantined()).toHaveLength(1);
});

function sessionRecord(id: string, year: number): SessionRecord {
	return {
		version: HISTORY_SCHEMA_VERSION,
		id,
		startedAt: `${year}-01-01T00:00:00.000Z`,
		endedAt: null,
		turnCount: 1,
		lastProcessedTurn: 0,
		hasSummary: true,
		hasRaw: false,
		rawDroppedAt: null,
		transcriptPath: "",
		summary: `widget in ${id}`,
		evidence: {
			toolCalls: [],
			filePaths: [],
			userPrompts: [],
			corrections: [],
		},
		chunks: [],
	};
}

function seedSession(dir: string, rec: SessionRecord): void {
	writeFile(
		path.join(dir, "history", "sessions", rec.id, "session.json"),
		JSON.stringify(rec),
	);
}

it("keeps the project's sessions searchable when it has no manifest", async () => {
	seedSession(path.join(cache, "project"), sessionRecord("s1", 2020));
	setMigrationTestHooks({
		beforePlace: (entry) => {
			if (entry === "history") seedSession(repoDir, sessionRecord("s2", 2026));
		},
	});
	await migrate();

	const { hits } = await searchHistory({
		repoKey: REPO_KEY,
		cwd: project,
		query: "widget",
		scope: "project",
	});
	expect(hits.map((h) => h.sessionId).sort()).toEqual(["s1", "s2"]);
	// The capture of s2 is still running and now adds its own line.
	await appendManifestEntry(REPO_KEY, { id: "s2", startedAt: "own line" });
	expect((await readManifest(REPO_KEY)).find((e) => e.id === "s2")).toEqual({
		id: "s2",
		startedAt: "own line",
	});
});

it("keeps the manifest line a capture writes just before the old one is added", async () => {
	seedSession(path.join(cache, "project"), sessionRecord("s1", 2020));
	const liveManifest = path.join(repoDir, "history", "manifest.jsonl");
	const own = { id: "s1", startedAt: "2026-01-01T00:00:00.000Z" };
	setMigrationTestHooks({
		beforePlace: (entry) => {
			if (entry === "history") seedSession(repoDir, sessionRecord("s2", 2026));
		},
	});
	const append = fs.appendFileSync;
	let raced = 0;
	const spy = vi
		.spyOn(fs, "appendFileSync")
		.mockImplementation((file, data, options) => {
			if (file === liveManifest) {
				raced++;
				append(file, `${JSON.stringify(own)}\n`);
			}
			append(file, data, options);
		});
	try {
		await migrate();
	} finally {
		spy.mockRestore();
	}

	expect(raced).toBe(1);
	expect((await readManifest(REPO_KEY)).find((e) => e.id === "s1")).toEqual(
		own,
	);
	await pruneManifest(REPO_KEY, new Set(["s1", "s2"]));
	expect((await readManifest(REPO_KEY)).map((e) => e.id).sort()).toEqual([
		"s1",
		"s2",
	]);
});

it.each(["stats", "adoption"])(
	"does not fail when another process creates %s just before it is moved in",
	async (name) => {
		writeFile(path.join(cache, "project", name, "events"), "old");
		setMigrationTestHooks({
			beforePlace: (entry) => {
				if (entry === name) writeFile(path.join(repoDir, name, "events"), "new");
			},
		});
		await migrate();
		expect(fs.readFileSync(path.join(repoDir, name, "events"), "utf8")).toBe(
			"new",
		);
		const [kept] = quarantined();
		expect(
			fs.readFileSync(
				path.join(cache, ".quarantine", kept, name, "events"),
				"utf8",
			),
		).toBe("old");
		expectOldStoreInPlace();
	},
);
