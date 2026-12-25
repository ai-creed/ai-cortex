import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import type { Parser } from "web-tree-sitter";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { extractCallGraph } from "../../../../src/lib/call-graph.js";
import type { RepoAnalysis } from "../../../../src/lib/lang-adapter.js";
import type { SymbolNode } from "../../../../src/lib/models.js";
import { analyzeRust, rustLimit } from "../../../../src/lib/rust/analyze.js";
import { collectDeclarations } from "../../../../src/lib/rust/declarations.js";
import { makeTempRoot } from "../../../helpers/git-repos.js";
import { analyze } from "../../../helpers/rust-analyze.js";

const SHARED = `use std::fmt;
pub struct X;
impl fmt::Display for X {
	fn fmt(&self, _: &mut fmt::Formatter) -> fmt::Result { Ok(()) }
}
impl fmt::Debug for X {
	fn fmt(&self, _: &mut fmt::Formatter) -> fmt::Result { Ok(()) }
}
pub trait Storage {
	fn save(&self);
}
impl X {
	pub fn save(&self) {}
}
impl Storage for X {
	fn save(&self) {}
}
#[cfg(unix)]
fn os() {}
#[cfg(not(unix))]
fn os() {}
`;

function fixture(name: string): string {
	return fs.readFileSync(
		new URL(`../../../fixtures/rust-workspace/${name}`, import.meta.url),
		"utf8",
	);
}

function row(s: SymbolNode): string {
	const flags = `${s.exported ? "e" : ""}${s.isDeclarationOnly ? "d" : ""}`;
	return `${s.qualifiedName} ${s.kind} ${flags || "-"} ${s.containerQualifiedName ?? "-"}`;
}

function names(a: RepoAnalysis, name: string): string[] {
	return a.symbols
		.filter((s) => s.name === name)
		.map((s) => s.qualifiedName)
		.sort();
}

async function rows(source: string): Promise<string[]> {
	return (await analyze({ "src/lib.rs": source })).symbols.map(row);
}

let parser: Parser;

beforeAll(async () => {
	const { Parser: TreeSitter, Language } = await import("web-tree-sitter");
	await TreeSitter.init();
	const wasm = createRequire(import.meta.url).resolve(
		"tree-sitter-rust/tree-sitter-rust.wasm",
	);
	const rust = await Language.load(wasm);
	parser = new TreeSitter();
	parser.setLanguage(rust);
});

function declarations(source: string) {
	return collectDeclarations("src/lib.rs", source, parser.parse(source)!);
}

