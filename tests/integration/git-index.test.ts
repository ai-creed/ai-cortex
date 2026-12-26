// tests/integration/git-index.test.ts
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";
import { resolveCacheWithFreshness } from "../../src/lib/cache-coordinator.js";
import { getCachedIndex, indexRepo } from "../../src/lib/indexer.js";
import { rehydrateRepo } from "../../src/lib/rehydrate.js";
import { resolveRepoIdentity } from "../../src/lib/repo-identity.js";
import { suggestRepo } from "../../src/lib/suggest.js";
import { initRepo, makeTempRoot } from "../helpers/git-repos.js";

let root: string;
let count = 0;
let dir: string;

const write = (name: string, text: string): void =>
	fs.writeFileSync(path.join(dir, name), text);

const indexHash = (): string =>
	createHash("sha1")
		.update(fs.readFileSync(path.join(dir, ".git/index")))
		.digest("hex");

/** Gives the files another time and the same content, which is what git writes into its index on the side. */
function touch(...names: string[]): void {
	count++;
	for (const name of names) {
		const at = new Date(Date.UTC(2020, 0, count));
		fs.utimesSync(path.join(dir, name), at, at);
	}
}

beforeAll(() => {
	root = makeTempRoot("gi-");
});

afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	dir = initRepo(path.join(root, `r${count++}`), {
		"a.rs": "pub fn a() {}\n",
		"b.ts": "export function b() {}\n",
	});
});

describe("a repo folder whose name a shell would read", () => {
	const here = process.cwd();

	afterEach(() => process.chdir(here));

	it.each([
		["a command substitution", "q$(touch PWNED)"],
		["backticks", "q`touch PWNED`"],
		["a double quote", 'q"; touch PWNED; "'],
		["a single quote", "q'; touch PWNED; '"],
		["a variable and a space", "q $HOME q"],
		["a backslash", "q\\$(touch PWNED)"],
	])("runs nothing for %s", async (_name, folder) => {
		// What a shell runs by mistake would leave its file here.
		const around = path.join(root, `s${count++}`);
		dir = initRepo(path.join(around, folder), {
			"a.rs": "pub fn a() {}\n",
			"b.ts": "export function b() {}\n",
		});
		process.chdir(around);

		const first = await indexRepo(dir);
		expect(first.files.map((f) => f.path)).toEqual(["a.rs", "b.ts"]);
		expect(first.fingerprint).toMatch(/^[0-9a-f]{40}$/u);

		write("c.rs", "pub fn c() {}\n");
		const { cacheStatus, cache } = await resolveCacheWithFreshness(
			resolveRepoIdentity(dir),
			{},
		);
		expect(cacheStatus).toBe("reindexed");
		expect(cache.files.map((f) => f.path)).toEqual(["a.rs", "b.ts", "c.rs"]);

		expect(fs.readdirSync(around)).toEqual([folder]);
		expect(fs.readdirSync(dir).sort()).toEqual([
			".git",
			"a.rs",
			"b.ts",
			"c.rs",
		]);
	});
});

describe("the index file of git", () => {
	it("keeps its bytes over a full index", async () => {
		touch("a.rs", "b.ts");
		const before = indexHash();
		await indexRepo(dir);
		expect(indexHash()).toBe(before);
	});

	it.each<[string, () => void, "fresh" | "reindexed"]>([
		["without a change", () => touch("a.rs"), "fresh"],
		[
			"with a new file",
			() => {
				touch("a.rs");
				write("c.rs", "pub fn c() {}\n");
			},
			"reindexed",
		],
		[
			"with a changed file",
			() => {
				touch("a.rs");
				write("b.ts", "export function changed() {}\n");
			},
			"reindexed",
		],
	])("keeps its bytes over a refresh %s", async (_name, change, status) => {
		await indexRepo(dir);
		change();
		const before = indexHash();
		const { cacheStatus, cache } = await resolveCacheWithFreshness(
			resolveRepoIdentity(dir),
			{},
		);
		expect(cacheStatus).toBe(status);
		expect(cache.files.length).toBeGreaterThan(1);
		expect(indexHash()).toBe(before);
	});

	it("keeps its bytes over rehydrate, suggest and the cached index", async () => {
		await indexRepo(dir);
		touch("a.rs");
		write("c.rs", "pub fn c() {}\n");
		const before = indexHash();
		await rehydrateRepo(dir);
		await suggestRepo(dir, "changed function");
		await getCachedIndex(dir);
		expect(indexHash()).toBe(before);
	});

	it("does not take a file with another time and the same content for a changed one", async () => {
		const first = await indexRepo(dir);
		touch("a.rs");
		write("c.rs", "pub fn c() {}\n");
		const { cache } = await rehydrateRepo(dir);
		expect(cache.files.map((f) => f.path)).toEqual(["a.rs", "b.ts", "c.rs"]);
		expect(cache.files[0].contentHash).toBe(first.files[0].contentHash);
	});
});
