import { describe, expect, it } from "vitest";
import { analyze, targets } from "../../../helpers/rust-analyze.js";

const MANIFEST = `[package]
name = "fixture"
version = "0.1.0"
edition = "2021"
[dependencies]
util = "1"
`;

const callsIn = async (
	source: string,
	name = "go",
	caller = "run",
): Promise<string[]> =>
	targets(
		await analyze({ "Cargo.toml": MANIFEST, "src/lib.rs": source }),
		`src/lib.rs::${caller}`,
		name,
	).map((to) => to.replace("src/lib.rs::", ""));

/** What `go` runs in `body` where the `cfg` of the caller says nothing, with `y` and with `not(y)`. */
async function callsUnder(
	items: string,
	body: string,
	cargo: Record<string, string> = {},
): Promise<string[]> {
	const callers = ["all()", "y", "not(y)"].map(
		(cfg, i) => `#[cfg(${cfg})] fn run${i}() { ${body} }`,
	);
	const a = await analyze({
		"Cargo.toml": MANIFEST,
		...cargo,
		"src/lib.rs": `${items} ${callers.join(" ")}`,
	});
	return callers.flatMap((_, i) =>
		targets(a, `src/lib.rs::run${i}`, "go").map((to) =>
			to.replace(/^src\/lib\.rs::|#\d+$/gu, ""),
		),
	);
}

const UTIL =
	"#[cfg(windows)] mod util { pub fn go() {} pub mod sub { pub fn go() {} } pub struct T; impl T { pub fn go() {} } }";
const A = "mod a { pub fn go() {} }";

describe("what cfg may leave out, beside a glob", () => {
	it.each([
		["a gated module", `${UTIL} use util::*; fn run() { go(); }`],
		["a gated module, in a body", `${UTIL} fn run() { use util::*; go(); }`],
		["a module of it", `${UTIL} use util::sub::*; fn run() { go(); }`],
		[
			"a gated module, through a glob of another one",
			`mod m { ${UTIL} pub use util::*; } use m::*; fn run() { go(); }`,
		],
		[
			"a gated module, in the path of the call",
			`mod m { ${UTIL} pub use util::*; } fn run() { m::go(); }`,
		],
		[
			"a gated module, behind a name",
			`mod m { ${UTIL} pub use util::*; } use m::go; fn run() { go(); }`,
		],
		[
			"a gated module, through a glob of the module above",
			`${UTIL} use util::*; mod m { pub use super::*; } fn run() { m::go(); }`,
		],
		[
			"a gated module, beside an extern crate",
			`${UTIL} #[cfg(not(windows))] extern crate util; mod m { pub use super::util::*; } fn run() { m::go(); }`,
		],
		["a type of a gated module", `${UTIL} use util::*; fn run() { T::go(); }`],
		[
			"a function of the module itself",
			"#[cfg(windows)] fn go() {} use util::*; fn run() { go(); }",
		],
		[
			"a function of the module, for a path",
			"mod m { #[cfg(windows)] pub fn go() {} pub use util::*; } fn run() { m::go(); }",
		],
		[
			"a function of the module, for a use line",
			"mod m { #[cfg(windows)] pub fn go() {} pub use util::*; } use m::go; fn run() { go(); }",
		],
		[
			"a function of the module, in a body",
			"fn run() { #[cfg(windows)] fn go() {} use util::*; go(); }",
		],
		[
			"a glob of the repo",
			`${A} #[cfg(windows)] use a::*; #[cfg(not(windows))] use util::*; fn run() { go(); }`,
		],
		[
			"a use line of the repo",
			`${A} #[cfg(windows)] use a::go; use util::*; fn run() { go(); }`,
		],
		[
			"a module of another name for each cfg",
			"#[cfg(windows)] mod net { pub fn go() {} } #[cfg(not(windows))] use util::sub as net; use net::*; fn run() { go(); }",
		],
		[
			"a use line for each cfg",
			`${A} #[cfg(windows)] use a as net; #[cfg(not(windows))] use util::sub as net; use net::*; fn run() { go(); }`,
		],
		[
			"an extern crate",
			"extern crate util as lib; mod m { #[cfg(windows)] mod lib { pub fn go() {} } use lib::*; } fn run() { m::go(); }",
		],
		[
			"a glob that leads nowhere known",
			"#[cfg(windows)] fn go() {} use gone::there::*; fn run() { go(); }",
		],
		[
			"a glob that leads nowhere known, in a body",
			`${A} mod b {} fn run() { #[cfg(windows)] use a::go; use b::there::*; go(); }`,
		],
		[
			"a use line in a body, beside a macro too",
			`${A} use util::*; util::m!(z); fn run() { #[cfg(windows)] use a::go; go(); }`,
		],
		[
			"a glob in a body, beside a macro too",
			`${A} use util::*; util::m!(z); fn run() { #[cfg(windows)] use a::*; go(); }`,
		],
		[
			"a module in a body, beside a macro too",
			`${A} use util::*; util::m!(z); fn run() { #[cfg(windows)] use crate::a as net; net::go(); }`,
		],
		[
			"a module, beside a glob in a body that leads nowhere known",
			`${A} mod b {} fn run() { #[cfg(windows)] use a as net; use b::there::*; net::go(); }`,
		],
		[
			"a glob of a crate of the repo that has a glob",
			`${A} mod b { pub use util::*; } #[cfg(windows)] use a as net; #[cfg(not(windows))] use b as net; use net::*; fn run() { go(); }`,
		],
		[
			"a module with the name of a primitive",
			"#[cfg(windows)] mod u8 { pub fn go() {} } fn run() { u8::go(); }",
		],
	])("may not be what is meant: %s", async (_n, source) => {
		expect(await callsIn(source)).toEqual(["::go"]);
	});

	it("counts for a name that is passed as a value", async () => {
		for (const [source, want] of [
			[`${UTIL} use util::*;`, []],
			[
				`${UTIL.replace("#[cfg(windows)]", "")} use util::*;`,
				["src/lib.rs::util.go"],
			],
		] as const) {
			const a = await analyze({
				"Cargo.toml": MANIFEST,
				"src/lib.rs": `${source} fn run(f: fn(fn())) { f(go); }`,
			});
			const values = a.refs!.filter((r) => r.kind === "value" && r.to);
			expect(values.map((r) => r.to)).toEqual(want);
		}
	});

	it.each([
		[
			"a function of std",
			"#[cfg(windows)] fn swap() {} use std::mem::*; fn run() { swap(); }",
			"swap",
			"::swap",
		],
		[
			"a gated module std",
			"#[cfg(windows)] mod std { pub mod mem { pub fn swap() {} } } use std::mem::*; fn run() { swap(); }",
			"swap",
			"::swap",
		],
		[
			"a name that the module of std has not",
			"#[cfg(windows)] fn go() {} use std::mem::*; fn run() { go(); }",
			"go",
			"go",
		],
	])("competes with a glob of std: %s", async (_n, source, name, want) => {
		expect(await callsIn(source, name)).toEqual([want]);
	});

	it.each([
		[
			"the caller is under the same cfg",
			`${UTIL} use util::*; #[cfg(windows)] fn run() { go(); }`,
			"util.go",
		],
		[
			"the call is under it",
			`${UTIL} use util::*; fn run() { #[cfg(windows)] go(); }`,
			"util.go",
		],
		[
			"the glob is under it",
			`${UTIL} #[cfg(windows)] use util::*; fn run() { go(); }`,
			"util.go",
		],
		[
			"the glob of a body is under it",
			`${UTIL} fn run() { #[cfg(windows)] use util::*; go(); }`,
			"util.go",
		],
		[
			"the item and the caller are under it",
			"#[cfg(windows)] fn go() {} use util::*; #[cfg(windows)] fn run() { go(); }",
			"go",
		],
		[
			"an item without cfg hides the glob",
			"fn go() {} use util::*; fn run() { go(); }",
			"go",
		],
		[
			"the item is there for each cfg",
			"#[cfg(windows)] fn go() {} #[cfg(not(windows))] fn go() {} use util::*; fn run() { go(); }",
			"go#0",
		],
		[
			"no other glob is there",
			"#[cfg(windows)] fn go() {} fn run() { go(); }",
			"go",
		],
		[
			"a use line and the call in a body are under it",
			`${A} fn run() { #[cfg(windows)] use a::go; use util::*; #[cfg(windows)] go(); }`,
			"a.go",
		],
		[
			"only the module that cfg picks may have the name",
			`${A} mod b {} #[cfg(windows)] use a as net; #[cfg(not(windows))] use b as net; use net::*; fn run() { go(); }`,
			"a.go",
		],
		[
			"no crate has the name",
			"#[cfg(windows)] mod other { pub fn go() {} } use other::*; fn run() { go(); }",
			"other.go",
		],
	])("is linked where %s", async (_n, source, want) => {
		expect(await callsIn(source)).toEqual([want]);
	});

	it.each([
		[
			"the module of both cfg is one file",
			{
				"src/lib.rs":
					"#[cfg(windows)] pub mod net; #[cfg(not(windows))] mod net; use net::*; use util::*; fn run() { go(); }",
				"src/net.rs": "pub fn go() {}",
			},
			"src/net.rs::go",
		],
		[
			"an extern crate or a module has the name for each cfg",
			{
				"src/lib.rs": `#[cfg(windows)] extern crate std as lib; #[cfg(not(windows))] mod lib { pub use core::borrow; } use util::*;
mod m { use crate::lib::borrow::Borrow; struct X; impl X { fn go(&self) {} } fn run(x: X) { x.go(); } }`,
			},
			"src/lib.rs::m.X.go",
		],
		[
			"the module around, in another file, is under the cfg",
			{
				"src/lib.rs": "#[cfg(windows)] mod m; #[cfg(windows)] pub fn go() {}",
				"src/m.rs":
					"mod inner { use crate::*; use util::*; pub fn run() { go(); } }",
			},
			"src/lib.rs::go",
		],
		[
			"a feature turns on the one of the item",
			{
				"Cargo.toml": `${MANIFEST}[features]\nall = ["net", "dep:util", "util/std"]\nnet = ["base"]\nbase = []\n`,
				"src/lib.rs":
					'#[cfg(feature = "base")] fn go() {} use util::*; #[cfg(feature = "all")] fn run() { go(); }',
			},
			"src/lib.rs::go",
		],
		[
			"a feature turns on the one of the item, around a module",
			{
				"Cargo.toml": `${MANIFEST}[features]\nall = ["base"]\nbase = []\n`,
				"src/lib.rs":
					'#[cfg(feature = "base")] pub fn go() {} #[cfg(all(test, feature = "all"))] mod m { use super::*; use util::*; fn run() { go(); } }',
			},
			"src/lib.rs::go",
		],
		[
			"a feature that does not turn on the one of the item",
			{
				"Cargo.toml": `${MANIFEST}[features]\nall = []\nbase = ["all"]\n`,
				"src/lib.rs":
					'#[cfg(feature = "base")] fn go() {} use util::*; #[cfg(feature = "all")] fn run() { go(); }',
			},
			"::go",
		],
		[
			"one of two features turns on the one of the item",
			{
				"Cargo.toml": `${MANIFEST}[features]\nall = ["base"]\nbase = []\n`,
				"src/lib.rs":
					'#[cfg(feature = "base")] fn go() {} use util::*; #[cfg(any(feature = "all", test))] fn run() { go(); }',
			},
			"::go",
		],
	])("knows what else holds where %s", async (_n, files, want) => {
		const a = await analyze({ "Cargo.toml": MANIFEST, ...files });
		const found = a.calls.filter(({ from }) => /[:.]run$/u.test(from));
		expect(found.map(({ to }) => to)).toEqual([want]);
	});

	it("brings a trait from a module that is one file for both cfg", async () => {
		const a = await analyze({
			"Cargo.toml": MANIFEST,
			"src/lib.rs":
				"#[cfg(windows)] pub mod net; #[cfg(not(windows))] mod net; use net::*; fn run(x: X) { x.go(); }",
			"src/net.rs":
				"pub struct X; pub trait Tr { fn go(&self); } impl Tr for X { fn go(&self) {} }",
		});
		expect(targets(a, "src/lib.rs::run", "go")).toEqual(["src/net.rs::X.go"]);
	});

	it.each([
		["the function of a module", "mod u8 { pub fn go() {} }", "u8.go"],
		[
			"a function that the module lacks",
			"mod u8 {} trait Tr { fn go(); } impl Tr for u8 { fn go() {} }",
			"::go",
		],
		[
			"a module of a glob",
			"mod m { pub mod u8 { pub fn go() {} } } use m::*;",
			"m.u8.go",
		],
		[
			"a module under the cfg of the caller",
			"#[cfg(windows)] mod u8 { pub fn go() {} } #[cfg(windows)]",
			"u8.go",
		],
		[
			"a module of a glob, beside one that a macro defines",
			"macro_rules! m { ($n:ident) => { mod $n { pub fn go() {} } } } #[cfg(windows)] m!(u8); mod a { pub mod u8 { pub fn go() {} } } use a::*;",
			"::go",
		],
		[
			"a module of one of two globs",
			"#[cfg(windows)] mod a { pub mod u8 { pub fn go() {} } } #[cfg(windows)] use a::*; mod b { pub use util::*; } use b::*;",
			"::go",
		],
	])(
		"reads a path that starts with the name of a primitive type: %s",
		async (_n, items, want) => {
			expect(await callsIn(`${items} fn run() { u8::go(); }`)).toEqual([want]);
		},
	);

	it("reads such a path beside a glob in the body", async () => {
		const run = "fn run() { use util::*; u8::go(); }";
		expect(await callsIn(`mod u8 { pub fn go() {} } ${run}`)).toEqual(["::go"]);
		expect(await callsIn(`mod u8 { pub fn other() {} } ${run}`)).toEqual([
			"none",
		]);
	});

	const TRAIT =
		"pub trait Tr { fn go(&self); } impl Tr for u8 { fn go(&self) {} }";

	it.each([
		["a gated module", `#[cfg(windows)] mod util { ${TRAIT} } use util::*;`],
		[
			"a gated module, in a use line",
			`#[cfg(windows)] mod util { ${TRAIT} } use util::Tr;`,
		],
		[
			"a module for each cfg",
			`#[cfg(windows)] mod net { ${TRAIT} } #[cfg(not(windows))] use util as net; use net::*;`,
		],
	])("may not bring a trait: %s", async (_n, items) => {
		expect(await callsIn(`${items} fn run(n: u8) { n.go(); }`)).toEqual([
			"::go",
		]);
	});

	it.each([
		["a glob that leads nowhere known", `${A} #[cfg(x)] use gone::there::*;`],
		[
			"a glob of a module that is not there",
			`${A} #[cfg(x)] mod gone; #[cfg(x)] use gone::*;`,
		],
		[
			"a glob of what is there or not",
			`${A} mod b {} #[cfg(x)] mod net; #[cfg(not(x))] use b as net; use net::*;`,
		],
		[
			"a glob behind another one",
			`${A} mod b { #[cfg(x)] pub use gone::there::*; } use b::*;`,
		],
	])("counts only where its cfg holds: %s", async (_n, items) => {
		for (const [cfg, want] of [
			["all()", "::go"],
			["x", "::go"],
			["y", "a.go"],
			["not(x)", "a.go"],
		]) {
			const source = `${items} #[cfg(y)] use a::*; #[cfg(${cfg})] fn run() { go(); }`;
			expect([cfg, await callsIn(source)]).toEqual([cfg, [want]]);
		}
	});

	describe("two modules of one name", () => {
		const two = (types: string, body: string, other = ""): string =>
			`use i::*; #[cfg(not(x))] mod i { use super::*; ${other} pub fn t() {} } #[cfg(x)] mod i { use super::*; ${types} pub fn t() { ${body} } }`;
		const GO = "pub fn go() {}";
		const callsOfT = async (source: string, name = "go"): Promise<string[]> => {
			const a = await analyze({
				"Cargo.toml": MANIFEST,
				"src/lib.rs": source,
			});
			return targets(a, "src/lib.rs::i.t", name);
		};

		it.each([
			["a path", `pub enum E { A } impl E { ${GO} }`, "E::go()"],
			["a longer path", `pub enum E { A } impl E { ${GO} }`, "self::E::go()"],
			[
				"a path from the root",
				`pub enum E { A } impl E { ${GO} }`,
				"crate::i::E::go()",
			],
			["a path of a struct", `pub struct E; impl E { ${GO} }`, "E::go()"],
			["a method", "pub struct E; impl E { pub fn go(&self) {} }", "E.go()"],
		])("keep what only one of them has: %s", async (_n, types, body) => {
			expect(await callsOfT(two(types, `${body};`))).toEqual([
				"src/lib.rs::i.E.go",
			]);
		});

		it("keep Self and the constructors of a type of one", async () => {
			const types = `pub enum E { A(u8) } pub struct S(u8);
				impl E { ${GO} pub fn run() { Self::go(); Self::A(1); } }
				impl S { pub fn make() -> Self { Self(1) } }`;
			const a = await analyze({
				"Cargo.toml": MANIFEST,
				"src/lib.rs": two(types, ""),
			});
			const of = (from: string, name: string): string[] =>
				targets(a, `src/lib.rs::i.${from}`, name);
			expect(of("E.run", "go")).toEqual(["src/lib.rs::i.E.go"]);
			expect(of("E.run", "A")).toEqual(["src/lib.rs::i.E.A"]);
			expect(of("S.make", "Self")).toEqual(["src/lib.rs::i.S"]);
		});

		it("leave open which of two types is meant", async () => {
			const type = `pub enum E { A } impl E { ${GO} }`;
			expect(await callsOfT(two(type, "E::go();", type))).toEqual(["::go"]);
		});
	});

	const FAST = "mod fast { pub fn go() {} }";
	const COMMON =
		"mod common { pub mod fs { pub fn go() {} } pub use self::fs::*; }";

	it.each([
		[
			"two lines of one module",
			`${A} ${FAST} mod m { #[cfg(x)] pub use crate::a::*; #[cfg(not(x))] pub(crate) use crate::a::*; #[cfg(y)] pub use crate::fast::go; } use m::go;`,
			"a.go",
		],
		[
			"two modules that bring a third one",
			`${COMMON} ${FAST} mod one { pub use crate::common::*; } mod two { pub use crate::common::*; } #[cfg(x)] use one::*; #[cfg(not(x))] use two::*; #[cfg(y)] use fast::go;`,
			"common.fs.go",
		],
		[
			"two modules, one with an item of the name",
			`${COMMON} ${FAST} mod one { pub use crate::common::*; #[cfg(y)] pub use crate::fast::go; } mod two { pub use crate::common::*; #[cfg(y)] pub use crate::fast::go; } #[cfg(x)] use one::*; #[cfg(not(x))] use two::*;`,
			"common.fs.go",
		],
		[
			"a glob of a glob, for each cfg",
			`${COMMON} ${FAST} mod one { #[cfg(x)] pub use crate::common::*; #[cfg(not(x))] pub use crate::common::fs::*; } mod two { pub use crate::one::*; #[cfg(y)] pub use crate::fast::go; } use two::*;`,
			"common.fs.go",
		],
	])(
		"brings the same thing on more than one way: %s",
		async (_n, items, other) => {
			for (const [cfg, want] of [
				["all()", "::go"],
				["x", "::go"],
				["not(x)", "::go"],
				["all(x, y)", "fast.go"],
				["all(x, not(y))", other],
				["all(not(x), not(y))", other],
			]) {
				const source = `${items} #[cfg(${cfg})] fn run() { go(); }`;
				expect([cfg, await callsIn(source)]).toEqual([cfg, [want]]);
			}
		},
	);

	it("follows sixteen ways to one module, and leaves more of them open", async () => {
		const lines = (count: number): string =>
			Array.from(
				{ length: count },
				(_, i) => `#[cfg(c${i})] pub use crate::a::*;`,
			).join(" ");
		const callUnder = (count: number, cfg: string): Promise<string[]> =>
			callsIn(
				`${A} ${FAST} mod m { ${lines(count)} #[cfg(y)] pub use crate::fast::go; } use m::go; #[cfg(all(${cfg}))] fn run() { go(); }`,
			);
		expect(await callUnder(16, "c15, not(c0), not(y)")).toEqual(["a.go"]);
		expect(await callUnder(17, "c16, not(c0), not(y)")).toEqual(["::go"]);
		expect(await callUnder(17, "c0, not(y)")).toEqual(["a.go"]);
		expect(await callUnder(17, "y")).toEqual(["fast.go"]);
	});

	it("brings a trait where the caller is under the same cfg", async () => {
		const items = `#[cfg(windows)] mod util { ${TRAIT} } use util::*;`;
		expect(
			await callsIn(`${items} #[cfg(windows)] fn run(n: u8) { n.go(); }`),
		).toEqual(["util.u8.go"]);
	});
});

describe("an import of what is something else under another cfg", () => {
	const B =
		"mod b { #[cfg(y)] pub fn go() {} #[cfg(not(y))] pub type go = u8; }";

	it("brings a struct with its constructor under a cfg of many names", async () => {
		const p = `#[cfg(any(${[..."abcdefghij"]}))] mod p { pub struct K(u8); impl K { pub fn go(&self) {} } }`;
		const q = "util::flags! {} use crate::p::K; fn run(k: K) { K::go(&k); }";
		const found = await callsIn(`${p} #[cfg(a)] mod q { ${q} }`, "go", "q.run");
		expect(found).toEqual(["p.K.go"]);
	});

	it.each([
		["beside a glob", "use a::*; use b::go;", "", "go();"],
		[
			"through another one",
			"mod c { pub use crate::b::go; } use a::*; use c::go;",
			"",
			"go();",
		],
		[
			"through a glob",
			"mod c { pub use crate::b::*; } use a::*; use c::go;",
			"",
			"go();",
		],
		[
			"in another module",
			"mod c { pub use crate::a::*; pub use crate::b::go; } use c::*;",
			"",
			"go();",
		],
		[
			"in the module of a path",
			"mod c { pub use crate::a::*; pub use crate::b::go; }",
			"",
			"c::go();",
		],
		["in a body", "", "use a::*; use b::go;", "go();"],
		[
			"in a body, beside an import of the module",
			"use a::go;",
			"use b::go;",
			"go();",
		],
	])(
		"gives way where it brings no function: %s",
		async (_n, items, lines, call) => {
			const found = await callsUnder(`${A} ${B} ${items}`, `${lines} ${call}`);
			expect(found).toEqual(["::go", "b.go", "a.go"]);
		},
	);

	it.each([
		[
			"a function always",
			"#[cfg(y)] pub fn go() {} #[cfg(not(y))] pub fn go() {}",
			["b.go", "b.go", "b.go"],
		],
		[
			"a function, and a type under a cfg",
			"pub fn go() {} #[cfg(y)] pub type go = u8;",
			["b.go", "b.go", "b.go"],
		],
		[
			"a type always",
			"#[cfg(y)] pub type go = u8; #[cfg(not(y))] pub type go = u16;",
			["a.go", "a.go", "a.go"],
		],
	])("keeps the link for %s", async (_n, b, want) => {
		const items = `${A} mod b { ${b} }`;
		const lines = "use a::*; use b::go;";
		expect(await callsUnder(`${items} ${lines}`, "go();")).toEqual(want);
		expect(await callsUnder(items, `${lines} go();`)).toEqual(want);
	});

	it("keeps the link where the line does not compile without it", async () => {
		const items = `${A} mod b { #[cfg(y)] pub fn go() {} }`;
		const lines = "use a::*; use b::go;";
		const [always, withY] = await callsUnder(`${items} ${lines}`, "go();");
		expect([always, withY]).toEqual(["b.go", "b.go"]);
		const inBody = await callsUnder(items, `${lines} go();`);
		expect(inBody.slice(0, 2)).toEqual(["b.go", "b.go"]);
	});

	const ANYHOW = {
		"Cargo.toml": `${MANIFEST}anyhow = "1.0.105"\n`,
		"Cargo.lock": '[[package]]\nname = "anyhow"\nversion = "1.0.105"\n',
	};
	it.each([
		["a trait of std", "std::fmt::Debug", ["::go", "b.go", "a.go"]],
		["a module of std", "std::mem", ["::go", "b.go", "a.go"]],
		["a macro of std", "std::println", ["::go", "b.go", "a.go"]],
		["a trait of a dependency", "anyhow::Context", ["::go", "b.go", "a.go"]],
		["a struct of std", "std::rc::Rc", ["::go", "b.go", "a.go"]],
		["something of a dependency", "util::x", ["::go", "b.go", "::go"]],
		["a function of std", "std::mem::drop", ["::go", "b.go", "none"]],
	])(
		"leaves a function to the glob where it brings %s",
		async (_n, path, want) => {
			const items = `${A} mod b { #[cfg(y)] pub fn go() {} #[cfg(not(y))] pub use ${path} as go; }`;
			const lines = "use a::*; use b::go;";
			for (const [around, inBody] of [
				[lines, ""],
				["", lines],
			])
				expect(
					await callsUnder(`${items} ${around}`, `${inBody} go();`, ANYHOW),
				).toEqual(want);
		},
	);

	it.each([
		["a trait of std", "std::fmt::Debug", ["::go", "b.go", "a.go"]],
		["something of a dependency", "util::x", ["::go", "b.go", "::go"]],
	])(
		"leaves a function to a second glob where it brings %s",
		async (_n, path, want) => {
			const items = `${A} mod b { #[cfg(y)] pub fn go() {} #[cfg(not(y))] pub use ${path} as go; } mod c { pub use crate::a::*; pub use crate::b::go; } use c::*;`;
			expect(await callsUnder(items, "go();")).toEqual(want);
		},
	);

	const WITH_CRATE_A = {
		"Cargo.toml": `${MANIFEST}a = { path = "a" }\n`,
		"a/Cargo.toml": MANIFEST.replace("fixture", "a"),
		"a/src/lib.rs": "pub fn go() {}",
	};
	it.each([
		["a glob of a dependency", "pub use util::*; #[cfg(x)]", "::go"],
		["an import", "#[cfg(not(x))] pub use util::x as go; #[cfg(x)]", "::go"],
		["nothing else", "", "a.go"],
	])(
		"leaves a function open beside a crate of its module's name and %s",
		async (_n, line, withY) => {
			const items = `#[cfg(y)] mod a { ${line} pub fn go() {} }`;
			const want = ["::go", withY, "a/src/lib.rs::go"];
			for (const [around, inBody] of [
				["use a::go;", ""],
				["", "use a::go;"],
			])
				expect(
					await callsUnder(
						`${items} ${around}`,
						`${inBody} go();`,
						WITH_CRATE_A,
					),
				).toEqual(want);
		},
	);

	it("leaves a function to the glob where a crate of the module's name is hidden", async () => {
		const items =
			"mod o { pub fn go() {} } #[cfg(y)] mod a { pub use util::*; #[cfg(not(y))] pub fn go() {} } use o::*; use a::go;";
		expect(await callsUnder(items, "go();", WITH_CRATE_A)).toEqual([
			"::go",
			"::go",
			"a/src/lib.rs::go",
		]);
	});

	it.each([
		["a function", "pub fn go() {}", "go", "c.go"],
		["a type", "pub struct K; impl K { pub fn go() {} }", "K", "c.K.go"],
	])(
		"does not take %s of a glob where an import from outside may hide it",
		async (_n, item, name, link) => {
			const items = `mod c { ${item} } mod b { #[cfg(y)] pub use util::x as ${name}; pub use crate::c::*; } mod d { pub use crate::b::*; }`;
			const call = name === "go" ? "go();" : "K::go();";
			const want = ["::go", "::go", link];
			for (const line of [`use b::${name};`, `use d::${name};`]) {
				expect(await callsUnder(`${items} ${line}`, call)).toEqual(want);
				expect(await callsUnder(items, `${line} ${call}`)).toEqual(want);
			}
		},
	);

	it("gives way to a module or type of the glob", async () => {
		const items =
			"mod a { pub mod m { pub fn go() {} } } mod b { #[cfg(y)] pub mod m { pub fn go() {} } #[cfg(not(y))] pub fn m() {} } use a::*; use b::m;";
		expect(await callsUnder(items, "m::go();")).toEqual([
			"::go",
			"b.m.go",
			"a.m.go",
		]);
	});
});

describe("a function beside an import from outside", () => {
	it.each([
		["a primitive type", "std::primitive::bool", "a.go"],
		["another primitive type", "std::primitive::str", "a.go"],
		["a type of C", "std::os::raw::c_int", "a.go"],
		["a type of C in ffi", "std::ffi::c_int", "a.go"],
		["a module", "std::sync::atomic", "a.go"],
		["a module of a module", "std::collections::hash_map", "a.go"],
		["a module and a primitive type", "std::i32", "a.go"],
		["a module and a macro", "std::vec", "a.go"],
		["a struct that cannot be built", "std::time::Instant", "a.go"],
		["an alias", "std::num::NonZeroU8", "a.go"],
		["a type of one platform", "std::os::macos::raw::blksize_t", "a.go"],
		["a type that std takes from libc", "std::os::linux::raw::off_t", "::go"],
		["a function", "std::mem::drop", "none"],
		["a struct that is a function", "std::cmp::Reverse", "none"],
		["a variant", "std::option::Option::Some", "none"],
		["what std is not known to have", "std::mem::other", "::go"],
		["a type of C of a dependency", "libc::c_int", "::go"],
	])("is hidden only by a value: %s", async (_n, path, want) => {
		const lines = `use a::*; use ${path} as go;`;
		for (const source of [
			`${A} ${lines} fn run() { go(); }`,
			`${A} fn run() { ${lines} go(); }`,
		])
			expect(await callsIn(source)).toEqual([want]);
	});

	it("is not hidden by a type of C under its own name", async () => {
		const source = "fn c_int() {} fn run(){use std::os::raw::c_int; c_int();}";
		expect(await callsIn(source, "c_int")).toEqual(["c_int"]);
	});

	it.each([
		["a type of C", "std::os::raw", "c_int", "c_int"],
		["a primitive type", "std::primitive", "u8", "u8"],
		["a module", "std::sync", "atomic", "atomic"],
		["a struct that cannot be built", "std::time", "Instant", "Instant"],
		["nothing", "std::mem", "go", "go"],
		["a function", "std::mem", "swap", "::swap"],
		["a struct that is a function", "std::cmp", "Reverse", "::Reverse"],
		["what is not listed", "std::arch::x86_64", "go", "::go"],
	])(
		"is open in a body beside a glob of a value: %s",
		async (_n, module, name, want) => {
			const source = `fn ${name}() {} fn run() { use ${module}::*; ${name}(); }`;
			expect(await callsIn(source, name)).toEqual([want]);
		},
	);
});

describe("an import that is there under many cfg", () => {
	const Z = `${A} mod z { pub fn go() {} }`;
	const lines = (
		count: number,
		line: string,
		cfg = (i: number) => `#[cfg(v${i})]`,
	): string =>
		Array.from({ length: count }, (_, i) =>
			`${cfg(i)} ${line}`.replaceAll("@", String(i)),
		).join(" ");
	const NOT_KNOWN = ["::go"];

	it.each([16, 17])("may bring no function: %i", async (count) => {
		const b = `mod b { pub type go = u8; ${lines(count, "pub use crate::z::go;")} }`;
		const source = `${Z} ${b} use a::*; use b::go;`;
		expect(await callsIn(`${source} fn run() { go(); }`)).toEqual(NOT_KNOWN);
		const inBody = `${Z} ${b} fn run() { use a::*; use b::go; go(); }`;
		expect(await callsIn(inBody)).toEqual(NOT_KNOWN);
	});

	it.each([16, 17])("may bring no type: %i", async (count) => {
		const type = "pub struct T; impl T { pub fn go() {} }";
		const b = `mod b { pub fn T() {} ${lines(count, "pub use crate::z::T;")} }`;
		const source = `mod a { ${type} } mod z { ${type} } ${b} use a::*; use b::T;`;
		expect(await callsIn(`${source} fn run() { T::go(); }`)).toEqual(NOT_KNOWN);
	});

	const K = `pub struct J; impl J { pub fn go(&self) {} } pub struct K; impl std::ops::Deref for K { type Target = J; fn deref(&self) -> &J { &J } }
mod a { pub trait T { fn go(&self); } impl T for crate::K { fn go(&self) {} } } mod z { pub struct T; }`;
	it.each([
		["the trait", 16, "a", "use b::T;"],
		["the trait", 17, "a", "use b::T;"],
		["what hides it", 16, "z", "use a::*; use b::T;"],
		["what hides it", 17, "z", "use a::*; use b::T;"],
	])("may not bring %s: %i", async (_n, count, from, uses) => {
		const b = `mod b { pub fn T() {} ${lines(count, `pub use crate::${from}::T;`)} }`;
		expect(await callsIn(`${K} ${b} ${uses} fn run() { K.go(); }`)).toEqual(
			NOT_KNOWN,
		);
	});

	it.each([16, 17])("may not be the trait of an impl: %i", async (count) => {
		const trait = "pub trait T { fn go(&self) {} }";
		const b = `mod b { pub fn T() {} ${lines(count, "pub use crate::z::T;")} }`;
		const source = `pub struct K; mod a { ${trait} } mod z { ${trait} } ${b} mod i { use crate::a::*; use crate::b::T; impl T for crate::K {} } use a::T as A; use z::T as B;`;
		expect(await callsIn(`${source} fn run() { K.go(); }`)).toEqual(NOT_KNOWN);
	});

	it("is not there where what they share does not hold", async () => {
		const shared = lines(
			17,
			"pub use crate::z::go;",
			(i) => `#[cfg(y)] #[cfg(v${i})]`,
		);
		const items = `${Z} mod b { pub type go = u8; ${shared} } use a::*; use b::go;`;
		expect(await callsUnder(items, "go();")).toEqual(["::go", "::go", "a.go"]);
	});

	it("is not known where the cfg of two imports multiply", async () => {
		const b = `mod b { pub type go = u8; ${lines(5, "pub use crate::z::go;")} }`;
		const c = `mod c { pub type go = u8; ${lines(5, "pub use crate::b::go;", (i) => `#[cfg(w${i})]`)} }`;
		const source = `${Z} ${b} ${c} use a::*; use c::go;`;
		expect(await callsIn(`${source} fn run() { go(); }`)).toEqual(NOT_KNOWN);
	});

	it("is not known where they are found one after the other", async () => {
		const chains = Array.from({ length: 12 }, (_, i) =>
			Array.from(
				{ length: i + 1 },
				(_, j) =>
					`mod c${i}_${j} { pub use crate::${j < i ? `c${i}_${j + 1}` : "z"}::go; }`,
			).join(" "),
		).join(" ");
		const source = `${Z} mod d { pub use crate::b::go; } mod b { pub type go = u8; ${lines(12, "pub use crate::c@_0::go;")} } ${chains} use a::*; use d::go;`;
		expect(await callsIn(`${source} fn run() { go(); }`)).toEqual(NOT_KNOWN);
	});

	it("is there where one more way has no cfg", async () => {
		const ways = lines(17, "use crate::m@::*;");
		const modules = lines(17, "mod m@ { pub use crate::z::*; }", () => "");
		const source = `${Z} ${modules} ${ways} use z::*;`;
		expect(await callsIn(`${source} fn run() { go(); }`)).toEqual(["z.go"]);
	});
});

describe("a constructor through Self", () => {
	const TWO =
		"mod a { pub struct E(pub u8); } mod b { pub struct E(pub u8); } #[cfg(x)] use a::E; #[cfg(not(x))] use b::E; trait T { fn go() -> Self; }";
	const NAMED = "#[cfg(x)] use a::E as F; #[cfg(not(x))] use c::G as F;";

	/** What `go` calls. */
	const rowsOf = async (source: string): Promise<string[]> =>
		(await analyze({ "Cargo.toml": MANIFEST, "src/lib.rs": source })).calls
			.filter((c) => /::(?:.*\.)?go$/u.test(c.from))
			.map((c) => c.to.replace("src/lib.rs::", ""));

	it.each([
		["a tuple", "impl E { fn go() -> Self { Self(1) } }", ["::E"]],
		["fields", "impl E { fn go() -> Self { Self { 0: 1 } } }", ["::E"]],
		["a path", "impl crate::E { fn go() -> Self { Self(1) } }", ["::E"]],
		["parentheses", "impl T for (E) { fn go() -> Self { Self(1) } }", ["::E"]],
		["a trait", "impl T for E { fn go() -> Self { Self(1) } }", ["::E"]],
		[
			"a type of that name in the function",
			"impl E { fn go() -> Self { struct E; Self(1) } }",
			["::E"],
		],
		[
			"an impl in a function",
			"fn go() { impl T for E { fn go() -> Self { Self(1) } } }",
			["::E"],
		],
		[
			"another name",
			`mod c { pub struct G(pub u8); } ${NAMED} impl F { fn go() -> Self { Self(1) } }`,
			["::E", "::G"],
		],
		["a type of one cfg", "impl a::E { fn go() -> Self { Self(1) } }", ["a.E"]],
		[
			"a type of std",
			"impl T for std::num::Wrapping<u8> { fn go() -> Self { Self(1) } }",
			[],
		],
		[
			"a type of the function",
			"fn go() { struct E(u8); impl E { fn new() -> Self { Self(1) } } }",
			[],
		],
	])("names the type of the impl: %s", async (_n, items, want) => {
		expect(await rowsOf(`${TWO} ${items}`)).toEqual(want);
	});
});

describe("a name that may hide a trait of a glob", () => {
	const trait = (module: string): string =>
		`mod ${module} { pub trait T { fn go(&self); } impl T for crate::K { fn go(&self) {} } }`;
	// Without the trait, `K.go()` is the method of what `K` dereferences to.
	const K =
		"pub struct J; impl J { pub fn go(&self) {} } pub struct K; impl std::ops::Deref for K { type Target = J; fn deref(&self) -> &J { &J } }";
	const ONE = `${K} ${trait("a")}`;
	const TWO = `${ONE} ${trait("b")}`;
	const MACRO =
		"macro_rules! mk { ($n:ident) => { struct $n; } } macro_rules! mf { ($n:ident) => { fn $n() {} } }";

	const under = (source: string, inBody = ""): Promise<string[]> =>
		callsUnder(source, `${inBody} K.go();`);

	// For an item of a body it is only known that a `cfg` decides, and not which one.
	it.each([
		["a use line", TWO, "use b::T;", "b.K.go", "a.K.go"],
		["a struct", ONE, "struct T;", "J.go", "::go"],
		["a type alias", ONE, "type T = u8;", "J.go", "::go"],
		["a module", ONE, "mod T {}", "J.go", "::go"],
		["a trait", ONE, "trait T {}", "J.go", "::go"],
	])(
		"hides it where its cfg holds: %s",
		async (_n, items, line, hid, leftInBody) => {
			const lines = `use a::*; #[cfg(y)] ${line}`;
			expect(await under(`${items} ${lines}`)).toEqual(["::go", hid, "a.K.go"]);
			expect(await under(items, lines)).toEqual(["::go", hid, leftInBody]);
			const always = lines.replace("#[cfg(y)]", "");
			expect(await under(`${items} ${always}`)).toEqual([hid, hid, hid]);
			expect(await under(items, always)).toEqual([hid, hid, hid]);
		},
	);

	it.each([
		["a function", "fn T() {}"],
		["a function that a macro writes", "mf!(U);"],
		["a type of another name", "mk!(U);"],
		["a struct in another module", "mod o { struct T; }"],
	])("is none: %s", async (_n, line) => {
		const all = ["a.K.go", "a.K.go", "a.K.go"];
		expect(await under(`${MACRO} ${ONE} use a::*; ${line}`)).toEqual(all);
		expect(await under(`${MACRO} ${ONE}`, `use a::*; ${line}`)).toEqual(all);
	});

	it.each([
		["at module scope", "use a::*; mk!(T);", ""],
		["in a body", "", "use a::*; mk!(T);"],
		["on the way", "mod m { pub use crate::a::*; mk!(T); } use m::*;", ""],
	])("may be written by a macro: %s", async (_n, items, inBody) => {
		const found = await callsIn(
			`${MACRO} ${ONE} ${items} fn run() { ${inBody} K.go(); }`,
		);
		expect(found).toEqual(["::go"]);
	});

	it.each([
		["both hide it", "struct T;", "struct T;", ["J.go", "J.go", "J.go"]],
		["the second does not", "struct T;", "", ["a.K.go", "a.K.go", "a.K.go"]],
		["the first does not", "", "struct T;", ["a.K.go", "a.K.go", "a.K.go"]],
		[
			"cfg decides",
			"struct T;",
			"#[cfg(y)] struct T;",
			["::go", "J.go", "a.K.go"],
		],
	])("counts on each way to the trait: %s", async (_n, p, r, want) => {
		const ways = `mod m { pub use crate::a::*; } mod p { pub use crate::m::*; ${p} } mod r { pub use crate::m::*; ${r} } use p::*; use r::*;`;
		expect(await under(`${ONE} ${ways}`)).toEqual(want);
	});

	// rustc takes one of two that globs bring under one name, and which one does not only depend on their order.
	const OTHER = "mod b { pub trait T { fn go(&self); } pub trait U {} }";
	const OPEN = ["::go", "::go", "::go"];
	const LINKED = ["a.K.go", "a.K.go", "a.K.go"];
	it.each([
		["one glob", "", "use a::*;", LINKED],
		["another one", "", "use b::*; use a::*;", OPEN],
		["another one behind it", "", "use a::*; use b::*;", OPEN],
		[
			"another one under a cfg",
			"",
			"#[cfg(y)] use b::*; use a::*;",
			["::go", "::go", "a.K.go"],
		],
		[
			"either of them",
			"",
			"#[cfg(y)] use b::*; #[cfg(not(y))] use a::*;",
			["::go", "J.go", "a.K.go"],
		],
		[
			"one glob that leads to both",
			"mod m { pub use crate::b::*; pub use crate::a::*; }",
			"use m::*;",
			OPEN,
		],
		[
			"a rename on the way",
			"mod m { pub use crate::b::U as T; }",
			"use m::*; use a::*;",
			OPEN,
		],
		[
			"a rename to another name on the way",
			"mod m { pub use crate::b::T as V; }",
			"use m::*; use a::*;",
			LINKED,
		],
		[
			"one without a name on the way",
			"mod m { pub use crate::b::T as _; }",
			"use m::*; use a::*;",
			LINKED,
		],
		[
			"the same one on two ways",
			"mod m { pub use crate::a::*; }",
			"use m::*; use a::*;",
			LINKED,
		],
		["a use line beside them", "", "use b::*; use a::T;", LINKED],
	])(
		"counts beside another trait of its name: %s",
		async (_n, items, lines, want) => {
			const source = `${ONE} ${OTHER} ${items}`;
			expect(await under(`${source} ${lines}`)).toEqual(want);
			expect(await callsIn(`${source} fn run() { ${lines} K.go(); }`)).toEqual([
				want[0],
			]);
		},
	);

	const named = (name: string): string => ONE.replace(/\bT\b/gu, name);
	const REEXPORT = "use m::*; use a::*;";
	it.each([
		["a glob of std", "", "use std::fmt::*; use a::*;", OPEN],
		["a glob of std behind it", "", "use a::*; use std::io::*;", OPEN],
		["the prelude of io", "", "use std::io::prelude::*; use a::*;", OPEN],
		[
			"a glob of std under a cfg",
			"",
			"#[cfg(y)] use std::fmt::*; use a::*;",
			["::go", "::go", "a.K.go"],
		],
		[
			"one glob that leads to both",
			"mod m { pub use std::fmt::*; pub use crate::a::*; }",
			"use m::*;",
			OPEN,
		],
		["a re-export", "mod m { pub use std::fmt::Write; }", REEXPORT, OPEN],
		[
			"a rename on the way",
			"mod m { pub use std::fmt::Display as Write; }",
			REEXPORT,
			OPEN,
		],
		["another module of std", "", "use std::hash::*; use a::*;", LINKED],
		[
			"a rename to another name on the way",
			"mod m { pub use std::fmt::Write as V; }",
			REEXPORT,
			LINKED,
		],
		[
			"a struct of std",
			"mod m { pub use std::fmt::Formatter as Write; }",
			REEXPORT,
			LINKED,
		],
		["a use line beside them", "", "use std::fmt::*; use a::Write;", LINKED],
	])(
		"counts beside a trait of std with its name: %s",
		async (_n, items, lines, want) => {
			expect(await under(`${named("Write")} ${items} ${lines}`)).toEqual(want);
		},
	);

	const locked = (name: string, version: string): Record<string, string> => ({
		"Cargo.toml": `${MANIFEST}${name} = "${version}"\n`,
		"Cargo.lock": `[[package]]\nname = "${name}"\nversion = "${version}"\n`,
	});
	const ANYHOW = locked("anyhow", "1.0.105");
	it.each([
		["a glob of it", "", "use anyhow::*; use a::*;", OPEN],
		["a glob of it behind", "", "use a::*; use anyhow::*;", OPEN],
		[
			"a glob of it under a cfg",
			"",
			"#[cfg(y)] use anyhow::*; use a::*;",
			["::go", "::go", "a.K.go"],
		],
		["a glob on the way", "mod m { pub use anyhow::*; }", REEXPORT, OPEN],
		["a re-export", "mod m { pub use anyhow::Context; }", REEXPORT, OPEN],
		[
			"a rename to another name on the way",
			"mod m { pub use anyhow::Context as V; }",
			REEXPORT,
			LINKED,
		],
		["a use line beside them", "", "use anyhow::*; use a::Context;", LINKED],
	])(
		"counts beside a trait of a dependency with its name: %s",
		async (_n, items, lines, want) => {
			const source = `${named("Context")} ${items}`;
			const found = await callsUnder(`${source} ${lines}`, "K.go();", ANYHOW);
			expect(found).toEqual(want);
		},
	);

	it.each([
		["another name than its traits have", "Mine", ANYHOW, LINKED],
		["a trait of another dependency", "Serialize", ANYHOW, LINKED],
		["another version", "Context", locked("anyhow", "0.9.0"), OPEN],
		["no lock file", "Context", { "Cargo.lock": "" }, OPEN],
	])(
		"counts beside a glob of a dependency: %s",
		async (_n, name, cargo, want) => {
			const source = `${named(name)} use anyhow::*; use a::*;`;
			expect(await callsUnder(source, "K.go();", cargo)).toEqual(want);
		},
	);

	it("counts in a body beside a trait of a dependency outside", async () => {
		const source = `${named("Context")} use anyhow::*;`;
		const found = await callsUnder(source, "use a::*; K.go();", ANYHOW);
		expect(found).toEqual(LINKED);
	});

	it("counts beside a trait of the prelude only where a glob brings that", async () => {
		const source = `${named("Clone")} use a::*;`;
		expect(await under(source)).toEqual(LINKED);
		for (const glob of ["std::clone::*", "std::prelude::v1::*"])
			expect(await under(`${source} use ${glob};`)).toEqual(OPEN);
	});

	it.each([
		["nothing", "", "K.write_str"],
		["a function", "fn Write() {}", "K.write_str"],
		["another trait that a glob brings", "use a::*;", "::write_str"],
		["a struct", "struct Write;", "J.write_str"],
		["a struct under a cfg", "#[cfg(x)] struct Write;", "::write_str"],
		["a use line", "use a::Write;", "J.write_str"],
	])("finds a trait of std beside %s", async (_n, line, want) => {
		const source = `${named("Write")} mod m { pub use std::fmt::Write; }
impl J { pub fn write_str(&self, s: &str) {} }
impl std::fmt::Write for K { fn write_str(&mut self, s: &str) -> std::fmt::Result { Ok(()) } }`;
		const lines = `use m::*; ${line}`;
		const call = 'let mut k = K; k.write_str("");';
		for (const run of [
			`${lines} fn run() { ${call} }`,
			`fn run() { ${lines} ${call} }`,
			`mod n { pub use crate::m::*; ${line.replace("use a", "pub use crate::a").replace("struct", "pub struct")} } use n::*; fn run() { ${call} }`,
		])
			expect(await callsIn(`${source} ${run}`, "write_str")).toEqual([want]);
	});

	// What the path of the import means has a `cfg` of its own.
	const BY_CFG = ["::go", "J.go", "a.K.go"];
	const HIDDEN = ["J.go", "J.go", "J.go"];
	const TYPE_OR_NOT = "#[cfg(y)] pub struct T; #[cfg(not(y))] pub fn T() {}";
	it.each([
		["a type or a function", TYPE_OR_NOT, BY_CFG],
		[
			"a type of one cfg or of another, or a function",
			"#[cfg(all(y, z))] pub struct T; #[cfg(all(y, not(z)))] pub enum T {} #[cfg(not(y))] pub fn T() {}",
			BY_CFG,
		],
		[
			"a type always",
			"#[cfg(y)] pub struct T; #[cfg(not(y))] pub enum T {}",
			HIDDEN,
		],
		[
			"a type always, and a function",
			"pub struct T {} #[cfg(y)] pub fn T() {}",
			HIDDEN,
		],
		[
			"a function always",
			"#[cfg(y)] pub fn T() {} #[cfg(not(y))] pub static T: u8 = 1;",
			LINKED,
		],
	])(
		"is hidden by an import where that brings a type: %s",
		async (_n, b, want) => {
			const items = `${ONE} pub mod b { ${b} }`;
			const lines = "use a::*; use b::T;";
			expect(await under(`${items} ${lines}`)).toEqual(want);
			expect(await under(items, lines)).toEqual(want);
		},
	);

	it.each([
		["a glob", "pub use crate::a::*; pub use crate::b::T;", "use c::*;"],
		["another import", "pub use crate::b::T;", "use a::*; use c::T;"],
		["a glob on the way", "pub use crate::b::*;", "use a::*; use c::T;"],
	])("is hidden so through %s", async (_n, c, lines) => {
		const items = `${ONE} pub mod b { ${TYPE_OR_NOT} } mod c { ${c} }`;
		expect(await under(`${items} ${lines}`)).toEqual(BY_CFG);
	});

	it("is in scope through an import only where that brings it", async () => {
		const items = `${ONE} pub mod b { #[cfg(y)] pub use crate::a::T; #[cfg(not(y))] pub fn T() {} } use b::T;`;
		expect(await under(items)).toEqual(["::go", "a.K.go", "J.go"]);
	});

	const OPEN_ELSE = ["::go", "J.go", "::go"];
	it.each([
		["a function of std", "std::mem::drop", BY_CFG],
		["a macro of std", "std::println", BY_CFG],
		["a trait of std", "std::fmt::Debug", HIDDEN],
		["a struct of std", "std::rc::Rc", HIDDEN],
		["a module of std", "std::mem", HIDDEN],
		["a trait of a dependency", "anyhow::Context", HIDDEN],
		["a type of C", "std::ffi::c_int", HIDDEN],
		["a variant of std", "std::option::Option::None", HIDDEN],
		["a constant of std", "std::f64::consts::PI", BY_CFG],
		["a function with the name of a module", "std::alloc::alloc", BY_CFG],
		["a macro of a dependency", "anyhow::bail", OPEN_ELSE],
		["something of a dependency", "util::T", OPEN_ELSE],
	])(
		"is hidden by an import where that brings a type, and not %s",
		async (_n, path, want) => {
			const items = `${ONE} pub mod b { #[cfg(y)] pub struct T; #[cfg(not(y))] pub use ${path} as T; }`;
			const lines = "use a::*; use b::T;";
			const all = `${items} ${lines}`;
			expect(await callsUnder(all, "K.go();", ANYHOW)).toEqual(want);
			expect(await callsUnder(items, `${lines} K.go();`, ANYHOW)).toEqual(want);
		},
	);

	it.each([
		["a function of std", "std::mem::drop", LINKED],
		["another function of std", "std::fs::read", LINKED],
		["a constant of std", "std::f32::consts::E", LINKED],
		["a constant under the name of a type", "std::f32::MAX", LINKED],
		["a trait of std", "std::fmt::Debug", HIDDEN],
		["a primitive type", "std::primitive::bool", HIDDEN],
		["a type of C", "std::os::raw::c_int", HIDDEN],
		["an enum of C", "std::ffi::c_void", HIDDEN],
		["a variant of std", "std::cmp::Ordering::Less", HIDDEN],
		["what std is not known to have", "std::mem::other", OPEN],
		["a trait of a dependency", "anyhow::Context", HIDDEN],
		["a type of C from a dependency", "libc::c_int", OPEN],
		["something of a dependency", "util::T", OPEN],
	])("counts beside an import that brings %s", async (_n, path, want) => {
		const lines = `use a::*; use ${path} as T;`;
		const all = `${ONE} ${lines}`;
		expect(await callsUnder(all, "K.go();", ANYHOW)).toEqual(want);
		expect(await callsUnder(ONE, `${lines} K.go();`, ANYHOW)).toEqual(want);
	});

	it.each([
		["a function of std", "std::mem::drop", ["::go", "a.K.go", "J.go"]],
		["something of a dependency", "util::T", ["::go", "a.K.go", "::go"]],
	])(
		"is in scope through an import only where that does not bring %s",
		async (_n, path, want) => {
			const items = `${ONE} pub mod b { #[cfg(y)] pub use crate::a::T; #[cfg(not(y))] pub use ${path} as T; } use b::T;`;
			expect(await under(items)).toEqual(want);
		},
	);

	it("counts in a body beside another one of its name outside", async () => {
		expect(await under(`${ONE} ${OTHER} use b::*;`, "use a::*;")).toEqual(
			LINKED,
		);
		expect(await under(`${ONE} ${OTHER} use a::*;`, "use b::*;")).toEqual(
			LINKED,
		);
	});

	it("counts on sixteen ways, and leaves more of them open", async () => {
		/** Only the last way to the trait does not hide it. */
		const callWith = (count: number): Promise<string[]> => {
			const ways = Array.from(
				{ length: count },
				(_, i) =>
					`mod p${i} { pub use crate::m::*; struct U${i}; ${i < count - 1 ? "struct T;" : ""} } use p${i}::*;`,
			);
			return callsIn(
				`${ONE} mod m { pub use crate::a::*; } ${ways.join(" ")} fn run() { K.go(); }`,
			);
		};
		expect(await callWith(16)).toEqual(["a.K.go"]);
		expect(await callWith(17)).toEqual(["::go"]);
	});
});

describe("something of a body that cfg may leave out", () => {
	const B = "mod b { pub fn stay() {} }";
	const OUTER: [string, string, string?][] = [
		["one import", `${A} use a::go;`],
		[
			"two imports of functions with other names",
			`${A} ${B} #[cfg(x)] use a::go; #[cfg(not(x))] use b::stay as go;`,
			"::stay",
		],
		[
			"three imports",
			`${A} ${B} mod c { pub fn go() {} } #[cfg(x)] use a::go; #[cfg(all(not(x), y))] use b::stay as go; #[cfg(not(any(x, y)))] use c::go;`,
			"::stay",
		],
		[
			"an import of the repo or from outside",
			`${A} #[cfg(x)] use a::go; #[cfg(not(x))] use util::go;`,
		],
		[
			"a glob of the repo or of a dependency",
			`${A} #[cfg(x)] use a::*; #[cfg(not(x))] use util::*;`,
		],
		[
			"a function that a macro names",
			"macro_rules! def { ($i:ident) => { fn $i() {} } } def!(go); mod a { fn go() {} }",
		],
		[
			"a function in the call of a macro",
			"macro_rules! all { ($($t:tt)*) => { $($t)* } } all! { fn go() {} } mod a { fn go() {} }",
		],
		[
			"an import from a module that is not there",
			`${A} mod gone; use gone::go;`,
		],
		[
			"a glob in a macro of the repo",
			`${A} macro_rules! one { ($i:item) => { $i } } one! { #[cfg(x)] use a::*; }`,
		],
		[
			"a glob in a macro of a dependency",
			`${A} util::cfg_if! { if #[cfg(x)] { use a::*; } }`,
		],
		["a macro that is not read", `${A} util::mk!();`],
	];
	const INNER: [string, string][] = [
		["a variable", "#[cfg(z)] let go = 1; go();"],
		["a variable, in a closure", "#[cfg(z)] let go = 1; let f = || go();"],
		["a variable in a pattern", "#[cfg(z)] let (go, _) = (1, 2); go();"],
		["a function", "#[cfg(z)] fn go() {} go();"],
		["a function, in a block", "#[cfg(z)] fn go() {} { go(); }"],
		["a function, in a list", "#[cfg(z)] fn go() {} vec![go()];"],
		["a pattern of a macro", "let some!(go) = 1; go();"],
	];

	it.each(
		OUTER.flatMap(([outer, items, other]) =>
			INNER.map(([inner, body]) => ({ inner, outer, items, other, body })),
		),
	)(
		"leaves a call open: $inner before $outer",
		async ({ items, other, body }) => {
			const source = `macro_rules! some { ($p:ident) => { _ } } ${items} fn run() { ${body} }`;
			const { calls } = await analyze({
				"Cargo.toml": MANIFEST,
				"src/lib.rs": source,
			});
			const found = calls.filter((c) => c.from === "src/lib.rs::run");
			expect(new Set(found.map((c) => c.to))).toEqual(
				new Set(other ? ["::go", other] : ["::go"]),
			);
		},
	);

	it.each([
		["nothing", ""],
		["a function of another module", A],
		["a type", "struct go { a: u8 }"],
	])("is what a call means beside %s", async (_n, items) => {
		for (const body of ["let go = 1; go();", "fn go() {} go();"]) {
			const source = `${items} fn run() { #[cfg(z)] ${body} }`;
			expect(await callsIn(source)).toEqual(["none"]);
		}
	});

	const P = "pub struct P; impl P { pub fn hit() {} }";

	it.each([
		["a line behind a glob", "use a::*; #[cfg(z)] use b::go; go();"],
		["a line in a block", "use a::go; { #[cfg(z)] use b::go; go(); }"],
		["a glob in a block", "use a::*; { #[cfg(z)] use b::*; go(); }"],
		[
			"a line two blocks further in",
			"use a::go; { #[cfg(z)] use b::go; { #[cfg(z)] use b::*; go(); } }",
		],
		["a function in a block", "use a::go; { #[cfg(z)] use b::go; { go(); } }"],
	])("is one of two imports: %s", async (_n, body) => {
		const modules = `${A} ${A.replace("mod a", "mod b")}`;
		for (const [cfg, want] of [
			["", "::go"],
			["#[cfg(z)]", "b.go"],
			["#[cfg(not(z))]", "a.go"],
			["#[cfg(w)]", "::go"],
		])
			expect(await callsIn(`${modules} ${cfg} fn run() { ${body} }`)).toEqual([
				want,
			]);
	});

	it("is one of two imports of a type", async () => {
		const modules = `mod a { ${P} } mod b { ${P} }`;
		for (const [cfg, want] of [
			["", "::hit"],
			["#[cfg(z)]", "b.P.hit"],
			["#[cfg(not(z))]", "a.P.hit"],
		]) {
			const source = `${modules} ${cfg} fn run() { use a::*; #[cfg(z)] use b::P; P::hit(); }`;
			expect(await callsIn(source, "hit")).toEqual([want]);
		}
	});

	const BOTH = ["::go", "::stay"];

	it.each<[string, string, string[]]>([
		["a glob", "{ #[cfg(z)] use a::*; go(); }", BOTH],
		[
			"a glob beside one of a dependency",
			"{ #[cfg(z)] use a::*; #[cfg(not(z))] use util::*; go(); }",
			BOTH,
		],
		[
			"an import beside a glob of a dependency",
			"{ #[cfg(z)] use a::go; #[cfg(w)] use util::*; go(); }",
			BOTH,
		],
		[
			"a glob in the block between",
			"{ #[cfg(z)] use a::*; { use util::*; go(); } }",
			BOTH,
		],
		["nothing", "{ go(); }", ["src/lib.rs::b.stay"]],
		[
			"a glob of another module",
			"{ #[cfg(z)] use c::*; go(); }",
			["src/lib.rs::b.stay"],
		],
		[
			"a glob behind the call",
			"{ #[cfg(z)] use a::*; } go();",
			["src/lib.rs::b.stay"],
		],
		[
			"a glob in the same block",
			"#[cfg(z)] use util::*; use a::*; go();",
			["src/lib.rs::b.stay"],
		],
	])(
		"is what a call means beside a rename further out: %s",
		async (_n, body, want) => {
			const modules = `${A} ${B} mod c { pub fn other() {} } fn go() {}`;
			const { calls } = await analyze({
				"Cargo.toml": MANIFEST,
				"src/lib.rs": `${modules} fn run() { use b::stay as go; ${body} }`,
			});
			expect(calls.map(({ to }) => to).sort()).toEqual(want);
		},
	);

	it.each([
		[
			"an import of the repo or from outside",
			"#[cfg(x)] use a::P; #[cfg(not(x))] use util::P;",
			"::hit",
		],
		[
			"a glob of the repo or of a dependency",
			"#[cfg(x)] use a::*; #[cfg(not(x))] use util::*;",
			"::hit",
		],
		["an import", "use a::P;", "::hit"],
		["nothing", "", "b.P.hit"],
	])("may be another type than %s", async (_n, items, want) => {
		const source = `mod a { ${P} } mod b { ${P} } ${items} fn run() { #[cfg(z)] type P = b::P; P::hit(); }`;
		expect(await callsIn(source, "hit")).toEqual([want]);
	});

	it("keeps the type of a variable that hides nothing", async () => {
		const source =
			"struct X; impl X { fn go(&self) {} } fn other() {} fn run() { #[cfg(z)] let v = X; v.go(); }";
		expect(await callsIn(source)).toEqual(["X.go"]);
	});
});

describe("a cfg inside cfg_attr", () => {
	const gated = (attribute: string): string =>
		`#[${attribute}] mod util { pub fn go() {} }`;

	it.each([
		["one attribute", "cfg_attr(unix, cfg(windows))"],
		["several attributes", "cfg_attr(unix, allow(dead_code), cfg(windows))"],
		["a list in the condition", "cfg_attr(all(unix, test), cfg(windows),)"],
		["another cfg_attr", "cfg_attr(unix, cfg_attr(test, cfg(windows)))"],
		["a string", 'cfg_attr(unix, doc = "a, (b", cfg(windows))'],
		["comments", "cfg_attr /* a, b( */ (unix, // c\n cfg /* d */ (windows))"],
		["a comment in a cfg", "cfg /* a */ (windows)"],
	])("may leave an item out: %s", async (_n, attribute) => {
		const source = `${gated(attribute)} fn run() { util::go(); }`;
		expect(await callsIn(source)).toEqual(["::go"]);
	});

	it.each([
		["an attribute", "cfg_attr(unix, allow(dead_code))"],
		["a cfg for the documentation", "cfg_attr(docsrs, doc(cfg(windows)))"],
		["a cfg that always holds", "cfg_attr(unix, cfg(all()))"],
		["a condition that never holds", "cfg_attr(any(), cfg(windows))"],
	])("leaves no item out with %s", async (_n, attribute) => {
		const source = `${gated(attribute)} fn run() { util::go(); }`;
		expect(await callsIn(source)).toEqual(["util.go"]);
	});

	it.each([
		["the same", "cfg_attr(unix, cfg(windows))"],
		["the inner one", "cfg(windows)"],
		["the other half of the outer one", "cfg(not(unix))"],
	])("does not count under %s", async (_n, attribute) => {
		const item = gated("cfg_attr(unix, cfg(windows))");
		const source = `${item} #[${attribute}] fn run() { util::go(); }`;
		expect(await callsIn(source)).toEqual(["util.go"]);
	});

	it("leaves a method of an impl to the body of the trait", async () => {
		const source = `
pub struct X;
pub trait Save { fn save(&self) {} }
impl Save for X { #[cfg_attr(unix, cfg(windows))] fn save(&self) {} }
fn run(x: X) { x.save(); }`;
		expect(await callsIn(source, "save")).toEqual(["::save"]);
	});

	it.each(["cfg_attr(unix, cfg(windows))", "cfg(windows)"])(
		"counts at the start of a file and of a module: %s",
		async (attribute) => {
			const a = await analyze({
				"Cargo.toml": MANIFEST,
				"src/lib.rs": "mod util; fn run() { util::go(); }",
				"src/util.rs": `#![${attribute}]\npub fn go() {}`,
			});
			expect(targets(a, "src/lib.rs::run", "go")).toEqual(["::go"]);
			const inline = `mod util { #![${attribute}] pub fn go() {} }`;
			for (const [around, want] of [
				["", "::go"],
				[`#[${attribute}]`, "util.go"],
			])
				expect(
					await callsIn(`${inline} ${around} fn run() { util::go(); }`),
				).toEqual([want]);
		},
	);

	it("moves the parameters behind it", async () => {
		const source = `
pub struct X; impl X { pub fn go(&self) {} }
pub struct Y; impl Y { pub fn go(&self) {} }
fn both(#[cfg_attr(unix, cfg(windows))] a: fn(X), b: fn(Y)) {}
fn run() { both(|v| v.go()); }`;
		expect(await callsIn(source)).toEqual(["::go"]);
	});
});
