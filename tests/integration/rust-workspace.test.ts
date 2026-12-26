import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	type BlastRadiusResult,
	type BlastTier,
	queryBlastRadius,
	queryBlastRadiusDb,
} from "../../src/lib/blast-radius.js";
import { resolveCacheWithFreshness } from "../../src/lib/cache-coordinator.js";
import {
	getCacheDbFilePath,
	readCacheForWorktree,
	writeCache,
} from "../../src/lib/cache-store.js";
import { diffChangedFiles } from "../../src/lib/diff-files.js";
import {
	buildIncrementalIndex,
	buildIndex,
	getCachedIndex,
	indexRepo,
} from "../../src/lib/indexer.js";
import type { RepoCache } from "../../src/lib/models.js";
import { resolveRepoIdentity } from "../../src/lib/repo-identity.js";
import { rustLimit } from "../../src/lib/rust/analyze.js";
import { lexRust } from "../../src/lib/rust/lexer.js";
import { suggestRepo } from "../../src/lib/suggest.js";
import { initRepo, makeTempRoot } from "../helpers/git-repos.js";
import {
	OTHER_LANGUAGE_FIXTURES,
	indexFixture,
} from "../helpers/index-fixture.js";
import { targets } from "../helpers/rust-analyze.js";

const FIXTURE = new URL("../fixtures/rust-workspace", import.meta.url);
const sha256 = (data: string | Buffer): string =>
	createHash("sha256").update(data).digest("hex");

let root: string;
let dir: string;
let cache: RepoCache;
let dbPath: string;

beforeAll(async () => {
	root = makeTempRoot("rws-");
	({ dir, dbPath, cache } = await indexFixture("rust-workspace", root));
});
afterAll(() => {
	if (root) fs.rmSync(root, { recursive: true, force: true });
});

const edges = (): string[] =>
	cache.imports
		.map((e) => `${e.from} -> ${e.to}`.replaceAll("crates/", ""))
		.sort();

it("writes exactly the expected import edges", () => {
	expect(edges()).toEqual(
		[
			"app/src/main.rs -> core/src/lib.rs",
			"app/src/main.rs -> util/src/lib.rs",
			"app/tests/one.rs -> app/tests/common/mod.rs",
			"app/tests/two.rs -> app/tests/common/mod.rs",
			...[
				"busy.rs",
				"kinds.rs",
				"macros.rs",
				"odd/place.rs",
				"outcomes.rs",
				"refresh/mod.rs",
				"shared.rs",
				"store/mod.rs",
				"walk.rs",
			].map((f) => `core/src/lib.rs -> core/src/${f}`),
			"core/src/macros.rs -> core/src/store/mod.rs",
			"core/src/outcomes.rs -> core/src/kinds.rs",
			"core/src/outcomes.rs -> core/src/store/mod.rs",
			"core/src/refresh/caller.rs -> core/src/refresh/hub.rs",
			"core/src/refresh/maker.rs -> core/src/refresh/hub.rs",
			"core/src/refresh/maker.rs -> core/src/refresh/sides.rs",
			...["caller", "hub", "maker", "sides"].map(
				(f) => `core/src/refresh/mod.rs -> core/src/refresh/${f}.rs`,
			),
			"core/src/store/disk.rs -> core/src/store/mod.rs",
			"core/src/store/mod.rs -> core/src/store/disk.rs",
		].sort(),
	);
});

it("points an import at a crate with an item of its own name", async () => {
	const repo = initRepo(path.join(root, "own"), {
		"Cargo.toml":
			'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nconfig = { path = "config" }\n',
		"config/Cargo.toml":
			'[package]\nname = "config"\nversion = "0.1.0"\nedition = "2021"\n',
		"config/src/lib.rs": "mod inner;\npub use inner::config;\n",
		"config/src/inner.rs": "pub mod config { pub struct X; }\n",
		"src/lib.rs": "use config::config;\ntrait T {}\nimpl T for config::X {}\n",
	});
	const { imports } = await buildIndex(resolveRepoIdentity(repo));
	expect(imports.map((e) => `${e.from} -> ${e.to}`).sort()).toEqual([
		"config/src/lib.rs -> config/src/inner.rs",
		"src/lib.rs -> config/src/lib.rs",
	]);
});

it("suggest_files finds a Rust function by name", async () => {
	const { results } = await suggestRepo(dir, "fix moved_fn");
	const hit = results.find((r) => r.path === "crates/core/src/odd/place.rs");
	expect(hit?.reason).toContain("fn:moved_fn");
});

it("never runs a Rust tool and writes nothing into the repo", async () => {
	const bin = path.join(root, "bin");
	const marker = path.join(root, "ran");
	fs.mkdirSync(bin);
	for (const tool of ["cargo", "rustc", "rust-analyzer"]) {
		fs.writeFileSync(
			path.join(bin, tool),
			`#!/bin/sh\necho ${tool} >> "${marker}"\nexit 1\n`,
			{ mode: 0o755 },
		);
	}
	vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
	try {
		await buildIndex(resolveRepoIdentity(dir));
		expect(fs.existsSync(marker)).toBe(false);
		// The repo was committed before its first indexing, so whatever indexing leaves behind shows here.
		const status = execFileSync(
			"git",
			["-C", dir, "status", "--porcelain", "--ignored"],
			{ encoding: "utf8" },
		);
		expect(status).toBe("");
	} finally {
		vi.unstubAllEnvs();
	}
});

const ROW_LISTS = [
	"files",
	"imports",
	"calls",
	"functions",
	"symbols",
	"refs",
	"reexports",
	"traitImpls",
	"moduleCalls",
] as const;

/** A row read from the store has its fields in another order than a new one. */
const inOneOrder = (row: unknown): string =>
	JSON.stringify(row, (_, value) =>
		value && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(Object.entries(value).sort())
			: value,
	);

function sortedRows(c: RepoCache): Record<string, string[]> {
	return Object.fromEntries(
		ROW_LISTS.map((list) => [list, (c[list] ?? []).map(inOneOrder).sort()]),
	);
}

let copies = 0;

/** A committed copy of the fixture, with a spare crate folder that has no manifest yet. */
function freshCopy(extra: Record<string, string> = {}): string {
	const copy = path.join(root, `c${copies++}`);
	fs.cpSync(FIXTURE, copy, { recursive: true });
	return initRepo(copy, {
		"crates/extra/src/lib.rs": "pub mod more;\npub fn extra() {}\n",
		"crates/extra/src/more.rs": "use crate::extra;\n",
		...extra,
	});
}

function write(repo: string, file: string, body: string): void {
	fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
	fs.writeFileSync(path.join(repo, file), body);
}

function edit(repo: string, file: string, from: string, to: string): void {
	const before = fs.readFileSync(path.join(repo, file), "utf8");
	expect(before).toContain(from);
	write(repo, file, before.replace(from, to));
}

type Setup = {
	extra?: Record<string, string>; // committed with the fixture
	untracked?: Record<string, string>; // written after the commit, before the first index
	byGit?: boolean; // the changed files are those that git names
};