describe("Rust symbols", () => {
	it("emits exactly the expected symbols for kinds.rs", async () => {
		const a = await analyze({
			"src/lib.rs": "mod kinds;",
			"src/kinds.rs": fixture("crates/core/src/kinds.rs"),
		});
		expect(
			a.symbols
				.filter((s) => s.file === "src/kinds.rs")
				.map(row)
				.sort(),
		).toEqual(
			`
free function e -
Plain struct e -
Plain.field property e Plain
Plain.type property - Plain
Tuple struct e -
Bits struct e -
Bits.low property e Bits
Shape enum e -
Shape.Dot enum_member e Shape
Shape.Boxed enum_member e Shape
Shape.Boxed.side property e Shape.Boxed
Shape.Pair enum_member e Shape
Draw interface e -
Draw.Out type e Draw
Draw.SIDES variable e Draw
Draw.draw method ed Draw
Draw.make method e Draw
Alias type e -
LIMIT variable e -
NAME variable e -
Plain.MAX variable e Plain
Plain.new method e Plain
Plain.size method - Plain
Plain.Out type e Plain
Plain.SIDES variable e Plain
Plain.draw method e Plain
inner namespace e -
inner.helper function e inner
inner.hidden function e inner
inner.private function - inner
inner.uses_private function e inner
shout macro e -
whisper macro - -
abs function d -
Loud interface e -
Loud.loud method ed Loud
str.loud method e -
Vec.loud method e -
slice.loud method e -
tuple.loud method e -
bool.loud method e -
Blanket interface e -
Blanket.blank method e Blanket
T.blank method e -
outer function e -`
				.trim()
				.split("\n")
				.sort(),
		);
	});

	it("keys a method by the file that holds its impl", async () => {
		const a = await analyze({
			"src/lib.rs": "mod a; mod b;",
			"src/a.rs": "pub struct S;",
			"src/b.rs": "use crate::a::S;\nimpl S { pub fn go(&self) {} }",
		});
		expect(a.symbols.find((s) => s.name === "go")).toMatchObject({
			file: "src/b.rs",
			qualifiedName: "S.go",
		});
		expect(
			a.symbols.find((s) => s.name === "go")?.containerQualifiedName,
		).toBeUndefined();
	});

	it("gives both From impls the key X.from", async () => {
		const a = await analyze({
			"src/lib.rs":
				"struct X; impl From<u8> for X { fn from(_: u8) -> X { X } } impl From<u16> for X { fn from(_: u16) -> X { X } }",
		});
		expect(names(a, "from")).toEqual(["X.from", "X.from"]);
	});

	it("keeps one symbols row per definition under a shared key", async () => {
		const a = await analyze({ "src/lib.rs": SHARED });
		expect(names(a, "fmt")).toEqual(["X.fmt", "X.fmt"]);
		expect(names(a, "save")).toEqual(["Storage.save", "X.save", "X.save"]);
		expect(names(a, "os")).toEqual(["os", "os"]);
	});

	it("counts columns in UTF-16 units", async () => {
		const src = "/* é𝄞 */ pub fn f() {}";
		expect(
			(await analyze({ "src/lib.rs": src })).symbols[0].nameRange.column,
		).toBe(src.indexOf("f()") + 1);
	});

	it.each([
		["impl<T> Tr for &T", "T", "struct T;"],
		["impl Tr for &mut [u8]", "slice", ""],
		["impl Tr for [u8; 4]", "array", ""],
		["impl Tr for fn(u8) -> u8", "fn", ""],
		["impl Tr for *const u8", "pointer", ""],
		["impl Tr for ()", "tuple", ""],
		["impl Tr for dyn Port", "Port", ""],
		["impl Tr for Box<dyn Port>", "Box", ""],
		["impl Tr for dyn Fn(u8) -> u8", "Fn", ""],
		["impl dyn Port + Send", "Port", ""],
		["impl (dyn Port)", "Port", ""],
		["impl a::b::Type", "Type", "struct Type;"],
		["impl<const N: usize> Tr for W<N>", "W", ""],
		["impl<T> Tr for T", "T", "struct T;"],
		["impl Tr for dyn for<'a> Fn(&'a u8)", "Fn", ""],
		["impl Tr for &(dyn for<'a> a::Port<'a> + Send)", "Port", ""],
		["impl Tr for dyn 'static + Port", "Port", ""],
		["impl dyn 'static + a::Port<u8> + Send", "Port", ""],
		["impl dyn 'static + /* c */ Port", "Port", ""],
		["impl (dyn 'static + Port)", "Port", ""],
		["impl<'a> dyn 'a + Port", "Port", ""],
		["impl<'a> Tr for &'a (dyn 'a + a::Port<u8> + Send)", "Port", ""],
		["impl Tr for (/* c */ Port)", "Port", ""],
		["impl ty!()", "ty", "struct ty;"],
		["impl Tr for ty!()", "ty", "struct ty;"],
		["impl Tr for a::ty![u8]", "ty", "struct ty;"],
		["impl Tr for r#ty! {}", "ty", "struct ty;"],
		["impl<T> Tr for &mut (ty!(T))", "ty", "struct ty;"],
	])("names the methods of %s", async (header, type, declared) => {
		const out = await rows(`${declared}\n${header} { fn m(&self) {} }`);
		expect(out.filter((r) => r.includes(" method "))).toEqual([
			expect.stringMatching(new RegExp(`^${type}\\.m method \\S+ -$`)),
		]);
	});

	it.each([
		["impl<T> W<T>", "struct W<T>(T);"],
		["impl self::W", "struct W;"],
		["impl W", "union W { a: u8 }"],
		["impl Tr for dyn W", "trait W {}"],
	])("points %s at the type in the same file", async (header, declared) => {
		const out = await rows(`${header} { fn m(&self) {} }\n${declared}`);
		expect(out[0]).toMatch(/^W\.m method \S+ W$/);
	});

	it("keeps the calls of a method in an impl for the type of a macro", async () => {
		const a = await analyze({
			"src/lib.rs": `struct S; macro_rules! ty { () => { S } }
				trait Tr { fn run(&self); }
				impl ty!() { const N: u8 = size(); fn go(&self) { helper(); } }
				mod m { impl super::Tr for ty!() { fn run(&self) { super::helper(); } } }
				fn helper() {} const fn size() -> u8 { 0 }`,
		});
		const key = (name: string) => `src/lib.rs::${name}`;
		expect(a.calls.map((c) => [c.from, c.to])).toEqual([
			[key("ty.N"), key("size")],
			[key("ty.go"), key("helper")],
			[key("m.ty.run"), key("helper")],
		]);
		expect(a.moduleCalls).toEqual([]);
		expect(a.traitImpls).toEqual([
			{
				methodKey: key("m.ty.run"),
				traitName: "Tr",
				traitMethodKey: key("Tr.run"),
			},
		]);
	});

	it("walks nested inline modules", async () => {
		expect(
			await rows(
				"mod a { pub mod b { struct S; impl S { fn m() {} } fn c() {} } }",
			),
		).toEqual([
			"a namespace - -",
			"a.b namespace e a",
			"a.b.S struct - a.b",
			"a.b.S.m method - a.b.S",
			"a.b.c function - a.b",
		]);
	});

	it("emits the items of an extern block and raw names", async () => {
		expect(
			await rows(
				'extern "C" { fn x(); pub static Y: u8; }\nfn r#fn() {}\nconst _: u8 = 0;',
			),
		).toEqual(["x function d -", "Y variable e -", "fn function - -"]);
	});

	it.each([
		["a stray token", "fn a() {} @@@ fn b() {}", ["a", "b"]],
		["an impl", "impl S { fn a() {} @@ fn b() {} }", ["S.a", "S.b"]],
		["an unbalanced closer", "fn a() {} ) fn b() {}", ["a", "b"]],
		["an unclosed module", "mod m { fn a() {}", ["m", "m.a"]],
		["an unclosed function", "fn a() {}\nfn f() { fn g() {}", ["a"]],
	])("keeps what was recovered around %s", async (_n, source, expected) => {
		const a = await analyze({ "src/lib.rs": source });
		expect(a.symbols.map((s) => s.qualifiedName)).toEqual(expected);
	});

	it("starts a range at the item, after its doc comment and attributes", async () => {
		const a = await analyze({
			"src/lib.rs":
				"/// doc\r\n#[inline]\r\npub fn f() {\r\n}\r\n/// doc\r\nstruct S;\r\n",
		});
		expect(a.symbols.map((s) => s.range)).toEqual([
			{ line: 3, column: 1, endLine: 4, endColumn: 1 },
			{ line: 6, column: 1, endLine: 6, endColumn: 9 },
		]);
	});

	it("reads names from the source where the parsed text is masked", async () => {
		const a = await analyze({
			"src/lib.rs": "struct raw; impl Tr for &raw { fn m(&self) {} }",
		});
		expect(a.symbols.map((s) => s.qualifiedName)).toEqual(["raw", "raw.m"]);
	});

	it.each([
		[
			"a pub fn",
			'use x::y; fn q() {} unsafe extern "C" { pub fn a(x: u8) -> i32; pub fn b(x: u8); } fn z() {}',
			[
				"q function - -",
				"a function ed -",
				"b function ed -",
				"z function - -",
			],
		],
		[
			"a safe fn",
			'mod ffi { unsafe extern "C" { pub safe fn a(); safe fn b(); pub unsafe fn c(); } }',
			[
				"ffi namespace - -",
				"ffi.a function ed ffi",
				"ffi.b function d ffi",
				"ffi.c function ed ffi",
			],
		],
		[
			"a static",
			"unsafe extern { pub safe static X: u8; static mut Y: u8; }",
			["X variable e -", "Y variable - -"],
		],
		[
			"an unsafe static",
			'unsafe extern "C" { pub unsafe static X: u8; pub(crate) unsafe static mut Y: u8; unsafe static Z: u8; }',
			["X variable e -", "Y variable e -", "Z variable - -"],
		],
		[
			"a raw ABI",
			'unsafe extern r#"C"# { pub fn a(); } extern r"C" { pub fn b(); } pub extern r"C" fn c() {}',
			["a function ed -", "b function ed -", "c function e -"],
		],
	])("reads an unsafe extern block with %s", async (_n, source, expected) => {
		expect(await rows(source)).toEqual(expected);
	});

	it("keeps the whole function around an unsafe extern block", async () => {
		const a = await analyze({
			"src/lib.rs":
				'pub fn fill() {\n\tunsafe extern "C" {\n\t\tfn g(x: u8);\n\t}\n\tg(1);\n}\npub fn u32() {}\npub fn u64() {}\n',
		});
		expect(a.symbols.map((s) => [s.name, s.range.endLine])).toEqual([
			["fill", 6],
			["u32", 7],
			["u64", 8],
		]);
	});
});

