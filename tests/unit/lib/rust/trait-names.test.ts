import { describe, expect, it } from "vitest";
import { callsOf } from "../../../helpers/rust-analyze.js";

const MANIFEST = `[package]
name = "fixture"
version = "0.1.0"
edition = "2021"
[dependencies]
dep = "1"
`;

/** What the calls of `name` in `fn t() { body }` give, beside `items`. */
const callsIn = (
	items: string,
	body: string,
	name: string,
): Promise<string[]> =>
	callsOf(
		{
			"Cargo.toml": MANIFEST,
			"src/lib.rs": `extern crate alloc; ${items}\npub fn t() { ${body} }`,
		},
		"src/lib.rs::t",
		name,
	);

const IMPL = "pub struct X; impl Go for X { fn hit(&self) {} }";
const EMPTY = "pub struct X; impl Go for X {}";
const pair = (a: string, b: string): string =>
	`#[cfg(x)] use ${a}; #[cfg(not(x))] use ${b};`;
const TWO =
	"pub mod a { pub trait Go { fn hit(&self) {} } } pub mod b { pub trait Go { fn hit(&self) {} } }";
const MACRO =
	"macro_rules! tr { ($n:ident) => { pub trait $n { fn hit(&self) {} } } } tr!(Go);";
// `X` leads to a type with a method of the same name.
const DEREF =
	"pub struct A; impl A { pub fn hit(&self) {} } impl std::ops::Deref for X { type Target = A; fn deref(&self) -> &A { &A } }";

const NAMES: [string, string][] = [
	["a macro makes it", MACRO],
	["cfg picks one of two", `${TWO} ${pair("a::Go", "b::Go")}`],
	[
		"cfg picks one of two under another name",
		`${TWO.replaceAll("Go", "Old")} ${pair("a::Old as Go", "b::Old as Go")}`,
	],
	[
		"cfg picks one of three",
		`${TWO} pub mod c { pub trait Go { fn hit(&self) {} } }
#[cfg(x)] use a::Go; #[cfg(all(not(x), y))] use b::Go; #[cfg(all(not(x), not(y)))] use c::Go;`,
	],
];
// The other crate may have impls of its own for every type.
const OUTSIDE: [string, string][] = [
	["a glob of a dependency brings it", "use dep::*;"],
	[
		"cfg picks one of the repo or one from outside",
		`${TWO} ${pair("a::Go", "dep::Go")}`,
	],
];

