import { createRequire } from "node:module";
import { Language, Parser } from "web-tree-sitter";
import { beforeAll, describe, expect, it } from "vitest";
import { cpuTimer } from "../../../helpers/cpu-time.js";
import { analyze, targets } from "../../../helpers/rust-analyze.js";
import { blocksAround } from "../../../../src/lib/rust/blocks.js";
import { readCrates } from "../../../../src/lib/rust/cargo.js";
import {
	collectDeclarations,
	type Decl,
	type FileDecls,
} from "../../../../src/lib/rust/declarations.js";
import {
	buildModules,
	canSee,
	importEdges,
	outsideImports,
	PRELUDE_TRAITS,
	type Resolution,
	resolvePath,
	type Scope,
	setContainers,
	traitScope,
} from "../../../../src/lib/rust/modules.js";

let parser: Parser;
beforeAll(async () => {
	await Parser.init();
	const require = createRequire(import.meta.url);
	parser = new Parser();
	parser.setLanguage(
		await Language.load(
			require.resolve("tree-sitter-rust/tree-sitter-rust.wasm"),
		),
	);
});

type Files = Record<string, string>;

const pkg = (name: string, rest = ""): string =>
	`[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${rest}`;

function build(input: Files) {
	const hasManifest = Object.keys(input).some((f) => f.endsWith("Cargo.toml"));
	const contents = new Map(
		Object.entries(
			hasManifest ? input : { "Cargo.toml": pkg("fixture"), ...input },
		),
	);
	const files = new Map<string, FileDecls>();
	for (const [file, source] of contents) {
		if (file.endsWith(".rs"))
			files.set(file, collectDeclarations(file, source, parser.parse(source)!));
	}
	const graph = buildModules(
		readCrates(contents, new Set(contents.keys())),
		files,
	);
	return { graph, files };
}

/** `decls`: of the file, for the scope of the function whose body has its last `use` line. */
function scopeOf(file: string, modPath = "", decls?: FileDecls): Scope {
	const use = decls?.localUses.at(-1);
	return {
		file,
		modPath: modPath ? modPath.split(".") : [],
		locals: decls && use ? blocksAround(decls, use.node) : [],
	};
}

function print(resolution: Resolution): string {
	if (resolution.kind === "module") return resolution.file;
	if (resolution.kind !== "decls") return resolution.kind;
	const keys = new Set(resolution.decls.map((decl) => decl.key));
	return keys.size === 1 ? [...keys][0] : "ambiguous";
}

/** What `path` means in module `modPath` of `file`. */
function at(
	input: Files,
	file: string,
	path: string,
	modPath = "",
	ns: "type" | "value" = "value",
): string {
	const { graph } = build(input);
	return print(
		resolvePath(graph, scopeOf(file, modPath), path.split("::"), ns),
	);
}

/** The full path of an outside resolution, or what `print` gives. */
function full(input: Files, file: string, path: string, modPath = ""): string {
	const { graph } = build(input);
	const found = resolvePath(
		graph,
		scopeOf(file, modPath),
		path.split("::"),
		"type",
	);
	return found.kind === "outside" ? found.path.join("::") : print(found);
}

it.each([
	["plain", "src/a.rs", "mod a;"],
	["mod.rs", "src/a/mod.rs", "mod a;"],
	["path", "src/odd/x.rs", '#[path = "odd/x.rs"] mod a;'],
])("follows mod declarations: %s", (_n, file, decl) => {
	expect(
		at({ "src/lib.rs": decl, [file]: "pub fn f() {}" }, "src/lib.rs", "a::f"),
	).toBe(`${file}::f`);
});

it("resolves each kind of path", () => {
	const files: Files = {
		"Cargo.toml": pkg("app", '[dependencies]\ncore_lib = { path = "core" }\n'),
		"core/Cargo.toml": pkg("core_lib"),
		"core/src/lib.rs": "pub fn f() {}",
		"src/lib.rs": "mod a; pub fn top() {} pub fn imported() {}",
		"src/a/mod.rs": "pub mod b; pub fn side() {}",
		"src/a/b.rs": `use crate::imported; use crate::imported as y; use crate::a::{self, side};
			pub fn here() {}`,
	};
	const from = (path: string) => at(files, "src/a/b.rs", path);
	expect(from("crate::top")).toBe("src/lib.rs::top");
	expect(from("self::here")).toBe("src/a/b.rs::here");
	expect(from("super::side")).toBe("src/a/mod.rs::side");
	expect(from("super::super::top")).toBe("src/lib.rs::top");
	expect(from("core_lib::f")).toBe("core/src/lib.rs::f");
	expect(from("imported")).toBe("src/lib.rs::imported");
	expect(from("y")).toBe("src/lib.rs::imported");
	expect(from("a::side")).toBe("src/a/mod.rs::side");
	expect(from("side")).toBe("src/a/mod.rs::side");
	expect(from("::core_lib::f")).toBe("core/src/lib.rs::f");
	expect(from("std::mem::drop")).toBe("outside");
	expect(from("serde::x")).toBe("outside");
	expect(from("drop")).toBe("outside");
	expect(from("super::super::super::top")).toBe("unknown");
	expect(from("Self::here")).toBe("unknown");
	expect(from("T::make")).toBe("unknown");
	expect(from("mystery")).toBe("unknown");
	expect(from("crate::nope")).toBe("unknown");
	const fromModRs = (path: string) => at(files, "src/a/mod.rs", path);
	expect(fromModRs("super::top")).toBe("src/lib.rs::top");
	expect(fromModRs("self::side")).toBe("src/a/mod.rs::side");
	expect(fromModRs("b::here")).toBe("src/a/b.rs::here");
});

it("reads nested use lists", () => {
	const files: Files = {
		"src/lib.rs": `pub mod a {
				pub mod b { pub fn c() {} }
				pub trait D {}
			}
			mod user { use crate::a::{b::{self, c}, D as _}; }`,
	};
	expect(at(files, "src/lib.rs", "c", "user")).toBe("src/lib.rs::a.b.c");
	expect(at(files, "src/lib.rs", "b::c", "user")).toBe("src/lib.rs::a.b.c");
	expect(at(files, "src/lib.rs", "D", "user", "type")).toBe("unknown");
	const { graph, files: parsed } = build(files);
	const decl = parsed.get("src/lib.rs")!.decls.find((d) => d.name === "D")!;
	expect(traitScope(graph, scopeOf("src/lib.rs", "user"), { decl })).toBe("in");
});

it("resolves super from an inline module", () => {
	const files: Files = {
		"src/lib.rs": "mod a;",
		"src/a.rs": "pub fn f() {} mod m { fn t() { super::f() } }",
	};
	expect(at(files, "src/a.rs", "super::f", "m")).toBe("src/a.rs::f");
	expect(at(files, "src/a.rs", "self::f", "m")).toBe("unknown");
});

it("follows re-export chains and nested globs", () => {
	const files: Files = {
		"src/lib.rs": `mod store;
			mod chain { pub use self::middle::deep; pub mod middle { pub use crate::store::deep; } }
			pub use chain::deep as surfaced;
			mod prelude { pub use crate::inner::*; }
			mod inner { pub fn f() {} }
			use prelude::*;`,
		"src/store.rs": "pub fn deep() {}",
	};
	expect(at(files, "src/lib.rs", "surfaced")).toBe("src/store.rs::deep");
	expect(at(files, "src/lib.rs", "f")).toBe("src/lib.rs::inner.f");
	expect(at(files, "src/lib.rs", "crate::prelude::f")).toBe(
		"src/lib.rs::inner.f",
	);
});

it("stops on a cycle", () => {
	const files: Files = {
		"src/lib.rs": "mod a; mod b;",
		"src/a.rs": "pub use crate::b::*; pub use crate::b::gone as other;",
		"src/b.rs": "pub use crate::a::*; pub use crate::a::other as gone;",
	};
	expect(at(files, "src/lib.rs", "a::nope")).toBe("unknown");
	expect(at(files, "src/lib.rs", "a::other")).toBe("unknown");
});

it("follows a long chain of globs that branch", () => {
	const files: Files = { "src/lib.rs": "pub mod end { pub fn f() {} }" };
	let source = "";
	for (let n = 0; n < 40; n++) {
		const next = n === 39 ? "end" : `l${n + 1}`;
		const other = n === 39 ? "end" : `r${n + 1}`;
		for (const side of ["l", "r"])
			source += `pub mod ${side}${n} { pub use crate::${next}::*; pub use crate::${other}::*; }\n`;
	}
	files["src/lib.rs"] += source;
	expect(at(files, "src/lib.rs", "l0::f")).toBe("src/lib.rs::end.f");
});

it("lets an item win over a glob", () => {
	const files: Files = {
		"src/lib.rs": `mod other { pub fn f() {} pub fn g() {} }
			use other::*; use crate::more::f as g; mod more { pub fn f() {} }
			fn f() {}`,
	};
	expect(at(files, "src/lib.rs", "f")).toBe("src/lib.rs::f");
	expect(at(files, "src/lib.rs", "g")).toBe("src/lib.rs::more.f");
});

it("keeps two globs apart only when their targets differ", () => {
	const files: Files = {
		"src/lib.rs": `mod a { pub fn f() {} pub use crate::c::g; }
			mod b { pub fn f() {} pub use crate::c::g; }
			mod c { pub fn g() {} }
			use a::*; use b::*;`,
	};
	expect(at(files, "src/lib.rs", "f")).toBe("ambiguous");
	expect(at(files, "src/lib.rs", "g")).toBe("src/lib.rs::c.g");
});

it("brings through a glob only what the importing module may see", () => {
	const files: Files = {
		"src/lib.rs": `mod a { fn hidden() {} pub(crate) fn shown() {} pub(super) fn up() {}
				use crate::c::g; pub mod inner { use super::*; } }
			mod c { pub fn g() {} }
			use a::*;`,
	};
	expect(at(files, "src/lib.rs", "shown")).toBe("src/lib.rs::a.shown");
	expect(at(files, "src/lib.rs", "up")).toBe("src/lib.rs::a.up");
	expect(at(files, "src/lib.rs", "hidden")).toBe("unknown");
	expect(at(files, "src/lib.rs", "g")).toBe("unknown");
	expect(at(files, "src/lib.rs", "hidden", "a.inner")).toBe(
		"src/lib.rs::a.hidden",
	);
	expect(at(files, "src/lib.rs", "g", "a.inner")).toBe("src/lib.rs::c.g");
});

it("re-exports a whole module and crate-wide names", () => {
	const files: Files = {
		"src/lib.rs": `mod inner { pub fn f() {} }
			pub use inner as outer;
			pub(crate) use inner::f as wide;
			mod user {}`,
	};
	expect(at(files, "src/lib.rs", "outer::f")).toBe("src/lib.rs::inner.f");
	expect(at(files, "src/lib.rs", "crate::wide", "user")).toBe(
		"src/lib.rs::inner.f",
	);
});

it("follows extern crate, also as a crate-wide name", () => {
	const files: Files = {
		"Cargo.toml": pkg("app", '[dependencies]\ndep = { path = "dep" }\n'),
		"dep/Cargo.toml": pkg("dep"),
		"dep/src/lib.rs": "pub fn f() {}",
		"src/lib.rs":
			"extern crate dep as other; extern crate self as me; mod m; pub fn top() {}",
		"src/m.rs": "",
	};
	expect(at(files, "src/m.rs", "other::f")).toBe("dep/src/lib.rs::f");
	expect(at(files, "src/m.rs", "::dep::f")).toBe("dep/src/lib.rs::f");
	expect(at(files, "src/lib.rs", "me::top")).toBe("src/lib.rs::top");
});

it("reads edition 2015 use paths from the crate root", () => {
	const files: Files = {
		"Cargo.toml": '[package]\nname = "old"\nversion = "0.1.0"\n',
		"src/lib.rs": "pub mod a { pub fn f() {} } pub mod b { use a::f; }",
	};
	expect(at(files, "src/lib.rs", "f", "b")).toBe("src/lib.rs::a.f");
	expect(at(files, "src/lib.rs", "::a::f", "b")).toBe("src/lib.rs::a.f");
});