/**
 * Indexes, applies `change`, and returns the old rows, the incremental ones and those of a full build. The old rows
 * come from the store, as when ai-cortex refreshes on its own.
 */
async function refresh(
	change: (repo: string) => void,
	{ extra, untracked = {}, byGit = false }: Setup = {},
) {
	const repo = freshCopy(extra);
	for (const [file, body] of Object.entries(untracked)) write(repo, file, body);
	const identity = resolveRepoIdentity(repo);
	await writeCache(await buildIndex(identity));
	const before = (await readCacheForWorktree(
		identity.repoKey,
		identity.worktreeKey,
	))!;
	change(repo);
	const diff = await diffChangedFiles(identity, before, {
		forceHashCompare: !byGit,
	});
	expect(diff.method).toBe(byGit ? "git-diff" : "hash-compare");
	const next = await buildIncrementalIndex(identity, before, diff, true);
	const full = await buildIndex(identity);
	return { before, next, full };
}

function rustRows(c: RepoCache) {
	const isRust = (file: string): boolean => file.split("::")[0].endsWith(".rs");
	return sortedRows({
		...c,
		files: [],
		reexports: [],
		imports: c.imports.filter((e) => isRust(e.from)),
		calls: c.calls.filter((e) => isRust(e.from)),
		functions: c.functions.filter((f) => isRust(f.file)),
		symbols: c.symbols.filter((s) => isRust(s.file)),
		refs: c.refs.filter((r) => isRust(r.file)),
	});
}

const R = "crates/core/src/refresh";

/** A crate whose one call is linked only with a version of `anyhow` that the tables know. */
const LOCKED: Record<string, string> = {
	"crates/extra/Cargo.toml":
		'[package]\nname = "extra"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nanyhow = "1"\n',
	"crates/extra/src/lib.rs":
		"use anyhow::Context;\npub mod more;\npub struct Foo;\nimpl Foo { pub fn baz(&self) {} }\npub fn extra(f: Foo) { f.baz(); }\n",
	"Cargo.lock": `${fs.readFileSync(new URL("../fixtures/rust-workspace/Cargo.lock", import.meta.url), "utf8")}
[[package]]
name = "anyhow"
version = "1.0.105"
`,
};

const movePlace = (repo: string): void =>
	fs.renameSync(
		path.join(repo, "crates/core/src/odd/place.rs"),
		path.join(repo, "crates/core/src/odd/moved.rs"),
	);

it.each<[string, (repo: string) => void, Setup?]>([
	[
		".rs changed",
		(repo) =>
			edit(
				repo,
				`${R}/caller.rs`,
				"use super::hub::Hub;",
				"use super::sides::Left as Hub;",
			),
	],
	[
		".rs added",
		(repo) =>
			write(repo, "crates/core/src/bin/tool.rs", "use core_lib::walk;\n"),
	],
	[
		".rs removed",
		(repo) => fs.rmSync(path.join(repo, "crates/core/src/odd/place.rs")),
	],
	[".rs renamed", movePlace],
	[".rs renamed, as git names it", movePlace, { byGit: true }],
	[
		".gitignore hides a .rs file",
		(repo) => write(repo, ".gitignore", "crates/util/src/later.rs\n"),
		{
			extra: {
				"crates/util/src/lib.rs": "mod later;\npub fn parse_util() {}\n",
			},
			untracked: { "crates/util/src/later.rs": "pub fn later() {}\n" },
		},
	],
	[
		"Cargo.toml changed",
		(repo) =>
			edit(
				repo,
				"crates/app/Cargo.toml",
				'tools = { path = "../util", package = "util" }',
				'util = { path = "../util" }',
			),
	],
	[
		"Cargo.toml changed in a folder without Rust files",
		(repo) =>
			edit(
				repo,
				"Cargo.toml",
				'core-lib = { path = "crates/core" }',
				'core-lib = { path = "crates/nope" }',
			),
	],
	[
		"Cargo.toml no longer parses",
		(repo) => edit(repo, "crates/util/Cargo.toml", "[package]", "[package"),
	],
	[
		"Cargo.toml added",
		(repo) =>
			write(
				repo,
				"crates/extra/Cargo.toml",
				'[package]\nname = "extra"\nversion = "0.1.0"\nedition = "2021"\n',
			),
	],
	[
		"Cargo.toml removed",
		(repo) => fs.rmSync(path.join(repo, "crates/util/Cargo.toml")),
	],
	[
		"Cargo.lock changed",
		(repo) => edit(repo, "Cargo.lock", '"1.0.105"', '"1.0.200"'),
		{ extra: LOCKED },
	],
])(
	"an incremental build equals a full one after each kind of change: %s",
	async (_n, change, setup) => {
		const { before, next, full } = await refresh(change, setup);
		expect(sortedRows(next)).toEqual(sortedRows(full));
		expect(rustRows(next)).not.toEqual(rustRows(before));
	},
);

type RustSize = typeof rustLimit;

/** How much Rust a repo holds, as the limits count it. */
function rustSize(repo: string, rows: RepoCache): RustSize {
	const read = { tokens: 0, most: Infinity };
	let bytes = 0;
	for (const { path: file } of rows.files) {
		if (!file.endsWith(".rs")) continue;
		const source = fs.readFileSync(path.join(repo, file), "utf8");
		bytes += Buffer.byteLength(source);
		lexRust(source, [], read);
	}
	return { bytes, tokens: read.tokens };
}

const rustCount = (c: RepoCache): number =>
	Object.values(rustRows(c)).flat().length;

async function withLimit<T>(
	limit: Partial<RustSize>,
	run: () => Promise<T>,
): Promise<T> {
	const before = { ...rustLimit };
	Object.assign(rustLimit, limit);
	try {
		return await run();
	} finally {
		Object.assign(rustLimit, before);
	}
}

it.each<[keyof RustSize, string]>([
	["bytes", ""],
	["tokens", "at least "],
])(
	"leaves Rust out above the limit of %s and keeps the other languages",
	async (unit, about) => {
		const repo = freshCopy({ "web/a.ts": "export function a() { a(); }\n" });
		const identity = resolveRepoIdentity(repo);
		const all = await buildIndex(identity);
		const size = rustSize(repo, all)[unit];
		const lines: string[] = [];
		const spy = vi.spyOn(process.stderr, "write").mockImplementation((line) => {
			lines.push(String(line));
			return true;
		});
		try {
			const kept = await withLimit({ [unit]: size }, () =>
				buildIndex(identity),
			);
			expect(sortedRows(kept)).toEqual(sortedRows(all));
			expect(lines).toEqual([]);
			const skipped = await withLimit({ [unit]: size - 1 }, () =>
				buildIndex(identity),
			);
			expect(rustCount(skipped)).toBe(0);
			const others = (c: RepoCache) =>
				c.calls.filter((e) => !e.from.split("::")[0].endsWith(".rs"));
			expect(others(skipped)).toEqual(others(all));
			expect(others(skipped).map((e) => e.from)).toContain("web/a.ts::a");
			expect(lines).toEqual([
				`ai-cortex: Rust is not indexed: the .rs files hold ${about}${size} ${unit}, above the limit of ${size - 1}\n`,
			]);
		} finally {
			spy.mockRestore();
		}
	},
);