describe("an impl of a trait without one name", () => {
	it.each(NAMES)("is the one that runs: %s", async (_n, names) => {
		for (const body of ["X.hit();", "X::hit(&X);"])
			expect(await callsIn(`${names} ${IMPL}`, body, "hit")).toEqual([
				"src/lib.rs::X.hit",
			]);
	});

	it.each(OUTSIDE)("may not be the one that runs: %s", async (_n, names) => {
		for (const body of ["X.hit();", "X::hit(&X);"])
			expect(await callsIn(`${names} ${IMPL}`, body, "hit")).toEqual(["::hit"]);
	});

	it("is not proved where only one of its two traits is in scope", async () => {
		const traits = `${TWO} pub struct X; ${DEREF} mod i { ${pair("crate::a::Go as G", "crate::b::Go as G")} impl G for crate::X { fn hit(&self) {} } }`;
		const one = `${traits} use a::Go;`;
		const both = `${one} use b::Go as _;`;
		const nothingBehind = both.replace(DEREF, "");
		expect(await callsIn(one, "X.hit();", "hit")).toEqual(["::hit"]);
		expect(await callsIn(nothingBehind, "X.hit();", "hit")).toEqual([
			"src/lib.rs::i.X.hit",
		]);
	});

	it.each([
		["std's in scope", "use std::io::Read; impl dep::Read for X", "read"],
		["std's in the prelude", "impl dep::Iterator for X", "next"],
		[
			"a glob",
			"mod d { use dep::*; impl IntoIterator for crate::X",
			"into_iter",
		],
	])(
		"is not proved for a trait of a dependency with the name of %s",
		async (_n, impl, name) => {
			const end = impl.startsWith("mod") ? "}" : "";
			const items = `${DEREF.replace("hit", name)} pub struct X; ${impl} { fn ${name}(&self) {} } ${end}`;
			expect(await callsIn(items, `X.${name}();`, name)).toEqual([`::${name}`]);
		},
	);

	it("covers every type through a parameter", async () => {
		const items = `${MACRO} pub struct X; impl<T> Go for T { fn hit(&self) {} }`;
		expect(await callsIn(items, "X.hit();", "hit")).toEqual([
			"src/lib.rs::T.hit",
		]);
	});

	it.each([...NAMES, ...OUTSIDE])(
		"may leave the method to the trait: %s",
		async (_n, names) => {
			const items = `${names} ${EMPTY}`;
			expect(await callsIn(items, "X.hit();", "hit")).toEqual(["::hit"]);
			const both = `${items} ${DEREF}`;
			expect(await callsIn(both, "X.hit();", "hit")).toEqual(["::hit"]);
		},
	);

	it.each([
		[
			"an inherent method that comes later",
			`${MACRO.replace("&self", "self")} pub struct X; mod z { use super::*; impl Go for X { fn hit(self) {} } } impl X { pub fn hit(&self) {} }`,
		],
		[
			"a second trait of the same name",
			`pub struct X; ${["p", "q"].map((m) => `mod ${m} { use super::X; use dep::${m}::*; impl Go for X { fn hit(&self) {} } }`).join(" ")} use dep::*;`,
		],
		["a cfg on the impl", `${MACRO} ${IMPL.replace("impl", "#[cfg(y)] impl")}`],
		[
			"arguments of the trait",
			"use dep::*; pub struct X; impl Go<u8> for X { fn hit(&self) {} }",
		],
		[
			"another type",
			"use dep::*; pub struct X; impl Go for dep::Id<X> { fn hit(&self) {} }",
		],
	])("is in doubt beside %s", async (_n, items) => {
		expect(await callsIn(items, "X.hit();", "hit")).toEqual(["::hit"]);
	});

	it("does not take the place of an inherent method that a path names", async () => {
		const items = `${MACRO} ${EMPTY} impl X { pub fn hit(&self) {} }`;
		expect(await callsIn(items, "X::hit(&X);", "hit")).toEqual([
			"src/lib.rs::X.hit",
		]);
	});

	it("may take self by value, before an inherent method that borrows", async () => {
		const items = `${MACRO.replace("&self", "self")} ${EMPTY} impl X { pub fn hit(&self) {} }`;
		expect(await callsIn(items, "X.hit();", "hit")).toEqual(["::hit"]);
	});

	it("does not take the place of a trait that is certain", async () => {
		const items = `${MACRO} ${EMPTY} pub trait Do { fn hit(&self); } impl Do for X { fn hit(&self) {} }`;
		expect(await callsIn(items, "X::hit(&X);", "hit")).toEqual([
			"src/lib.rs::X.hit",
		]);
	});

	// A macro around its import leaves the name of the trait, and so what it declares.
	const HIDDEN = (method: string): string =>
		`macro_rules! all { ($($t:tt)*) => { $($t)* } } macro_rules! other { () => { fn hit(&self) {} } }
mod p { pub trait Go { ${method} } } mod m { all! { use crate::p::Go; } ${EMPTY} } use m::X; use p::Go as _;`;

	it("leaves out what no trait of its name declares", async () => {
		const items = `${HIDDEN("fn stay(&self) {}")} ${DEREF}`;
		expect(await callsIn(items, "X.hit();", "hit")).toEqual([
			"src/lib.rs::A.hit",
		]);
	});

	it.each([
		["its own method", "fn hit(&self) {}", "::hit"],
		["a name that it is given", "fn $m(&self) {}", "::hit"],
		["items that it is given", "$($more)*", "::hit"],
		["a macro that is not there", "other! {}", "::hit"],
		["a macro that holds the method", "holds! {}", "::hit"],
		["a macro that calls such a macro", "calls! {}", "::hit"],
		["a macro that gives another one the name", "gives! {}", "::hit"],
		["a macro that only calls the method", "uses! {}", "src/lib.rs::A.hit"],
		["a macro that is given the name", "named! { hit }", "::hit"],
		["a macro that is given what is given", "named! { $n }", "::hit"],
		[
			"a macro that is given another name",
			"named! { stay }",
			"src/lib.rs::A.hit",
		],
		["a macro defined in a call, with its method", "wrapped! { hit }", "::hit"],
		[
			"a macro defined in a call, with another one",
			"wrapped! { stay }",
			"src/lib.rs::A.hit",
		],
		["a macro defined in a macro", "late! {}", "::hit"],
		["a name in a repetition", "$(#[$a])* pub fn hit(&self) {}", "::hit"],
		[
			"a method behind one whose body is given",
			"fn stay(&self) $body fn hit(&self) {}",
			"::hit",
		],
		["another method", "fn stay(&self) { fn hit() {} }", "src/lib.rs::A.hit"],
		[
			"another method with types that are given",
			"type $T: $B; const $N: $T = $v; fn stay<$T>(&self) -> $T where $T: $B; fn next(&self) -> fn(u8) -> u8;",
			"src/lib.rs::A.hit",
		],
		[
			"another method with attributes",
			"$(#[$a])* $v fn stay(&self) {}",
			"src/lib.rs::A.hit",
		],
	])(
		"counts what the trait of a macro declares: %s",
		async (_n, declared, to) => {
			// Beside it a macro that writes functions of any name, in no trait.
			const items = `macro_rules! any { ($n:ident) => { fn $n() {} fn hit() {} } }
macro_rules! holds { () => { fn hit(&self) {} } } macro_rules! calls { () => { holds! {} } }
macro_rules! named { ($n:ident) => { fn $n(&self) {} } } macro_rules! gives { () => { named! { hit } } }
macro_rules! uses { () => { fn stay(&self) { A.hit() } } }
macro_rules! all { ($($x:tt)*) => { $($x)* } } all! { macro_rules! wrapped { ($n:ident) => { fn $n(&self) {} } } }
macro_rules! makes { ($n:ident) => { macro_rules! late { () => { fn $n(&self) {} } } } } makes!(hit);
macro_rules! tr { ($($x:tt)*) => { pub trait Go { ${declared} } } } mod m { tr!(zz); ${EMPTY} } use m::*; ${DEREF}`;
			expect(await callsIn(items, "X.hit();", "hit")).toEqual([to]);
		},
	);

	it.each([
		["a default in braces", "Go<const N: usize = { 3 }>"],
		["an argument in braces", "Go: Sized + a::Of<{ 3 }>"],
		["a list of conditions", "Go where Self: Sized,"],
	])("finds the body of a trait of a macro behind %s", async (_n, header) => {
		const items = `macro_rules! tr { ($($x:tt)*) => { pub trait ${header} { fn hit(&self) {} } } } mod m { tr!(zz); ${EMPTY} } use m::*; ${DEREF}`;
		expect(await callsIn(items, "X.hit();", "hit")).toEqual(["::hit"]);
	});

	const WRAP = "macro_rules! all { ($($t:tt)*) => { $($t)* } }";
	const RE = "macro_rules! re { ($n:ident) => { use dep::Go as $n; } }";
	it.each([
		["a macro", `${RE} CALL`, "re!(Do);"],
		["a macro in a call", `${WRAP} ${RE} CALL`, "all! { re!(Do); }"],
		["a macro defined in a call", `${WRAP} all! { ${RE} } CALL`, "re!(Do);"],
		[
			"a macro that hands on its name",
			`${WRAP} ${RE} macro_rules! two { ($n:ident) => { all! { re!($n); } } } CALL`,
			"two!(Do);",
		],
	])(
		"counts a trait from outside that %s gives a name of the repo",
		async (_n, items, call) => {
			const module = `mod m { ${call} pub struct X; impl Do for X {} } use m::*;`;
			const all = `${items.replace("CALL", module)} mod z { pub trait Do { fn stay(&self) {} } } ${DEREF}`;
			expect(await callsIn(all, "X.hit();", "hit")).toEqual(["::hit"]);
			expect(await callsIn(all, "X::hit(&X);", "hit")).toEqual(["::hit"]);
		},
	);

	it("counts any trait where a macro gives one another name", async () => {
		const items = `macro_rules! re { ($n:ident) => { use a::Go as $n; } } ${TWO} mod m { use super::a; re!(Do); pub struct X; impl Do for X {} } use m::X; use a::Go as _; ${DEREF}`;
		expect(await callsIn(items, "X.hit();", "hit")).toEqual(["::hit"]);
	});

	it.each([
		["a marker of std", "Send"],
		["a trait of std without the method", "Read"],
	])("leaves out %s", async (_n, trait) => {
		const items = `mod m { dep::mk!(zz); use std::io::*; use std::fmt::*; pub struct X; unsafe impl ${trait} for X {} } use m::X; ${DEREF}`;
		expect(await callsIn(items, "X.hit();", "hit")).toEqual([
			"src/lib.rs::A.hit",
		]);
	});

	it("counts what a trait of its name declares with a body", async () => {
		const items = `${HIDDEN("fn hit(&self) {}")} ${DEREF}`;
		expect(await callsIn(items, "X.hit();", "hit")).toEqual(["::hit"]);
	});
});