it("lets a local module hide a std name", () => {
	const files: Files = {
		"src/lib.rs": "mod core { pub fn f() {} } mod std {}",
	};
	expect(at(files, "src/lib.rs", "core::f")).toBe("src/lib.rs::core.f");
	expect(at(files, "src/lib.rs", "std::mem::drop")).toBe("unknown");
	expect(at(files, "src/lib.rs", "::core::mem::drop")).toBe("outside");
});

it.each([
	["a plain file", "src/a.rs", "src/a/inner/x.rs"],
	["a mod.rs", "src/a/mod.rs", "src/a/inner/x.rs"],
])("follows #[path] inside an inline module of %s", (_n, file, target) => {
	const files: Files = {
		"src/lib.rs": "mod a;",
		[file]: 'pub mod inner { #[path = "x.rs"] pub mod y; }',
		[target]: "pub fn f() {}",
	};
	expect(at(files, "src/lib.rs", "a::inner::y::f")).toBe(`${target}::f`);
});

it.each([
	[
		"#[path] of a plain file",
		"src/a.rs",
		'#[path = "x.rs"] pub mod y;',
		"src/x.rs",
	],
	["mod of a plain file", "src/a.rs", "pub mod y;", "src/a/y.rs"],
	["mod of a mod.rs", "src/a/mod.rs", "pub mod y;", "src/a/y.rs"],
	[
		"#[path] on an inline module",
		"src/a.rs",
		'#[path = "d"] pub mod m { pub mod y; }',
		"src/d/y.rs",
	],
])("finds the file of a nested module: %s", (_n, file, decl, target) => {
	const path = decl.includes("mod m") ? "a::m::y::f" : "a::y::f";
	expect(
		at(
			{ "src/lib.rs": "mod a;", [file]: decl, [target]: "pub fn f() {}" },
			"src/lib.rs",
			path,
		),
	).toBe(`${target}::f`);
});

it("reads both modules that cfg chooses between", () => {
	const files: Files = {
		"src/lib.rs": `#[cfg(windows)] #[path = "w.rs"] mod imp;
			#[cfg(unix)] #[path = "u.rs"] mod imp;
			#[cfg_attr(windows, path = "v.rs")] mod other;`,
		"src/w.rs": "pub fn f() {} pub fn only() {}",
		"src/u.rs": "pub fn f() {}",
		"src/v.rs": "pub fn g() {} pub fn v() {}",
		"src/other.rs": "pub fn g() {}",
	};
	expect(at(files, "src/lib.rs", "imp::f")).toBe("ambiguous");
	expect(at(files, "src/lib.rs", "imp::only")).toBe("src/w.rs::only");
	expect(at(files, "src/lib.rs", "other::g")).toBe("ambiguous");
	expect(at(files, "src/lib.rs", "other::v")).toBe("src/v.rs::v");
});

it("adds what a glob brings to an import under cfg", () => {
	const files: Files = {
		"src/lib.rs": `mod a { pub fn f() {} } mod b { pub fn f() {} }
			#[cfg(test)] use a::f; use b::*;
			#[cfg(test)] mod tests { use crate::a::f; use crate::b::*; }`,
	};
	expect(at(files, "src/lib.rs", "f")).toBe("ambiguous");
	expect(at(files, "src/lib.rs", "f", "tests")).toBe("src/lib.rs::a.f");
});

it("reads a file that a crate reaches twice and a file that declares itself", () => {
	const files: Files = {
		"src/lib.rs":
			'mod a; #[path = "a.rs"] mod b; #[path = "lib.rs"] mod again;',
		"src/a.rs": "pub fn f() {}",
	};
	expect(at(files, "src/a.rs", "self::f")).toBe("src/a.rs::f");
	expect(at(files, "src/lib.rs", "b::f")).toBe("src/a.rs::f");
});

it("resolves enum variants and associated functions", () => {
	const files: Files = {
		"src/lib.rs": `mod store; mod user {
				use crate::store::Shape::*; use crate::store::Store as S; use crate::store::{self, Alias};
			}`,
		"src/store.rs": `pub enum Shape { Dot, Line(u8) }
			pub struct Store; pub type Alias = Store;
			pub struct Named { a: u8 }
			impl Store { pub fn open() -> Self { Store } fn secret() {} pub const MAX: u8 = 1; }
			pub trait Port { fn send(); }`,
	};
	const from = (path: string) => at(files, "src/lib.rs", path, "user");
	expect(from("Dot")).toBe("src/store.rs::Shape.Dot");
	expect(from("crate::store::Shape::Dot")).toBe("src/store.rs::Shape.Dot");
	expect(from("S::open")).toBe("src/store.rs::Store.open");
	expect(from("Alias::open")).toBe("src/store.rs::Store.open");
	expect(from("store::Store::open")).toBe("src/store.rs::Store.open");
	expect(from("store::Store::MAX")).toBe("src/store.rs::Store.MAX");
	expect(from("store::Store::secret")).toBe("unknown");
	expect(from("store::Store::nope")).toBe("unknown");
	expect(from("store::Port::send")).toBe("src/store.rs::Port.send");
	expect(from("store::Store")).toBe("src/store.rs::Store");
	expect(from("store::Named")).toBe("unknown");
	expect(at(files, "src/lib.rs", "store::Named", "user", "type")).toBe(
		"src/store.rs::Named",
	);
});

it("resolves a body with many use lines quickly", () => {
	let uses = "use crate::m0 as a0;";
	for (let n = 1; n < 30; n++) uses += `use a${n - 1}::next as a${n};`;
	let modules = "pub mod m29 { pub fn f() {} }";
	for (let n = 28; n >= 0; n--)
		modules += `pub mod m${n} { pub use crate::m${n + 1} as next; }`;
	const spent = cpuTimer();
	expect(inBody(`${modules} fn t() { ${uses} }`, "a29::f")).toBe(
		"src/lib.rs::m29.f",
	);
	expect(spent()).toBeLessThan(2000);
});

it("stops on aliases that stand for each other", () => {
	const files: Files = {
		"src/lib.rs":
			"type A = B::C; type B = A::D; type E = E; type F = F::G; impl A { fn f() {} }",
	};
	expect(at(files, "src/lib.rs", "A::f")).toBe("unknown");
	expect(at(files, "src/lib.rs", "E::f")).toBe("unknown");
	expect(at(files, "src/lib.rs", "F::f")).toBe("unknown");
});

it("brings only the variants through a glob of an enum", () => {
	const files: Files = {
		"src/lib.rs": `mod a { pub enum Shape { Dot } impl Shape { pub fn helper() {} } }
			use a::Shape::*;
			fn t() { use crate::a::Shape::*; }`,
	};
	expect(at(files, "src/lib.rs", "Dot")).toBe("src/lib.rs::a.Shape.Dot");
	expect(at(files, "src/lib.rs", "helper")).toBe("unknown");
	const { graph, files: parsed } = build(files);
	const scope = scopeOf("src/lib.rs", "", parsed.get("src/lib.rs"));
	expect(print(resolvePath(graph, scope, ["helper"], "value"))).toBe("unknown");
});

it("keeps the type and the value namespace apart", () => {
	const files: Files = {
		"src/lib.rs": `mod a { pub struct thing {} } mod b { pub fn thing() {} }
			use a::*; use b::*; macro_rules! mac { () => {} }`,
	};
	expect(at(files, "src/lib.rs", "thing")).toBe("src/lib.rs::b.thing");
	expect(at(files, "src/lib.rs", "thing", "", "type")).toBe(
		"src/lib.rs::a.thing",
	);
	expect(at(files, "src/lib.rs", "mac")).toBe("unknown");
});

it("reads the imports of a function body before the module's", () => {
	const source = `mod a { pub fn f() {} } mod b { pub fn f() {} pub fn g() {} }
		use a::f;
		fn t() { use b::f; use b::*; f(); g(); }`;
	const { graph, files } = build({ "src/lib.rs": source });
	const scope = scopeOf("src/lib.rs", "", files.get("src/lib.rs"));
	const from = (name: string) =>
		print(resolvePath(graph, scope, [name], "value"));
	expect(from("f")).toBe("src/lib.rs::b.f");
	expect(from("g")).toBe("src/lib.rs::b.g");
});

it.each([
	["a glob that does not resolve", "use crate::nope::*;"],
	["an import that does not resolve", "use crate::nope as serde;"],
	["a macro that may define items", "make_items!();"],
])("says unknown, not outside, after %s", (_n, source) => {
	expect(at({ "src/lib.rs": source }, "src/lib.rs", "serde::x")).toBe(
		"unknown",
	);
});

it("gives the full path of what leaves the repo", () => {
	const files: Files = {
		"Cargo.toml": pkg(
			"app",
			'[dependencies]\nrenamed = { package = "real-name", version = "1" }\n',
		),
		"src/lib.rs":
			"mod a { pub use std::fmt; pub use dep::prelude::*; } use a::fmt as f; use renamed::Thing;",
	};
	expect(full(files, "src/lib.rs", "f::Display")).toBe("std::fmt::Display");
	expect(full(files, "src/lib.rs", "a::Bar")).toBe("dep::prelude::Bar");
	expect(full(files, "src/lib.rs", "Thing")).toBe("real_name::Thing");
	expect(full(files, "src/lib.rs", "Vec")).toBe("std::vec::Vec");
});

it("says unknown for a declared crate that has no usable root", () => {
	const files: Files = {
		"Cargo.toml": pkg("app", '[dependencies]\ngone = { path = "gone" }\n'),
		"gone/Cargo.toml": pkg("gone"),
		"src/lib.rs": "extern crate gone as other; mod m {}",
	};
	expect(at(files, "src/lib.rs", "gone::f")).toBe("unknown");
	expect(at(files, "src/lib.rs", "other::f")).toBe("unknown");
	expect(at(files, "src/lib.rs", "other::f", "m")).toBe("unknown");
});

it("settles each meaning of the imports of a ring of globs", () => {
	// The private import of the next module hides nothing, so as a value the name can only come from `dep`.
	const ring = [
		["a", "b"],
		["b", "c"],
		["c", "a"],
	].map(
		([here, next]) =>
			`mod ${here} { use crate::via_${next}::Named; } mod via_${here} { pub use dep::*; pub use crate::store::*; pub use crate::${here}::*; }`,
	);
	const files: Files = {
		"Cargo.toml": pkg("app", '[dependencies]\ndep = "1"\n'),
		"src/lib.rs": `mod store { pub struct Named { a: u8 } } ${ring.join("\n")}`,
	};
	for (const module of ["a", "b", "c"]) {
		expect(at(files, "src/lib.rs", "Named", module, "type")).toBe(
			"src/lib.rs::store.Named",
		);
		expect(at(files, "src/lib.rs", "Named", module)).toBe("outside");
	}
});

const LOUD_FILES = (scope: string, edition: string): Files => ({
	"Cargo.toml": pkg("app", '[dependencies]\ndep = "1"\n').replace(
		"2021",
		edition,
	),
	"src/lib.rs": `mod ext; ${scope}`,
	"src/ext.rs": "pub trait Loud {}",
});

