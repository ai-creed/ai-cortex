import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	queryBlastRadius,
	queryBlastRadiusDb,
} from "../../../src/lib/blast-radius.js";
import { callSiteText } from "../../../src/lib/blast-unproved.js";
import { getCacheDbFilePath } from "../../../src/lib/cache-store.js";
import { indexRepo } from "../../../src/lib/indexer.js";
import { initRepo, makeTempRoot } from "../../helpers/git-repos.js";

let root: string;
let count = 0;

beforeAll(() => {
	root = makeTempRoot("bu-");
});
afterAll(() => {
	if (root) fs.rmSync(root, { recursive: true, force: true });
});

const LIB = "src/lib.rs";
const MANIFEST =
	'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n';

/** A crate of these files, indexed. */
async function indexed(files: Record<string, string>) {
	const dir = initRepo(path.join(root, String(count++)), {
		"Cargo.toml": MANIFEST,
		...files,
	});
	const cache = await indexRepo(dir);
	const dbPath = getCacheDbFilePath(cache.repoKey, cache.worktreeKey);
	const blast = (qualifiedName: string, file = LIB, maxHops?: number) =>
		queryBlastRadiusDb(dbPath, { file, qualifiedName }, { maxHops });
	const inMemory = (qualifiedName: string, file = LIB) =>
		queryBlastRadius(
			{ file, qualifiedName },
			cache.calls,
			cache.functions,
			{},
			cache,
		);
	return { dir, cache, blast, inMemory };
}

const range = (
	line: number,
	column: number,
	endColumn: number,
	endLine = line,
) => ({ line, column, endLine, endColumn });

describe("callSiteText", () => {
	const source = "fn f() {\r\n\t  x.items()\r\n\t\t.save();\r\n}\r\n";
	const site = range(2, 4, 9, 3);

	it("takes the line that holds the name, without the CR", () =>
		expect(callSiteText(source, site, range(3, 4, 7), "save")).toBe(
			".save();",
		));

	it("gives nothing when the name is not at its place", () => {
		expect(callSiteText(source, site, range(3, 4, 7), "load")).toBeUndefined();
		expect(callSiteText(source, site, range(9, 1, 4), "save")).toBeUndefined();
	});

	it("takes a raw name for the plain one", () =>
		expect(
			callSiteText("\tr#try();\n", range(1, 2, 9), range(1, 2, 6), "try"),
		).toBe("r#try();"));

	it("counts columns in UTF-16 units", () =>
		expect(
			callSiteText('f("𝒳", g());\n', range(1, 1, 12), range(1, 9, 9), "g"),
		).toBe('f("𝒳", g());'));

	it("does not cut a character in two", () => {
		const line = `f("${"a".repeat(156)}𝒳");`;
		expect(
			callSiteText(line, range(1, 1, line.length), range(1, 1, 1), "f"),
		).toBe(line.slice(0, 159));
	});
});

const TARGET = "pub fn target() {}\n";
const USES = "pub mod t;\npub mod z;\npub mod a;\n";

it("orders entries", async () => {
	const { blast, inMemory } = await indexed({
		[LIB]: USES,
		"src/t.rs": TARGET,
		"src/z.rs": `use crate::t;\n${"\n".repeat(6)}pub fn f() {\n\tcustom!(target());\n\tcustom!(target());\n}\n`,
		"src/a.rs": "pub fn f() {\n\n\tcustom!(target());\n}\n",
	});
	const places = (r: ReturnType<typeof blast>) =>
		r.unprovedCallers!.entries.map((e) => `${e.file}:${e.callSite?.line}`);
	expect(places(blast("target", "src/t.rs"))).toEqual([
		"src/z.rs:9",
		"src/z.rs:10",
		"src/a.rs:3",
	]);
	expect(places(inMemory("target", "src/t.rs"))).toEqual(
		places(blast("target", "src/t.rs")),
	);
});

type Shown = {
	files: Record<string, string>;
	target: string;
	text: string | undefined;
	after?: (dir: string) => void;
};

const MACRO = `${TARGET}pub fn f() {\n\tcustom!(target());\n}\n`;
const LONG = `custom!(target(), "${"a".repeat(181)}");`;

it.each<[string, Shown]>([
	[
		"one line",
		{ files: { [LIB]: MACRO }, target: "target", text: "custom!(target());" },
	],
	[
		"a chain over three lines",
		{
			files: {
				[LIB]:
					"pub struct S;\nimpl S {\n\tpub fn save(&self) {}\n}\npub fn f<T>(x: T) {\n\tx.items()\n\t\t.first()\n\t\t.save();\n}\n",
			},
			target: "S.save",
			text: ".save();",
		},
	],
	[
		"a chain that repeats the name",
		{
			files: {
				[LIB]:
					'pub struct S;\nimpl S {\n\tpub fn save(&self) {}\n}\npub fn f<T>(x: T) {\n\tx.save(1)\n\t\t.save(")");\n}\n',
			},
			target: "S.save",
			text: "x.save(1)",
		},
	],
	[
		"an alias",
		{
			files: {
				[LIB]:
					"pub mod a {\n\tpub fn parse() {}\n}\nuse crate::a::parse as p;\npub fn f() {\n\tcustom!(p());\n}\n",
			},
			target: "a.parse",
			text: "custom!(p());",
		},
	],
	[
		"200 characters",
		{
			files: { [LIB]: `${TARGET}pub fn f() {\n\t${LONG}\n}\n` },
			target: "target",
			text: LONG.slice(0, 160),
		},
	],
	[
		"a name that changed since the index",
		{
			files: { [LIB]: MACRO },
			target: "target",
			text: undefined,
			after: (dir) =>
				fs.writeFileSync(
					path.join(dir, LIB),
					MACRO.replace("custom!(target", "custom!(tarpon"),
				),
		},
	],
	[
		"a deleted file",
		{
			files: { [LIB]: MACRO },
			target: "target",
			text: undefined,
			after: (dir) => fs.rmSync(path.join(dir, LIB)),
		},
	],
	[
		"a file that now leads out of the worktree",
		{
			files: { [LIB]: MACRO },
			target: "target",
			text: undefined,
			after: (dir) => {
				const outside = path.join(root, "outside.rs");
				fs.writeFileSync(outside, MACRO);
				fs.rmSync(path.join(dir, LIB));
				fs.symlinkSync(outside, path.join(dir, LIB));
			},
		},
	],
])("shows the line of the called name: %s", async (_, shown) => {
	const { dir, blast, inMemory } = await indexed(shown.files);
	shown.after?.(dir);
	const found = blast(shown.target).unprovedCallers!;
	// A chain has a call that starts at the same place as the one inside it.
	const entry = found.entries.at(-1)!;
	const chained = shown.text === "x.save(1)";
	expect(found.total).toBe(chained ? 2 : 1);
	const first = chained ? found.entries[0] : entry;
	expect(first.text).toBe(shown.text);
	expect("text" in first).toBe(shown.text !== undefined);
	expect(inMemory(shown.target).unprovedCallers).toEqual(found);
});