describe("an impl in a body for a trait under another name", () => {
	const OLD = "pub mod a { pub trait Old { fn hit(&self) {} } } pub struct X;";

	it.each([
		["the trait's own", "use a::Old; impl Old for X {} X.hit();", ""],
		["another", "use a::Old as Go; impl Go for X {} X.hit();", ""],
		[
			"another, in another body",
			"X.hit();",
			"use a::Old as _; fn s() { use a::Old as Go; impl Go for X {} }",
		],
	])("may run the method of the trait: %s", async (_n, body, more) => {
		expect(await callsIn(`${OLD} ${DEREF} ${more}`, body, "hit")).toEqual([
			"::hit",
		]);
	});

	it("may be the Deref that a step takes", async () => {
		const items =
			"pub struct A; impl A { pub fn hit(&self) {} } pub struct X; pub struct B; impl B { pub fn hit(&self) {} }";
		const body =
			"use std::ops::Deref as D; impl D for X { type Target = B; fn deref(&self) -> &B { &B } } X.hit();";
		expect(await callsIn(items, body, "hit")).toEqual(["::hit"]);
	});
});

describe("an impl of a trait that may be one of std by its name", () => {
	const TYPES =
		"pub struct A; impl A { pub fn hit(&self) {} } pub struct X; pub struct Y;";
	const TARGET = "{ type Target = A; fn deref(&self) -> &A { &A } }";
	// Where the cfg is not there, only what `X` dereferences to has the method.
	const GATED = [
		[
			"mod w { pub trait T { fn hit(&self); } impl T for crate::X { fn hit(&self) {} } } #[cfg(a)] use w::T;",
			"src/lib.rs::w.X.hit",
		],
		["#[cfg(a)] impl X { pub fn hit(&self) {} }", "src/lib.rs::X.hit"],
	];
	const WAYS = `mod o { pub fn z() {} } mod m { ${Array.from({ length: 17 }, (_, i) => `#[cfg(b${i})] pub use crate::o::*;`).join(" ")} }`;
	const MAKES =
		"macro_rules! mk { ($n:ident) => { pub mod $n { pub fn z() {} } } }";

	const MAY_BE: [string, string][] = [
		["a path into a dependency", "impl dep::Deref"],
		["an import from one", "use dep::Deref; impl Deref"],
		["an import under another name", "use dep::Deref as D; impl D"],
		["a glob of one", "use dep::*; impl Deref"],
		["a glob of one through the repo", "use crate::pre::*; impl Deref"],
		[
			"std beside a glob of what a macro makes",
			"mk!(q); use self::q::*; impl std::ops::Deref",
		],
		[
			"std beside a glob of what an outside macro makes",
			"dep::mk!(); use self::q::*; impl std::ops::Deref",
		],
		[
			"std beside more ways than are followed",
			"use crate::m::*; impl std::ops::Deref",
		],
	];
	const around = (header: string, type: string): string =>
		`${TYPES} ${WAYS} mod pre { pub use dep::*; } ${MAKES} mod d { use crate::{A, X, Y}; ${header} for ${type} ${TARGET} }`;

	it.each(MAY_BE)(
		"may be the Deref that a step takes: %s",
		async (_n, impl) => {
			for (const [gated] of GATED) {
				const items = `${around(impl, "X")} ${gated}`;
				expect(await callsIn(items, "X.hit();", "hit")).toEqual(["::hit"]);
			}
		},
	);

	it.each([
		...MAY_BE.map(([name, impl]) => [`${name}, for another type`, impl, "Y"]),
		["another trait of a dependency", "impl dep::Other", "X"],
		[
			"a trait of the repo with the name",
			"pub trait Deref { type Target; fn deref(&self) -> &A; } impl Deref",
			"X",
		],
		["DerefMut of a dependency", "impl dep::DerefMut", "Y"],
	])("leaves a step alone: %s", async (_n, impl, type) => {
		for (const [gated, to] of GATED) {
			const items = `${around(impl, type)} ${gated}`;
			expect(await callsIn(items, "X.hit();", "hit")).toEqual([to]);
		}
	});

	it("may be the bound of an impl for every type", async () => {
		const items = (impl: string): string =>
			`${TYPES} ${impl} for X {} impl std::ops::Deref for X ${TARGET} pub trait U { fn hit(&self) {} } impl<T: std::fmt::Debug> U for T {}`;
		const callIn = (impl: string): Promise<string[]> =>
			callsIn(items(impl), "X.hit();", "hit");
		expect(await callIn("impl dep::Debug")).toEqual(["::hit"]);
		expect(await callIn("impl dep::Other")).toEqual(["src/lib.rs::A.hit"]);
	});

	it("may be the trait that a path names", async () => {
		const from = "for X { fn from(_: Y) -> X { X } }";
		for (const impl of ["impl dep::From<Y>", "use dep::*; impl From<Y>"])
			expect(
				await callsIn(
					`${TYPES} ${impl} ${from}`,
					"let _: X = std::convert::From::from(Y);",
					"from",
				),
			).toEqual(["::from"]);
	});
});

