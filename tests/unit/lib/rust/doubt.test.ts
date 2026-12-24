import { describe, expect, it } from "vitest";
import { analyze, callsOf } from "../../../helpers/rust-analyze.js";

type Files = Record<string, string>;

const GO = "pub fn go() {}";
const DEP =
	'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\ndep = "1"\n';

describe("the files of inline modules of one name", () => {
	const both = (first: string, second: string, rest: string): string =>
		`#[cfg(x)] ${first} mod api { pub mod sub; pub fn own() { sub::go(); } } #[cfg(not(x))] ${second} mod api { pub mod sub; pub fn other() { sub::go(); } } ${rest}`;
	const paths = both('#[path = "win"]', '#[path = "unix"]', "");
	const files: Files = {
		"src/lib.rs": `${paths}pub fn run() { api::sub::go(); } #[cfg(x)] pub fn of_x() { api::sub::go(); }`,
		"src/win/sub.rs": GO,
		"src/unix/sub.rs": GO,
	};

	it("are those of the directory of each", async () => {
		const { imports } = await analyze(files);
		expect(imports.map((edge) => edge.to).sort()).toEqual([
			"src/unix/sub.rs",
			"src/win/sub.rs",
		]);
	});

	it.each([
		["run", "::go"],
		["of_x", "src/win/sub.rs::go"],
		["api.own", "src/win/sub.rs::go"],
		["api.other", "src/unix/sub.rs::go"],
	])("are told apart for a call in %s", async (caller, want) => {
		expect(await callsOf(files, `src/lib.rs::${caller}`, "go")).toEqual([want]);
	});

	it("are told apart where one of them has no path", async () => {
		const found = await callsOf(
			{
				"src/lib.rs": both(
					'#[path = "win"]',
					"",
					"pub fn run() { api::sub::go(); }",
				),
				"src/win/sub.rs": GO,
				"src/api/sub.rs": GO,
			},
			"src/lib.rs::run",
			"go",
		);
		expect(found).toEqual(["::go"]);
	});

	it("are told apart below another inline module", async () => {
		const deep = (dir: string, gate: string): string =>
			`#[cfg(${gate})] #[path = "${dir}"] pub mod a { pub mod b { pub mod sub; } }`;
		const found = {
			"src/lib.rs": `${deep("win", "x")} ${deep("unix", "not(x)")} pub fn run() { a::b::sub::go(); } #[cfg(x)] pub fn of_x() { a::b::sub::go(); }`,
			"src/win/b/sub.rs": GO,
			"src/unix/b/sub.rs": GO,
		};
		expect(await callsOf(found, "src/lib.rs::run", "go")).toEqual(["::go"]);
		expect(await callsOf(found, "src/lib.rs::of_x", "go")).toEqual([
			"src/win/b/sub.rs::go",
		]);
	});

	it("are told apart for a method", async () => {
		const found = await callsOf(
			{
				"src/lib.rs": `${paths} pub fn run() { api::sub::X::make(); }`,
				"src/win/sub.rs": "pub struct X; impl X { pub fn make() {} }",
				"src/unix/sub.rs": "pub struct X; impl X { pub fn make() {} }",
			},
			"src/lib.rs::run",
			"make",
		);
		expect(found).toEqual(["::make"]);
	});

	it.each([
		["the path of a cfg_attr", '#[cfg_attr(x, path = "win")]'],
		[
			"one path of each cfg_attr",
			'#[cfg_attr(x, path = "win")] #[cfg_attr(not(x), path = "api")]',
		],
	])("may be in either directory: %s", async (_n, attributes) => {
		const found = await callsOf(
			{
				"src/lib.rs": `${attributes} mod api { pub mod sub; } pub fn run() { api::sub::go(); }`,
				"src/win/sub.rs": GO,
				"src/api/sub.rs": GO,
			},
			"src/lib.rs::run",
			"go",
		);
		expect(found).toEqual(["::go"]);
	});

	it("are one where both have the same path", async () => {
		const found = await callsOf(
			{
				"src/lib.rs": both("", "", "pub fn run() { api::sub::go(); }"),
				"src/api/sub.rs": GO,
			},
			"src/lib.rs::run",
			"go",
		);
		expect(found).toEqual(["src/api/sub.rs::go"]);
	});
});

