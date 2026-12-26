import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	checks,
	decodeScip,
	findCallTokens,
	gate,
	readSources,
	report,
	type Score,
	scoreCalls,
	type Token,
} from "../../../scripts/lib/rust-acceptance.js";
import { getCacheDbFilePath } from "../../../src/lib/cache-store.js";
import { indexRepo } from "../../../src/lib/indexer.js";
import { initRepo, makeTempRoot } from "../../helpers/git-repos.js";
import { indexFixture } from "../../helpers/index-fixture.js";
import { encodeScip } from "../../helpers/scip.js";

const SCRIPT = path.resolve("scripts/acceptance-rust.sh");
const FIXTURES = fileURLToPath(new URL("../../fixtures", import.meta.url));

const LIB = `mod other;
pub fn a() {} pub fn b() {}
pub fn dup() {}
#[cfg(unix)] pub fn twin() {}
#[cfg(windows)] pub fn twin() {}
pub fn run() { a(); b(); dup(); other::dup(); other::go(); twin(); }
pub fn utf() { /* é𝄞 */ a(); }
`;
const OTHER = `// The function below has the name and the line of one in lib.rs.
//
pub fn dup() {}
pub fn go() {}
`;
const SMALL: Record<string, string> = {
	"Cargo.toml":
		'[package]\nname = "small"\nversion = "0.1.0"\nedition = "2021"\n',
	"src/lib.rs": LIB,
	"src/other.rs": OTHER,
};

const OWN = "rust-analyzer cargo small 0.1.0 ";
const ALLOC =
	"rust-analyzer cargo alloc https://github.com/rust-lang/rust/library/alloc " +
	"vec/impl#[`Vec<T, A>`]push().";

type Occurrence = { range: number[]; symbol: string; definition: boolean };
type Docs = Array<{ path: string; occurrences: Occurrence[] }>;

/** The range of the `nth` place where `name` is written, as rust-analyzer gives it: from 0, columns in bytes. */
function range(source: string, name: string, nth = 0): number[] {
	const found = [...source.matchAll(new RegExp(`\\b${name}\\b`, "gu"))][nth];
	const before = source.slice(0, found.index);
	const line = before.split("\n").length - 1;
	const column = Buffer.byteLength(before.slice(before.lastIndexOf("\n") + 1));
	return [line, column, column + name.length];
}

const def = (
	source: string,
	name: string,
	symbol: string,
	nth = 0,
): Occurrence => ({
	range: range(source, name, nth),
	symbol: OWN + symbol,
	definition: true,
});
const use = (
	source: string,
	name: string,
	symbol: string,
	nth = 0,
): Occurrence => ({
	range: range(source, name, nth),
	symbol: OWN + symbol,
	definition: false,
});

/** What rust-analyzer would answer for `SMALL`. */
function answers(): Docs {
	return [
		{
			path: "src/lib.rs",
			occurrences: [
				def(LIB, "a", "a()."),
				def(LIB, "b", "b()."),
				def(LIB, "dup", "dup()."),
				def(LIB, "twin", "twin()."),
				use(LIB, "a", "a().", 1),
				use(LIB, "b", "b().", 1),
				use(LIB, "dup", "dup().", 1),
				use(LIB, "dup", "other/dup().", 2),
				use(LIB, "go", "other/go()."),
				use(LIB, "twin", "twin().", 2),
				use(LIB, "a", "a().", 2),
			],
		},
		{
			path: "src/other.rs",
			occurrences: [
				def(OTHER, "dup", "other/dup()."),
				def(OTHER, "go", "other/go()."),
			],
		},
	];
}

/** The answers with the occurrence at the call of `a` in `run` replaced, or removed when there is no symbol. */
function answeredAtA(symbol: string | null): Docs {
	const docs = answers();
	const at = String(range(LIB, "a", 1));
	docs[0].occurrences = docs[0].occurrences.flatMap((o) => {
		if (String(o.range) !== at) return [o];
		return symbol === null ? [] : [{ ...o, symbol }];
	});
	return docs;
}

const sourcesOf = (files: Record<string, string>): Map<string, string> =>
	new Map(Object.entries(files).filter(([file]) => file.endsWith(".rs")));

const at = (tokens: Token[]): string[] =>
	tokens.map((t) => `${t.file}:${t.line}:${t.column}`);

let root: string;
let small: { dir: string; dbPath: string };
let fixture: { dir: string; dbPath: string };