describe("a trait of std through std, core and alloc", () => {
	const HASHER =
		"pub struct H; impl Hasher for H { fn finish(&self) -> u64 { 0 } fn write(&mut self, b: &[u8]) {} }";

	it.each([
		[
			"a function",
			pair("std::default::Default", "core::default::Default"),
			"pub struct H; impl Default for H { fn default() -> H { H } }",
			"H::default();",
			"default",
		],
		[
			"under another name",
			pair("std::default::Default as D", "core::default::Default as D"),
			"pub struct H; impl D for H { fn default() -> H { H } }",
			"H::default();",
			"default",
		],
		[
			"a method",
			pair("std::hash::Hasher", "core::hash::Hasher"),
			HASHER,
			"H.finish();",
			"finish",
		],
		[
			"the crate itself",
			pair("std as lib", "core as lib"),
			HASHER.replace("Hasher", "lib::hash::Hasher"),
			"use std::hash::Hasher; H.finish();",
			"finish",
		],
		[
			"alloc",
			pair("std::borrow::ToOwned", "alloc::borrow::ToOwned"),
			"pub struct H; impl ToOwned for H { type Owned = H; fn to_owned(&self) -> H { H } }",
			"H.to_owned();",
			"to_owned",
		],
	])("is one trait: %s", async (_n, uses, impl, body, name) => {
		expect(await callsIn(`${uses} ${impl}`, body, name)).toEqual([
			`src/lib.rs::H.${name}`,
		]);
	});

	it("is one type as well", async () => {
		const items = `${pair("std::vec::Vec", "alloc::vec::Vec")} pub trait Go { fn hit(&self); }
impl Go for Vec<u8> { fn hit(&self) {} } impl Go for std::string::String { fn hit(&self) {} }`;
		expect(await callsIn(items, "Vec::<u8>::new().hit();", "hit")).toEqual([
			"src/lib.rs::Vec.hit",
		]);
	});

	it.each([
		["another module", "std::fmt::Write", "std::io::Write"],
		["another crate", "std::io::Write", "dep::io::Write"],
	])("is another trait in %s", async (_n, a, b) => {
		const items = `${pair(a, b)} pub struct X; impl Write for X {} ${DEREF}`;
		expect(
			await callsIn(
				items.replaceAll("hit", "write_fmt"),
				"let mut x = X; x.write_fmt();",
				"write_fmt",
			),
		).toEqual(["::write_fmt"]);
	});
});