it.each<[string, keyof RustSize]>([
	["above", "bytes"],
	["below", "bytes"],
	["above", "tokens"],
	["below", "tokens"],
])(
	"an incremental build equals a full one when the Rust size goes %s the limit of %s",
	async (side, unit) => {
		const filler = ";".repeat(5000);
		const big = "crates/core/src/big.rs";
		const probe = freshCopy();
		const size = rustSize(probe, await buildIndex(resolveRepoIdentity(probe)));
		const { before, next, full } = await withLimit(
			{ [unit]: size[unit] + 1000 },
			() =>
				refresh(
					(repo) =>
						side === "above"
							? write(repo, big, filler)
							: fs.rmSync(path.join(repo, big)),
					side === "above" ? {} : { extra: { [big]: filler } },
				),
		);
		expect(sortedRows(next)).toEqual(sortedRows(full));
		expect(rustCount(side === "above" ? before : next)).toBeGreaterThan(0);
		expect(rustCount(side === "above" ? next : before)).toBe(0);
	},
);

it("a changed return type updates a file that does not import it", async () => {
	const { before, next, full } = await refresh((repo) =>
		edit(
			repo,
			`${R}/maker.rs`,
			"pub fn make(&self) -> Left {\n        Left",
			"pub fn make(&self) -> Right {\n        Right",
		),
	);
	const caller = `${R}/caller.rs::call_side`;
	expect(targets(before, caller, "go")).toEqual([`${R}/sides.rs::Left.go`]);
	expect(before.imports).not.toContainEqual({
		from: `${R}/caller.rs`,
		to: `${R}/maker.rs`,
	});
	expect(targets(next, caller, "go")).toEqual([`${R}/sides.rs::Right.go`]);
	expect(sortedRows(next)).toEqual(sortedRows(full));
});

describe("refresh without Rust changes", () => {
	it("a TypeScript change keeps every Rust row", async () => {
		const { before, next, full } = await refresh((repo) =>
			write(repo, "web/loose.ts", "export function run() {}\n"),
		);
		expect(sortedRows(next)).toEqual(sortedRows(full));
		expect(rustRows(next)).toEqual(rustRows(before));
		expect(next.traitImpls?.length).toBeGreaterThan(0);
		expect(next.moduleCalls?.length).toBeGreaterThan(0);
		// Each column that only some rows have is among those kept.
		for (const column of ["fromDef", "toDef", "traitDispatch", "site"] as const)
			expect(next.calls.some((c) => c[column] !== undefined)).toBe(true);
	});

	it("keeps every Rust row and links no other language to Rust", async () => {
		const { before, next, full } = await refresh((repo) =>
			write(
				repo,
				"web/loose.ts",
				"export function run() { moved_fn(); deep(); }\n",
			),
		);
		expect(sortedRows(next)).toEqual(sortedRows(full));
		expect(rustRows(next)).toEqual(rustRows(before));
		expect(next.calls.filter((c) => c.from.startsWith("web/loose.ts"))).toEqual(
			[
				expect.objectContaining({ to: "::moved_fn" }),
				expect.objectContaining({ to: "::deep" }),
			],
		);
	});

	it("keeps every Rust row when an empty file named .rs is added", async () => {
		const { before, next, full } = await refresh((repo) =>
			write(repo, ".rs", ""),
		);
		expect(next.files.map((f) => f.path)).toContain(".rs");
		expect(sortedRows(next)).toEqual(sortedRows(full));
		expect(rustRows(next)).toEqual(rustRows(before));
	});

	it("leaves no Rust row when the last .rs file goes", async () => {
		const { next, full } = await refresh((repo) => {
			for (const file of fs.readdirSync(repo, {
				recursive: true,
				encoding: "utf8",
			}))
				if (file.endsWith(".rs")) fs.rmSync(path.join(repo, file));
		});
		expect(sortedRows(next)).toEqual(sortedRows(full));
		expect(Object.values(rustRows(next)).flat()).toEqual([]);
	});
});

/** The refresh that ai-cortex runs on its own, which also decides which files changed. */
describe("a file that is changed back", () => {
	const git = (repo: string, ...args: string[]): void => {
		execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
	};

	const resolved = async (repo: string): Promise<RepoCache> => {
		const identity = resolveRepoIdentity(repo);
		await resolveCacheWithFreshness(identity, {});
		return (await readCacheForWorktree(
			identity.repoKey,
			identity.worktreeKey,
		))!;
	};

	const sameAsFull = async (repo: string, cache: RepoCache): Promise<void> => {
		const full = await buildIndex(resolveRepoIdentity(repo));
		expect(sortedRows(cache)).toEqual(sortedRows(full));
	};

	const TS = "web/calls.ts";
	const CALLS =
		"export function run() { a(); }\nexport function a() {}\nexport function b() {}\n";

	type Change = [name: string, file: string, change: (repo: string) => void];
	const changes: Change[] = [
		[
			"a .rs file",
			`${R}/maker.rs`,
			(repo) =>
				edit(
					repo,
					`${R}/maker.rs`,
					"pub fn make(&self) -> Left {\n        Left",
					"pub fn make(&self) -> Right {\n        Right",
				),
		],
		[
			"a Cargo.toml",
			"crates/app/Cargo.toml",
			(repo) =>
				edit(
					repo,
					"crates/app/Cargo.toml",
					'tools = { path = "../util", package = "util" }',
					'util = { path = "../util" }',
				),
		],
		["a TypeScript file", TS, (repo) => edit(repo, TS, "{ a(); }", "{ b(); }")],
	];

	const ways: [string, (repo: string, file: string) => void][] = [
		["git checkout", (repo, file) => git(repo, "checkout", "--", file)],
		["git stash", (repo, file) => git(repo, "stash", "push", "--", file)],
	];

	it.each(
		changes.flatMap(([name, file, change]) =>
			ways.map(([way, back]) => [name, way, file, change, back] as const),
		),
	)(
		"is seen with an untracked file around: %s, %s",
		async (_n, _w, file, change, back) => {
			const repo = freshCopy({ [TS]: CALLS });
			write(repo, "scratch.txt", "untracked\n");
			await resolved(repo);
			change(repo);
			const edited = await resolved(repo);
			back(repo, file);
			const after = await resolved(repo);
			expect(sortedRows(after)).not.toEqual(sortedRows(edited));
			await sameAsFull(repo, after);
		},
	);

	it.each(changes)(
		"is seen after a full index of the changed tree: %s",
		async (_n, file, change) => {
			const repo = freshCopy({ [TS]: CALLS });
			change(repo);
			const edited = await indexRepo(repo);
			expect(edited.dirtyAtIndex).toBe(true);
			git(repo, "checkout", "--", file);
			const after = await resolved(repo);
			expect(sortedRows(after)).not.toEqual(sortedRows(edited));
			await sameAsFull(repo, after);
		},
	);
});

const S = "crates/core/src/store/mod.rs";
const O = "crates/core/src/outcomes.rs";
const K = "crates/core/src/kinds.rs";