beforeAll(async () => {
	root = makeTempRoot("acc-");
	const dir = initRepo(path.join(root, "small"), SMALL);
	const cache = await indexRepo(dir);
	small = { dir, dbPath: getCacheDbFilePath(cache.repoKey, cache.worktreeKey) };
	fixture = await indexFixture("rust-workspace", path.join(root, "f"));
}, 60_000);
afterAll(() => {
	if (root) fs.rmSync(root, { recursive: true, force: true });
});

/** Scores `small`, after `change` has run on a copy of its store. */
function scoreSmall(docs: Docs = answers(), change?: string): Score {
	let dbPath = small.dbPath;
	if (change) {
		dbPath = path.join(root, "changed.db");
		fs.rmSync(dbPath, { force: true });
		const db = new Database(small.dbPath);
		db.exec(`VACUUM INTO '${dbPath}'`);
		db.close();
		const copy = new Database(dbPath);
		expect(copy.prepare(change).run().changes).toBe(1);
		copy.close();
	}
	const sources = sourcesOf(SMALL);
	const tokens = [...sources].flatMap(([file, source]) =>
		findCallTokens(file, source),
	);
	return scoreCalls(tokens, decodeScip(encodeScip(docs), sources), dbPath);
}

const passed = (score: Score): number[] =>
	gate(score, [1, 1, 1])
		.filter((r) => !r.pass)
		.map((r) => r.criterion);

function scoreFixture(): { score: Score; tokens: Token[] } {
	const sources = readSources(fixture.dir);
	const tokens = [...sources].flatMap(([file, source]) =>
		findCallTokens(file, source),
	);
	const data = fs.readFileSync(path.join(FIXTURES, "rust-workspace.scip"));
	const score = scoreCalls(tokens, decodeScip(data, sources), fixture.dbPath);
	return { score, tokens };
}

it("finds call tokens", () => {
	const source = `fn f(x: u8) {}
// f(
/* f( /* f( */ f( */
let s = "f(\\" f("; let r = r#"f(""#; let c = 'f'; let b = b'(';
f ::g; macro!(1); struct S(u8); impl<'a> T for U<'a> { fn f<T>() {} }
f(1); a.b::<u8>(); Some(x);
if (a) {} pub(crate) r#match(Vec::<fn(u8) -> u8>::new());
x.0(1); g
    (2)`;
	expect(
		findCallTokens("x.rs", source).map((t) => [
			t.name,
			`${t.line}:${t.column}`,
			`${t.closeLine}:${t.closeColumn}`,
		]),
	).toEqual([
		["f", "6:1", "6:4"],
		["b", "6:9", "6:17"],
		["Some", "6:20", "6:26"],
		["r#match", "7:22", "7:56"],
		["new", "7:51", "7:55"],
		["g", "8:9", "9:7"],
	]);
});

it("finds a call whose generic arguments hold brackets", () => {
	const source =
		"a::<u8>(1); a::<[u8; 4]>(2); a::<{ N > 1 }>(3); a::<(u8, [u8; 2])>(4); b::<u8; (5)";
	expect(findCallTokens("x.rs", source).map((t) => [t.name, t.column])).toEqual(
		[
			["a", 1],
			["a", 13],
			["a", 30],
			["a", 49],
		],
	);
});

it("scores the CI fixture", () => {
	const { score: s } = scoreFixture();
	expect(at(s.wrong)).toEqual([]);
	expect(at(s.invented)).toEqual([]);
	// The local function, which gets no row by design.
	expect(at(s.silent)).toEqual(["crates/core/src/outcomes.rs:45:5"]);
	// Two functions with one rust-analyzer name.
	expect(at(s.ambiguous)).toEqual(["crates/core/src/kinds.rs:104:5"]);
	expect(at(s.unscored.filter((u) => u.why !== "no answer"))).toEqual([]);
	expect(s.right).toBeGreaterThan(40);
	expect(checks(s).filter((c) => !c.pass)).toEqual([]);
});

it("has answers for the fixture as it is now", () => {
	const dir = path.join(FIXTURES, "rust-workspace");
	const files = (fs.readdirSync(dir, { recursive: true }) as string[])
		.map((f) => f.split(path.sep).join("/"))
		.filter((f) => fs.statSync(path.join(dir, f)).isFile())
		.sort();
	const hash = createHash("sha256");
	for (const file of files)
		hash.update(`${file}\0`).update(fs.readFileSync(path.join(dir, file)));
	expect(
		hash.digest("hex"),
		"The fixture changed. Make tests/fixtures/rust-workspace.scip again with `rust-analyzer scip .` " +
			"on a clean copy of the fixture, then update this hash.",
	).toBe("24d066d82ac13665a81ec54f1c5efd94524448e341a9187a403793e66b56b1ac");
});

