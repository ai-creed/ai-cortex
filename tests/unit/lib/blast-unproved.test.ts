import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cpuTimer } from "../../helpers/cpu-time.js";
import { makeTempRoot } from "../../helpers/git-repos.js";
import { indexFiles } from "../../helpers/index-fixture.js";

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
const indexed = (files: Record<string, string>) =>
	indexFiles(path.join(root, String(count++)), {
		"Cargo.toml": MANIFEST,
		...files,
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

it.each([
	["lib/store.ts", 'import { Store } from "../lib/store";'],
	["lib/store.ts", 'import { Store } from "../lib/store.js";'],
	["lib/store.tsx", 'import { Store } from "../lib/store";'],
	["lib/index.ts", 'import { Store } from "../lib";'],
	["lib/index.ts", 'import { Store } from "../lib/index.js";'],
	["lib/store.js", 'import { Store } from "../lib/store.js";'],
])(
	"puts the files that import %s first when they write %s",
	async (target, line) => {
		const { blast, inMemory } = await indexed({
			[target]: "export class Store {\n\tsave() {}\n}\n",
			...Object.fromEntries(
				Array.from({ length: 25 }, (_, i) => [
					`a/f${i}.ts`,
					`export function f${i}(x) {\n\tx.save();\n}\n`,
				]),
			),
			"z/user.ts": `${line}\nexport function use(s: Store) {\n\ts.save();\n}\n`,
		});
		for (const answer of [
			blast("Store.save", target),
			inMemory("Store.save", target),
		]) {
			const { total, entries } = answer.unprovedCallers!;
			expect(total).toBe(26);
			expect(entries).toHaveLength(20);
			expect(entries[0].file).toBe("z/user.ts");
		}
	},
);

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

const TWO =
	"pub mod a {\n\tpub fn one() {}\n\tpub fn two() {}\n}\npub mod b {\n\tpub fn one() {}\n}\n";
const UNIX = "#[cfg(unix)]\nuse crate::a::one as p;\n#[cfg(not(unix))]\n";

it.each<[string, string, string[], [string | undefined, string, string][]]>([
	[
		"a call",
		`${UNIX}use crate::a::two as p;\npub fn f() {\n\tp();\n}\n`,
		["a.one", "a.two", "b.one"],
		[["f", "unknown target", "p();"]],
	],
	[
		"a call outside any symbol",
		`${UNIX}use crate::a::two as p;\ncustom!(p());\n`,
		["a.one", "a.two"],
		[[undefined, "module scope", "custom!(p());"]],
	],
	[
		"a value",
		`${UNIX}use crate::a::two as p;\npub fn f() {\n\tlet _ = p;\n}\n`,
		["a.one", "a.two"],
		[["f", "passed by name", "let _ = p;"]],
	],
	[
		"a value of functions that share their name",
		`${UNIX}use crate::b::one as p;\npub fn f() {\n\tlet _ = p;\n}\n`,
		["a.one", "b.one"],
		[["f", "passed by name", "let _ = p;"]],
	],
	[
		"a value in a macro",
		`${UNIX}use crate::b::one as p;\npub fn f() {\n\tcustom!(p);\n}\n`,
		["a.one", "b.one"],
		[["f", "passed by name", "custom!(p);"]],
	],
	[
		"a value without a rename",
		"#[cfg(unix)]\nuse crate::a::one;\n#[cfg(not(unix))]\nuse crate::b::one;\npub fn f() {\n\tlet _ = one;\n}\n",
		["a.one", "b.one"],
		[["f", "passed by name", "let _ = one;"]],
	],
])(
	"lists a site once under each function that a rename may mean: %s",
	async (_n, source, names, want) => {
		const { blast, inMemory } = await indexed({ [LIB]: TWO + source });
		for (const name of names) {
			const { total, entries } = blast(name).unprovedCallers!;
			expect([
				total,
				entries.map((e) => [e.qualifiedName, e.reason, e.text]),
			]).toEqual([want.length, want]);
			expect(inMemory(name).unprovedCallers).toEqual({ total, entries });
		}
	},
);

it.each([
	["not there", "not(x)", 2, "partial"],
	["there", "x", 0, "full"],
])(
	"lists what is passed by name where a const parameter of the name is %s",
	async (_n, cfg, total, confidence) => {
		const source = `pub fn N() {} macro_rules! keep { ($e:expr) => { $e }; } pub fn f<#[cfg(x)] const N: usize>() { #[cfg(${cfg})] let a: fn() = N; #[cfg(${cfg})] let b: fn() = keep!(N); }`;
		const { blast, inMemory } = await indexed({ [LIB]: source });
		for (const answer of [blast("N"), inMemory("N")]) {
			const { entries } = answer.unprovedCallers!;
			expect([answer.confidence, answer.unprovedCallers!.total]).toEqual([
				confidence,
				total,
			]);
			for (const entry of entries)
				expect([entry.qualifiedName, entry.reason]).toEqual([
					"f",
					"passed by name",
				]);
		}
	},
);

it("does not list a value under the function that has the name of the rename", async () => {
	const source = `${TWO}pub mod c {\n\tpub fn p() {}\n}\n${UNIX}use crate::a::two as p;\npub fn f() {\n\tlet _ = p;\n}\n`;
	const { blast, inMemory } = await indexed({ [LIB]: source });
	expect(blast("c.p").unprovedCallers!.total).toBe(0);
	expect(inMemory("c.p").unprovedCallers!.total).toBe(0);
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

it("keeps the method calls of a target without a symbol", async () => {
	const { blast, inMemory } = await indexed({
		[LIB]:
			"pub mod imp;\npub struct Store;\npub fn f<T>(x: T) {\n\tx.save();\n}\n",
		"src/imp.rs": "impl crate::Store {\n\tpub fn save(&self) {}\n}\n",
	});
	for (const [name, file] of [
		["Store.save", LIB],
		["save", "src/imp.rs"],
	])
		for (const r of [blast(name, file), inMemory(name, file)])
			expect([r.unprovedCallers!.total, r.confidence]).toEqual([1, "partial"]);
});

const AMBIGUOUS =
	"pub mod a {\n\tpub struct S {\n\t\tpub x: u8,\n\t}\n}\npub mod b {\n\tpub struct S {\n\t\tpub x: u8,\n\t}\n}\nuse a::*;\nuse b::*;\n";

it.each([
	["an optional call", "x.save?.(", "x.save?.(\n\t\tx.save(1),\n\t);"],
	[
		"generic arguments with an arrow",
		"x.save<(a: number) => void>(",
		"x.save<(a: number) => void>(\n\t\tx.save(1),\n\t);",
	],
	[
		"a regex with a bracket",
		"x.save(/[(]/,",
		"x.save(/[(]/,\n\t\tx.save(/\\)/),\n\t);",
	],
])(
	"shows the line of the outer call of the same name: %s",
	async (_, text, body) => {
		const { blast } = await indexed({
			[LIB]: TARGET,
			"web/a.ts": `export function save() {}\nexport function f(x: any) {\n\t${body}\n}\n`,
		});
		const { entries } = blast("save", "web/a.ts").unprovedCallers!;
		expect(entries.map((e) => e.text)).toEqual([text, expect.any(String)]);
	},
);

it("shows the first line of a struct literal that has one of its name inside", async () => {
	const { blast } = await indexed({
		[LIB]: `${AMBIGUOUS}pub fn f() {\n\tlet _ = S {\n\t\tx: S { x: 0 }.x,\n\t};\n}\n`,
	});
	const { entries } = blast("a.S").unprovedCallers!;
	expect(entries.map((e) => e.text)).toEqual([
		"let _ = S {",
		"x: S { x: 0 }.x,",
	]);
});

const GATED =
	"pub mod a { pub fn f() {} }\npub mod b { #[cfg(y)] pub fn f() {} #[cfg(not(y))] pub type f = u8; }\nuse a::*;\nuse b::f;\n";
const TWO_WAYS =
	"pub trait U { fn go(&self); }\npub struct J;\nimpl U for J { fn go(&self) {} }\npub struct K;\nimpl std::ops::Deref for K { type Target = J; fn deref(&self) -> &J { &J } }\n";
const RIVAL = `${TWO_WAYS}pub mod a { pub trait Context { fn go(&self); } impl Context for crate::K { fn go(&self) {} } }\nuse a::*;\npub fn run() { K.go(); }\n`;
const ALIAS =
	"pub struct K;\npub trait T { fn go(&self); }\nimpl T for K { fn go(&self) {} }\nmacro_rules! al { ($q:ident, $k:ident) => { type $q = $k; } }\nmacro_rules! gen { () => { pub fn go(&self) {} } }\nmacro_rules! own { () => { pub fn other(&self) {} } }\nmacro_rules! imp { ($q:ident) => { impl $q { pub fn go(&self) {} } } }\nmacro_rules! items { ($($i:item)*) => { $($i)* } }\npub fn run() { K.go(); }\n";
const MAKES =
	"macro_rules! mk { ($m:ident) => { macro_rules! $m { () => { fn helper() {} } } } }\npub fn helper() {}\n";
const OUTSIDE = (items: string) => ({
	"Cargo.toml": `${MANIFEST}[dependencies]\ndep = "1"\n`,
	[LIB]: `pub mod local { pub fn style(_: u8) {} }\nuse dep::with::*;\n${items}\npub fn run() { use ::dep::style; style(1); }\n`,
});
const locked = (name: string, version: string) => ({
	"Cargo.toml": `${MANIFEST}[dependencies]\n${name} = "1"\n`,
	"Cargo.lock": `[[package]]\nname = "${name}"\nversion = "${version}"\n`,
});
const LOCK = locked("anyhow", "1.0.105");
const PROVED = [1, 0, "full"];
const UNPROVED = [0, 1, "partial"];
// The type has the key of the function, and the uses of a type are not all listed.
const NO_CALLER = [0, 0, "partial"];

const STYLE2 = (items: string) => ({
	"Cargo.toml": `${MANIFEST}[dependencies]\ndep = "1"\n`,
	"src/gen.rs": "pub fn style2() {}\n",
	[LIB]: `mod local { pub fn style2() {} }\nuse dep::style2;\n${items}\npub fn t() { style2(); }\n`,
});

const GLOB = "macro_rules! f { () => { use crate::local::*; } }";

it.each<[string, Record<string, string>, string, (number | string)[], string?]>(
	[
		[
			"a function that an import hides under some cfg",
			{ [LIB]: `${GATED}pub fn run() { f(); }\n` },
			"a.f",
			UNPROVED,
		],
		[
			"a function that an import does not hide where the call stands",
			{ [LIB]: `${GATED}#[cfg(not(y))]\npub fn run() { f(); }\n` },
			"a.f",
			PROVED,
		],
		[
			"a function that is a type where the call stands",
			{ [LIB]: `${GATED}#[cfg(not(y))]\npub fn run() { f(); }\n` },
			"b.f",
			NO_CALLER,
		],
		[
			"a trait beside one of a dependency",
			{ ...LOCK, [LIB]: `use anyhow::*;\n${RIVAL}` },
			"a.K.go",
			UNPROVED,
		],
		["a trait of one glob", { ...LOCK, [LIB]: RIVAL }, "a.K.go", PROVED],
		[
			"a method beside a macro in the impl of a trait that has no such method",
			{
				...locked("serde", "1.0.228"),
				[LIB]:
					"use serde::Deserializer;\npub struct V(u8);\nimpl V { pub fn see(&self) {} }\nimpl<'de> Deserializer<'de> for V { serde::forward_to_deserialize_any! { bool } }\npub fn run() { let v = V(1); v.see(); }\n",
			},
			"V.see",
			PROVED,
		],
		[
			"a method beside a macro that is given fn and the name apart",
			{
				[LIB]:
					"pub struct J;\nimpl J { pub fn go(&self) {} }\npub struct K;\nimpl std::ops::Deref for K { type Target = J; fn deref(&self) -> &J { &J } }\nmacro_rules! mk { ($k:tt $n:ident(&$s:ident) { $r:ident.$m:ident() }) => { pub $k $m(&self) {} } }\nimpl K { mk!(fn a(&self) { J.go() }); }\npub fn run() { K.go(); }\n",
			},
			"J.go",
			// The call in the arguments counts too.
			[0, 2, "partial"],
		],
		[
			"a function of a glob beside an import that brings a trait of std",
			{
				[LIB]:
					"mod a { pub fn go() {} }\nmod b { #[cfg(y)] pub fn go() {} #[cfg(not(y))] pub use std::fmt::Debug as go; }\nuse a::*;\nuse b::go;\n#[cfg(not(y))] fn run() { go(); }\n",
			},
			"a.go",
			PROVED,
		],
		[
			"a function that an import brings under many cfg",
			{
				[LIB]: `mod a { pub fn go() {} }\nmod z { pub fn go() {} }\nmod b { pub type go = u8; ${Array.from({ length: 17 }, (_, i) => `#[cfg(v${i})] pub use crate::z::go;`).join(" ")} }\nuse a::*;\nuse b::go;\nfn run() { go(); }\n`,
			},
			"z.go",
			UNPROVED,
		],
		[
			"a method beside one that a macro with the name of one of std writes",
			{
				[LIB]:
					"mod q { macro_rules! imp { ($t:ty) => { impl $t { pub fn go(&self) {} } } } pub(crate) use imp; }\npub struct K;\npub trait U { fn go(&self) {} }\nimpl U for K {}\nuse q::imp as assert;\nassert!(K);\nfn run() { K.go(); }\n",
			},
			"U.go",
			UNPROVED,
		],
		[
			"a method beside one that a macro writes for a trait object under another name",
			{
				[LIB]:
					"macro_rules! imp { ($t:ty) => { impl $t { pub fn go(&self) {} } } }\npub trait D {}\npub trait U { fn go(&self) {} }\nimpl U for dyn D {}\nuse crate::D as Q;\nimp!(dyn Q);\nfn run(x: &'static dyn D) { x.go(); }\n",
			},
			"U.go",
			UNPROVED,
		],
		[
			"a method beside one that a macro writes for a trait object in a box",
			{
				[LIB]:
					"macro_rules! un { (Box<$t:ty>) => { impl $t { pub fn go(&self) {} } } }\npub trait D {}\npub trait U { fn go(&self) {} }\nimpl U for dyn D {}\nun!(Box<dyn D>);\nfn run(x: &'static dyn D) { x.go(); }\n",
			},
			"U.go",
			UNPROVED,
		],
		[
			"a function in the arguments of a macro that gets its name through another one",
			{
				[LIB]:
					"macro_rules! def { ($n:tt $b:tt $c:tt) => { macro_rules! $n { ($e:expr) => {} } } }\nmacro_rules! run { ($m:ident $($a:tt)*) => { $m!($($a)*); } }\nrun!(def bail!());\nfn helper() {}\nfn run() { bail!(helper()); }\n",
			},
			"helper",
			UNPROVED,
		],
		[
			"a function in the arguments of a macro that another one renames",
			{
				[LIB]:
					"mod q { macro_rules! drop_it { ($x:expr) => {} } pub(crate) use drop_it; }\nmacro_rules! ren { ($a:ident) => { use q::drop_it as $a; } }\nren!(bail);\nfn helper() {}\nfn run() { bail!(helper()); }\n",
			},
			"helper",
			UNPROVED,
		],
		[
			"a function beside one that a macro writes which another one has taken",
			{
				[LIB]:
					"macro_rules! mk { ($i:item) => { macro_rules! made { () => { $i } } } }\nfn helper() {}\nfn run() { mk!(fn helper() {}); made!(); helper(); }\n",
			},
			"helper",
			UNPROVED,
		],
		[
			"a method that a function in the arguments of a macro calls",
			{
				[LIB]:
					"pub trait T { fn go(&self); fn more(&self) {} }\npub fn more() {}\nmacro_rules! pass { ($i:item) => { $i } }\nimpl T for u8 { pass! { fn go(&self) { more(); } } }\npub fn run() { 1u8.more(); }\n",
			},
			"T.more",
			[1, 1, "partial"],
		],
		[
			"a method beside an impl for the alias of a macro",
			{ [LIB]: `${ALIAS}al!(Q, K);\nimpl Q { gen!(); }\n` },
			"K.go",
			UNPROVED,
		],
		[
			"a method beside an impl for an alias with parameters",
			{ [LIB]: `${ALIAS}type Id<X> = X;\nimpl Id<K> { gen!(); }\n` },
			"K.go",
			UNPROVED,
		],
		[
			"a method beside an impl of a macro for an alias that is a type elsewhere",
			{ [LIB]: `${ALIAS}mod z { pub struct Q; }\nal!(Q, K);\nimp!(Q);\n` },
			"K.go",
			UNPROVED,
		],
		[
			"a method beside an impl in the arguments of a macro",
			{
				[LIB]: `${ALIAS}al!(Q, K);\nitems! { impl Q { pub fn go(&self) {} } }\n`,
			},
			"K.go",
			UNPROVED,
		],
		[
			"a method beside a macro that writes another one",
			{ [LIB]: `${ALIAS}fn c() { impl K { own!(); } }\n` },
			"K.go",
			PROVED,
		],
		[
			"a function beside a macro that another one writes",
			{
				[LIB]: `${MAKES}pub fn run() { mk!(made); made!(); helper(); }\nmod unrelated { macro_rules! made { () => {} } }\n`,
			},
			"helper",
			UNPROVED,
		],
		[
			"a function beside a macro with the name of one of std",
			{
				[LIB]: `${MAKES}pub fn run() { mk!(println); println!(); helper(); }\n`,
			},
			"helper",
			UNPROVED,
		],
		[
			"a function beside macros that write nothing",
			{ [LIB]: `${MAKES}mk!(made);\npub fn run() { println!(); helper(); }\n` },
			"helper",
			PROVED,
		],
		[
			"a function with the name of an import from outside",
			OUTSIDE("dep::none!(z);"),
			"local.style",
			[0, 0, "full"],
		],
		[
			"a function with a name that a macro may define",
			OUTSIDE("dep::none!(style);"),
			"local.style",
			UNPROVED,
		],
		[
			"a function that include! brings beside an import from outside",
			STYLE2('include!("gen.rs");'),
			"style2",
			UNPROVED,
			"src/gen.rs",
		],
		[
			"a function that a macro brings through a glob beside an import from outside",
			STYLE2("macro_rules! f { () => { use crate::local::*; } }\nf!();"),
			"local.style2",
			UNPROVED,
		],
		[
			"a function that a macro is given a glob of beside an import from outside",
			STYLE2("dep::tts! { use crate::local::*; }"),
			"local.style2",
			UNPROVED,
		],
		[
			"a function beside an import from outside and a macro that is not given it",
			STYLE2("dep::tts!(z);"),
			"local.style2",
			[0, 0, "full"],
		],
		[
			"a function that a macro brings which another crate is given",
			STYLE2(`${GLOB}\ndep::run!(f);`),
			"local.style2",
			UNPROVED,
		],
		[
			"a function that a macro brings whose path another crate is given",
			STYLE2(`mod g { ${GLOB} pub(crate) use f; }\ndep::run!(g::f);`),
			"local.style2",
			UNPROVED,
		],
		[
			"a function that a macro brings which another crate is given by a macro",
			STYLE2(`${GLOB}\nmacro_rules! two { () => { dep::run!(f); } }\ntwo!();`),
			"local.style2",
			UNPROVED,
		],
		[
			"a function that a macro brings which goes through another one to a crate",
			STYLE2(
				`${GLOB}\nmacro_rules! two { ($m:ident) => { dep::run!($m); } }\ntwo!(f);`,
			),
			"local.style2",
			UNPROVED,
		],
		[
			"a function that a macro brings into a body where another crate is given it",
			{
				...STYLE2(GLOB),
				[LIB]: `mod local { pub fn style2() {} }\nuse dep::style2;\n${GLOB}\npub fn t() { dep::run!(f); style2(); }\n`,
			},
			"local.style2",
			UNPROVED,
		],
		[
			"a function of a file that a macro includes which another crate is given",
			STYLE2('macro_rules! f { () => { include!("gen.rs"); } }\ndep::run!(f);'),
			"style2",
			UNPROVED,
			"src/gen.rs",
		],
		[
			"a function that a macro brings whose call another crate is given as a value",
			STYLE2(`${GLOB}\ndep::run! { a = f!() }`),
			"local.style2",
			UNPROVED,
		],
		[
			"a function that a macro brings whose call by a path is given as a value",
			STYLE2(
				`mod g { ${GLOB} pub(crate) use f; }\ndep::run! { let a = g::f!(); }`,
			),
			"local.style2",
			UNPROVED,
		],
		[
			"a function beside a macro with a glob whose name is a field and a path",
			STYLE2(`${GLOB}\nmod f {}\nfn u(w: W) { dep::run!(w.f, f::X); }`),
			"local.style2",
			[0, 0, "full"],
		],
		[
			"a function beside a macro with a glob in a body which another crate is given",
			STYLE2(
				"macro_rules! f { () => { fn other() { use crate::local::*; } } }\ndep::run!(f);",
			),
			"local.style2",
			[0, 0, "full"],
		],
	],
)("counts the callers of %s", async (_, files, target, want, file) => {
	const { blast, inMemory } = await indexed(files);
	for (const { totalAffected, unprovedCallers, confidence } of [
		blast(target, file),
		inMemory(target, file),
	])
		expect([totalAffected, unprovedCallers!.total, confidence]).toEqual(want);
});

// The grammar knows no type arguments in front of the braces of a pattern, so what stands in them is not read.
const GO = `${LIB}::go`;
it.each<[string, string, string, string[], (number | string)[]]>([
	["let", "k: K<1>", "let K::<{ go() }> { a } = k;", ["::go"], UNPROVED],
	[
		"match",
		"k: K<1>",
		"match k { K::<{ go() }> { a } => {} }",
		["::go"],
		UNPROVED,
	],
	["a parameter", "K::<{ go() }> { a }: K<1>", "", ["::go"], UNPROVED],
	[
		"let, in front of another call",
		"k: K<1>",
		"let K::<{ go() }> { a } = k; go();",
		["::go", GO],
		[1, 1, "partial"],
	],
	[
		"let without a call",
		"k: K<1>",
		"let K::<1> { a } = k; go();",
		[GO],
		PROVED,
	],
	[
		"one in the fields of another",
		"k: P<P<u8>>",
		"let P::<P<u8>> { a: P::<u8> { a } } = k; go();",
		[GO],
		PROVED,
	],
	[
		"let with the function as a value",
		"k: K<1>",
		"let K::<{ apply(go) }> { a } = k;",
		["::apply"],
		UNPROVED,
	],
	[
		"match with the function as a value",
		"k: K<1>",
		"match k { K::<{ apply(go) }> { a } => {} }",
		["::apply"],
		UNPROVED,
	],
	[
		"let with the function in the length of an array",
		"k: P<[u8; 1]>",
		"let P::<[u8; apply(go)]> { a } = k;",
		["::apply"],
		UNPROVED,
	],
	[
		"a parameter with the function in the length of an array",
		"P::<[u8; apply(go)]> { a }: P<[u8; 1]>",
		"",
		["::apply"],
		UNPROVED,
	],
	[
		"a type of the same name",
		"k: P<m::go>",
		"let P::<m::go> { a } = k;",
		[],
		[0, 0, "full"],
	],
])(
	"leaves only a call in the type arguments of a struct pattern open: %s",
	async (_, parameter, body, to, want) => {
		const { cache, blast, inMemory } = await indexed({
			[LIB]: `pub const fn go() -> usize { 1 }\npub const fn apply(_: fn() -> usize) -> usize { 1 }\npub mod m { pub struct go { pub b: u8 } }\npub struct K<const N: usize> { a: u8 }\npub struct P<T> { a: T }\npub fn f(${parameter}) { ${body} }\n`,
		});
		const rows = cache.calls.filter((c) => c.from === `${LIB}::f`);
		expect(rows.map((c) => c.to).sort()).toEqual([...to].sort());
		for (const { totalAffected, unprovedCallers, confidence } of [
			blast("go"),
			inMemory("go"),
		])
			expect([totalAffected, unprovedCallers!.total, confidence]).toEqual(want);
	},
);

it("finds the name of a very long call in one pass", async () => {
	const line =
		'\t\tui.label(format!("{}", 1), items[i].name.clone(), Some(i));\n';
	const { blast } = await indexed({
		[LIB]: `${METHOD}pub fn f<T>(p: T) {\n\tp.save(|| {\n${line.repeat(2000)}\t});\n}\n`,
	});
	const spent = cpuTimer();
	const { entries } = blast("S.save").unprovedCallers!;
	expect(spent()).toBeLessThan(2000);
	expect(entries.map((e) => e.text)).toEqual(["p.save(|| {"]);
});

it("gives no text for a name that grew since the index", async () => {
	const { dir, blast } = await indexed({ [LIB]: MACRO });
	fs.writeFileSync(
		path.join(dir, LIB),
		MACRO.replace("custom!(target()", "custom!(target2()"),
	);
	const [entry] = blast("target").unprovedCallers!.entries;
	expect("text" in entry).toBe(false);
});

const STORAGE =
	"pub trait Storage {\n\tfn sync(&self) {}\n}\npub struct Disk;\nimpl Storage for Disk {\n\tfn sync(&self) {}\n}\npub struct Mem;\nimpl Storage for Mem {}\nconst _: () = Mem.sync();\n";

it("does not list a call of a default body under another implementation", async () => {
	const { blast, inMemory } = await indexed({ [LIB]: STORAGE });
	expect(blast("Storage.sync").tiers).toEqual([]);
	for (const r of [blast("Disk.sync"), inMemory("Disk.sync")])
		expect(r.unprovedCallers!.total).toBe(0);
});

it("does not list x.save() at module scope for a plain fn save", async () => {
	const { cache, blast, inMemory } = await indexed({
		[LIB]: `${SAVE}custom!(x.save());\n`,
	});
	expect(cache.moduleCalls!.map((c) => [c.to, c.kind])).toEqual([
		["::save", "method"],
	]);
	for (const r of [blast("save"), inMemory("save")])
		expect(r.unprovedCallers!.total).toBe(0);
});

it("ends at a call of a trait that is declared twice, above the target", async () => {
	const { cache, blast, inMemory } = await indexed({
		[LIB]:
			"pub struct X;\npub fn helper() {}\n#[cfg(x)]\npub trait T {\n\tfn save(&self);\n}\n#[cfg(not(x))]\npub trait T {\n\tfn save(&self);\n}\nimpl T for X {\n\tfn save(&self) {\n\t\thelper();\n\t}\n}\npub fn run(t: &dyn T) {\n\tT::save(t)\n}\npub fn top(t: &dyn T) {\n\trun(t)\n}\nstatic D: &dyn T = &X;\nconst _: () = T::save(D);\n",
	});
	expect(cache.calls.find((c) => c.from.endsWith("::run"))).toMatchObject({
		toDef: 0,
		traitDispatch: true,
	});
	const names = (tiers: ReturnType<typeof blast>["tiers"] | undefined) =>
		(tiers ?? []).flatMap((t) =>
			t.hits.map((h) => `${h.hop} ${h.qualifiedName}`),
		);
	for (const r of [blast("helper"), inMemory("helper")]) {
		expect(names(r.tiers)).toEqual(["1 X.save"]);
		expect(r.callersViaTrait).toBeUndefined();
		expect(
			r.unprovedCallers!.entries.map((e) => [
				e.qualifiedName,
				e.reason,
				e.text,
			]),
		).toEqual([
			["run", "shared name", "T::save(t)"],
			[undefined, "shared name", "const _: () = T::save(D);"],
		]);
		expect(r.unresolvedEdges).toBe(2);
	}
	for (const r of [blast("X.save"), inMemory("X.save")]) {
		expect(names(r.callersViaTrait?.tiers)).toEqual(["1 run", "2 top"]);
		expect(r.unprovedCallers!.entries.map((e) => e.reason)).toEqual([
			"module scope",
		]);
	}
});

it("lists a dynamic call of a shared trait method once", async () => {
	const { cache, blast } = await indexed({
		[LIB]:
			"pub struct X;\n#[cfg(x)]\npub trait T {\n\tfn save(&self) {\n\t\tX.save()\n\t}\n}\n#[cfg(not(x))]\npub trait T {\n\tfn save(&self) {\n\t\tX.save()\n\t}\n}\nimpl T for X {\n\tfn save(&self) {}\n}\nstatic D: &dyn T = &X;\nconst _: () = T::save(D);\n",
	});
	expect(cache.moduleCalls!.map((c) => [c.toDef, c.traitDispatch])).toEqual([
		[0, true],
	]);
	expect(blast("X.save").unprovedCallers!.entries.map((e) => e.reason)).toEqual(
		["module scope"],
	);
});