const SAVE = "pub fn save() {}\n";
const METHOD = "pub struct S;\nimpl S {\n\tpub fn save(&self) {}\n}\n";

it.each<[string, Record<string, string>, string, string, number]>([
	[
		"x.save() for a Rust fn save",
		{ [LIB]: `${SAVE}pub fn f<T>(x: T) {\n\tcustom!(x.save());\n}\n` },
		"save",
		"::save",
		0,
	],
	[
		"TypeScript x.save() for a Rust method save",
		{
			[LIB]: METHOD,
			"web/a.ts": "export function f(x: any) {\n\tx.save();\n}\n",
		},
		"S.save",
		"::save",
		0,
	],
	[
		"Rust ::render for a TypeScript fn render",
		{
			[LIB]:
				"pub struct S;\nimpl S {\n\tpub fn render(&self) {}\n}\npub fn f<T>(x: T) {\n\tx.render();\n}\n",
			"web/r.ts": "export function render() {}\n",
		},
		"web/r.ts::render",
		"::render",
		0,
	],
	[
		"y.make() for an associated fn without self",
		{
			[LIB]:
				"pub struct X;\nimpl X {\n\tpub fn make() {}\n}\npub fn f<T>(y: T) {\n\ty.make();\n}\n",
		},
		"X.make",
		"::make",
		1,
	],
])(
	"keeps languages and call forms apart: %s",
	async (_, files, target, row, total) => {
		const { cache, blast, inMemory } = await indexed(files);
		expect(cache.calls.map((c) => c.to)).toContain(row);
		const [file, name] = target.includes("::")
			? target.split("::")
			: [LIB, target];
		for (const r of [blast(name, file), inMemory(name, file)])
			expect([r.unresolvedEdges, r.unprovedCallers!.total]).toEqual([
				total,
				total,
			]);
	},
);

it("does not follow an unproved caller", async () => {
	const { blast } = await indexed({
		[LIB]:
			"pub fn busy() {}\npub fn many() {\n\tcustom!(busy());\n}\npub fn main() {\n\tmany();\n}\n",
	});
	const r = blast("busy");
	expect(r.unprovedCallers!.entries.map((e) => e.qualifiedName)).toEqual([
		"many",
	]);
	expect(r.tiers).toEqual([]);
	expect(JSON.stringify(r)).not.toContain('"main"');
});

it("lists a shared name outside any function", async () => {
	const { blast } = await indexed({
		[LIB]:
			"pub struct X;\nimpl From<u8> for X {\n\tfn from(_: u8) -> X {\n\t\thelper();\n\t\tX\n\t}\n}\nimpl From<u16> for X {\n\tfn from(_: u16) -> X {\n\t\tX\n\t}\n}\npub fn helper() {}\nconst _: () = drop(X::from(1u8));\n",
	});
	expect(blast("helper").unprovedCallers!.entries).toMatchObject([
		{
			file: LIB,
			reason: "shared name",
			text: "const _: () = drop(X::from(1u8));",
		},
	]);
	expect(blast("helper").unresolvedEdges).toBe(1);
	expect(blast("helper", LIB, 1).unprovedCallers!.total).toBe(0);
});

it.each([
	["TypeScript", "web/a.ts"],
	["Python", "py/b.py"],
	["C", "c/c.c"],
])(
	"keeps the fields of a %s target in a mixed repo, without the Rust calls",
	async (_, file) => {
		const { blast, inMemory } = await indexed({
			[LIB]:
				"pub struct S;\nimpl S {\n\tpub fn target(&self) {}\n}\npub fn f<T>(x: T) {\n\tx.target();\n}\n",
			"web/a.ts":
				"export function target() {}\nexport function caller(x: any) {\n\tx.target();\n}\n",
			"py/b.py":
				"def target():\n    pass\n\n\ndef caller(x):\n    x.target()\n",
			"c/c.c":
				"void target(void) {}\nvoid caller(struct s *x) {\n\tx->target();\n}\n",
		});
		for (const r of [blast("target", file), inMemory("target", file)]) {
			expect(r).toMatchObject({
				totalAffected: 0,
				unresolvedEdges: 3,
				confidence: "partial",
				tiers: [],
			});
			expect(r.unprovedCallers!.entries.map((e) => e.text)).toEqual([
				"x->target();",
				"x.target()",
				"x.target();",
			]);
		}
	},
);