it("matches a shared helper without its crate name", () => {
	const { tokens } = scoreFixture();
	const call = tokens.filter(
		(t) =>
			t.file === "crates/app/tests/two.rs" && t.line === 5 && t.column === 24,
	);
	expect(call.map((t) => t.name)).toEqual(["setup"]);
	const sources = readSources(fixture.dir);
	const known = decodeScip(
		fs.readFileSync(path.join(FIXTURES, "rust-workspace.scip")),
		sources,
	);
	expect(known.target(call[0])).toContain(" test/two/common/setup().");
	const score = scoreCalls(call, known, fixture.dbPath);
	expect([score.real, score.right]).toEqual([1, 1]);
});

it("links every call of the small crate", () => {
	const score = scoreSmall();
	expect([score.real, score.right]).toEqual([7, 7]);
	expect(passed(score)).toEqual([]);
});

it("converts UTF-8 columns", () => {
	const call = findCallTokens("src/lib.rs", LIB).filter((t) => t.line === 7)[0];
	expect([call.name, call.column]).toEqual(["a", 26]);
	// Bytes put the name further right than the units of the index do.
	expect(range(LIB, "a", 2)[1]).toBe(28);
	const known = decodeScip(encodeScip(answers()), sourcesOf(SMALL));
	expect(known.target(call)).toBe(`${OWN}a().`);
	expect(scoreCalls([call], known, small.dbPath).right).toBe(1);
});

it("scores a same-name same-line swap as wrong", () => {
	const score = scoreSmall(
		answers(),
		"UPDATE calls SET to_key = 'src/other.rs::dup' WHERE to_key = 'src/lib.rs::dup'",
	);
	expect([score.right, at(score.wrong)]).toEqual([6, ["src/lib.rs:6:26"]]);
});

it("scores a same-line swap as wrong", () => {
	const score = scoreSmall(
		answers(),
		"UPDATE calls SET to_key = 'src/lib.rs::b' WHERE to_key = 'src/lib.rs::a' AND site_line = 6",
	);
	expect([score.right, at(score.wrong)]).toEqual([6, ["src/lib.rs:6:16"]]);
});

it("uses to_def when it is set", () => {
	const set = (n: number): string =>
		`UPDATE calls SET to_def = ${n} WHERE to_key = 'src/lib.rs::twin'`;
	expect(at(scoreSmall(answers(), set(2)).wrong)).toEqual(["src/lib.rs:6:60"]);
	expect(scoreSmall(answers(), set(1)).right).toBe(7);
	expect(scoreSmall(answers(), set(0)).right).toBe(7);
});

it("counts a link to a target outside the repo as invented", () => {
	const docs = answeredAtA(ALLOC);
	const score = scoreSmall(docs);
	expect(at(score.invented)).toEqual(["src/lib.rs:6:16"]);
	expect([score.real, score.right]).toEqual([6, 6]);
	const asNew = scoreSmall(
		docs,
		"UPDATE calls SET kind = 'new' WHERE to_key = 'src/lib.rs::a' AND site_line = 6",
	);
	expect([asNew.invented, asNew.unscored]).toEqual([[], []]);
});

it("does not score rows of kind new", () => {
	const isNew = (key: string): string =>
		`UPDATE calls SET kind = 'new', to_key = '${key}' WHERE to_key = 'src/lib.rs::a' AND site_line = 6`;
	for (const key of ["src/lib.rs::a", "src/lib.rs::b", "::a"]) {
		const score = scoreSmall(answers(), isNew(key));
		expect([score.real, score.right, score.unproved]).toEqual([7, 6, 0]);
		expect(at(score.silent)).toEqual(["src/lib.rs:6:16"]);
		expect(score.wrong).toEqual([]);
	}
});

it("separates outside targets from local and derived ones", () => {
	const outside = scoreSmall(answeredAtA(ALLOC));
	expect(outside.invented).toHaveLength(1);
	expect(passed(outside)).toEqual([2]);
	for (const [symbol, why] of [
		["local 13", "local"],
		[`${OWN}impl#[S][Clone]clone().`, "derived"],
		[`${OWN}S#`, "not a function"],
	]) {
		const score = scoreSmall(answeredAtA(symbol));
		expect(score.invented).toEqual([]);
		expect(score.unscored.map((u) => u.why)).toEqual([why]);
		expect(passed(score)).toEqual([]);
		expect(report(score, gate(score, [1, 1, 1]))).toContain(
			`  src/lib.rs:6:16 a (${why})`,
		);
	}
});