describe("a type of std with the name of a trait", () => {
	const EXT = `use std::io; pub trait IoErrorExt { fn not_found(m: &str) -> Self; }
impl IoErrorExt for io::Error { fn not_found(m: &str) -> Self { io::Error::other(m.to_string()) } }`;
	const from = (type: string): string =>
		`pub struct Mine; impl From<Mine> for ${type} { fn from(_: Mine) -> Self { todo!() } }`;
	const hit = (impl: string): string =>
		`pub trait Go { fn hit(&self) {} } impl${impl} {}`;

	it.each([
		["its module", EXT, 'io::Error::not_found("x");', "not_found"],
		["its path", EXT, 'std::io::Error::not_found("x");', "not_found"],
		[
			"an import",
			`${EXT} use std::io::Error;`,
			'Error::not_found("x");',
			"not_found",
		],
		[
			"another name",
			`${EXT} use std::io::Error as E;`,
			'E::not_found("x");',
			"not_found",
		],
		["a From", from("std::io::Error"), "std::io::Error::from(Mine);", "from"],
		[
			"a From of fmt",
			from("std::fmt::Error"),
			"std::fmt::Error::from(Mine);",
			"from",
		],
		[
			"a body of the trait",
			hit(" Go for std::io::Error"),
			"std::io::Error::hit(&e);",
			"hit",
		],
		["an impl for all", hit("<T> Go for T"), "std::io::Error::hit(&e);", "hit"],
		[
			"another type",
			hit(" Go for std::path::Display<'_>"),
			"std::path::Display::hit(&e);",
			"hit",
		],
	])("may have a function of the repo: %s", async (_n, items, body, name) => {
		expect(await callsIn(items, body, name)).toEqual([`::${name}`]);
	});

	it.each([
		["one of std", EXT, 'std::io::Error::other("x");', "other", "none"],
		[
			"one of the trait",
			"pub struct X; impl std::error::Error for X { fn source(&self) -> Option<&(dyn std::error::Error + 'static)> { None } }",
			"std::error::Error::source(&X);",
			"source",
			"src/lib.rs::X.source",
		],
	])("leaves %s as it is", async (_n, items, body, name, want) => {
		expect(await callsIn(items, body, name)).toEqual([want]);
	});
});