describe("a file that is several modules", () => {
	const twice = (a: string, b: string, more: Files = {}): Files => ({
		"src/lib.rs":
			'mod a; mod b; mod x { #[path = "../shared.rs"] mod of_a; use crate::a::*; } mod y { #[path = "../shared.rs"] mod of_b; use crate::b::*; }',
		"src/a.rs": a,
		"src/b.rs": b,
		"src/x/x.rs": "",
		"src/shared.rs": "use super::*; pub fn run() { go(); }",
		...more,
	});

	it.each<[string, Files]>([
		[
			"with a cfg that picks between two",
			twice(
				"#[cfg(x)] pub use crate::b::go; #[cfg(not(x))] pub fn go() {}",
				GO,
			),
		],
		[
			"with a macro that may define the name",
			twice("make!(go);", GO, {
				"src/lib.rs":
					'macro_rules! make { ($n:ident) => { pub fn $n() {} } } mod a; mod b; mod x { #[path = "../shared.rs"] mod of_a; use crate::a::*; } mod y { #[path = "../shared.rs"] mod of_b; use crate::b::*; }',
			}),
		],
		[
			"with a glob of a dependency",
			twice("pub use dep::*;", GO, { "Cargo.toml": DEP }),
		],
		[
			"with a glob of a module that is not in the repo",
			twice("mod generated; pub use generated::*;", GO),
		],
	])("leaves a name in doubt that one of them has: %s", async (_n, files) => {
		expect(await callsOf(files, "src/shared.rs::run", "go")).toEqual(["::go"]);
	});

	it("leaves a type in doubt that a macro makes in one of them", async () => {
		const files = twice(
			"make!(T);",
			"pub struct T; impl T { pub fn go() {} }",
			{
				"src/shared.rs": "use super::*; pub fn run() { T::go(); }",
			},
		);
		expect(await callsOf(files, "src/shared.rs::run", "go")).toEqual(["::go"]);
	});

	it.each<[string, Files]>([
		["has nothing of the name", twice("pub fn other() {}", GO)],
		["has the name for a module only", twice("pub mod go {}", GO)],
		[
			"has the name by an import of the same",
			twice("pub use crate::b::go;", GO),
		],
	])("links a name where one of them %s", async (_n, files) => {
		expect(await callsOf(files, "src/shared.rs::run", "go")).toEqual([
			"src/b.rs::go",
		]);
	});

	it("links a name that the other crate certainly lacks", async () => {
		const files = {
			"src/lib.rs": "pub mod part; pub mod own { pub fn go() {} }",
			"src/main.rs": "mod part; mod own {} fn main() {}",
			"src/part.rs": "pub fn run() { crate::own::go(); }",
		};
		expect(await callsOf(files, "src/part.rs::run", "go")).toEqual([
			"src/lib.rs::own.go",
		]);
	});

	it("links nothing where the other crate may have the module from a macro", async () => {
		const files = {
			"src/lib.rs": "pub mod part; pub mod own { pub fn go() {} }",
			"src/main.rs": "mod part; dep::make!(own); fn main() {}",
			"src/part.rs": "pub fn run() { crate::own::go(); }",
			"Cargo.toml": DEP,
		};
		expect(await callsOf(files, "src/part.rs::run", "go")).toEqual(["::go"]);
	});
});

describe("a module for each cfg", () => {
	const lib = (a: string): string =>
		`#[cfg(x)] #[path = "w.rs"] mod a; ${a} pub fn run() { a::go(); } #[cfg(x)] pub fn of_x() { a::go(); }`;

	it.each<[string, Files]>([
		[
			"a macro in the other",
			{
				"src/lib.rs": `macro_rules! make { ($n:ident) => { pub fn $n() {} } } ${lib("#[cfg(not(x))] mod a { make!(go); }")}`,
			},
		],
		[
			"a glob in the other",
			{
				"src/lib.rs": lib("#[cfg(not(x))] mod a { pub use dep::*; }"),
				"Cargo.toml": DEP,
			},
		],
		[
			"no file of the other",
			{ "src/lib.rs": lib('#[cfg(not(x))] #[path = "u.rs"] mod a;') },
		],
	])("may have the name: %s", async (_n, files) => {
		const all = { ...files, "src/w.rs": GO };
		expect(await callsOf(all, "src/lib.rs::run", "go")).toEqual(["::go"]);
		expect(await callsOf(all, "src/lib.rs::of_x", "go")).toEqual([
			"src/w.rs::go",
		]);
	});

	it("is one that certainly has no such name", async () => {
		const files = {
			"src/lib.rs": lib("#[cfg(not(x))] mod a { pub fn other() {} }"),
			"src/w.rs": GO,
		};
		expect(await callsOf(files, "src/lib.rs::run", "go")).toEqual([
			"src/w.rs::go",
		]);
	});
});