it("fails on an ambiguous definition", () => {
	const docs = answeredAtA(`${OWN}test/x/h().`);
	docs[1].occurrences.push(
		def(OTHER, "function", "test/one/h()."),
		def(OTHER, "below", "test/two/h()."),
	);
	const score = scoreSmall(docs);
	expect(at(score.ambiguous)).toEqual(["src/lib.rs:6:16"]);
	const results = gate(score, [1, 1, 1]);
	expect(results.filter((r) => !r.pass).map((r) => r.criterion)).toEqual([3]);
	expect(report(score, results)).toContain("  src/lib.rs:6:16 a");
});

it("prints links without an answer and does not score them", () => {
	const score = scoreSmall(answeredAtA(null));
	expect([score.real, score.right]).toEqual([6, 6]);
	expect(passed(score)).toEqual([]);
	expect(report(score, gate(score, [1, 1, 1]))).toContain(
		"  src/lib.rs:6:16 a (no answer)",
	);
});

/** The checks that fail, each as its text. */
const failed = (score: Score): string[] =>
	checks(score)
		.filter((c) => !c.pass)
		.map((c) => c.text);

it("passes every check on the small crate", () => {
	expect(failed(scoreSmall())).toEqual([]);
});

it("says what a wrong call is linked to and what it should be", () => {
	const score = scoreSmall(
		answers(),
		"UPDATE calls SET to_key = 'src/other.rs::dup' WHERE to_key = 'src/lib.rs::dup'",
	);
	expect(report(score, gate(score, [1, 1, 1]))).toContain(
		"  src/lib.rs:6:26 dup: linked to src/other.rs::dup, defined at src/lib.rs:3:8",
	);
});

it("throws on an answers file that is cut off", () => {
	const data = encodeScip(answers());
	for (const length of [data.length - 1, data.length - 30, 40, 2])
		expect(() =>
			decodeScip(data.subarray(0, length), sourcesOf(SMALL)),
		).toThrow("cut off");
});

it("fails when a file with calls has no document in the answers", () => {
	// lib.rs has every call of the small crate, so what is left out is other.rs, which has none.
	expect(failed(scoreSmall(answers().slice(0, 1)))).toEqual([]);
	const score = scoreSmall(answers().slice(1));
	expect(failed(score)).toEqual([
		"files with calls but no answers: src/lib.rs",
	]);
	const lines = report(score, gate(score, [1, 1, 1]));
	expect(lines).toContain(
		"FAIL  check: files with calls but no answers: src/lib.rs",
	);
	expect(lines.at(-1)).toBe("acceptance-rust: FAILED");
});

it("fails on a link that stands at no call", () => {
	const score = scoreSmall(
		answers(),
		"UPDATE calls SET site_end_col = site_end_col - 1 WHERE to_key = 'src/lib.rs::b'",
	);
	expect(failed(score)).toEqual([
		"links that stand at no call: src/lib.rs:6 call -> src/lib.rs::b",
	]);
});

it.each(["src/lib.rs::a", "src/lib.rs::nowhere"])(
	"fails on a call that its caller does not hold: %s",
	(caller) => {
		const score = scoreSmall(
			answers(),
			`UPDATE calls SET from_key = '${caller}' WHERE to_key = 'src/lib.rs::b'`,
		);
		expect(failed(score)).toEqual([
			`calls outside their caller: src/lib.rs:6:21 from ${caller}`,
		]);
	},
);

const TOKEN: Token = {
	file: "a.rs",
	name: "f",
	line: 1,
	column: 1,
	closeLine: 1,
	closeColumn: 3,
};
const some = (n: number): Score["wrong"] =>
	Array<Score["wrong"][number]>(n).fill({ ...TOKEN, linked: "", expected: "" });
const measured = (part: Partial<Score>): Score => ({
	real: 1000,
	right: 1000,
	unproved: 0,
	wrong: [],
	silent: [],
	invented: [],
	ambiguous: [],
	unscored: [],
	unanswered: [],
	strays: [],
	misplaced: [],
	...part,
});

it.each<[number, string, Partial<Score>, number[], Partial<Score>, number[]]>([
	[1, "94.9% right", { right: 949 }, [1, 1, 1], { right: 950 }, [1, 1, 1]],
	[2, "1 invented", { invented: some(1) }, [1, 1, 1], {}, [1, 1, 1]],
	[
		3,
		"2 wrong of 1000",
		{ wrong: some(2) },
		[1, 1, 1],
		{ wrong: some(1) },
		[1, 1, 1],
	],
	[
		4,
		"2 silent of 1000",
		{ silent: some(2) },
		[1, 1, 1],
		{ silent: some(1) },
		[1, 1, 1],
	],
	[5, "median 5.1 s", {}, [9, 5.1, 1], {}, [9, 5.0, 1]],
])(
	"fails each criterion on its own: %s",
	(criterion, text, bad, badTimes, good, goodTimes) => {
		const results = gate(measured(bad), badTimes);
		expect(results.filter((r) => !r.pass).map((r) => r.criterion)).toEqual([
			criterion,
		]);
		expect(results[criterion - 1].text).toContain(text);
		expect(gate(measured(good), goodTimes).every((r) => r.pass)).toBe(true);
	},
);