describe("a trait beside an import that may be a derive only", () => {
	const TRAIT = "mod e { pub trait Go { fn hit(&self) {} } }";

	it.each([
		["the same module", `${TRAIT} pub use e::Go; pub use dep::Go;`],
		[
			"an import under a cfg",
			`${TRAIT} #[cfg(x)] pub use dep::Go; pub use e::Go;`,
		],
		["an item", "#[cfg(x)] pub use dep::Go; pub trait Go { fn hit(&self) {} }"],
		[
			"both under one cfg",
			`${TRAIT} pub use inner::Go; mod inner { pub use crate::e::Go; #[cfg(x)] pub use dep::Go; }`,
		],
	])("is the one of the repo: %s", async (_n, uses) => {
		const items = `${uses} mod user { pub struct X; impl crate::Go for X {} } use user::X;`;
		const got = await callsIn(items, "X.hit();", "hit");
		expect(got.map((to) => to.replace(/^.*::(?:e\.)?/u, ""))).toEqual([
			"Go.hit",
		]);
	});

	it("may be the other one where a cfg leaves out that of the repo", async () => {
		const items = `${TRAIT} #[cfg(x)] pub use e::Go; #[cfg(not(x))] pub use dep::Go; pub struct X; impl Go for X {}`;
		expect(await callsIn(items, "X.hit();", "hit")).toEqual(["::hit"]);
	});

	it("holds for types too", async () => {
		const items =
			"mod e { pub struct T; impl T { pub fn hit() {} } } pub use e::T; #[cfg(x)] pub use dep::T;";
		expect(await callsIn(items, "T::hit();", "hit")).toEqual([
			"src/lib.rs::e.T.hit",
		]);
	});
});