describe("two crates of one name", () => {
	const pkg = (name: string, rest = ""): string =>
		`[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${rest}`;
	const repo = (source: string): Files => ({
		"Cargo.toml": '[workspace]\nmembers = ["app", "util", "other"]\n',
		"app/Cargo.toml": pkg(
			"app",
			'[dependencies]\nutil = { path = "../util" }\nother = { path = "../other" }\nshort = { path = "../util", package = "util" }\ndep = "1"\nlibc = "1"\n',
		),
		"util/Cargo.toml": pkg("util"),
		"other/Cargo.toml": pkg("other"),
		"util/src/lib.rs": GO,
		"other/src/lib.rs": GO,
		"app/src/lib.rs": source,
	});
	const UTIL = "util/src/lib.rs::go";
	const OTHER = "other/src/lib.rs::go";
	const gated = "#[cfg(x)] extern crate other as util;";
	const body = "{ util::go(); }";

	it.each([
		["in the root", `${gated} pub fn run() ${body}`, "run", "::go"],
		["below", `${gated} mod m { pub fn run() ${body} }`, "m.run", "::go"],
		[
			"below, behind ::",
			`${gated} mod m { pub fn run() { ::util::go(); } }`,
			"m.run",
			"::go",
		],
		[
			"through a use line",
			`${gated} mod m { use util::go; pub fn run() { go(); } }`,
			"m.run",
			"::go",
		],
		[
			"under the cfg of the line",
			`${gated} mod m { #[cfg(x)] pub fn run() ${body} }`,
			"m.run",
			OTHER,
		],
		[
			"where the line is left out",
			`${gated} mod m { #[cfg(not(x))] pub fn run() ${body} }`,
			"m.run",
			UTIL,
		],
		[
			"with a renamed dependency",
			"#[cfg(x)] extern crate other as short; mod m { pub fn run() { short::go(); } }",
			"m.run",
			"::go",
		],
		[
			"with a line for each cfg",
			`${gated} #[cfg(not(x))] extern crate util; mod m { pub fn run() ${body} }`,
			"m.run",
			"::go",
		],
		[
			"with one of them outside the repo",
			`#[cfg(x)] extern crate dep as util; pub fn run() ${body}`,
			"run",
			"::go",
		],
		[
			"with the repo one under cfg",
			"#[cfg(x)] extern crate other as dep; mod m { pub fn run() { dep::go(); } }",
			"m.run",
			"::go",
		],
		[
			"with one line for all",
			`extern crate other as util; mod m { pub fn run() ${body} }`,
			"m.run",
			OTHER,
		],
		[
			"with a line that names the same crate",
			`#[cfg(x)] extern crate util; mod m { pub fn run() ${body} }`,
			"m.run",
			UTIL,
		],
		[
			"with a line that names the same crate, in the root",
			`#[cfg(x)] extern crate util; pub fn run() ${body}`,
			"run",
			UTIL,
		],
		[
			"with both outside the repo",
			"#[cfg(x)] extern crate dep as libc; pub fn run() { libc::go(); }",
			"run",
			"none",
		],
	])("are told apart %s", async (_n, source, caller, want) => {
		const found = await callsOf(
			repo(source),
			`app/src/lib.rs::${caller}`,
			"go",
		);
		expect(found).toEqual([want]);
	});
});