it.each([
	["declared there", "trait Here {}", "Here", "in"],
	["imported", "use crate::ext::Loud;", "crate::ext::Loud", "in"],
	["imported as _", "use crate::ext::Loud as _;", "crate::ext::Loud", "in"],
	["repo glob", "use crate::ext::*;", "crate::ext::Loud", "in"],
	[
		"parent's import, scope in mod tests",
		"use crate::ext::Loud; mod tests { use super::*; }",
		"crate::ext::Loud",
		"in",
	],
	["not imported", "", "crate::ext::Loud", "out"],
	[
		"a glob from another crate cannot bring a repo trait",
		"use dep::prelude::*;",
		"crate::ext::Loud",
		"out",
	],
	[
		"an import that does not resolve",
		"use crate::nope::Loud;",
		"crate::ext::Loud",
		"unknown",
	],
	["prelude", "", "std::clone::Clone", "in"],
	["not in the prelude", "", "std::ops::DerefMut", "out"],
	["later prelude, edition 2018", "", "std::convert::TryInto", "out", "2018"],
	["later prelude, edition 2021", "", "std::future::IntoFuture", "out"],
	["prelude of edition 2024", "", "std::future::IntoFuture", "in", "2024"],
	["std import", "use core::ops::DerefMut;", "std::ops::DerefMut", "in"],
	[
		"the other trait with that name",
		"use std::fmt::Write;",
		"std::io::Write",
		"out",
	],
	["std glob", "use std::io::prelude::*;", "std::io::Write", "unknown"],
	[
		"std trait after an outside glob",
		"use dep::prelude::*;",
		"std::io::Read",
		"unknown",
	],
	["dependency's trait", "use dep::Bar;", "dep::Bar", "in"],
	["same name, other path", "use dep::prelude::Bar;", "dep::Bar", "unknown"],
])(
	"knows whether a trait is in scope: %s",
	(_n, scope, trait, want, edition = "2021") => {
		const { graph, files } = build(LOUD_FILES(scope, edition));
		const path = trait.split("::");
		const decl = [...files.values()]
			.flatMap((f) => f.decls)
			.find((d) => d.kind === "interface" && d.name === path.at(-1));
		const inTests = scope.includes("mod tests") ? "tests" : "";
		expect(
			traitScope(
				graph,
				scopeOf("src/lib.rs", inTests),
				decl && path[0] !== "std" && path[0] !== "dep" ? { decl } : { path },
			),
		).toBe(want);
	},
);

it.each([
	["an import under cfg", "#[cfg(windows)] use crate::ext::Loud;", "unknown"],
	[
		"a glob that a local item shadows",
		"use crate::ext::*; struct Loud;",
		"out",
	],
])("is careful with a trait: %s", (_n, scope, want) => {
	const { graph, files } = build(LOUD_FILES(scope, "2021"));
	const decl = files.get("src/ext.rs")!.decls[0];
	expect(traitScope(graph, scopeOf("src/lib.rs"), { decl })).toBe(want);
});

it("leaves ToString out of the prelude of a no_std crate", () => {
	const { graph } = build({ "src/lib.rs": "#![no_std]\n" });
	const trait = (path: string) =>
		traitScope(graph, scopeOf("src/lib.rs"), { path: path.split("::") });
	expect(trait("std::string::ToString")).toBe("out");
	expect(trait("std::clone::Clone")).toBe("in");
});

it("lists the prelude traits by edition", () => {
	const since = (edition: string) =>
		[...PRELUDE_TRAITS].filter(([, e]) => e === edition).map(([n]) => n);
	expect(since("2015")).toHaveLength(29);
	expect(since("2021")).toEqual(["TryInto", "TryFrom", "FromIterator"]);
	expect(since("2024")).toEqual(["Future", "IntoFuture"]);
});

it.each([
	["pub", "pub", "crate", true],
	["private, same module", "", "crate::a::b", true],
	["private, inside it", "", "crate::a::b::c", true],
	["private, parent", "", "crate::a", false],
	["pub(super), parent", "pub(super)", "crate::a", true],
	["pub(super), sibling of the parent", "pub(super)", "crate::x", false],
	["pub(crate)", "pub(crate)", "crate::x", true],
	["pub(crate), other crate", "pub(crate)", "src/main.rs", false],
	["pub(in crate::a)", "pub(in crate::a)", "crate::a::y", true],
])("knows who can see an item: %s", (_n, visibility, from, want) => {
	const { graph, files } = build({
		"src/lib.rs": `mod a { pub mod b { ${visibility} fn f() {} pub mod c {} } pub mod y {} } mod x {}`,
		"src/main.rs": "",
	});
	const item = files.get("src/lib.rs")!.decls.find((d) => d.name === "f")!;
	const scope = from.endsWith(".rs")
		? scopeOf(from)
		: scopeOf("src/lib.rs", from.split("::").slice(1).join("."));
	expect(canSee(graph, scope, item)).toBe(want);
});

it("lists the imports that leave the repo", () => {
	const { graph } = build({
		"src/lib.rs": `mod all; use anyhow::Context; use crate::all::*; use crate::nope::X;
			mod nope {} mod tests { use super::*; }`,
		"src/all.rs": "pub use dep::prelude::*; pub use std::fmt::Write;",
	});
	expect(outsideImports(graph, scopeOf("src/lib.rs", "tests"))).toEqual([
		{ path: ["anyhow", "Context"], glob: false },
		{ path: ["dep", "prelude"], glob: true },
		{ path: ["std", "fmt", "Write"], glob: false },
		null,
	]);
});

const edges = (input: Files): string[] =>
	importEdges(build(input).graph)
		.map((edge) => `${edge.from} -> ${edge.to}`)
		.sort();

it("points an import at the named module", () => {
	expect(
		edges({
			"src/lib.rs": `pub mod store; mod user;
				pub mod prelude { pub use crate::store::Store; }
				use crate::prelude::Store;`,
			"src/store/mod.rs": "pub struct Store;",
			"src/user.rs": "use crate::prelude::Store;",
		}),
	).toEqual([
		"src/lib.rs -> src/store/mod.rs",
		"src/lib.rs -> src/user.rs",
		"src/user.rs -> src/lib.rs",
	]);
});

it("gives an edge for an import inside a function", () => {
	expect(
		edges({
			"src/lib.rs": "mod a; mod b;",
			"src/a.rs": "fn t() { use crate::b::f; }",
			"src/b.rs": "pub fn f() {}",
		}),
	).toContain("src/a.rs -> src/b.rs");
});

it.each([
	["an import of the parent", "use super::*; use parser::parse;"],
	["a use in a function body", "use super::*; fn t() { use parser::parse; }"],
	["two uses in one body", "fn t() { use super::*; use parser::parse; }"],
])("gives an edge through an imported name: %s", (_n, source) => {
	expect(
		edges({
			"src/lib.rs": "mod parser; mod tests;",
			"src/parser.rs": "pub fn parse() {}",
			"src/tests.rs": source,
		}),
	).toContain("src/tests.rs -> src/parser.rs");
});

it.each([
	["module level", "use crate::store; use store::disk::Disk;"],
	["a function body", "use crate::store; fn t() { use store::disk::Disk; }"],
])("gives an edge below an imported module: %s", (_n, source) => {
	expect(
		edges({
			"src/lib.rs": "mod store; mod user;",
			"src/store/mod.rs": "pub mod disk;",
			"src/store/disk.rs": "pub struct Disk;",
			"src/user.rs": source,
		}),
	).toContain("src/user.rs -> src/store/disk.rs");
});

const SUB = "pub mod sub { pub fn go() {} }";
const SUB_AGAIN = "pub use crate::other::sub;";

it.each<[string, string, string, string, string[]]>([
	["a re-export", "sub::go", SUB, SUB_AGAIN, ["a", "b"]],
	["a re-export in the first", "sub::go", SUB_AGAIN, SUB, ["a", "b"]],
	["a re-export in both", "sub::go", SUB_AGAIN, SUB_AGAIN, ["a", "b"]],
	["a module in both", "sub::go", SUB, SUB, ["a", "b"]],
	["a glob", "sub::go", SUB, "pub use crate::other::*;", ["a", "b"]],
	["a glob of a crate", "sub::go", SUB, "pub use dep::*;", ["a", "b"]],
	["an import of a crate", "sub::go", SUB, "pub use dep::sub;", ["a", "b"]],
	["a macro of a crate", "sub::go", SUB, "dep::make!();", ["a", "b"]],
	["an enum", "sub::go", SUB, "pub enum sub { go }", ["a", "b"]],
	["the last name", "sub", SUB, SUB_AGAIN, ["a", "b"]],
	["a function as the last name", "sub", SUB, "pub fn sub() {}", ["a", "b"]],
	[
		"a macro as the last name",
		"sub",
		SUB,
		"macro_rules! sub { () => {} } pub(crate) use sub;",
		["a", "b"],
	],
	["a glob of the path", "sub::*", SUB, SUB_AGAIN, ["a", "b"]],
	[
		"a file below the first",
		"sub::deep::go",
		"pub mod sub;",
		SUB_AGAIN,
		["b", "sub"],
	],
	[
		"a re-export below a module",
		"sub::deep::go",
		"pub mod sub;",
		"pub mod sub { pub use crate::other::sub::deep; }",
		["b", "sub"],
	],
	["a private import", "sub::go", SUB, "use crate::other::sub;", ["a", "b"]],
	["a private module", "sub::go", SUB, "mod sub { fn go() {} }", ["a", "b"]],
	["a function before the last name", "sub::go", SUB, "fn sub() {}", ["a"]],
	["a function before a glob", "sub::*", SUB, "pub fn sub() {}", ["a"]],
	["a function beside self", "sub::{self}", SUB, "pub fn sub() {}", ["a"]],
	["nothing of the name", "sub::go", SUB, "", ["a"]],
	["nothing of the last name", "sub", SUB, "", ["a"]],
])(
	"follows a path in each file that cfg gives a module: %s",
	(_n, path, a, b, want) => {
		const from = (source: string): string[] =>
			edges({
				"src/lib.rs": `#[cfg(x)] #[path = "a.rs"] mod m; #[cfg(not(x))] #[path = "b.rs"] mod m;
					mod user; mod other;`,
				"src/a.rs": a,
				"src/b.rs": b,
				"src/sub.rs": "pub mod deep { pub fn go() {} }",
				"src/other.rs": "pub mod sub { pub mod deep { pub fn go() {} } }",
				"src/user.rs": source,
			}).filter((edge) => edge.startsWith("src/user.rs"));
		const all = want.map((name) => `src/user.rs -> src/${name}.rs`);
		expect(from(`use crate::m::${path};`)).toEqual(all);
		expect(from(`fn f() { use crate::m::${path}; }`)).toEqual(all);
	},
);

it.each<[string, string, string, string, string[]]>([
	[
		"nothing of the name",
		"sub",
		"pub mod sub {}",
		"pub use std::mem::*;",
		["a"],
	],
	["no glob", "sub", "pub mod sub {}", "", ["a"]],
	["a macro", "matches", "pub mod matches {}", "pub use std::*;", ["a", "b"]],
	["a module", "mem", "pub mod mem {}", "pub use std::*;", ["a", "b"]],
	[
		"a derive macro",
		"Debug",
		"pub trait Debug {}",
		"pub use std::fmt::*;",
		["a", "b"],
	],
	[
		"a path that the table does not hold",
		"sub",
		"pub mod sub {}",
		"pub use std::arch::*;",
		["a", "b"],
	],
	[
		"another crate",
		"sub",
		"pub mod sub {}",
		"pub use dep::*;",
		["a", "b"],
	],
])(
	"asks the table of std what a glob brings to the other file of a module: %s",
	(_n, name, a, b, want) => {
		const found = edges({
			"src/lib.rs":
				'#[cfg(x)] #[path="a.rs"] mod m; #[cfg(not(x))] #[path="b.rs"] mod m; mod client;',
			"src/a.rs": a,
			"src/b.rs": b,
			"src/client.rs": `#[cfg(x)] use crate::m::${name};`,
		}).filter((edge) => edge.startsWith("src/client.rs"));
		expect(found).toEqual(want.map((n) => `src/client.rs -> src/${n}.rs`));
	},
);

const GATED = "#[cfg(x)] pub mod sub;";