it.each([
	["path or bare call", "row_path", "deep", [`${S}::deep`, `${S}::deep`]],
	["receiver is a repo type", "row_receiver", "save", [`${S}::Store.save`]],
	["the one that a cfg allows", "row_ambiguous", "pick", [`${O}::right.pick`]],
	["default body", "row_default", "ping", [`${O}::Port.ping`]],
	["dyn Trait", "row_dyn", "send", [`${O}::Port.send+trait`]],
	["impl Trait", "row_impl", "send", [`${O}::Port.send+trait`]],
	["generic bound", "row_generic", "send", [`${O}::Port.send+trait`]],
	["supertrait of a bound", "row_generic", "base", [`${O}::Base.base+trait`]],
	["impl for an outside type", "row_external", "loud", [`${K}::str.loud`]],
	["derived trait", "row_outside", "clone", ["none"]],
	["anything else", "row_unproved", "save", ["::save"]],
])("gives each outcome: %s", (_n, fn, name, want) => {
	expect(targets(cache, `${O}::${fn}`, name)).toEqual(want);
});

/** "name line:column target" for each refs row of kind call from the function, in source order. */
const callRefs = (from: string): string[] =>
	(cache.refs ?? [])
		.filter((r) => r.kind === "call" && r.from === from)
		.sort(
			(a, b) => a.range.line - b.range.line || a.range.column - b.range.column,
		)
		.map((r) => `${r.name} ${r.range.line}:${r.range.column} ${r.to ?? "-"}`);

it("gives each outcome: local callees", () => {
	expect(callRefs(`${O}::row_local`)).toEqual([
		"deep 45:5 -",
		"save 46:5 -",
		"call_me 47:5 -",
	]);
	expect(cache.calls.filter((c) => c.from === `${O}::row_local`)).toEqual([]);
});

it("gives each outcome: certainly outside", () => {
	expect(callRefs(`${O}::row_outside`)).toEqual([
		"clone 51:18 -",
		"trim 52:18 -",
		"drop 53:15 -",
	]);
	expect(targets(cache, `${O}::row_outside`, "trim")).toEqual(["none"]);
	expect(targets(cache, `${O}::row_outside`, "drop")).toEqual(["none"]);
	expect(cache.calls.filter((c) => c.from === `${O}::row_outside`)).toEqual([]);
});

it.each([
	["mod.rs", "app/src/main.rs::main", "deep", "core/src/store/mod.rs::deep"],
	[
		"#[path]",
		"app/src/main.rs::main",
		"moved_fn",
		"core/src/odd/place.rs::moved_fn",
	],
	[
		"workspace dependency",
		"app/src/main.rs::build",
		"open",
		"core/src/store/mod.rs::Store.open",
	],
	[
		"renamed path dependency",
		"app/src/main.rs::main",
		"parse",
		"util/src/lib.rs::parse_util",
	],
	[
		"pub use chain",
		"app/src/main.rs::main",
		"surfaced",
		"core/src/store/mod.rs::deep",
	],
	[
		"glob import",
		"app/src/main.rs::main",
		"flush",
		"core/src/store/disk.rs::Store.flush",
	],
	[
		"shared helper",
		"app/tests/one.rs::uses_setup",
		"setup",
		"app/tests/common/mod.rs::setup",
	],
	[
		"undeclared crate name",
		"core/src/lib.rs::undeclared.asks_undeclared",
		"parse_util",
		"none",
	],
])("links each module case: %s", (_n, from, name, to) => {
	const full = (key: string) => (key === "none" ? key : `crates/${key}`);
	expect(targets(cache, full(from), name)).toEqual([full(to)]);
	if (name === "setup")
		expect(
			targets(cache, full(from.replace("one.rs", "two.rs")), name),
		).toEqual([full(to)]);
});

it("links a method in another file than its type", () => {
	expect(targets(cache, "crates/app/src/main.rs::main", "flush")).toEqual([
		"crates/core/src/store/disk.rs::Store.flush",
	]);
});

it("stores which definition under a shared key makes and receives each call", () => {
	const file = "crates/core/src/shared.rs";
	const db = new Database(dbPath, { readonly: true });
	try {
		const rows = db
			.prepare(
				"SELECT from_key, from_def, to_key, to_def FROM calls WHERE from_key LIKE ? ORDER BY site_line",
			)
			.raw()
			.all(`${file}::%`) as unknown[][];
		expect(
			rows.map((row) =>
				row.map((v) =>
					typeof v === "string" ? v.replace(`${file}::`, "") : v,
				),
			),
		).toEqual([
			["X.save", 1, "helper_two", null],
			["X.save", 2, "helper", null],
			["X.from", 1, "helper_three", null],
			["entry", null, "X.save", 1],
			["entry_named", null, "X.save", 2],
			["entry_dyn", null, "Storage.save", null],
			["entry_from", null, "X.from", 0],
		]);
	} finally {
		db.close();
	}
});

it("records the functions that are passed by name", () => {
	const walk = "crates/core/src/walk.rs";
	const passed = cache.refs
		.filter((r) => r.kind === "value" && r.file === walk)
		.map((r) => [r.from, r.to]);
	expect(passed).toContainEqual([`${walk}::by_name`, `${walk}::pass`]);
	expect(passed).toContainEqual([`${walk}::Config`, `${walk}::default_limit`]);
});

describe("the hash of a file that is not valid UTF-8", () => {
	const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]);
	const TEXT = "// é𝄞\n";

	it("is that of its bytes in a full index, as in a comparison", async () => {
		const repo = initRepo(path.join(root, "bytes"), { "a.ts": TEXT });
		fs.writeFileSync(path.join(repo, "a.png"), PNG);
		const full = await indexRepo(repo);
		const hashOf = (file: string): string | undefined =>
			full.files.find((f) => f.path === file)?.contentHash;
		expect(hashOf("a.png")).toBe(sha256(PNG));
		expect(hashOf("a.ts")).toBe(sha256(TEXT));

		const identity = resolveRepoIdentity(repo);
		await resolveCacheWithFreshness(identity, {});
		const next = await readCacheForWorktree(
			identity.repoKey,
			identity.worktreeKey,
		);
		expect(next?.contentFingerprint).toBe(full.contentFingerprint);
	});
});

it("reads files with names that git quotes, in a full index and a refresh", async () => {
	const repo = initRepo(path.join(root, "quoted"), {
		"Cargo.toml": '[package]\nname = "quoted"\nversion = "0.1.0"\n',
		"src/lib.rs": "mod café;\npub fn call() { café::go(); }\n",
		"src/café.rs": "pub fn go() {}\n",
		"web/né e.ts": "export function run() {}\n",
	});
	const before = await indexRepo(repo);
	expect(targets(before, "src/lib.rs::call", "go")).toEqual([
		"src/café.rs::go",
	]);

	write(repo, "src/café.rs", "pub fn go() { next(); }\nfn next() {}\n");
	write(
		repo,
		"web/né e.ts",
		"export function run() { next(); }\nfunction next() {}\n",
	);
	const identity = resolveRepoIdentity(repo);
	await resolveCacheWithFreshness(identity, {});
	const next = (await readCacheForWorktree(
		identity.repoKey,
		identity.worktreeKey,
	))!;
	for (const [file, from] of [
		["src/café.rs", "go"],
		["web/né e.ts", "run"],
	])
		expect(targets(next, `${file}::${from}`, "next")).toEqual([
			`${file}::next`,
		]);
	expect(sortedRows(next)).toEqual(sortedRows(await buildIndex(identity)));
});