describe("a crate that has the name of a function of its own", () => {
	const pkg = (name: string, rest = ""): string =>
		`[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\ndep = "1"\n${rest}`;
	const repo = (library: string, source: string): Files => ({
		"Cargo.toml": '[workspace]\nmembers = ["app", "util"]\n',
		"app/Cargo.toml": pkg("app", 'util = { path = "../util" }\n'),
		"util/Cargo.toml": pkg("util"),
		"util/src/lib.rs": library,
		"app/src/lib.rs": source,
	});
	const BOTH = "use util::{util, go}; pub fn run() { util(); go(); }";
	const OWN = `pub fn util() {} ${GO}`;
	const goOf = (library: string, source: string): Promise<string[]> =>
		callsOf(repo(library, source), "app/src/lib.rs::run", "go");

	it.each([
		["one line", BOTH],
		["two lines", "use util::util; use util::go; pub fn run() { go(); }"],
		["the other order", "use util::go; use util::util; pub fn run() { go(); }"],
		["a glob", "use util::*; use util::util; pub fn run() { go(); }"],
		["lines in the body", "pub fn run() { use util::util; use util::go; go(); }"],
	])("is seen beside an import of the function: %s", async (_n, source) => {
		for (const macro of ["", "#[cfg(test)] dep::check! { fn a(b: u8) {} }"]) {
			const found = await goOf(`${macro} ${OWN}`, source);
			expect(found).toEqual(["util/src/lib.rs::go"]);
		}
	});

	it.each([
		["a macro that is given the name", `dep::make! { util } ${OWN}`],
		[
			"a macro that writes a module",
			`macro_rules! mk { () => { pub mod util { ${GO} } } } mk!(); ${OWN}`,
		],
		["a function under cfg", `dep::make!(); #[cfg(x)] pub fn util() {} ${GO}`],
		["no function", `dep::make!(); ${GO}`],
		["a module that is not there", `pub mod gone; pub use gone::*; ${OWN}`],
	])("may be hidden with %s", async (_n, library) => {
		expect(await goOf(library, BOTH)).toEqual(["::go"]);
	});
});

describe("what is outside the repo under every cfg", () => {
	const OWN = "pub struct Own; impl Own { pub fn new() {} }";
	const CORE = "#[cfg(not(x))] extern crate core as std;";
	const MAP = "use std::collections::HashMap;";

	it.each([
		[
			"a type of std, where the root names core so",
			`${CORE} #[cfg(x)] ${MAP} #[cfg(x)] pub fn run() { HashMap::new(); }`,
			"none",
		],
		[
			"such a type beside an item macro",
			`macro_rules! m { () => {} } m!(); ${CORE} #[cfg(x)] ${MAP} #[cfg(x)] pub fn run() { HashMap::new(); }`,
			"none",
		],
		[
			"one type for each cfg",
			"#[cfg(x)] use std::sync::Arc as P; #[cfg(not(x))] use dep::P; pub fn run() { P::new(); }",
			"none",
		],
		[
			"a module that a glob brings for one of them",
			"#[cfg(x)] mod a { pub mod sync { pub use std::sync::Arc as P; } } #[cfg(not(x))] mod a { pub use dep::*; } pub fn run() { a::sync::P::new(); }",
			"none",
		],
		[
			"one type for each cfg, where a repo trait has the name",
			"pub trait Make { fn new() {} } impl Make for dep::P {} #[cfg(x)] use std::sync::Arc as P; #[cfg(not(x))] use dep::P; pub fn run() { P::new(); }",
			"::new",
		],
		[
			"one type for each cfg, beside a macro that names it",
			"macro_rules! mk { ($n:ident) => { pub struct $n; impl $n { pub fn new() {} } } } mk!(P); #[cfg(x)] use dep::P; pub fn run() { P::new(); }",
			"::new",
		],
	])(
		"gives a row only where the repo may add to it: %s",
		async (_n, source, want) => {
			const files = { "src/lib.rs": `${OWN} ${source}`, "Cargo.toml": DEP };
			expect(await callsOf(files, "src/lib.rs::run", "new")).toEqual([want]);
		},
	);

	it("is not one type for a method", async () => {
		const files = {
			"src/lib.rs":
				"#[cfg(x)] use std::sync::Arc as P; #[cfg(not(x))] use dep::P; pub trait Hit { fn hit(&self) {} } impl Hit for dep::P {} pub fn run(p: P) { p.hit(); }",
			"Cargo.toml": DEP,
		};
		expect(await callsOf(files, "src/lib.rs::run", "hit")).toEqual(["::hit"]);
	});
});

