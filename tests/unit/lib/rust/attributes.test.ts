import { describe, expect, it } from "vitest";
import {
	type Attribute,
	attributesIn,
} from "../../../../src/lib/rust/attributes.js";
import { callsOf } from "../../../helpers/rust-analyze.js";

const LIB = "src/lib.rs::";
const toml = (more: string): string =>
	`[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n${more}`;
const DEP = toml('[dependencies]\ndep = "1"\n');

const plain = (name: string, more: Partial<Attribute> = {}): Attribute => ({
	name,
	when: [],
	given: [],
	list: "",
	value: null,
	text: name,
	...more,
});

describe("an attribute", () => {
	it.each<[string, string, Attribute[]]>([
		["a word", "test", [plain("test")]],
		["a path", ":: tokio :: test", [plain("tokio::test")]],
		[
			"a path into the prelude",
			"::core::prelude::v1::test",
			[plain("test", { text: "core::prelude::v1::test" })],
		],
		[
			"a raw name",
			"r#cfg(x)",
			[plain("cfg", { given: ["x"], list: "x", text: "cfg(x)" })],
		],
		[
			"a list",
			"derive(Clone, /* a ) , */ dep::Ser, Fine<(u8, u8)>,)",
			[
				plain("derive", {
					given: ["Clone", "dep::Ser", "Fine<(u8,u8)>"],
					list: "Clone, /* a ) , */ dep::Ser, Fine<(u8, u8)>,",
					text: "derive(Clone,dep::Ser,Fine<(u8,u8)>,)",
				}),
			],
		],
		[
			"a value",
			'path = /* " */ r"a.rs" // "b.rs"',
			[plain("path", { value: "a.rs", text: 'path="a.rs"' })],
		],
		[
			"a value with an escape",
			'path = "a\\n"',
			[plain("path", { text: 'path="a\\n"' })],
		],
		[
			"attributes under cfg_attr",
			'cfg_attr(all(a, /* /* */ ) */ b), path = "a.rs", cfg_attr(c, cfg(d), test))',
			[
				plain("path", {
					value: "a.rs",
					text: 'path="a.rs"',
					when: ["cfg(all(a,b))"],
				}),
				plain("cfg", {
					given: ["d"],
					list: "d",
					text: "cfg(d)",
					when: ["cfg(all(a,b))", "cfg(c)"],
				}),
				plain("test", { when: ["cfg(all(a,b))", "cfg(c)"] }),
			],
		],
		["what is marked as unsafe", "unsafe(no_mangle)", [plain("no_mangle")]],
		["a cfg_attr that adds nothing", "cfg_attr(a)", []],
		["nothing", "", []],
	])("is read without what is around it: %s", (_name, text, want) => {
		expect(attributesIn(text)).toEqual(want);
	});

	it("is not read where cfg_attr is nested without end", () => {
		const deep = (n: number): string =>
			`${"cfg_attr(a, ".repeat(n)}cfg(b)${")".repeat(n)}`;
		expect(attributesIn(deep(3))).toMatchObject([{ name: "cfg" }]);
		expect(attributesIn(deep(5000))).toMatchObject([{ name: "cfg_attr" }]);
	});
});

/** `go` is there where `attribute` lets it be, and else that of the glob is meant. */
const pair = (attribute: string): string =>
	`mod other { pub fn go() {} }\nuse other::*;\n${attribute}\nfn go() {}\nfn run() { go(); }\n#[cfg(x)] fn of_x() { go(); }\n#[cfg(not(x))] fn of_none() { go(); }\n`;