it.each<[string, string, string, string[]]>([
	[
		"a re-export",
		"sub::go",
		`${GATED} #[cfg(not(x))] pub use crate::other as sub;`,
		["m/sub", "m"],
	],
	[
		"a re-export in front",
		"sub::go",
		`#[cfg(not(x))] pub use crate::other as sub; ${GATED}`,
		["m/sub", "m"],
	],
	[
		"a re-export as the last name",
		"sub",
		`${GATED} #[cfg(not(x))] pub use crate::other as sub;`,
		["m/sub", "m"],
	],
	[
		"a re-export before a glob",
		"sub::*",
		`${GATED} #[cfg(not(x))] pub use crate::other as sub;`,
		["m/sub", "m"],
	],
	["a glob", "sub::go", `${GATED} pub use crate::more::*;`, ["m/sub", "m"]],
	["a glob of a crate", "sub::go", `${GATED} pub use dep::*;`, ["m/sub", "m"]],
	[
		"an import of a crate",
		"sub::go",
		`${GATED} #[cfg(not(x))] pub use dep::sub;`,
		["m/sub", "m"],
	],
	[
		"an inline module",
		"sub::go",
		`${GATED} #[cfg(not(x))] pub mod sub { pub fn go() {} }`,
		["m/sub", "m"],
	],
	[
		"a function as the last name",
		"sub",
		`${GATED} #[cfg(not(x))] pub fn sub() {}`,
		["m/sub", "m"],
	],
	[
		"a function before the last name",
		"sub::go",
		`${GATED} #[cfg(not(x))] pub fn sub() {}`,
		["m/sub"],
	],
	["nothing", "sub::go", GATED, ["m/sub"]],
	["another name", "sub::go", `${GATED} pub use crate::other;`, ["m/sub"]],
	[
		"a module without a cfg",
		"sub::go",
		"pub mod sub; #[cfg(not(x))] pub use crate::other as sub;",
		["m/sub"],
	],
	[
		"a glob beside a module without a cfg",
		"sub::go",
		"pub mod sub; pub use dep::*;",
		["m/sub"],
	],
	[
		"a function beside a module without a cfg",
		"sub",
		"pub mod sub; pub fn sub() {}",
		["m/sub"],
	],
])(
	"follows a path in a file that has a module under cfg and beside it %s",
	(_n, path, m, want) => {
		const from = (source: string): string[] =>
			edges({
				"src/lib.rs": "pub mod other; pub mod more; mod m; mod client;",
				"src/m.rs": m,
				"src/m/sub.rs": "pub fn go() {}",
				"src/other.rs": "pub fn go() {}",
				"src/more.rs": "pub mod sub { pub fn go() {} }",
				"src/client.rs": source,
			}).filter((edge) => edge.startsWith("src/client.rs"));
		const all = want.map((name) => `src/client.rs -> src/${name}.rs`).sort();
		expect(from(`use crate::m::${path};`).sort()).toEqual(all);
		expect(from(`fn f() { use crate::m::${path}; }`).sort()).toEqual(all);
	},
);

it.each<[string, string, string, string[]]>([
	["the importer stands under its cfg", "#[cfg(x)]", GATED, ["m/sub"]],
	["the importer stands under another cfg", "#[cfg(y)]", GATED, ["m", "m/sub"]],
	[
		"another one is there in the other builds",
		"",
		`${GATED} #[cfg(not(x))] #[path = "two.rs"] pub mod sub;`,
		["m/sub", "two"],
	],
])(
	"gives no edge to a file whose module of the name is always there: %s",
	(_n, cfg, own, want) => {
		const found = edges({
			"src/lib.rs": `mod two; mod m; ${cfg} mod client;`,
			"src/m.rs": `${own} pub use dep::*;`,
			"src/m/sub.rs": "pub fn go() {}",
			"src/two.rs": "pub fn go() {}",
			"src/client.rs": "use crate::m::sub::go;",
		}).filter((edge) => edge.startsWith("src/client.rs"));
		expect(found.sort()).toEqual(
			want.map((name) => `src/client.rs -> src/${name}.rs`),
		);
	},
);

it.each<[string, string, string[]]>([
	["the line", "#[cfg(x)] use crate::m::sub::go;", ["m/sub"]],
	[
		"the line in a function",
		"fn f() { #[cfg(x)] use crate::m::sub::go; }",
		["m/sub"],
	],
	[
		"the function around it",
		"#[cfg(x)] fn f() { use crate::m::sub::go; }",
		["m/sub"],
	],
	[
		"the inline module around it",
		"#[cfg(x)] mod i { use crate::m::sub::go; }",
		["m/sub"],
	],
	[
		"the line, with more",
		"#[cfg(all(x, y))] use crate::m::sub::go;",
		["m/sub"],
	],
	[
		"the line, for less",
		"#[cfg(any(x, y))] use crate::m::sub::go;",
		["m", "m/sub"],
	],
	[
		"another line",
		"#[cfg(x)] use crate::m as _; use crate::m::sub::go;",
		["m", "m/sub"],
	],
])(
	"gives no edge to a file whose module of the name is there under the cfg of the importer: %s",
	(_n, source, want) => {
		const found = edges({
			"src/lib.rs": "mod m; mod client;",
			"src/m.rs": `${GATED} pub use dep::*;`,
			"src/m/sub.rs": "pub fn go() {}",
			"src/client.rs": source,
		}).filter((edge) => edge.startsWith("src/client.rs"));
		expect(found.sort()).toEqual(
			want.map((name) => `src/client.rs -> src/${name}.rs`),
		);
	},
);

it.each<[string, string, string, string[]]>([
	["the target", "unix", "unix", ["m/sub"]],
	[
		"the target, in other words",
		"windows",
		'target_os = "windows"',
		["m/sub"],
	],
	["a feature", 'feature = "f"', 'feature = "f"', ["m/sub"]],
	["a name of the package", "x", "x", ["m/sub"]],
	["another feature", 'feature = "f"', 'feature = "g"', ["m", "m/sub"]],
	["what the crate decides", "test", "test", ["m", "m/sub"]],
	["what the crate decides beside the target", "all(unix, doc)", "all(unix, doc)", ["m", "m/sub"]],
])(
	"compares the cfg of a module with that of an importer in another crate of the package: %s",
	(_n, own, user, want) => {
		const found = edges({
			"Cargo.toml": pkg("app"),
			"src/lib.rs": "pub mod m; pub mod other { pub fn go(){} }",
			"src/m.rs": `#[cfg(${own})] pub mod sub; #[cfg(not(${own}))] pub use crate::other as sub;`,
			"src/m/sub.rs": "pub fn go(){}",
			"src/main.rs": `#[cfg(${user})] use app::m::sub::go;`,
		}).filter((edge) => edge.startsWith("src/main.rs"));
		expect(found).toEqual(want.map((name) => `src/main.rs -> src/${name}.rs`));
	},
);

it.each<[string, string, string, string[]]>([
	["the target", "unix", "unix", ["m/sub"]],
	["a feature that turns it on", 'feature = "f"', 'feature = "all"', ["m/sub"]],
	["a feature of the name", 'feature = "f"', 'feature = "f"', ["m", "m/sub"]],
	["a name of the package", "x", "x", ["m", "m/sub"]],
])(
	"compares the cfg of a module with that of an importer in another package: %s",
	(_n, own, user, want) => {
		const found = edges({
			"Cargo.toml": pkg(
				"app",
				'[dependencies]\nutil = { path = "util" }\n[features]\nall = ["util/f"]\nf = []\n',
			),
			"util/Cargo.toml": pkg("util", "[features]\nf = []\n"),
			"util/src/lib.rs": "pub mod m; pub mod other { pub fn go(){} }",
			"util/src/m.rs": `#[cfg(${own})] pub mod sub; #[cfg(not(${own}))] pub use crate::other as sub;`,
			"util/src/m/sub.rs": "pub fn go(){}",
			"src/main.rs": `#[cfg(${user})] use util::m::sub::go;`,
		}).filter((edge) => edge.startsWith("src/main.rs"));
		expect(found).toEqual(
			want.map((name) => `src/main.rs -> util/src/${name}.rs`),
		);
	},
);

it("compares the cfg of a module with that of the importer and of the modules on the way", () => {
	const found = edges({
		"src/lib.rs": "#[cfg(x)] mod m; mod other; mod client;",
		"src/m.rs":
			"#[cfg(all(x, y))] pub mod sub; #[cfg(not(all(x, y)))] pub use crate::other as sub;",
		"src/m/sub.rs": "pub fn go() {}",
		"src/other.rs": "pub fn go() {}",
		"src/client.rs": "#[cfg(y)] use crate::m::sub::go;",
	}).filter((edge) => edge.startsWith("src/client.rs"));
	expect(found).toEqual(["src/client.rs -> src/m/sub.rs"]);
});

it.each([
	["both files", "pub fn go() {}"],
	["one file", ""],
])(
	"keeps the edges of an import under cfg to a module of two files: %s",
	(_n, b) => {
		expect(
			edges({
				"src/lib.rs":
					'#[cfg(x)] #[path = "a.rs"] mod m; #[cfg(not(x))] #[path = "b.rs"] mod m; mod user;',
				"src/a.rs": "pub fn go() {}",
				"src/b.rs": b,
				"src/user.rs": "#[cfg(x)] use crate::m::go;",
			}),
		).toEqual([
			"src/lib.rs -> src/a.rs",
			"src/lib.rs -> src/b.rs",
			"src/lib.rs -> src/user.rs",
			"src/user.rs -> src/a.rs",
			"src/user.rs -> src/b.rs",
		]);
	},
);

const DEPENDENCIES: Files = {
	"Cargo.toml": pkg(
		"app",
		'[dependencies]\nutil = { path = "util" }\nsync = { path = "util" }\ndep = "1"\nserde = "1"\n',
	),
	"util/Cargo.toml": pkg("util"),
	"util/src/lib.rs": "pub fn f() {}",
};

/** What `path` means in a function of src/lib.rs, with the `use` lines of its body. */
function inBody(
	source: string,
	path: string,
	ns: "type" | "value" = "value",
): string {
	const { graph, files } = build({ ...DEPENDENCIES, "src/lib.rs": source });
	const scope = scopeOf("src/lib.rs", "", files.get("src/lib.rs"));
	const found = resolvePath(graph, scope, path.split("::"), ns);
	return found.kind === "outside" ? found.path.join("::") : print(found);
}

it.each([
	[
		"a dependency glob",
		"fn f() {} fn t() { use dep::prelude::*; f(); }",
		"f",
		"unknown",
	],
	[
		"a std glob",
		"fn type_name() {} fn t() { use std::any::*; }",
		"type_name",
		"unknown",
	],
	[
		"a glob of a module that a macro fills",
		"mod m { make!(); } fn f() {} fn t() { use crate::m::*; }",
		"f",
		"unknown",
	],
	[
		"a glob that does not resolve",
		"fn f() {} fn t() { use crate::nope::*; }",
		"f",
		"unknown",
	],
	[
		"an outside import with a function in the module",
		"fn fmt() {} fn t() { use dep::fmt; }",
		"fmt",
		"unknown",
	],
	[
		"not where it brings a module of std only",
		"fn fmt() {} fn t() { use std::fmt; }",
		"fmt",
		"src/lib.rs::fmt",
	],
	[
		"an outside import alone",
		"fn t() { use std::mem::drop; }",
		"drop",
		"std::mem::drop",
	],
	[
		"a repo glob",
		"mod m { pub fn f() {} } fn f() {} fn t() { use crate::m::*; }",
		"f",
		"src/lib.rs::m.f",
	],
])("lets a body import outrank the module: %s", (_n, source, path, want) => {
	expect(inBody(source, path)).toBe(want);
});

const DEP_GLOB = "use dep::prelude::*;";