describe("modules that no target has together", () => {
	const platform = (os: string, items: string): string =>
		`#[cfg(target_os = "${os}")] mod platform { ${items} }`;

	it("does not take that of another system for one that may be meant", async () => {
		const files = {
			"src/lib.rs": `${platform("macos", "pub use dep::*;")} ${platform("windows", GO)} ${platform("linux", "mod gone; pub use gone::*;")}
				#[cfg(target_os = "windows")] pub fn run() { platform::go(); }
				#[cfg(windows)] pub fn run_short() { platform::go(); }
				#[cfg(unix)] pub fn run_unix() { platform::go(); }
				#[cfg(target_arch = "x86")] pub fn run_any() { platform::go(); }`,
			"Cargo.toml": DEP,
		};
		const go = (caller: string): Promise<string[]> =>
			callsOf(files, `src/lib.rs::${caller}`, "go");
		expect(await go("run")).toEqual(["src/lib.rs::platform.go"]);
		expect(await go("run_short")).toEqual(["src/lib.rs::platform.go"]);
		expect(await go("run_unix")).toEqual(["::go"]);
		expect(await go("run_any")).toEqual(["::go"]);
	});
});

describe("a name of the module under cfg, beside a glob", () => {
	const caller = (body: string): string =>
		`pub fn run() { ${body} } #[cfg(x)] pub fn of_x() { ${body} }`;

	it.each([
		[
			"in front of a path",
			"use dep::*; #[cfg(x)] mod content { pub fn free() {} }",
			"content::free();",
			"content.free",
		],
		[
			"behind self",
			"use dep::*; #[cfg(x)] mod content { pub fn free() {} }",
			"self::content::free();",
			"content.free",
		],
		[
			"behind crate",
			"use dep::*; #[cfg(x)] mod content { pub fn free() {} }",
			"crate::content::free();",
			"content.free",
		],
		[
			"in the middle of a path",
			"mod a { pub use dep::*; #[cfg(x)] pub mod b { pub fn free() {} } }",
			"a::b::free();",
			"a.b.free",
		],
		[
			"for a type",
			"use dep::*; #[cfg(x)] pub struct T; #[cfg(x)] impl T { pub fn free() {} }",
			"T::free();",
			"T.free",
		],
		[
			"with a glob of a module that is not in the repo",
			"mod generated; use generated::*; #[cfg(x)] mod content { pub fn free() {} }",
			"content::free();",
			"content.free",
		],
		[
			"with a glob in the body",
			"mod a { pub mod content { pub fn free() {} } }",
			"use dep::*; #[cfg(x)] use crate::a::content; content::free();",
			"a.content.free",
		],
	])("is meant under that cfg only: %s", async (_n, items, body, want) => {
		const files = {
			"src/lib.rs": `${items} ${caller(body)}`,
			"Cargo.toml": DEP,
		};
		expect(await callsOf(files, "src/lib.rs::run", "free")).toEqual(["::free"]);
		expect(await callsOf(files, "src/lib.rs::of_x", "free")).toEqual([
			`src/lib.rs::${want}`,
		]);
	});

	it.each([
		[
			"in the module",
			"mod b { pub fn free() {} } use b::*; #[cfg(x)] fn free() {}",
			"free",
			"b.free",
		],
		[
			"by an import",
			"mod b { pub fn free() {} } mod c { pub fn free() {} } use b::*; #[cfg(x)] use c::free;",
			"c.free",
			"b.free",
		],
		[
			"in the module that the glob names",
			"mod b { pub fn free() {} } mod a { pub use crate::b::*; #[cfg(x)] pub fn free() {} } use a::*;",
			"a.free",
			"b.free",
		],
		[
			"behind two globs",
			"mod c { pub fn free() {} } mod b { pub use crate::c::*; } mod a { pub use crate::b::*; #[cfg(x)] pub fn free() {} } use a::*;",
			"a.free",
			"c.free",
		],
		[
			"in front of the variants of an enum",
			"enum E { free(), Other } use E::*; #[cfg(x)] fn free() {}",
			"free",
			"E.free",
		],
	])(
		"hides what a glob of the repo brings: %s",
		async (_n, items, own, other) => {
			const files = {
				"src/lib.rs": `${items} ${caller("free();")} #[cfg(not(x))] fn of_others() { free(); }`,
			};
			const free = (name: string): Promise<string[]> =>
				callsOf(files, `src/lib.rs::${name}`, "free");
			expect(await free("run")).toEqual(["::free"]);
			expect(await free("of_x")).toEqual([`src/lib.rs::${own}`]);
			expect(await free("of_others")).toEqual([`src/lib.rs::${other}`]);
		},
	);

	it("hides nothing of another glob", async () => {
		const files = {
			"src/lib.rs": `mod a { #[cfg(x)] pub fn free() {} } mod b { pub fn free() {} } use a::*; use b::*; ${caller("free();")}`,
		};
		expect(await callsOf(files, "src/lib.rs::of_x", "free")).toEqual([
			"::free",
		]);
	});

	// What is found under one `cfg` may come another way under the rest.
	it.each([
		[
			"a glob",
			"mod b { pub fn free() {} } #[cfg(x)] use b::free; #[cfg(y)] use dep::free; use dep::*;",
			"free",
			"::free",
		],
		[
			"the globs of another module",
			"mod b { pub fn free() {} } mod a { #[cfg(x)] pub use crate::b::free; #[cfg(y)] pub use dep::free; pub use dep::*; }",
			"a::free",
			"::free",
		],
		[
			"the prelude",
			"mod b { pub fn free() {} } #[cfg(x)] use b::free as drop; #[cfg(y)] use std::mem::drop;",
			"drop",
			"::free",
		],
		[
			"nothing else",
			"mod b { pub fn free() {} } #[cfg(x)] use b::free; #[cfg(y)] use dep::free;",
			"free",
			"src/lib.rs::b.free",
		],
	])(
		"counts what comes by %s though an import has it under another cfg",
		async (_n, items, path, want) => {
			const files = {
				"src/lib.rs": `${items} #[cfg(not(y))] fn run() { ${path}(1); }`,
				"Cargo.toml": DEP,
			};
			const { calls } = await analyze(files);
			expect(
				calls.filter((c) => c.from.endsWith("::run")).map((c) => c.to),
			).toEqual([want]);
		},
	);

	const ERROR = "pub struct Error; impl Error { pub fn free() {} }";

	// `use dep::Error;` may bring no more than a derive macro, and then the type is another one.
	it.each([
		["in front of a glob", "use dep::Error; use super::*;", "", "::free"],
		["in a body", "use super::*;", "use dep::Error;", "::free"],
		[
			"in front of a glob beside a macro",
			"use dep::Error; use super::*; dep::mk!(x);",
			"",
			"::free",
		],
		[
			"of std in front of a glob",
			"use std::fmt::Error; use super::*;",
			"",
			"none",
		],
		["of std in a body", "use super::*;", "use std::fmt::Error;", "none"],
		[
			"of std beside a macro that holds the name",
			"use std::fmt::Error; use super::*; dep::mk!(Error);",
			"",
			"none",
		],
		[
			"where only a macro holds the name too",
			"use dep::Error; dep::mk!(Error);",
			"",
			"none",
		],
		[
			"in a body where only a macro holds the name too",
			"dep::mk!(Error);",
			"use dep::Error;",
			"none",
		],
	])(
		"may be hidden by an import from outside: %s",
		async (_n, items, uses, want) => {
			const files = {
				"src/lib.rs": `${ERROR} mod user { ${items} pub fn run() { ${uses} Error::free(); } }`,
				"Cargo.toml": DEP,
			};
			expect(await callsOf(files, "src/lib.rs::user.run", "free")).toEqual([
				want,
			]);
		},
	);

	it("is never certain behind a glob in the body", async () => {
		const files = {
			"src/lib.rs": `#[cfg(x)] mod content { pub fn free() {} } ${caller("use dep::*; content::free();")}`,
			"Cargo.toml": DEP,
		};
		expect(await callsOf(files, "src/lib.rs::of_x", "free")).toEqual([
			"::free",
		]);
	});

	it("is meant under that cfg for an import too", async () => {
		const files = {
			"src/lib.rs":
				"mod a { pub use dep::*; #[cfg(x)] pub mod b { pub fn free() {} } } mod of_x { #[cfg(x)] use crate::a::b::free; #[cfg(x)] pub fn run() { free(); } } mod of_all { use crate::a::b::free; pub fn run() { free(); } }",
			"Cargo.toml": DEP,
		};
		expect(await callsOf(files, "src/lib.rs::of_x.run", "free")).toEqual([
			"src/lib.rs::a.b.free",
		]);
		expect(await callsOf(files, "src/lib.rs::of_all.run", "free")).toEqual([
			"::free",
		]);
	});
});