describe("blast_radius walks definitions", () => {
	const W = "crates/core/src/walk.rs";
	const H = "crates/core/src/shared.rs";
	const blast = (file: string, qualifiedName: string) =>
		queryBlastRadiusDb(dbPath, { file, qualifiedName });
	const linesOf = (list: BlastTier[] = []): string[] =>
		list.flatMap((t) =>
			t.hits.map(
				(h) =>
					`${h.hop} ${h.file}::${h.qualifiedName}${h.via ? ` via ${h.via}` : ""}`,
			),
		);
	const tiers = (r: BlastRadiusResult) => linesOf(r.tiers);
	const via = (r: BlastRadiusResult) => linesOf(r.callersViaTrait?.tiers);

	it("AC10: DiskStorage.save", () => {
		const r = blast(W, "DiskStorage.save");
		expect(r.tiers).toEqual([]);
		expect(r.callersViaTrait).toMatchObject({
			totalAffected: 1,
			tiers: [
				{
					hop: 1,
					label: "direct callers via trait",
					hits: [
						{
							qualifiedName: "run",
							file: W,
							hop: 1,
							exported: true,
							via: "Storage.save",
						},
					],
				},
			],
		});
		expect(r.confidence).toBe("partial");
	});

	it("AC10: helper", () => {
		const r = blast(W, "helper");
		expect(tiers(r)).toEqual([`1 ${W}::DiskStorage.save`]);
		expect(via(r)).toEqual([`2 ${W}::run via Storage.save`]);
		expect(r.callersViaTrait?.tiers[0].label).toBe(
			"transitive callers via trait (2 hops)",
		);
		expect(r.confidence).toBe("partial");
	});

	it("AC10: known default body is in neither", () => {
		for (const t of ["DiskStorage.save", "helper"])
			expect(JSON.stringify(blast(W, t).callersViaTrait)).not.toContain(
				"known_default",
			);
		expect(tiers(blast(W, "Storage.save"))).toEqual([
			`1 ${W}::known_default`,
			`1 ${W}::run`,
		]);
	});

	it.each([
		[
			"trait's X.save calls helper",
			"helper",
			[`1 ${H}::X.save`, `2 ${H}::entry_named`],
			[`2 ${H}::entry_dyn via Storage.save`],
			"entry",
		],
		[
			"inherent X.save calls helper_two",
			"helper_two",
			[`1 ${H}::X.save`, `2 ${H}::entry`],
			[],
			"entry_dyn",
		],
		[
			"one of two From impls calls helper_three",
			"helper_three",
			[`1 ${H}::X.from`],
			[],
			"entry_from",
		],
	])(
		"keeps definitions with a shared key apart: %s",
		(_n, target, want, wantVia, absent) => {
			const r = blast(H, target);
			expect(tiers(r)).toEqual(want);
			expect(via(r)).toEqual(wantVia);
			expect(
				[...tiers(r), ...via(r)].some(
					(h) => h.includes(`::${absent}`) && !h.includes(`::${absent}_`),
				),
			).toBe(false);
		},
	);

	it("AC19: a default body calls helper", () => {
		const r = blast(W, "helper_default");
		expect(tiers(r)).toEqual([`1 ${W}::Storage.sync`, `2 ${W}::known_sync`]);
		expect(via(r)).toEqual([`2 ${W}::run_sync via Storage.sync`]);
	});

	it("a target with several definitions lists the callers of all of them", () =>
		expect(tiers(blast(H, "X.save"))).toEqual([
			`1 ${H}::entry`,
			`1 ${H}::entry_named`,
		]));

	it("reports a shared key once at its smallest hop", async () => {
		const hit = blast(H, "helper").tiers[0].hits[0];
		expect([hit.qualifiedName, hit.range?.line, hit.callSite?.line]).toEqual([
			"X.save",
			14,
			15,
		]);

		const repo = initRepo(path.join(root, "hops"), {
			"Cargo.toml":
				'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
			"src/lib.rs": [
				"pub struct X;",
				"pub trait S { fn save(&self); }",
				"impl X {",
				"    pub fn save(&self) { two() }",
				"}",
				"impl S for X {",
				"    fn save(&self) { helper() }",
				"}",
				"pub fn helper() {}",
				"const fn zero() {}",
				"pub fn two() { helper() }",
				"",
			].join("\n"),
		});
		const { repoKey, worktreeKey } = await indexRepo(repo);
		const r = queryBlastRadiusDb(getCacheDbFilePath(repoKey, worktreeKey), {
			file: "src/lib.rs",
			qualifiedName: "helper",
		});
		expect(tiers(r)).toEqual(["1 src/lib.rs::two", "1 src/lib.rs::X.save"]);
		expect(r.tiers[0].hits[1].range?.line).toBe(7);
		expect(r.tiers[0].hits[1].callSite?.line).toBe(7);
	});

	it("takes `exported` from the definition that was reached", async () => {
		const repo = initRepo(path.join(root, "vis"), {
			"Cargo.toml":
				'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
			"src/lib.rs": [
				"pub struct X;",
				"pub trait S { fn save(&self); }",
				"impl X { fn save(&self) {} }",
				"impl S for X { fn save(&self) { helper() } }",
				"pub fn helper() {}",
				"",
			].join("\n"),
		});
		const { repoKey, worktreeKey, calls, functions, symbols } =
			await indexRepo(repo);
		const target = { file: "src/lib.rs", qualifiedName: "helper" };
		const db = getCacheDbFilePath(repoKey, worktreeKey);
		for (const r of [
			queryBlastRadiusDb(db, target),
			queryBlastRadius(
				target,
				calls,
				functions,
				{},
				{ symbols, refs: [], imports: [] },
			),
		])
			expect(r.tiers[0].hits.map((h) => h.exported)).toEqual([true]);
	});

	it("takes a caller that is no function from its symbol", async () => {
		const repo = initRepo(path.join(root, "kinds"), {
			"Cargo.toml":
				'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
			"src/lib.rs":
				"const fn one() -> u8 { 1 }\npub const LIMIT: u8 = one();\n",
		});
		const { repoKey, worktreeKey, calls, functions, symbols } =
			await indexRepo(repo);
		const target = { file: "src/lib.rs", qualifiedName: "one" };
		const hit = {
			qualifiedName: "LIMIT",
			file: "src/lib.rs",
			hop: 1,
			exported: true,
		};
		const db = getCacheDbFilePath(repoKey, worktreeKey);
		expect(queryBlastRadiusDb(db, target).tiers[0].hits).toEqual([
			{
				...hit,
				range: { line: 2, column: 1, endLine: 2, endColumn: 28 },
				callSite: { line: 2, column: 23, endLine: 2, endColumn: 27 },
			},
		]);
		const inMemory = queryBlastRadius(
			target,
			calls,
			functions,
			{},
			{
				symbols,
				refs: [],
				imports: [],
			},
		);
		expect(inMemory.tiers[0].hits).toEqual([hit]);
	});
});