describe("the condition of a cfg", () => {
	it.each([
		["a comment in a comment", "#[cfg(/* a /* b */ any() */ x)]"],
		["one in front of the list", "#[cfg /* ( /* ) */ */ (x)]"],
		["one in front of all", "#[/* a */ cfg(x)]"],
		["one to the end of the line", "#[cfg(x // /* , any()\n)]"],
		["a quote in a comment", '#[cfg(/* " */ x /* , any() " */)]'],
		["cfg_attr", "#[cfg_attr(all(), /* a /* b */ test, */ cfg(x))]"],
		["a raw name", "#[r#cfg(x)]"],
		["a raw name of the condition", "#[cfg(r#x)]"],
	])("is read with %s", async (_name, attribute) => {
		const files = { "src/lib.rs": pair(attribute) };
		expect(await callsOf(files, `${LIB}run`, "go")).toEqual(["::go"]);
		expect(await callsOf(files, `${LIB}of_x`, "go")).toEqual([`${LIB}go`]);
		expect(await callsOf(files, `${LIB}of_none`, "go")).toEqual([
			`${LIB}other.go`,
		]);
	});

	it.each([
		["#[cfg(true)]", "go"],
		["#[cfg(false)]", "other.go"],
		["#[cfg(not(false))]", "go"],
		["#[cfg(all(x, false))]", "other.go"],
		["#[cfg_attr(false, cfg(x))]", "go"],
		["#[cfg_attr(true, cfg(false))]", "other.go"],
	])("knows true and false: %s", async (attribute, want) => {
		const files = { "src/lib.rs": pair(attribute) };
		for (const caller of ["run", "of_x", "of_none"])
			expect(await callsOf(files, `${LIB}${caller}`, "go")).toEqual([
				`${LIB}${want}`,
			]);
	});

	it.each([
		["a raw string", 'k = r"x"', 'k = "x"', "go"],
		["a raw string with a quote", 'k = r#"x""#', 'k = r##"x""##', "go"],
		["a string with an escape", 'k = "\\x61"', 'k = "a"', null],
		["the same escape", 'k = "\\x61"', 'k = "\\x61"', "go"],
		["another string", 'k = "x"', 'k = "y"', null],
	])("compares strings: %s", async (_name, on, held, want) => {
		const files = {
			"src/lib.rs": `${pair(`#[cfg(${on})]`)}#[cfg(${held})] fn of_held() { go(); }`,
		};
		expect(await callsOf(files, `${LIB}of_held`, "go")).toEqual([
			want ? `${LIB}${want}` : "::go",
		]);
	});

	it("counts for a method and for an argument too", async () => {
		const gate = "#[cfg(/* a /* b */ any() */ x)]";
		const files = {
			"src/lib.rs": `struct X; ${gate} impl X { fn save(&self) {} } trait Save { fn save(&self) {} } impl Save for X {} fn run() { X.save(); }
struct A; struct B; trait T { fn hit(&self) {} } impl T for A {} impl T for B {} struct W<P>(P); impl W<A> { fn go(&self) {} } impl W<B> { fn go(&self) {} } fn make<P>(${gate} _: u8, p: P) -> W<P> { W(p) }
fn pick() { make(${gate} 1, A).go(); }`,
		};
		expect(await callsOf(files, `${LIB}run`, "save")).toEqual(["::save"]);
		expect(await callsOf(files, `${LIB}pick`, "go")).toEqual([`${LIB}W.go#0`]);
	});
});

describe("a derive", () => {
	/** `save` is that of the trait where `X` has got `Clone`, and else that of what `X` leads to. */
	const source = (attribute: string): string =>
		`trait Save { fn save(&self) {} } impl<T: Clone> Save for T {}\n${attribute}\nstruct X; impl std::ops::Deref for X { type Target = Y; fn deref(&self) -> &Y { &Y } }\nstruct Y; impl Y { fn save(&self) {} }\nfn run() { X.save(); }\n#[cfg(x)] fn of_x() { X.save(); }`;

	it.each([
		["a list", "#[derive(Clone)]"],
		["a comment with a bracket", "#[derive(/* a ) */ Clone)]"],
		["a comment in front of the list", "#[derive /* ( */ (Clone)]"],
		["its path", "#[core::prelude::v1::derive(Clone)]"],
		["the path of the trait", "#[derive(::core::clone::Clone)]"],
		["cfg_attr that always counts", "#[cfg_attr(all(), derive(Clone))]"],
		[
			"the second list of cfg_attr",
			"#[cfg_attr(all(), derive(Debug), derive(Clone))]",
		],
	])("is read from %s", async (_name, attribute) => {
		const files = { "src/lib.rs": source(attribute) };
		expect(await callsOf(files, `${LIB}run`, "save")).toEqual([
			`${LIB}Save.save`,
		]);
	});

	it.each(["#[derive(/* Clone */ Debug)]", '#[doc = "derive(Clone)"]'])(
		"is not read from a text: %s",
		async (attribute) => {
			const files = { "src/lib.rs": source(attribute) };
			expect(await callsOf(files, `${LIB}run`, "save")).toEqual([
				`${LIB}Y.save`,
			]);
		},
	);

	it("counts where its cfg_attr holds", async () => {
		const files = {
			"src/lib.rs": source("#[cfg_attr(x, derive(Clone))]"),
		};
		expect(await callsOf(files, `${LIB}run`, "save")).toEqual(["::save"]);
		expect(await callsOf(files, `${LIB}of_x`, "save")).toEqual([
			`${LIB}Save.save`,
		]);
	});
});