describe("Rust declarations", () => {
	it.each([
		["fn f() {}", ["self"]],
		["pub(self) fn f() {}", ["self"]],
		["pub fn f() {}", "pub"],
		["pub(crate) fn f() {}", ["crate"]],
		["crate fn f() {}", ["crate"]],
		["pub(super) fn f() {}", ["super"]],
		["pub(in crate::a) fn f() {}", ["crate", "a"]],
		["#[macro_export]\n// c\nmacro_rules! f { () => {} }", "pub"],
		["macro_rules! f { () => {} }", ["self"]],
	])("reads the visibility of %s", (source, visibility) => {
		expect(declarations(source).decls[0].visibility).toEqual(visibility);
	});

	it("gives members the visibility of what they belong to", () => {
		const { decls } = declarations(
			"pub(crate) enum E { V { a: u8 } } pub(super) trait T { fn m(); } impl T for E { fn m() {} }",
		);
		expect(decls.map((d) => [d.name, d.visibility])).toEqual([
			["E", ["crate"]],
			["V", ["crate"]],
			["a", ["crate"]],
			["T", ["super"]],
			["m", ["super"]],
			["m", "pub"],
		]);
	});

	it("flattens use trees and extern crates", () => {
		const { uses } = declarations(
			"use a::{self, b as c, d::*};\npub use x::y;\nuse ::z::*;\nuse super::*;\nuse a::T as _;\n" +
				"extern crate a as b;\nextern crate self as me;\nmod m { pub(crate) use {r#n, o::{self as p}}; }",
		);
		expect(
			uses.map((u) => [
				u.modPath.join("."),
				u.path.join("::"),
				u.alias,
				u.glob,
				u.exported,
			]),
		).toEqual([
			["", "a", null, false, false],
			["", "a::b", "c", false, false],
			["", "a::d", null, true, false],
			["", "x::y", null, false, true],
			["", "::z", null, true, false],
			["", "super", null, true, false],
			["", "a::T", "_", false, false],
			["", "::a", "b", false, false],
			["", "crate", "me", false, false],
			["m", "n", null, false, true],
			["m", "o", "p", false, true],
		]);
	});

	it.each([
		["use ::{q};", ["", "q"], false],
		["use ::*;", [""], true],
		["use *;", [], true],
		["use a::{self as b};", ["a"], false],
	])("flattens %s", (source, segments, glob) => {
		expect(declarations(source).uses).toMatchObject([{ path: segments, glob }]);
	});

	it("lists the modules that live in another file", () => {
		const { mods } = declarations(
			'mod a;\n#[path = "odd/q.rs"]\n/// doc\nmod b;\nmod c { mod r#type; }\nfn f() { mod d; }',
		);
		expect(mods).toMatchObject([
			{ modPath: [], name: "a" },
			{ modPath: [], name: "b" },
			{ modPath: ["c"], name: "type" },
		]);
	});

	it("records each impl with its methods", () => {
		const { impls } = declarations(
			"mod m { impl<T> Tr for W<T> { const C: u8 = 0; fn a() {} fn b() {} } impl W<u8> {} impl !Send for X {} }",
		);
		expect(
			impls.map((i) => [
				i.modPath,
				i.type.text,
				i.trait?.text ?? null,
				i.generics?.text ?? null,
				i.methods.map((d) => d.name),
			]),
		).toEqual([
			[["m"], "W<T>", "Tr", "<T>", ["a", "b"]],
			[["m"], "W<u8>", null, null, []],
		]);
	});
});