it.each([
	["mk!(util);", "util::f", "unknown"],
	["mk!(other);", "util::f", "unknown"],
	[DEP_GLOB, "util::f", "unknown"],
	["use crate::nope::*;", "util::f", "unknown"],
	["use std::collections::*;", "util::f", "util/src/lib.rs::f"],
	["use std::*;", "sync::f", "unknown"],
	["mk!(core);", "core::f", "unknown"],
	["mk!(other);", "std::mem::drop", "std::mem::drop"],
	["mk!(other);", "::util::f", "util/src/lib.rs::f"],
	[
		"macro_rules! m { () => { mod std {} }; } m!();",
		"std::mem::drop",
		"unknown",
	],
	[
		"macro_rules! m { () => { inner!(); }; } macro_rules! inner { () => { mod util {} }; } m!();",
		"core::f",
		"core::f",
	],
	[
		"macro_rules! m { () => { inner!(); }; } macro_rules! inner { () => { mod core {} }; } m!();",
		"core::f",
		"unknown",
	],
	[DEP_GLOB, "std::mem::drop", "std::mem::drop"],
	[DEP_GLOB, "core::mem::drop", "core::mem::drop"],
	[DEP_GLOB, "dep::x", "dep::x"],
	[DEP_GLOB, "serde::x", "serde::x"],
	["mk!(serde);", "serde::x", "unknown"],
	["mk!(other);", "serde::x", "serde::x"],
	["fn t() { use dep::prelude::*; }", "util::f", "unknown"],
	[`${DEP_GLOB} use util::f;`, "f", "util/src/lib.rs::f"],
	["mk!(util); use util::f;", "f", "util/src/lib.rs::f"],
])("doubts a crate name by what may hide it: %s %s", (source, path, want) => {
	expect(inBody(source, path)).toBe(want);
});

const LOCALS = "thread_local! {}";

it.each<[string, string, string, ("type" | "value")?]>([
	[LOCALS, "Vec", "std::vec::Vec", "type"],
	[LOCALS, "Option", "std::option::Option", "type"],
	[LOCALS, "Clone", "std::clone::Clone", "type"],
	[LOCALS, "Some", "std::option::Option::Some"],
	[LOCALS, "drop", "std::mem::drop"],
	[LOCALS, "Vec::new", "std::vec::Vec::new"],
	[`mod m { ${LOCALS} } use m::*;`, "Vec", "std::vec::Vec", "type"],
	[
		`mod m { ${LOCALS} } fn t() { use crate::m::*; }`,
		"Vec",
		"std::vec::Vec",
		"type",
	],
	["mk!(Vec);", "Vec", "unknown", "type"],
	["mk!(Vec);", "Option", "std::option::Option", "type"],
	["mk!(drop);", "drop", "unknown"],
	["mod m { mk!(Vec); } use m::*;", "Vec", "unknown", "type"],
	["macro_rules! m { () => { struct Vec; }; } m!();", "Vec", "unknown", "type"],
	[
		"macro_rules! m { () => { inner!(); }; } macro_rules! inner { () => { struct Vec; }; } m!();",
		"Vec",
		"unknown",
		"type",
	],
	["use crate::nope::*;", "Vec", "unknown", "type"],
	[`${LOCALS} use crate::nope::*;`, "Vec", "unknown", "type"],
	[`${LOCALS} use crate::nope::Vec;`, "Vec", "unknown", "type"],
	[`${LOCALS} ${DEP_GLOB}`, "Vec", "dep::prelude::Vec", "type"],
	[`${LOCALS} use std::fmt::*;`, "Result", "std::fmt::Result", "type"],
	[LOCALS, "foo::x", "foo::x"],
	[LOCALS, "u8", "u8", "type"],
	["mk!(x);", "foo::x", "unknown"],
	["mk!(x);", "u8", "unknown", "type"],
])(
	"doubts a prelude name by what may hide it: %s %s",
	(source, path, want, ns) => {
		expect(inBody(source, path, ns)).toBe(want);
	},
);

it.each([
	[LOCALS, "out"],
	["mk!(Clone);", "unknown"],
])(
	"keeps the prelude traits in scope beside an item macro: %s",
	(source, other) => {
		const { graph } = build({ "src/lib.rs": source });
		const trait = (path: string) =>
			traitScope(graph, scopeOf("src/lib.rs"), { path: path.split("::") });
		expect(trait("std::clone::Clone")).toBe("in");
		expect(trait("std::string::ToString")).toBe("in");
		expect(trait("std::fmt::Write")).toBe(other);
	},
);

it.each([
	["String::mk", "unknown"],
	["std::string::String::mk", "unknown"],
	["L::mk", "unknown"],
	["dep::Conn::mk", "unknown"],
	["String::ext", "unknown"],
	["String::from", "std::string::String::from"],
	["Vec::new", "std::vec::Vec::new"],
	["std::mem::drop", "std::mem::drop"],
	["drop", "std::mem::drop"],
])("leaves a member that a repo trait may supply unknown: %s", (path, want) => {
	const source = `type L = Vec<u8>;
		pub trait Mk { fn mk() {} }
		pub trait Ext { fn ext() {} } impl<T> Ext for T {}
		impl Mk for String {} impl Mk for L { fn mk() {} }
		struct S; impl Drop for S { fn drop(&mut self) {} }`;
	expect(inBody(source, path)).toBe(want);
});

const CONFIG_MACRO = "#[macro_export] macro_rules! config { () => {} }";
const CONFIG_MODULE = "mod inner; pub use inner::config;";
const LOAD = "config/src/lib.rs::load";
const INNER_LOAD = "config/src/inner.rs::config.load";

/** A repo with the crate `config`, which also has `lib`: something named `config`. */
const configFiles = (lib: string, source: string): Files => ({
	"Cargo.toml": pkg(
		"app",
		'[dependencies]\nconfig = { path = "config" }\nother = "1"\n',
	),
	"config/Cargo.toml": pkg("config"),
	"config/src/lib.rs": `pub fn load() {} pub fn save() {} pub struct Thing; ${lib}`,
	"config/src/inner.rs": "pub mod config { pub fn load() {} pub struct X; }",
	"src/lib.rs": source,
});

it.each([
	["before the macro", CONFIG_MACRO, "use config::{Thing, config};"],
	["after the macro", CONFIG_MACRO, "use config::{config, Thing};"],
	["in a body", CONFIG_MACRO, "fn t() { use config::{Thing, config}; }"],
	[
		"beside a macro that a macro defines",
		`wrap! { ${CONFIG_MACRO} }`,
		"use config::{Thing, config};",
	],
])(
	"gives an edge to a crate beside an import with its name: %s",
	(_n, lib, source) => {
		expect(edges(configFiles(lib, source))).toContain(
			"src/lib.rs -> config/src/lib.rs",
		);
	},
);

it("gives the same answers in any order of the questions", () => {
	const input = configFiles(
		CONFIG_MODULE,
		"use config::config; trait T {} impl T for config::X {}",
	);
	const load = (graph: Parameters<typeof importEdges>[0]) =>
		print(
			resolvePath(graph, scopeOf("src/lib.rs"), ["config", "load"], "value"),
		);
	const edgesOf = (graph: Parameters<typeof importEdges>[0]) =>
		importEdges(graph)
			.map((edge) => `${edge.from} -> ${edge.to}`)
			.sort();
	const wanted = [
		"config/src/lib.rs -> config/src/inner.rs",
		"src/lib.rs -> config/src/lib.rs",
	];

	const edgesFirst = build(input).graph;
	expect(edgesOf(edgesFirst)).toEqual(wanted);
	expect(load(edgesFirst)).toBe(INNER_LOAD);

	const pathFirst = build(input).graph;
	expect(load(pathFirst)).toBe(INNER_LOAD);
	expect(edgesOf(pathFirst)).toEqual(wanted);

	const containersFirst = build(input).graph;
	setContainers(containersFirst);
	expect(edgesOf(containersFirst)).toEqual(wanted);
});

it.each([
	["macro", CONFIG_MACRO, "use config::{config, load};", "load", LOAD],
	["macro, last", CONFIG_MACRO, "use config::{load, config};", "load", LOAD],
	[
		"macro of a nested module",
		`mod m { ${CONFIG_MACRO} }`,
		"use config::{config, load};",
		"load",
		LOAD,
	],
	["macro, path", CONFIG_MACRO, "use config::config;", "config::load", LOAD],
	[
		"macro, body",
		CONFIG_MACRO,
		"fn t() { use config::config; }",
		"config::load",
		LOAD,
	],
	[
		"macro behind a re-export",
		"macro_rules! config { () => {} } pub use config as cfg;",
		"use config::{cfg as config, load};",
		"load",
		LOAD,
	],
	[
		"function",
		"pub fn config() {}",
		"use config::{config, load};",
		"load",
		LOAD,
	],
	["module", CONFIG_MODULE, "use config::{config, load};", "load", INNER_LOAD],
	[
		"module without the name",
		CONFIG_MODULE,
		"use config::config;",
		"config::save",
		"unknown",
	],
	[
		"item that a macro may define",
		"wrap!(config);",
		"use config::{config, load};",
		"load",
		"unknown",
	],
	[
		"item from outside",
		"pub use other::config;",
		"use config::{config, load};",
		"load",
		"unknown",
	],
	[
		"item of another crate",
		CONFIG_MACRO,
		"use other::config;",
		"config::load",
		"unknown",
	],
	[
		"item of another crate, renamed",
		CONFIG_MACRO,
		"use other::config; use config as c;",
		"c::load",
		"unknown",
	],
])(
	"tells a crate from an import with its name: %s",
	(_n, lib, source, path, want) => {
		const { graph, files } = build(configFiles(lib, source));
		const scope = scopeOf("src/lib.rs", "", files.get("src/lib.rs"));
		expect(print(resolvePath(graph, scope, path.split("::"), "value"))).toBe(
			want,
		);
	},
);

const outsideOf = (input: Files, modPath = "") => {
	const { graph, files } = build(input);
	const scope = scopeOf("src/lib.rs", modPath, files.get("src/lib.rs"));
	return outsideImports(graph, scope).map(
		(entry) => entry && entry.path.join("::") + (entry.glob ? "::*" : ""),
	);
};

it.each([
	["first", "use anyhow::{anyhow, Context, Result};", ""],
	["last", "use anyhow::{Result, Context, anyhow};", ""],
	["in a body", "fn t() { use anyhow::{anyhow, Context, Result}; }", ""],
	[
		"in the parent",
		"use anyhow::{anyhow, Result}; mod tests { use super::*; use anyhow::Context; }",
		"tests",
	],
	[
		"beside extern crate",
		"extern crate anyhow; use anyhow::{anyhow, Context, Result};",
		"",
	],
])(
	"keeps the full paths beside an import with the name of its crate: %s",
	(_n, source, modPath) => {
		for (const manifest of ["", '[dependencies]\nanyhow = "1"\n']) {
			const input: Files = {
				"Cargo.toml": pkg("app", manifest),
				"src/lib.rs": source,
			};
			const found = outsideOf(input, modPath);
			expect(found.filter((path) => path !== "anyhow").sort()).toEqual([
				"anyhow::Context",
				"anyhow::Result",
				"anyhow::anyhow",
			]);
			const { graph, files } = build(input);
			const scope = scopeOf("src/lib.rs", modPath, files.get("src/lib.rs"));
			expect(traitScope(graph, scope, { path: ["anyhow", "Context"] })).toBe(
				"in",
			);
			expect(resolvePath(graph, scope, ["anyhow", "Ok"], "value")).toEqual({
				kind: "outside",
				path: ["anyhow", "Ok"],
			});
		}
	},
);

it.each([
	[
		"a renamed dependency",
		"use renamed::{renamed, Thing};",
		"Thing",
		"real_name::Thing",
	],
	[
		"alloc's function",
		"extern crate alloc; use alloc::alloc::{alloc, dealloc}; use alloc::vec::Vec as V;",
		"V",
		"alloc::vec::Vec",
	],
	[
		"alloc's module",
		"extern crate alloc; mod m { use alloc::alloc; }",
		"alloc::Layout",
		"alloc::alloc::Layout",
		"m",
	],
	[
		"std's module",
		"use std::alloc; use alloc::Layout;",
		"Layout",
		"std::alloc::Layout",
	],
	[
		"a module of another crate",
		"use dep::time; use time::Sleep;",
		"Sleep",
		"dep::time::Sleep",
	],
	[
		"another name of the crate",
		"use time::clock as time;",
		"time::Sleep",
		"time::clock::Sleep",
	],
])(
	"gives the full path beside an import with the name of a crate: %s",
	(_n, source, path, want, modPath = "") => {
		const files: Files = {
			"Cargo.toml": pkg(
				"app",
				'[dependencies]\nrenamed = { package = "real-name", version = "1" }\ntime = "1"\ndep = "1"\n',
			),
			"src/lib.rs": source,
		};
		expect(full(files, "src/lib.rs", path, modPath)).toBe(want);
	},
);