describe("blast_radius lists unproved callers", () => {
	const W = "crates/core/src/walk.rs";
	const H = "crates/core/src/shared.rs";
	const blast = (file: string, qualifiedName: string, maxHops?: number) =>
		queryBlastRadiusDb(dbPath, { file, qualifiedName }, { maxHops });

	/** Indexes a crate of this one file. */
	async function crate(name: string, source: string) {
		const repo = initRepo(path.join(root, name), {
			"Cargo.toml":
				'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
			"src/lib.rs": source,
		});
		const { repoKey, worktreeKey } = await indexRepo(repo);
		const db = getCacheDbFilePath(repoKey, worktreeKey);
		return (qualifiedName: string) =>
			queryBlastRadiusDb(db, { file: "src/lib.rs", qualifiedName })
				.unprovedCallers!;
	}

	it.each([
		[
			"unknown target",
			"crates/core/src/busy.rs",
			"busy",
			{
				qualifiedName: "many",
				reason: "unknown target",
				text: "probe!(busy());",
			},
		],
		[
			"passed by name",
			W,
			"pass",
			{
				qualifiedName: "by_name",
				reason: "passed by name",
				text: "std::iter::once(()).map(pass).collect()",
			},
		],
		[
			"passed by name in an attribute",
			W,
			"default_limit",
			{ qualifiedName: "Config", reason: "passed by name" },
		],
		[
			"module scope, linked",
			W,
			"sized",
			{
				file: W,
				reason: "module scope",
				text: "const _: () = assert!(sized());",
			},
		],
		[
			"module scope, unknown",
			"crates/core/src/macros.rs",
			"code",
			{
				file: "crates/core/src/macros.rs",
				reason: "module scope",
				text: "custom!(code());",
			},
		],
		[
			"shared name",
			H,
			"helper_three",
			{
				qualifiedName: "entry_from",
				reason: "shared name",
				text: "let _ = X::from(1u8);",
			},
		],
	])("reports each reason: %s", (_n, file, name, want) => {
		const r = blast(file, name);
		const hit = r.unprovedCallers!.entries.find(
			(e) => e.reason === want.reason,
		);
		expect(hit).toMatchObject(want);
		expect("qualifiedName" in hit!).toBe("qualifiedName" in want);
		expect(r.confidence).toBe("partial");
	});

	it("reports each reason: custom!(parse()) at module scope", async () => {
		const unproved = await crate(
			"r1",
			"pub fn parse() {}\nmacro_rules! custom {\n\t($e:expr) => {\n\t\tconst _: () = $e;\n\t};\n}\ncustom!(parse());\n",
		);
		expect(unproved("parse")).toEqual({
			total: 1,
			entries: [
				{
					file: "src/lib.rs",
					callSite: { line: 7, column: 9, endLine: 7, endColumn: 15 },
					text: "custom!(parse());",
					reason: "module scope",
				},
			],
		});
	});

	it("reports each reason: passed by name through the trait method", async () => {
		const unproved = await crate(
			"r2",
			"pub trait Storage {\n\tfn save(&self);\n}\npub struct DiskStorage;\nimpl Storage for DiskStorage {\n\tfn save(&self) {}\n}\npub fn f(x: Option<&DiskStorage>) {\n\tx.map(Storage::save);\n}\n",
		);
		expect(unproved("DiskStorage.save").entries).toMatchObject([
			{
				qualifiedName: "f",
				reason: "passed by name",
				text: "x.map(Storage::save);",
			},
		]);
	});

	it("reports each reason: ambiguous name passed", async () => {
		const unproved = await crate(
			"r3",
			"pub mod a {\n\tpub fn twice(_: u8) {}\n}\npub mod b {\n\tpub fn twice(_: u8) {}\n}\nuse a::*;\nuse b::*;\npub fn f(x: Option<u8>) {\n\tx.map(twice);\n}\n",
		);
		for (const target of ["a.twice", "b.twice"])
			expect(unproved(target).entries).toMatchObject([
				{ qualifiedName: "f", reason: "passed by name" },
			]);
	});

	it("reports each reason: module scope through a trait", async () => {
		const unproved = await crate(
			"r4",
			"pub trait Storage {\n\tfn save(&self);\n}\npub struct DiskStorage;\nimpl Storage for DiskStorage {\n\tfn save(&self) {}\n}\nstatic S: &dyn Storage = &DiskStorage;\nconst _: () = S.save();\n",
		);
		expect(unproved("DiskStorage.save").entries).toMatchObject([
			{ reason: "module scope", text: "const _: () = S.save();" },
		]);
	});

	it.each([
		["helper", "entry", "partial"],
		["helper_two", "entry_dyn", "full"],
	])(
		"AC18: the other caller appears nowhere: %s",
		(target, absent, confidence) => {
			const r = blast(H, target);
			expect(r.unprovedCallers).toEqual({ total: 0, entries: [] });
			expect(JSON.stringify(r)).not.toContain(`"qualifiedName":"${absent}"`);
			expect(r.confidence).toBe(confidence);
		},
	);

	it("reports shared names only within maxHops", () =>
		expect(blast(H, "helper_three", 1).unprovedCallers).toEqual({
			total: 0,
			entries: [],
		}));

	it("returns 20 entries and the full total", () => {
		const r = blast("crates/core/src/busy.rs", "busy");
		expect([
			r.unprovedCallers!.entries.length,
			r.unprovedCallers!.total,
			r.unresolvedEdges,
		]).toEqual([20, 21, 21]);
	});

	it("total equals unresolvedEdges for every target", async () => {
		const indexes = [{ cache, dbPath }];
		for (const name of OTHER_LANGUAGE_FIXTURES)
			indexes.push(await indexFixture(name, path.join(root, "all")));
		for (const index of indexes) {
			expect(index.cache.functions).not.toEqual([]);
			for (const target of index.cache.functions) {
				const stored = queryBlastRadiusDb(index.dbPath, target);
				const memory = queryBlastRadius(
					target,
					index.cache.calls,
					index.cache.functions,
					{},
					index.cache,
				);
				expect(stored.unprovedCallers!.total).toBe(stored.unresolvedEdges);
				expect(memory.unprovedCallers).toEqual(stored.unprovedCallers);
				expect(memory.unresolvedEdges).toBe(stored.unresolvedEdges);
			}
		}
	});

	it("a TypeScript target returns unprovedCallers", () => {
		expect(blast("web/loose.ts", "target").unprovedCallers).toEqual({
			total: 1,
			entries: [
				{
					qualifiedName: "caller",
					file: "web/loose.ts",
					callSite: { line: 3, column: 2, endLine: 3, endColumn: 11 },
					text: "x.target();",
					reason: "unknown target",
				},
			],
		});
	});

	it("a top-level TypeScript call is still not reported", () => {
		expect(blast("web/top.ts", "f")).toMatchObject({
			unresolvedEdges: 0,
			confidence: "full",
			unprovedCallers: { total: 0, entries: [] },
		});
	});
});