describe("the path of a module", () => {
	const files = (attributes: string): Record<string, string> => ({
		"src/lib.rs": `${attributes} mod m; fn run() { m::go(); } #[cfg(x)] fn of_x() { m::go(); } #[cfg(not(x))] fn of_none() { m::go(); }`,
		"src/m.rs": "pub fn go() {}",
		"src/a.rs": "pub fn go() {}",
		"src/b.rs": "pub fn go() {}",
	});

	it.each<[string, [string, string, string]]>([
		['#[path = "a.rs"]', ["a", "a", "a"]],
		['#[path = r"a.rs"]', ["a", "a", "a"]],
		['#[path = "a.rs"] #[path = "b.rs"]', ["a", "a", "a"]],
		['#[path = /* "b.rs" */ "a.rs"]', ["a", "a", "a"]],
		['#[cfg_attr(x, path = "a.rs")]', ["", "a", "m"]],
		['#[cfg_attr(x, doc = "path = \\"b.rs\\"")]', ["m", "m", "m"]],
		['#[cfg_attr(x, path = "a.rs")] #[path = "b.rs"]', ["", "a", "b"]],
		['#[cfg_attr(all(), path = "a.rs")] #[path = "b.rs"]', ["a", "a", "a"]],
		['#[path = "b.rs"] #[cfg_attr(x, path = "a.rs")]', ["b", "b", "b"]],
		[
			'#[cfg_attr(x, path = "a.rs")] #[cfg_attr(not(x), path = "b.rs")]',
			["", "a", "b"],
		],
		[
			'#[cfg_attr(x, path = "a.rs")] #[cfg_attr(all(), path = "b.rs")]',
			["", "a", "b"],
		],
		['#[cfg_attr(false, path = "a.rs")]', ["m", "m", "m"]],
	])("is the first one that is there: %s", async (attributes, want) => {
		const found = await Promise.all(
			["run", "of_x", "of_none"].map((caller) =>
				callsOf(files(attributes), `${LIB}${caller}`, "go"),
			),
		);
		expect(found).toEqual(
			want.map((name) => [name ? `src/${name}.rs::go` : "::go"]),
		);
	});

	// rustc rejects a build without a file, so there is none for the rest of the conditions.
	it.each<[string, Record<string, string>, [string, string, string]]>([
		['#[cfg_attr(x, path = "a.rs")]', {}, ["a", "a", "a"]],
		[
			'#[cfg_attr(x, path = "a.rs")] #[cfg_attr(y, path = "c.rs")]',
			{ "src/c.rs": "pub fn other() {}" },
			["a", "a", "a"],
		],
		[
			'#[cfg_attr(x, path = "a.rs")] #[cfg_attr(y, path = "b.rs")]',
			{},
			["", "a", "b"],
		],
		[
			'#[cfg_attr(x, path = "a.rs")]',
			{ "src/m/mod.rs": "pub fn go() {}" },
			["", "a", "m/mod"],
		],
		['#[cfg_attr(x, path = "gone.rs")]', {}, ["", "", ""]],
		[
			'#[cfg_attr(x, path = "a.rs")] #[cfg_attr(y, path = "gone.rs")]',
			{},
			["", "a", ""],
		],
	])(
		"is none where no other file is there: %s",
		async (attributes, more, want) => {
			const { "src/m.rs": _, ...rest } = files(attributes);
			const found = await Promise.all(
				["run", "of_x", "of_none"].map((caller) =>
					callsOf({ ...rest, ...more }, `${LIB}${caller}`, "go"),
				),
			);
			expect(found).toEqual(
				want.map((name) => [name ? `src/${name}.rs::go` : "::go"]),
			);
		},
	);

	it("stays open where the other file is there and is not read again", async () => {
		const found = await callsOf(
			{
				"src/lib.rs":
					'#[cfg_attr(x, path = "a.rs")] mod lib; fn run() { lib::go(); }',
				"src/a.rs": "pub fn go() {}",
			},
			`${LIB}run`,
			"go",
		);
		expect(found).toEqual(["::go"]);
	});

	it("tells the directories of an inline module apart", async () => {
		const inline = {
			"src/lib.rs":
				'#[cfg_attr(x, path = "one")] mod m { pub mod sub; } fn run() { m::sub::go(); } #[cfg(x)] fn of_x() { m::sub::go(); } #[cfg(not(x))] fn of_none() { m::sub::go(); }',
			"src/one/sub.rs": "pub fn go() { crate::m::sub::own(); } pub fn own() {}",
			"src/m/sub.rs": "pub fn go() {} pub fn own() {}",
		};
		expect(await callsOf(inline, `${LIB}run`, "go")).toEqual(["::go"]);
		expect(await callsOf(inline, `${LIB}of_x`, "go")).toEqual([
			"src/one/sub.rs::go",
		]);
		expect(await callsOf(inline, `${LIB}of_none`, "go")).toEqual([
			"src/m/sub.rs::go",
		]);
		expect(await callsOf(inline, "src/one/sub.rs::go", "own")).toEqual([
			"src/one/sub.rs::own",
		]);
	});

	it("is not followed where the directories multiply", async () => {
		const depth = 30;
		const open = Array.from(
			{ length: depth },
			(_, i) => `#[cfg_attr(x${i}, path = "p${i}")] pub mod m { `,
		).join("");
		const nested = {
			"src/lib.rs": `${open}pub mod sub;${"}".repeat(depth)} fn run() { ${"m::".repeat(depth)}sub::go(); }`,
			[`src/${"m/".repeat(depth)}sub.rs`]: "pub fn go() {}",
		};
		expect(await callsOf(nested, `${LIB}run`, "go")).toEqual(["::go"]);
	});
});