const MY_MACRO = "macro_rules! my_macro { () => {} }";

it.each([
	["exported", `#[macro_export] ${MY_MACRO} mod user { use crate::my_macro; }`],
	[
		"exported from a nested module",
		`mod a { pub mod b { #[macro_export] ${MY_MACRO} } } mod user { use crate::my_macro; }`,
	],
	[
		"re-exported under its bare name",
		`${MY_MACRO} pub(crate) use my_macro; mod user { use crate::my_macro; }`,
	],
	[
		"re-exported from a macro_use module",
		`#[macro_use] mod a { ${MY_MACRO} } pub(crate) use my_macro; mod user { use crate::my_macro as m; }`,
	],
	[
		"through a chain and a glob",
		`mod a { ${MY_MACRO} pub(crate) use my_macro as mine; } mod b { pub(crate) use crate::a::*; } mod user { use crate::b::mine; }`,
	],
	[
		"from another crate",
		"mod user { use util::{shared, util}; }",
		`#[macro_export] ${MY_MACRO.replace("my_macro", "util")} #[macro_export] macro_rules! shared { () => {} }`,
	],
	[
		"derive",
		"mod user { use util::Loud; }",
		"#[proc_macro_derive(Loud, attributes(loud))] pub fn derive_loud(input: TokenStream) -> TokenStream { input }",
	],
])("knows an import of a repo macro: %s", (_n, source, util = "") => {
	const input: Files = {
		...DEPENDENCIES,
		"util/src/lib.rs": util,
		"src/lib.rs": `mod ext; ${source}`,
		"src/ext.rs": "pub trait Loud {}",
	};
	const { graph, files } = build(input);
	const decl = files.get("src/ext.rs")!.decls[0];
	expect(traitScope(graph, scopeOf("src/lib.rs", "user"), { decl })).toBe(
		"out",
	);
	expect(outsideOf(input, "user")).toEqual([]);
});

it("resolves a trait beside a derive macro with its name", () => {
	const files: Files = {
		...DEPENDENCIES,
		"util/src/lib.rs":
			"#[proc_macro_derive(Loud)] pub fn derive_loud(input: TokenStream) -> TokenStream { input }",
		"src/lib.rs": "pub trait Loud {} pub use util::Loud; mod user {}",
	};
	expect(at(files, "src/lib.rs", "crate::Loud", "user", "type")).toBe(
		"src/lib.rs::Loud",
	);
});

it("does not take a macro for what else has its name", () => {
	const files: Files = {
		"src/lib.rs": `#[macro_export] ${MY_MACRO} mod user { use crate::my_macro; }`,
	};
	expect(at(files, "src/lib.rs", "my_macro", "user")).toBe("unknown");
	expect(at(files, "src/lib.rs", "crate::my_macro")).toBe("unknown");
	expect(at(files, "src/lib.rs", "crate::my_macro", "", "type")).toBe(
		"unknown",
	);
});

const TWO_CRATES: Files = {
	"a/Cargo.toml": pkg("a"),
	"b/Cargo.toml": pkg("b"),
	"a/src/lib.rs":
		'#[path = "../../shared.rs"] mod shared; pub fn f() {} pub fn only() {}',
	"b/src/lib.rs": '#[path = "../../shared.rs"] mod shared; pub fn f() {}',
	"shared.rs": "",
};

it("treats two targets from two crates as ambiguous", () => {
	expect(at(TWO_CRATES, "shared.rs", "crate::f")).toBe("ambiguous");
});

it("ignores a crate where the path fails", () => {
	expect(at(TWO_CRATES, "shared.rs", "crate::only")).toBe("a/src/lib.rs::only");
});

it("knows only std, core and alloc from a file no crate reaches", () => {
	const files: Files = {
		"src/lib.rs": "",
		"src/orphan.rs": "fn f() {} mod sub;",
	};
	const from = (path: string) => at(files, "src/orphan.rs", path);
	expect(from("std::mem::drop")).toBe("outside");
	expect(from("foo::bar")).toBe("unknown");
	expect(from("crate::f")).toBe("unknown");
	expect(from("sub::g")).toBe("unknown");
	expect(from("f")).toBe("src/orphan.rs::f");
});

it("names the container of a method whose impl names its type another way", () => {
	const { graph, files } = build({
		"src/lib.rs": `pub struct W; pub mod other;
			mod m { impl super::W { fn a(&self) {} } }
			impl crate::W { fn b(&self) {} const C: u8 = 0; type_alias!(); }
			mod n { use crate::W; impl W { fn d(&self) {} } }
			impl other::Far { fn e(&self) {} }
			impl<T> Clone for T { fn g(&self) {} }`,
		"src/other.rs": "pub struct Far;",
	});
	setContainers(graph);
	const containers = Object.fromEntries(
		files
			.get("src/lib.rs")!
			.decls.filter((d: Decl) => d.kind === "method" || d.kind === "variable")
			.map((d) => [d.name, d.symbol.containerQualifiedName]),
	);
	expect(containers).toEqual({
		a: "W",
		b: "W",
		C: "W",
		d: "W",
		e: undefined,
		g: undefined,
	});
});

describe("performance", () => {
	it("builds and queries a repo of 200 files quickly", () => {
		const files: Files = { "src/lib.rs": "" };
		for (let n = 0; n < 200; n++) {
			files["src/lib.rs"] += `pub mod m${n}; pub use m${n}::*;\n`;
			files[`src/m${n}.rs`] =
				`use crate::*; use std::fmt; pub fn f${n}() {} pub struct S${n}; impl S${n} { pub fn go() {} }`;
		}
		const { graph } = build(files);
		const spent = cpuTimer();
		for (let n = 0; n < 200; n++)
			expect(
				print(
					resolvePath(
						graph,
						scopeOf(`src/m${n}.rs`),
						[`S${(n + 1) % 200}`, "go"],
						"value",
					),
				),
			).toBe(`src/m${(n + 1) % 200}.rs::S${(n + 1) % 200}.go`);
		expect(spent()).toBeLessThan(3000);
	});
});

const thrice = (line: string): string =>
	`#[cfg(a)] ${line}\n#[cfg(b)] ${line}\n#[cfg(c)] ${line}\n`;

describe("imports that bring one name more than once", () => {
	it.each([
		["a crate", thrice("use libc;")],
		["a crate with more in braces", thrice("use libc::{self, c_int};")],
		["std", thrice("use std;")],
		["std with more in braces", thrice("use std::{self, fmt};")],
		["a public line", thrice("pub use libc;")],
		[
			"paths that grow from one another",
			`${["x", "y", "z"].map((n) => `#[cfg(${n})] use libc::${n} as libc;\n`).join("")}`,
		],
	])("settles the imports of %s", (_, uses) => {
		const files = { "src/lib.rs": `${uses}pub fn f() {}\n` };
		expect(at(files, "src/lib.rs", "f")).toBe("src/lib.rs::f");
		expect(() => at(files, "src/lib.rs", "libc::go")).not.toThrow();
	});
});

describe("an import from outside in a body", () => {
	const LOCAL = "mod local { pub fn style() {} pub struct S; }";
	const GLOBS = "use dep::a::*; use dep::b::*;";
	const called = async (
		items: string,
		body = "use ::dep::style; style();",
	): Promise<string[]> => {
		const a = await analyze({
			"Cargo.toml": pkg("app", '[dependencies]\ndep = "1"\n'),
			"src/lib.rs": `${LOCAL} ${items} fn g() { ${body} }`,
		});
		return targets(a, "src/lib.rs::g", "style");
	};

	it.each([
		["a glob", "use dep::a::*;"],
		["two globs", GLOBS],
		["a macro", "dep::m!(z);"],
		["a glob and a macro", "use dep::a::*; dep::m!(z);"],
		["two globs and a macro", `${GLOBS} dep::m!(z);`],
		["a glob of std and a macro", "use std::mem::*; dep::m!(z);"],
	])("stands in front of %s from outside", async (_n, items) => {
		expect(await called(items)).toEqual(["none"]);
		expect(await called(items, "use dep::style; style();")).toEqual(["none"]);
		expect(await called("", `${items} { use ::dep::style; style(); }`)).toEqual(
			["none"],
		);
	});

	it.each([
		["a glob and a macro in the same body", "use dep::a::*; dep::m!(z);"],
		["two globs in the same body", GLOBS],
	])("stands in front of %s", async (_n, items) => {
		const body = `${items} use ::dep::style; style();`;
		expect(await called("", body)).toEqual(["none"]);
	});

	// `dep::style` may be a module only, and then the call means what is further out.
	it.each([
		["a macro that is given the name", `${GLOBS} dep::m!(style);`],
		["a function of the module", `${GLOBS} dep::m!(z); fn style() {}`],
		["a use line of the module", `${GLOBS} dep::m!(z); use local::style;`],
		["a glob of the repo", `${GLOBS} dep::m!(z); use local::*;`],
		["include!", 'include!("gen.rs");'],
		["a macro that is given the module", "dep::m!(local);"],
		["a macro that is given a glob", "dep::m! { use crate::local::*; }"],
		["a macro that is given the glob of its parent", "dep::m!(crate::*);"],
	])("does not stand in front of %s", async (_n, items) => {
		expect(await called(items)).toEqual(["::style"]);
	});

	// A file that is included in a body brings no items there.
	it.each([
		["the name of a file", 'dep::m!("gen.rs");', ["none"]],
		["another module", "dep::m!(other);", ["none"]],
		["the module", "dep::m!(crate::local);", ["::style"]],
	])(
		"knows what a macro in the body brings that is given %s",
		async (_n, call, want) => {
			const body = `use ::dep::style; ${call} style();`;
			expect(await called("mod other { pub fn f() {} }", body)).toEqual(want);
		},
	);

	it("is needed to stand in front of them", async () => {
		const items = `${GLOBS} dep::m!(z);`;
		expect(await called(items, "style();")).toEqual(["::style"]);
	});

	it("does not stand in front of them where cfg leaves it out", async () => {
		const items = `${GLOBS} dep::m!(z);`;
		const body =
			"#[cfg(y)] use ::dep::style; #[cfg(not(y))] use local::style; style();";
		expect(await called(items, body)).toEqual(["::style"]);
	});
});