describe("blast_radius says what it cannot see", () => {
	const W = "crates/core/src/walk.rs";
	const H = "crates/core/src/shared.rs";
	const blast = (
		file: string,
		qualifiedName: string,
		path = dbPath,
	): BlastRadiusResult => queryBlastRadiusDb(path, { file, qualifiedName });
	const inMemory = (
		file: string,
		qualifiedName: string,
		of: RepoCache = cache,
	): BlastRadiusResult =>
		queryBlastRadius({ file, qualifiedName }, of.calls, of.functions, {}, of);

	it("lists every implementation of a trait method", () => {
		expect(blast(W, "Storage.save").implementations).toEqual([
			{ qualifiedName: "DiskStorage.save", file: W },
			{ qualifiedName: "MemStorage.save", file: W },
		]);
		expect(blast(W, "DiskStorage.save").implementations).toBeUndefined();
	});

	it("reports external traits", () => {
		const r = blast(W, "DiskStorage.fmt");
		expect([r.externalTraits, r.confidence]).toEqual([["Display"], "partial"]);
		expect(blast(W, "DiskStorage.save").externalTraits).toBeUndefined();
	});

	it("lists each implementation and trait of a shared key once, sorted", async () => {
		const repo = initRepo(path.join(root, "sections"), {
			"Cargo.toml":
				'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
			"src/lib.rs": [
				"pub mod z;",
				"pub mod a;",
				"pub struct X;",
				"pub trait T { fn go(&self); }",
				"impl std::fmt::Display for X { fn fmt(&self, _: &mut std::fmt::Formatter) -> std::fmt::Result { Ok(()) } }",
				"impl std::fmt::Debug for X { fn fmt(&self, _: &mut std::fmt::Formatter) -> std::fmt::Result { Ok(()) } }",
				"impl std::fmt::Binary for X { fn fmt(&self, _: &mut std::fmt::Formatter) -> std::fmt::Result { Ok(()) } }",
				"",
			].join("\n"),
			"src/z.rs":
				"pub struct Z;\nimpl crate::T for Z { fn go(&self) {} }\n#[cfg(x)]\nimpl crate::T for u8 { fn go(&self) {} }\n#[cfg(not(x))]\nimpl crate::T for u8 { fn go(&self) {} }\n",
			"src/a.rs": "pub struct A;\nimpl crate::T for A { fn go(&self) {} }\n",
		});
		const built = await indexRepo(repo);
		const db = getCacheDbFilePath(built.repoKey, built.worktreeKey);
		const all = [
			{ qualifiedName: "A.go", file: "src/a.rs" },
			{ qualifiedName: "u8.go", file: "src/z.rs" },
			{ qualifiedName: "Z.go", file: "src/z.rs" },
		];
		for (const r of [
			blast("src/lib.rs", "T.go", db),
			inMemory("src/lib.rs", "T.go", built),
		])
			expect(r.implementations).toEqual(all);
		for (const r of [
			blast("src/lib.rs", "X.fmt", db),
			inMemory("src/lib.rs", "X.fmt", built),
		])
			expect(r.externalTraits).toEqual(["Binary", "Debug", "Display"]);
	});

	it.each([
		["nothing open", H, "helper_two", "full"],
		["unproved callers only", W, "pass", "partial"],
		["via a trait only", W, "helper", "partial"],
		["external trait only", W, "DiskStorage.fmt", "partial"],
	])("is full only when nothing is open: %s", (open, file, name, want) => {
		const r = blast(file, name);
		expect([
			r.unprovedCallers!.total > 0,
			r.callersViaTrait !== undefined,
			r.externalTraits !== undefined,
			r.confidence,
		]).toEqual([
			open === "unproved callers only",
			open === "via a trait only",
			open === "external trait only",
			want,
		]);
		expect(inMemory(file, name).confidence).toBe(want);
	});

	it.each([
		["a wrong file", "crates/core/src/nope.rs", "helper_two"],
		["a name without its type", W, "fmt"],
	])(
		"is partial for a Rust target that is not indexed: %s",
		(_, file, name) => {
			for (const r of [blast(file, name), inMemory(file, name)])
				expect([r.totalAffected, r.confidence]).toEqual([0, "partial"]);
		},
	);

	it("is partial for a Rust target above the size limit", async () => {
		const repo = freshCopy();
		const identity = resolveRepoIdentity(repo);
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const skipped = await withLimit({ bytes: 1 }, () => indexRepo(repo));
		vi.restoreAllMocks();
		const db = getCacheDbFilePath(identity.repoKey, identity.worktreeKey);
		for (const r of [
			blast(H, "helper_two", db),
			inMemory(H, "helper_two", skipped),
		])
			expect(r).toMatchObject({
				totalAffected: 0,
				unresolvedEdges: 0,
				confidence: "partial",
				tiers: [],
				unprovedCallers: { total: 0, entries: [] },
			});
	});

	/** Both versions' answers about a crate of this one file. */
	async function crate(name: string, source: string) {
		const repo = initRepo(path.join(root, name), {
			"Cargo.toml":
				'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
			"src/lib.rs": source,
		});
		const built = await indexRepo(repo);
		const db = getCacheDbFilePath(built.repoKey, built.worktreeKey);
		return (qualifiedName: string) => [
			blast("src/lib.rs", qualifiedName, db),
			inMemory("src/lib.rs", qualifiedName, built),
		];
	}

	it("is partial for a trait method that an unrecognised impl may implement", async () => {
		const answers = await crate(
			"unknown",
			[
				"pub mod store { pub trait Storage { fn save(&self); } pub fn run(s: &dyn Storage) { s.save() } }",
				"macro_rules! items { ($($i:item)*) => { $($i)* } }",
				"items! { use store::Storage; }",
				"pub struct Disk; impl Storage for Disk { fn save(&self) {} }",
				"",
			].join("\n"),
		);
		for (const r of answers("store.Storage.save"))
			expect([r.implementations, r.confidence]).toEqual([undefined, "partial"]);
	});

	it("knows an impl of a trait that a glob brings beside a macro", async () => {
		const answers = await crate(
			"glob",
			[
				"pub mod store { pub trait Storage { fn save(&self); } pub fn run(s: &dyn Storage) { s.save() } }",
				"use store::*;",
				"macro_rules! imp { ($t:ident) => { pub struct $t; impl Storage for $t { fn save(&self) {} } } }",
				"imp!(Mem);",
				"pub struct Disk; impl Storage for Disk { fn save(&self) {} }",
				"",
			].join("\n"),
		);
		for (const r of answers("store.Storage.save"))
			expect(r.implementations).toEqual([
				{ qualifiedName: "Disk.save", file: "src/lib.rs" },
			]);
	});

	it("stays full beside outside traits of another name or method", async () => {
		const answers = await crate(
			"other",
			[
				"pub trait Storage { fn save(&self); }",
				"pub struct Disk; impl Storage for Disk { fn save(&self) {} }",
				"impl std::fmt::Display for Disk { fn fmt(&self, _: &mut std::fmt::Formatter) -> std::fmt::Result { Ok(()) } }",
				"impl other::Storage for Disk { fn load(&self) {} }",
				"",
			].join("\n"),
		);
		for (const r of answers("Storage.save"))
			expect([r.implementations, r.confidence]).toEqual([
				[{ qualifiedName: "Disk.save", file: "src/lib.rs" }],
				"full",
			]);
	});

	it("is full only for functions and methods", async () => {
		const answers = await crate(
			"kinds2",
			[
				"macro_rules! check { () => {} }",
				"pub const LIMIT: usize = 3;",
				"pub static NAME: usize = 3;",
				"pub enum E { Unit, Tuple(u8), Unused(u8) }",
				"pub trait T {}",
				"pub struct Unit;",
				"pub struct Pair(u8);",
				"pub struct Braced { pub x: u8 }",
				"impl Braced { pub fn lone(&self) {} }",
				"pub fn lone() {}",
				"pub fn f() { check!(); let _ = (LIMIT, NAME, E::Unit, E::Tuple(1), Unit, Pair(1), Braced { x: 1 }); }",
				"",
			].join("\n"),
		);
		for (const [name, confidence] of [
			["check", "partial"],
			["LIMIT", "partial"],
			["NAME", "partial"],
			["E", "partial"],
			["E.Unit", "partial"],
			["E.Tuple", "partial"],
			["E.Unused", "partial"],
			["T", "partial"],
			["Unit", "partial"],
			["Pair", "partial"],
			["Braced", "partial"],
			["Braced.x", "partial"],
			["Braced.lone", "full"],
			["lone", "full"],
		])
			for (const r of answers(name))
				expect([name, r.confidence]).toEqual([name, confidence]);
	});

	it("tells of a target that is no function whether it is exported, and where it is", async () => {
		const answers = await crate(
			"seen",
			[
				"pub struct Open { pub shown: u8, hidden: u8 }",
				"struct Closed;",
				"pub enum E { Unit }",
				"enum F { Unit }",
				"pub trait T { fn go(&self); }",
				"pub const LIMIT: usize = 3;",
				'#[cfg(feature = "a")] struct Twin;',
				'#[cfg(not(feature = "a"))] pub struct Twin;',
				"impl Open { fn shown(&self) {} }",
				"fn quiet() {}",
				"pub fn loud() {}",
				"",
			].join("\n"),
		);
		for (const [name, exported, line] of [
			["Open", true, 1],
			["Open.hidden", false, 1],
			["Closed", false, 2],
			["E", true, 3],
			["E.Unit", true, 3],
			["F.Unit", false, 4],
			["T", true, 5],
			["LIMIT", true, 6],
			["Twin", true, 7],
			["Open.shown", false, 9],
			["quiet", false, 10],
			["loud", true, 11],
			["Missing", false, undefined],
		] as const) {
			const [stored, inMemory] = answers(name).map((r) => r.target);
			expect([name, stored.exported, inMemory.exported]).toEqual([
				name,
				exported,
				exported,
			]);
			expect([name, stored.range?.line]).toEqual([name, line]);
			// In memory a function has no range, in any language.
			expect([name, inMemory.range]).toEqual([
				name,
				line && line < 9 ? stored.range : undefined,
			]);
		}
	});

	it("lists the calls of a constructor and stays partial for its other uses", async () => {
		const answers = await crate(
			"ctors",
			[
				"pub enum Error { Io(std::io::Error) }",
				'pub fn read() -> Result<String, Error> { std::fs::read_to_string("a").map_err(Error::Io) }',
				"pub struct Id(pub u8);",
				"pub fn quit() { tokio::select! { _ = tick() => send(Id(1)) } }",
				"pub struct Pair(pub u8);",
				"pub fn pair() -> Pair { Pair(1) }",
				"",
			].join("\n"),
		);
		for (const [name, callers] of [
			["Error.Io", 0],
			["Id", 0],
			["Pair", 1],
		] as const)
			for (const r of answers(name))
				expect([name, r.totalAffected, r.confidence]).toEqual([
					name,
					callers,
					"partial",
				]);
	});

	it("overlooks a field of a method's name, but no other namesake", async () => {
		const answers = await crate(
			"namesakes",
			[
				"pub struct S { name: String, age: u8 }",
				"impl S { pub fn name(&self) -> &str { &self.name } }",
				"pub fn check() {}",
				"macro_rules! check { () => {} }",
				"",
			].join("\n"),
		);
		for (const [name, confidence] of [
			["S.name", "full"],
			["S.age", "partial"],
			["check", "partial"],
		])
			for (const r of answers(name))
				expect([name, r.confidence]).toEqual([name, confidence]);
	});

	it("leaves other languages as they were", () => {
		for (const r of [
			blast("web/loose.ts", "nope"),
			inMemory("web/loose.ts", "nope"),
		]) {
			expect(r.confidence).toBe("full");
			expect("implementations" in r || "externalTraits" in r).toBe(false);
		}
	});

	it("reads a target of another language from its functions alone", async () => {
		const repo = initRepo(path.join(root, "shape"), {
			"a.ts": "export interface Shape {}\nexport class Box {}\n",
		});
		const built = await indexRepo(repo);
		const db = getCacheDbFilePath(built.repoKey, built.worktreeKey);
		const shape = { qualifiedName: "Shape", file: "a.ts", exported: false };
		expect(blast("a.ts", "Shape", db).target).toEqual(shape);
		expect(inMemory("a.ts", "Shape", built).target).toEqual(shape);
		expect(blast("a.ts", "Box", db).target).toMatchObject({
			exported: true,
			range: { line: 2 },
		});
	});

	it("the cached index answers like the one that was just built", async () => {
		const cached = (await getCachedIndex(dir))!;
		expect(
			inMemory(W, "pass", cached).unprovedCallers!.entries.map((e) => [
				e.qualifiedName,
				e.reason,
			]),
		).toEqual([["by_name", "passed by name"]]);
		for (const { file, qualifiedName } of cache.functions)
			expect(inMemory(file, qualifiedName, cached)).toEqual(
				inMemory(file, qualifiedName),
			);
	});

	it("both versions agree for every Rust definition", () => {
		const bareHits = (tiers: BlastTier[]) =>
			tiers.map((tier) => ({
				...tier,
				hits: tier.hits.map(
					({ range: _range, callSite: _callSite, ...hit }) => hit,
				),
			}));
		const bare = ({ target, ...r }: BlastRadiusResult) => {
			const { range: _range, ...named } = target;
			return {
				...r,
				target: named,
				tiers: bareHits(r.tiers),
				...(r.callersViaTrait
					? {
							callersViaTrait: {
								...r.callersViaTrait,
								tiers: bareHits(r.callersViaTrait.tiers),
							},
						}
					: {}),
			};
		};
		const rust = (cache.symbols ?? []).filter((s) => s.file.endsWith(".rs"));
		expect(rust.length).toBeGreaterThan(cache.functions.length);
		for (const { file, qualifiedName } of rust)
			expect(bare(inMemory(file, qualifiedName))).toEqual(
				bare(blast(file, qualifiedName)),
			);
	});
});