describe("no_std", () => {
	// The one of std takes `&self`, so it comes first where it is there.
	const source = (attribute: string): string =>
		`${attribute}\nstruct X; impl core::fmt::Display for X { fn fmt(&self, _: &mut core::fmt::Formatter<'_>) -> core::fmt::Result { Ok(()) } } trait Own { fn to_string(&mut self) {} } impl Own for X {}\nfn run() { let mut x = X; x.to_string(); }`;

	it.each([
		["#![no_std]", `${LIB}Own.to_string`],
		["#![no_std /* a */]", `${LIB}Own.to_string`],
		["#![/* a /* b */ */ no_std]", `${LIB}Own.to_string`],
		["#![cfg_attr(all(), no_std)]", `${LIB}Own.to_string`],
		["#![cfg_attr(not(test), no_std)]", "::to_string"],
		["#![cfg_attr(any(), no_std)]", "none"],
		['#![doc = "no_std"]', "none"],
		["#![allow(/* no_std */ dead_code)]", "none"],
	])("takes to_string out of the prelude: %s", async (attribute, want) => {
		const files = { "src/lib.rs": source(attribute) };
		expect(await callsOf(files, `${LIB}run`, "to_string")).toEqual([want]);
	});
});

describe("a test function", () => {
	/** `help` of the module is there under `test` only, and else that of the glob is meant. */
	const files = (
		attribute: string,
		more = "",
		manifest = toml(""),
	): Record<string, string> => ({
		"Cargo.toml": manifest,
		"src/lib.rs": `mod other { pub fn help() {} } use other::*; ${more} #[cfg(test)] fn help() {}\n${attribute} fn run() { help(); }`,
	});
	const helpOf = (all: Record<string, string>): Promise<string[]> =>
		callsOf(all, `${LIB}run`, "help");

	it.each([
		"#[test]",
		"#[bench]",
		"#[ test /* a */ ]",
		"#[test] #[should_panic]",
		"#[core::prelude::v1::test]",
		"#[::std::prelude::v1::test]",
		"#[cfg_attr(all(), test)]",
	])("sees what is there under test: %s", async (attribute) => {
		expect(await helpOf(files(attribute))).toEqual([`${LIB}help`]);
	});

	it.each([
		["another attribute", "#[tokio::test]", "", DEP],
		["a cfg_attr that may leave it out", "#[cfg_attr(x, test)]", "", DEP],
		["a test of another crate", "#[test]", "use dep::test;", DEP],
		["one under another name", "#[test]", "use dep::own as test;", DEP],
		["one that a glob may bring", "#[test]", "use dep::*;", DEP],
		[
			"one of the repo",
			"#[test]",
			"mod t { pub use dep::test; } use t::*;",
			DEP,
		],
		["no attribute", "", "", DEP],
	])("is not taken for one: %s", async (_name, attribute, more, manifest) => {
		expect(await helpOf(files(attribute, more, manifest))).toEqual(["::help"]);
	});

	it.each([
		["a module of that name", "mod test {}"],
		["a function of that name", "fn test() {}"],
		["a glob of the repo without one", "mod t { pub fn own() {} } use t::*;"],
	])("is one beside %s", async (_name, more) => {
		expect(await helpOf(files("#[test]", more))).toEqual([`${LIB}help`]);
	});

	it("may not be there itself", async () => {
		const source =
			"mod other { pub fn go() {} } use other::*; #[test] fn go() {}\nfn run() { go(); }\n#[test] fn first() { go(); }\n#[cfg(test)] mod tests { use super::*; fn all() { super::go(); } }";
		const all = { "src/lib.rs": source };
		expect(await callsOf(all, `${LIB}run`, "go")).toEqual(["::go"]);
		expect(await callsOf(all, `${LIB}first`, "go")).toEqual([`${LIB}go`]);
		expect(await callsOf(all, `${LIB}tests.all`, "go")).toEqual([`${LIB}go`]);
	});

	it("sees a method that is there under test", async () => {
		const source =
			"pub struct X; #[cfg(test)] impl X { fn save(&self) {} } trait Save { fn save(&self) {} } impl Save for X {} #[test] fn run() { X.save(); } fn normal() { X.save(); }";
		const all = { "src/lib.rs": source };
		expect(await callsOf(all, `${LIB}run`, "save")).toEqual([`${LIB}X.save`]);
		expect(await callsOf(all, `${LIB}normal`, "save")).toEqual(["::save"]);
	});
});

describe("a crate that is only built for tests", () => {
	const source =
		"mod other { pub fn help() {} } use other::*; #[cfg(test)] fn help() {} fn run() { help(); } #[cfg(not(test))] fn left_out() { help(); }";

	it.each(["tests/a.rs", "benches/a.rs"])("is under test: %s", async (file) => {
		const all = { "src/lib.rs": "", [file]: source };
		expect(await callsOf(all, `${file}::run`, "help")).toEqual([
			`${file}::help`,
		]);
	});

	it.each(["examples/a.rs", "src/bin/a.rs", "src/lib.rs", "build.rs"])(
		"is no other one: %s",
		async (file) => {
			const all = { "src/lib.rs": "", [file]: source };
			expect(await callsOf(all, `${file}::run`, "help")).toEqual(["::help"]);
		},
	);

	it("does not turn test on in the library", async () => {
		const all = {
			"src/lib.rs":
				"pub mod other { pub fn help() {} } pub use other::*; #[cfg(test)] pub fn help() {}",
			"tests/a.rs": "fn run() { fixture::help(); }",
		};
		expect(await callsOf(all, "tests/a.rs::run", "help")).not.toEqual([
			`${LIB}help`,
		]);
	});
});