describe("an import from outside in a module", () => {
	const called = async (
		items: string,
		caller = "g",
		name = "style",
	): Promise<string[]> => {
		const a = await analyze({
			"Cargo.toml": pkg("app", '[dependencies]\ndep = "1"\n'),
			"src/gen.rs": "pub fn style() {}",
			"src/lib.rs": `mod local { pub fn style() {} } mod other { pub fn f() {} } pub enum E { style } ${items} fn g() { ${name}(); }`,
		});
		return targets(a, `src/lib.rs::${caller}`, name);
	};
	const OWN = (rule: string) => `macro_rules! own { ${rule} } use dep::style;`;

	it.each([
		["a macro", "use dep::style; dep::m!(z);"],
		["a macro in front of it", "dep::m!(z); use dep::style;"],
		["a macro, under another name", "use dep::a::x as style; dep::m!(z);"],
		["a macro and a glob", "use dep::a::*; use dep::style; dep::m!(z);"],
		[
			"a macro and a glob of the repo",
			"use other::*; use dep::style; dep::m!(z);",
		],
		[
			"a macro of the repo that hands on",
			"macro_rules! own { ($($t:tt)*) => { dep::m!($($t)*); } } use dep::style; own!(z);",
		],
		[
			"a macro when only a glob brings it",
			"mod m { pub use dep::style; } use m::*; dep::m!(z);",
		],
		["a macro that is given another module", "use dep::style; dep::m!(other);"],
		[
			"a macro that is given documentation",
			'use dep::style; dep::m! { /// see "gen.rs"\n z }',
		],
	])("stands in front of %s", async (_n, items) => {
		expect(await called(items)).toEqual(["none"]);
	});

	it("stands in front of any macro for a name that the repo does not have", async () => {
		const items =
			'use dep::gone; include!("gen.rs"); dep::m!(crate::local::*);';
		expect(await called(items, "g", "gone")).toEqual(["none"]);
	});

	it.each([
		["the macro there", "dep::m!(z);", "", ["none"]],
		["the macro in the module below", "", "dep::m!(z);", ["none"]],
		["a macro with a file", "", 'include!("gen.rs");', ["::style"]],
		["a macro given a module", "", "dep::m!(crate::local);", ["::style"]],
	])(
		"counts in the module below through a glob, with %s",
		async (_n, above, below, want) => {
			const items = `use dep::style; ${above} mod tests { use super::*; ${below} fn t() { style(); } }`;
			expect(await called(items, "tests.t")).toEqual(want);
		},
	);

	it.each([
		["a macro that is given the name", "use dep::style; dep::m!(style);"],
		[
			"a macro of the repo that has the name",
			"macro_rules! own { () => { fn style() {} } } use dep::style; own!();",
		],
		[
			"a macro where cfg leaves it out",
			"#[cfg(x)] use dep::style; dep::m!(z);",
		],
		[
			"a macro where cfg takes another one",
			"#[cfg(x)] use dep::style; #[cfg(not(x))] use local::style; dep::m!(z);",
		],
		["a glob of the repo", "use dep::style; use local::*; dep::m!(z);"],
		["include!", 'use dep::style; include!("gen.rs");'],
		["include! of std", 'use dep::style; std::include!("gen.rs");'],
		[
			"include! by another name",
			'use dep::style; use std::include as inc; inc!("gen.rs");',
		],
		["include! in a rule", `${OWN('() => { include!("gen.rs"); }')} own!();`],
		[
			"include! of a rule for the name of a file",
			`${OWN("($f:literal) => { include!($f); }")} own!("gen.rs");`,
		],
		[
			"a macro that is given the name of a file",
			'use dep::style; dep::m!("gen.rs");',
		],
		[
			"a macro that is given a raw text",
			'use dep::style; dep::m!(r#"gen.rs"#);',
		],
		[
			"a rule that hands on the name of a file",
			`${OWN("($f:literal) => { dep::m!($f); }")} own!("gen.rs");`,
		],
		["a glob in a rule", `${OWN("() => { use crate::local::*; }")} own!();`],
		[
			"a glob in a rule for the module",
			`${OWN("($m:ident) => { use crate::$m::*; }")} own!(local);`,
		],
		[
			"a rule that hands on the module",
			`${OWN("($m:ident) => { dep::m!($m); }")} own!(local);`,
		],
		[
			"a macro that is given a glob",
			"use dep::style; dep::m! { use crate::local::*; }",
		],
		[
			"a macro that is given a glob in a list",
			"use dep::style; dep::m! { use crate::{local::{*}, other as o}; }",
		],
		["a macro that is given the module", "use dep::style; dep::m!(local);"],
		[
			"a macro that is given the other name of the module",
			"use dep::style; use crate::local as l; dep::m!(l);",
		],
		[
			"a macro that is given a module which hands it on",
			"mod api { pub use crate::local::style; } use dep::style; dep::m!(api);",
		],
		[
			"a macro that is given a module with a glob",
			"mod api { pub use crate::local::*; } use dep::style; dep::m!(api);",
		],
		["a macro that is given the enum", "use dep::style; dep::m!(use E::*;);"],
	])("does not stand in front of %s", async (_n, items) => {
		expect(await called(items)).toEqual(["::style"]);
	});
});

describe("a name with many imports", () => {
	const many = (n: number, line: (i: number) => string): string =>
		Array.from({ length: n }, (_, i) => `#[cfg(v${i})] ${line(i)}\n`).join("");
	const called = async (source: string, name: string): Promise<string[]> =>
		targets(await analyze({ "src/lib.rs": source }), "src/lib.rs::g", name);
	const facade = (lines: string): string =>
		`mod facade {\n${lines}pub mod f { pub fn inner() {} } }\nfn f() {}\nfn g() { use facade::f; f(); }\n`;

	it("links through many cfg variants of one item", async () => {
		const source = facade(many(33, () => "pub fn f() {}"));
		const alone = source.replace("\nfn f() {}\n", "\n");
		expect(await called(alone, "f")).toEqual(["src/lib.rs::facade.f#0"]);
		// Without any of the variants, the line brings the module only and the call runs the function of the crate.
		expect(await called(source, "f")).toEqual(["::f"]);
	});

	// Only the code of a body asks for what its `use` lines bring.
	it("settles lines in a function body", async () => {
		const uses = many(5, () => "use libc;");
		expect(await called(`fn f() {}\nfn g() {\n${uses}f(); }\n`, "f")).toEqual([
			"src/lib.rs::f",
		]);
	});

	it("stays unknown when the outside paths are too many to list", async () => {
		const source = facade(many(33, (i) => `pub use dep::a${i}::f;`));
		expect(await called(source, "f")).toEqual(["::f"]);
	});

	// The lines lengthen one another, so what `libc` means cannot be listed.
	it("keeps a call unproved behind imports that lengthen one another", async () => {
		const uses =
			"#[cfg(a)] use m::x as libc;\n#[cfg(b)] use libc::y as libc;\n#[cfg(c)] use libc::z as libc;\n";
		const source = `${uses}fn g() { libc::f(); }\n`;
		expect(await called(source, "f")).toEqual(["::f"]);
	});

	it("keeps each of many modules that share a name", async () => {
		const modules = many(40, (i) => `mod a${i} { pub fn f${i}() {} }`);
		const uses = many(40, (i) => `pub use crate::a${i} as m;`);
		const source = `${modules}mod facade {\n${uses}}\nfn g() { use facade::m; m::f7(); }\n`;
		expect(await called(source, "f7")).toEqual(["src/lib.rs::a7.f7"]);
	});

	it("settles self-lengthening imports in a function body in a short time", async () => {
		const uses = many(150, (i) => `use libc::x${i} as libc;`);
		const started = process.cpuUsage();
		await called(`fn g() {\n${uses}libc(); }\n`, "libc");
		const { user, system } = process.cpuUsage(started);
		expect((user + system) / 1000).toBeLessThan(6_000);
	}, 120_000);
});

/** What `name` in the function `run` of src/lib.rs calls. */
const callsIn = async (
	source: string,
	name: string,
	more: Files = {},
): Promise<string[]> =>
	targets(
		await analyze({ ...more, "src/lib.rs": source }),
		"src/lib.rs::run",
		name,
	).map((to) => to.replace("src/lib.rs::", ""));

const BOTH_KINDS =
	"mod a { pub mod parse { pub fn x() {} } pub fn parse() {} } mod b { pub fn parse() {} }";

it.each([
	[
		"{self}",
		"use a::parse::{self}; use b::*; fn run() { parse(); }",
		"b.parse",
	],
	[
		"{self} in a longer list",
		"use a::{parse::{self, x}}; use b::*; fn run() { parse(); }",
		"b.parse",
	],
	[
		"{self} in a body",
		"use b::*; fn run() { use a::parse::{self}; parse(); }",
		"b.parse",
	],
	[
		"{self} beside a function of the module",
		"use a::parse::{self}; fn parse() {} fn run() { parse(); }",
		"parse",
	],
	[
		"{self} of a module that is not known",
		"use gone::parse::{self}; fn parse() {} fn run() { parse(); }",
		"parse",
	],
	[
		"{self} through another module",
		"mod c { pub use crate::a::parse::{self}; pub use crate::b::*; } fn run() { c::parse(); }",
		"b.parse",
	],
	["the plain name", "use a::parse; fn run() { parse(); }", "a.parse#2"],
	["a list", "use a::{parse}; fn run() { parse(); }", "a.parse#2"],
	[
		"the plain name in a body",
		"use b::*; fn run() { use a::parse; parse(); }",
		"a.parse#2",
	],
])("brings a function by a use line of %s", async (_n, source, want) => {
	expect(await callsIn(`${BOTH_KINDS} ${source}`, "parse")).toEqual([want]);
});

it.each([
	["{self}", "use a::parse::{self}; fn run() { parse::x(); }", "x"],
	["{self as p}", "use a::parse::{self as p}; fn run() { p::x(); }", "x"],
	[
		"{self as p} in a body",
		"fn run() { use a::parse::{self as p}; p::x(); }",
		"x",
	],
])("brings a module by a use line of %s", async (_n, source, name) => {
	expect(await callsIn(`${BOTH_KINDS} ${source}`, name)).toEqual(["a.parse.x"]);
});

const withDependency = (name: string): Files => ({
	"Cargo.toml": pkg("app", `[dependencies]\n${name} = "1"\n`),
});

it.each([
	[
		"a dependency",
		"#[cfg(windows)] mod util { pub fn go() {} } fn run() { util::go(); }",
		["::go"],
	],
	[
		"a dependency in a use line of a body",
		"#[cfg(windows)] mod util { pub fn go() {} } fn run() { use util::go; go(); }",
		["::go"],
	],
	[
		"a crate of std",
		"#[cfg(windows)] mod std { pub fn go() {} } fn run() { std::go(); }",
		["::go"],
	],
	[
		"a crate that extern crate names",
		"extern crate util as lib; mod m { #[cfg(windows)] mod lib { pub fn go() {} } pub fn run() { lib::go(); } }",
		["::go"],
	],
	[
		"a crate, in the module of the same cfg",
		"#[cfg(windows)] mod m { mod util { pub fn go() {} } pub fn run() { util::go(); } }",
		["m.util.go"],
	],
	[
		"no crate",
		"#[cfg(windows)] mod other { pub fn go() {} } fn run() { other::go(); }",
		["other.go"],
	],
	[
		"a dependency, without cfg",
		"mod util { pub fn go() {} } fn run() { util::go(); }",
		["util.go"],
	],
	[
		"itself through a gated extern crate",
		"#[cfg(test)] extern crate self as me; pub fn go() {} fn run() { me::go(); }",
		["go"],
	],
])("reads a gated module with the name of %s", async (_n, source, want) => {
	const found = targets(
		await analyze({ ...withDependency("util"), "src/lib.rs": source }),
		source.includes("mod m") ? "src/lib.rs::m.run" : "src/lib.rs::run",
		"go",
	);
	expect(found.map((to) => to.replace("src/lib.rs::", ""))).toEqual(want);
});

const ON_WINDOWS =
	"#[cfg(windows)] mod util { pub fn go() {} pub struct T; impl T { pub fn go(&self) {} } }";