it("fails with no real call", () => {
	const results = gate(measured({ real: 0, right: 0 }), [1, 1, 1]);
	expect(results.filter((r) => !r.pass).map((r) => r.criterion)).toEqual([1]);
});

describe("the script", () => {
	/** A test never builds: it uses dist as it is, and a build would change it under other tests. */
	const run = (repo: string, answersPath: string, script = SCRIPT) => {
		const index = (): string =>
			createHash("sha1")
				.update(fs.readFileSync(path.join(repo, ".git/index")))
				.digest("hex");
		// Another time with the same content is what git writes into its index on the side.
		const at = new Date(Date.UTC(2020, 0, 1));
		fs.utimesSync(path.join(repo, "Cargo.toml"), at, at);
		const hash = index();
		const status = (): string =>
			execFileSync(
				"git",
				[
					"--no-optional-locks",
					"-C",
					repo,
					"status",
					"--porcelain",
					"--ignored=matching",
					"--untracked-files=all",
				],
				{ encoding: "utf8" },
			);
		const before = status();
		const result = spawnSync("bash", [script, repo, answersPath], {
			encoding: "utf8",
			env: { ...process.env, AI_CORTEX_ACCEPTANCE_SKIP_BUILD: "1" },
		});
		expect(status()).toBe(before);
		expect(index()).toBe(hash);
		return result;
	};

	it("runs end to end and exits 0 when everything passes", () => {
		const repo = initRepo(path.join(root, "e2e"), {
			...SMALL,
			".gitignore": "target/\n",
		});
		const file = path.join(root, "small.scip");
		fs.writeFileSync(file, encodeScip(answers()));
		const result = run(repo, file);
		expect(result.stdout).toContain("7 real calls, 7 right");
		expect(result.stdout.trimEnd().split("\n").at(-1)).toBe(
			"acceptance-rust: OK (the build was skipped, so dist may be stale)",
		);
		expect(result.status, result.stderr).toBe(0);
	}, 120_000);

	it("scores also when its folders are reached through a link", () => {
		const linked = path.join(root, "linked");
		fs.mkdirSync(linked);
		for (const name of ["scripts", "dist", "node_modules", "package.json"])
			fs.symlinkSync(path.resolve(name), path.join(linked, name));
		const result = run(
			fixture.dir,
			path.join(FIXTURES, "rust-workspace.scip"),
			path.join(linked, "scripts/acceptance-rust.sh"),
		);
		expect(result.stdout).toContain("PASS  criterion 2");
		expect(result.stdout).toContain("acceptance-rust: FAILED");
		expect(result.status, result.stderr).toBe(1);
	}, 120_000);

	it("says why the build failed", () => {
		const bin = path.join(root, "bin");
		fs.mkdirSync(bin);
		fs.writeFileSync(
			path.join(bin, "pnpm"),
			"#!/bin/sh\necho 'error TS1005: broken'\nexit 2\n",
			{ mode: 0o755 },
		);
		const result = spawnSync(
			"bash",
			[SCRIPT, small.dir, path.join(FIXTURES, "rust-workspace.scip")],
			{
				encoding: "utf8",
				env: {
					...process.env,
					AI_CORTEX_ACCEPTANCE_SKIP_BUILD: "",
					PATH: `${bin}${path.delimiter}${process.env.PATH}`,
				},
			},
		);
		expect(result.stderr).toContain("error TS1005: broken");
		expect(result.stderr).toContain("the build failed");
		expect(result.status).toBe(1);
	});

	it("runs end to end and exits non-zero on the CI fixture", () => {
		const result = run(fixture.dir, path.join(FIXTURES, "rust-workspace.scip"));
		expect(result.stdout).toContain("acceptance-rust: FAILED");
		expect(result.stdout).toContain("crates/core/src/outcomes.rs:45:5 deep");
		expect(result.status, result.stderr).toBe(1);
	}, 120_000);

	it("says how it is used when an argument is missing", () => {
		const result = spawnSync("bash", [SCRIPT], { encoding: "utf8" });
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("usage:");
	});
});