describe("Rust analysis of a repo", () => {
	let root: string;

	beforeAll(() => {
		root = makeTempRoot("rs-");
		fs.writeFileSync(path.join(root, "lib.rs"), "pub fn helper() {}\n");
		fs.writeFileSync(path.join(root, "a.c"), "void f(void) { helper(); }\n");
	});
	afterAll(() => {
		if (root) fs.rmSync(root, { recursive: true, force: true });
	});

	it("adds Rust rows without changing the rows of other languages", async () => {
		const out = await extractCallGraph(root, ["a.c", "lib.rs"]);
		expect(out.symbols.map((s) => s.qualifiedName)).toEqual(["f", "helper"]);
		expect(out.functions.map((f) => f.qualifiedName)).toEqual(["f", "helper"]);
		expect(out.calls.map((c) => c.to)).toEqual(["::helper"]);
		expect([out.imports, out.traitImpls, out.moduleCalls]).toEqual([
			[],
			[],
			[],
		]);
	});

	it("takes the given contents and leaves out a file without one", async () => {
		const out = await extractCallGraph(
			root,
			["lib.rs", "gone.rs"],
			new Map([["gone.rs", "fn g() {}"]]),
		);
		expect(out.symbols.map((s) => s.qualifiedName)).toEqual(["g"]);
	});

	it.each([".rs", "a/.rs"])(
		"reads the other files beside one named %s",
		async (name) => {
			const read = async (source: string) =>
				(
					await extractCallGraph(
						root,
						[name, "b.rs"],
						new Map([
							[name, source],
							["b.rs", "fn b() {}"],
						]),
					)
				).symbols.map((s) => `${s.file}::${s.qualifiedName}`);
			expect(await read("")).toEqual(["b.rs::b"]);
			expect(await read("fn a() {}")).toEqual([`${name}::a`, "b.rs::b"]);
		},
	);

	it("skips a file that fails and keeps the others", () => {
		const failing = {
			parse(source: string) {
				if (source.includes("boom")) throw new Error("boom");
				return parser.parse(source);
			},
		} as unknown as Parser;
		const out = analyzeRust(
			failing,
			new Map([
				["a.rs", "fn boom() {}"],
				["b.rs", "fn b() {}"],
			]),
		);
		expect(out.symbols.map((s) => s.name)).toEqual(["b"]);
	});

	it.each([
		["bytes", { bytes: 29 }, "30 bytes, above the limit of 29"],
		["tokens", { tokens: 15 }, "at least 16 tokens, above the limit of 15"],
	])(
		"parses no file when all together are above the limit of %s",
		(_, limit, held) => {
			const before = { ...rustLimit };
			Object.assign(rustLimit, limit);
			const written = vi
				.spyOn(process.stderr, "write")
				.mockImplementation(() => true);
			onTestFinished(() => {
				Object.assign(rustLimit, before);
				written.mockRestore();
			});
			const parse = vi.fn(() => null);
			const out = analyzeRust(
				{ parse } as unknown as Parser,
				new Map([
					["Cargo.toml", '[package]\nname = "a"\nversion = "0.1.0"\n'],
					["src/lib.rs", "mod b; fn a() {}"],
					["src/b.rs", "fn b() { a() }"],
				]),
			);
			expect(parse).not.toHaveBeenCalled();
			expect(Object.values(out).flat()).toEqual([]);
			expect(written.mock.calls.map(([line]) => line)).toEqual([
				`ai-cortex: Rust is not indexed: the .rs files hold ${held}\n`,
			]);
		},
	);
});