it.each([
	["a function", "#[cfg(windows)] fn run() { util::go(); }", "util.go"],
	["a statement", "fn run() { #[cfg(windows)] util::go(); }", "util.go"],
	["a block", "fn run() { #[cfg(windows)] { util::go(); } }", "util.go"],
	[
		"a match arm",
		"fn run(n: u8) { match n { #[cfg(windows)] 1 => util::go(), _ => {} } }",
		"util.go",
	],
	[
		"the arm after it",
		"fn run(n: u8) { match n { #[cfg(windows)] 1 => {} _ => util::go() } }",
		"::go",
	],
	[
		"a narrower cfg",
		"#[cfg(all(windows, test))] fn run() { util::go(); }",
		"util.go",
	],
	[
		"two attributes",
		"#[cfg(test)] fn run() { #[cfg(windows)] util::go(); }",
		"util.go",
	],
	[
		"a wider cfg",
		"#[cfg(any(windows, test))] fn run() { util::go(); }",
		"::go",
	],
	["another cfg", "#[cfg(test)] fn run() { util::go(); }", "::go"],
	["no other system", "#[cfg(unix)] fn run() { util::go(); }", "none"],
	["a use line", "#[cfg(windows)] use util::go; fn run() { go(); }", "util.go"],
	[
		"a use line of a body",
		"fn run() { #[cfg(windows)] use util::go; go(); }",
		"util.go",
	],
	[
		"the function of a use line",
		"#[cfg(windows)] fn run() { use util::go; go(); }",
		"util.go",
	],
	["a type", "#[cfg(windows)] fn run(t: util::T) { t.go(); }", "util.T.go"],
	["no cfg, a type", "fn run(t: util::T) { t.go(); }", "::go"],
	[
		"a type function",
		"#[cfg(windows)] fn run(t: &util::T) { util::T::go(t); }",
		"util.T.go",
	],
	[
		"no cfg, beside the other half of a pair",
		"#[cfg(not(windows))] mod util { pub fn go() {} } fn run() { util::go(); }",
		"util.go#0",
	],
	[
		"no cfg, beside a module for another cfg",
		"#[cfg(unix)] mod util { pub fn go() {} } fn run() { util::go(); }",
		"::go",
	],
	[
		"a function, for a name that the module lacks",
		"#[cfg(windows)] fn run() { util::gone::go(); }",
		"::go",
	],
	[
		"no cfg, for a name that it lacks",
		"fn run() { util::gone::go(); }",
		"none",
	],
])(
	"takes a gated module and not the crate of its name in %s",
	async (_n, source, want) => {
		const files = withDependency("util");
		expect(await callsIn(`${ON_WINDOWS} ${source}`, "go", files)).toEqual([
			want,
		]);
	},
);

const LOCAL_FOO = "mod local { pub mod foo { pub fn call() {} } }";

it.each([
	[
		"in front of a glob",
		`${LOCAL_FOO} use local::*; use ::foo::foo; fn run() { foo::call(); }`,
		["::call"],
	],
	[
		"in front of a glob, in another module",
		`${LOCAL_FOO} mod m { pub use ::foo::foo; pub use crate::local::*; } fn run() { m::foo::call(); }`,
		["::call"],
	],
	[
		"in a body, in front of the module",
		"mod foo { pub fn call() {} } fn run() { use ::foo::foo; foo::call(); }",
		["::call"],
	],
	[
		"in a body, in front of a glob of the body",
		`${LOCAL_FOO} fn run() { use ::foo::foo; use local::*; foo::call(); }`,
		["::call"],
	],
	[
		"beside a module, which then it cannot be",
		"mod foo { pub fn call() {} } use ::foo::foo; fn run() { foo::call(); }",
		["foo.call"],
	],
	[
		"with nothing of the repo",
		"use ::foo::foo; fn run() { foo::call(); }",
		["none"],
	],
	[
		"in a list, which says that it is a type",
		`${LOCAL_FOO} use local::*; use ::foo::foo::{self}; fn run() { foo::call(); }`,
		["none"],
	],
])(
	"does not take an import with the name of its crate for no module: %s",
	async (_n, source, want) => {
		const files = withDependency("foo");
		expect(await callsIn(source, "call", files)).toEqual(want);
	},
);

it.each([
	[
		"::me::t()",
		"extern crate self as me; pub fn t() {} fn run() { ::me::t(); }",
	],
	["me::t()", "extern crate self as me; pub fn t() {} fn run() { me::t(); }"],
	[
		"::me::t in a use line",
		"extern crate self as me; pub fn t() {} fn run() { use ::me::t; t(); }",
	],
	[
		"::me::t() in edition 2015",
		"extern crate self as me; pub fn t() {} fn run() { ::me::t(); }",
		"2015",
	],
])(
	"finds the crate that extern crate self names: %s",
	async (_n, source, edition = "2021") => {
		const files = {
			"Cargo.toml": pkg("app").replace('"2021"', `"${edition}"`),
		};
		expect(await callsIn(source, "t", files)).toEqual(["t"]);
	},
);

it.each([
	[
		"names nothing in a module below the root",
		"mod m { extern crate self as me; } pub fn t() {} fn run() { ::me::t(); }",
		["none"],
	],
	[
		"may be a dependency where cfg leaves it out",
		"#[cfg(test)] extern crate self as util; pub fn t() {} fn run() { ::util::t(); }",
		["::t"],
	],
	[
		"names another crate",
		"extern crate util as me; pub fn t() {} fn run() { ::me::t(); }",
		["none"],
	],
])(
	"reads the name that extern crate gives: it %s",
	async (_n, source, want) => {
		expect(await callsIn(source, "t", withDependency("util"))).toEqual(want);
	},
);

/** What `run` calls by the name `go` in a crate that depends on `dep`, another crate of the repo with a function `go`. */
const callsBesideDep = async (source: string): Promise<string[]> =>
	targets(
		await analyze({
			"Cargo.toml": pkg("app", '[dependencies]\ndep = { path = "dep" }\n'),
			"dep/Cargo.toml": pkg("dep"),
			"dep/src/lib.rs": "pub fn go() {}",
			"src/lib.rs": source,
		}),
		"src/lib.rs::run",
		"go",
	);

it.each([
	["another name", "extern crate dep as d; d::go();", ["dep/src/lib.rs::go"]],
	["its own name", "extern crate dep; dep::go();", ["dep/src/lib.rs::go"]],
	[
		"a name for an inner block",
		"extern crate dep as d; { d::go(); }",
		["dep/src/lib.rs::go"],
	],
	[
		"a name below the call",
		"d::go(); extern crate dep as d;",
		["dep/src/lib.rs::go"],
	],
	[
		"a name for a use line",
		"extern crate dep as d; use d::go; go();",
		["dep/src/lib.rs::go"],
	],
	[
		"the name of a module",
		"extern crate dep as m; m::go();",
		["dep/src/lib.rs::go"],
	],
	[
		"the name of a module, for std",
		"extern crate std as m; m::go();",
		["none"],
	],
	[
		"the name of a module, under a cfg",
		"#[cfg(x)] extern crate dep as m; m::go();",
		["::go"],
	],
	[
		"a name for the crate itself",
		"extern crate self as me; me::go();",
		["src/lib.rs::go"],
	],
	["no name", "extern crate dep as _; m::go();", ["src/lib.rs::m.go"]],
])("reads extern crate in a body: %s", async (_n, body, want) => {
	const source = `pub fn go() {} pub mod m { pub fn go() {} } pub fn run() { ${body} }`;
	expect(await callsBesideDep(source)).toEqual(want);
});

it.each([
	["a module", "extern crate dep as go; pub fn go() {} fn run() { go(); }"],
	["a body", "pub fn go() {} fn run() { extern crate dep as go; go(); }"],
])(
	"leaves the name of a crate to a function: extern crate in %s",
	async (_n, source) => {
		expect(await callsBesideDep(source)).toEqual(["src/lib.rs::go"]);
	},
);

const MK = "pub trait Mk { fn mk() {} }";

it.each([
	[
		"an imported C type",
		"use std::ffi::c_int; impl Mk for c_int {}",
		"c_int::mk()",
	],
	["a C type", "impl Mk for std::ffi::c_int {}", "std::ffi::c_int::mk()"],
	[
		"a C type behind a blanket impl",
		"impl<T> Mk for T {}",
		"std::ffi::c_int::mk()",
	],
	["a type of libc", "impl<T> Mk for T {}", "libc::size_t::mk()"],
	[
		"a vector type",
		"use std::arch::x86_64::__m128i; impl Mk for __m128i {}",
		"std::arch::x86_64::__m128i::mk()",
	],
	[
		"a type under another name",
		"use std::arch::x86_64::__m128i as vec4; impl Mk for vec4 {}",
		"vec4::mk()",
	],
	["a type of the language", "impl Mk for i32 {}", "i32::mk()"],
])("keeps a call of what a repo trait gives to %s", async (_n, items, call) => {
	expect(await callsIn(`${MK} ${items} fn run() { ${call}; }`, "mk")).toEqual([
		"::mk",
	]);
});

it.each([
	["a module of std", "impl Mk for std::ffi::c_int {}", "std::mem::mk()"],
	["a function of a dependency", "impl<T> Mk for T {}", "libc::mk()"],
	[
		"another function of a C type",
		"impl<T> Mk for T {}",
		"std::ffi::c_int::other()",
	],
])("knows that no repo trait gives %s", async (_n, items, call) => {
	const name = call.includes("other") ? "other" : "mk";
	expect(await callsIn(`${MK} ${items} fn run() { ${call}; }`, name)).toEqual([
		"none",
	]);
});

/** `n` modules that each have the file src/shared.rs as a module, the last with a function of its own. */
const sharing = (n: number): Files => {
	const names = Array.from({ length: n }, (_, i) => `m${i}`);
	return {
		"src/lib.rs": `mod common; ${names.map((name) => `mod ${name};`).join(" ")}`,
		"src/common.rs": "pub fn hit() {}",
		"src/shared.rs": "pub fn run() { super::hit(); crate::common::hit(); }",
		...Object.fromEntries(
			names.map((name, i) => [
				`src/${name}.rs`,
				`#[path = "shared.rs"] mod shared; ${i < n - 1 ? "use crate::common::hit;" : "pub fn hit() {}"}`,
			]),
		),
	};
};

it.each([2, 4, 5, 64, 65, 70])(
	"does not leave out any of %i modules that one file is",
	async (n) => {
		const files = sharing(n);
		expect(
			targets(await analyze(files), "src/shared.rs::run", "hit").sort(),
		).toEqual(["::hit", "src/common.rs::hit"]);
		expect(
			edges(files).filter((edge) => edge.endsWith("-> src/shared.rs")),
		).toHaveLength(n);
	},
);

it("links through the parent of a file that many modules are", async () => {
	const files = sharing(20);
	files["src/m19.rs"] = files["src/m0.rs"];
	expect(targets(await analyze(files), "src/shared.rs::run", "hit")).toEqual([
		"src/common.rs::hit",
		"src/common.rs::hit",
	]);
});

const chain = (length: number, isReversed: boolean): string => {
	const modules = Array.from(
		{ length },
		(_, i) => `pub mod m${i} { pub use crate::m${i + 1}::f; }`,
	);
	modules.push(`pub mod m${length} { pub fn f() {} }`);
	if (isReversed) modules.reverse();
	return modules.join("\n");
};

it.each([
	[18, false],
	[23, false],
	[300, false],
	[300, true],
])("follows a chain of %i imports", async (length, isReversed) => {
	const source = `${chain(length, isReversed)}\nfn run() { m0::f(); }`;
	expect(await callsIn(source, "f")).toEqual([`m${length}.f`]);
});

it("follows a chain of imports in a body", async () => {
	const uses = Array.from(
		{ length: 60 },
		(_, i) => `use n${i + 1} as n${i};`,
	).join(" ");
	const source = `mod a { pub fn f() {} } fn run() { ${uses} use a as n60; n0::f(); }`;
	expect(await callsIn(source, "f")).toEqual(["a.f"]);
});

it("leaves a private import out of what a glob around it brings", async () => {
	const source = `pub use dep::*; pub use data::*; pub use shape::*;
		mod shape { pub struct Shape; }
		mod data { use crate::{help, Shape}; pub fn run() { help(); } }`;
	const found = await analyze({ "src/lib.rs": source });
	expect(targets(found, "src/lib.rs::data.run", "help")).toEqual(["none"]);
	const shape = found.refs?.find(
		(r) => r.kind === "import" && r.name === "Shape",
	);
	expect(shape?.to).toBe("src/lib.rs::shape.Shape");
});

it("leaves an import open that others change for ever", async () => {
	const source = `mod a { pub use crate::b::x as f; pub use crate::b::f as x; }
		mod b { pub use crate::a::x as f; pub use crate::a::f as x; }
		pub fn f() {} fn run() { a::f(); crate::f(); }`;
	expect((await callsIn(source, "f")).sort()).toEqual(["::f", "f"]);
});
