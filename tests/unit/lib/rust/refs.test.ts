import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import type { RepoAnalysis } from "../../../../src/lib/lang-adapter.js";
import type { RefEdge } from "../../../../src/lib/models.js";
import { navCapabilities } from "../../../../src/lib/symbols.js";
import { analyze, targets } from "../../../helpers/rust-analyze.js";

const FIXTURE = fileURLToPath(
	new URL("../../../fixtures/rust-workspace/", import.meta.url),
);
const LIB = "src/lib.rs";

const plain = (key: string | undefined) => key?.replace(`${LIB}::`, "");

/** The rows of some kinds of `lib.rs` as `[name, to, from]`, keys without the file, in source order. */
async function rows(
	source: string,
	...kinds: RefEdge["kind"][]
): Promise<[string, string | undefined, string | undefined][]> {
	const b = await analyze({ [LIB]: source });
	return b
		.refs!.filter((r) => kinds.includes(r.kind))
		.sort(
			(x, y) => x.range.line - y.range.line || x.range.column - y.range.column,
		)
		.map((r) => [r.name, plain(r.to), plain(r.from)]);
}

/** The text that the range of each row covers. */
async function written(
	source: string,
	kind: RefEdge["kind"],
): Promise<string[]> {
	const b = await analyze({ [LIB]: source });
	const lines = source.split("\n");
	return b
		.refs!.filter((r) => r.kind === kind)
		.map(({ range }) =>
			lines[range.line - 1].slice(range.column - 1, range.endColumn),
		);
}

const KINDS = `
mod m { pub fn g() {} }
pub struct S;
pub trait Tr {}
fn f() {}
`;

it.each([
	["call", "f();", "f"],
	["new", "S {};", "S"],
	["type", "let x: S;", "S"],
	["implements", "impl Tr for S {}", "Tr"],
	["extends", "trait Sub: Tr {}", "Tr"],
	["import", "use m::g;", "m.g"],
	["export", "pub use m::g;", "m.g"],
] as const)("emits each reference kind: %s", async (kind, snippet, key) => {
	const inBody = ["call", "new", "type"].includes(kind);
	const source = KINDS + (inBody ? `fn h() { ${snippet} }` : snippet);
	expect((await rows(source, kind)).map(([, to]) => to)).toEqual([key]);
	if (kind === "implements") expect(await rows(source, "extends")).toEqual([]);
	if (kind === "export") expect(await rows(source, "import")).toEqual([]);
});

const VALUES = `
pub struct S;
impl S { pub fn go(x: u8) {} }
pub fn parse(x: u8) {}
mod a { pub fn twice(x: u8) {} }
mod b { pub fn twice(x: u8) {} }
use a::*;
use b::*;
mod m { pub fn g() {} }
`;

it.each([
	["passed by name", "x.map(parse);", "parse"],
	["method path", "x.map(S::go);", "S.go"],
	["attribute string", '#[serde(default = "parse")] struct T;', "parse"],
	["several fit", "x.map(twice);", undefined],
	["only in the import line", "use m::g;", "no row"],
])("emits value refs: %s", async (_, snippet, expected) => {
	const inBody = snippet.startsWith("x.");
	const source = VALUES + (inBody ? `fn h(x: V) { ${snippet} }` : snippet);
	expect((await rows(source, "value")).map(([, to]) => to)).toEqual(
		expected === "no row" ? [] : [expected],
	);
});

it("does not emit value for a call or a local with the same name", async () => {
	const source = `
pub fn parse() {}
struct S;
impl S { fn go(&self) {} }
fn f() { parse(); parse::<u8>(); S.go(); S::go(&S); }
fn g() { let parse = 1; take(parse); }
fn h(parse: u8) { take(parse); }
fn i() { fn parse() {} let x = parse; }
fn j(o: Option<u8>) { if let Some(parse) = o { take(parse) } let _ = |parse: u8| parse; }
fn k() { custom!(parse()); custom!(a.parse); custom!(parse: 1); custom!(parse = 1); custom!(parse!()); }
fn l() { use std::mem::drop as parse; take(parse); }
`;
	expect(await rows(source, "value")).toEqual([]);
});

it("lists value in navCapabilities", () =>
	expect(navCapabilities().referenceKinds).toContain("value"));

it("gives a value row for every form that names a function", async () => {
	const source = `
pub fn parse() {}
pub struct S;
impl S { pub fn go(self) {} fn me() { take(Self::go); } }
pub trait Tr { fn save(&self) {} }
impl Tr for S {}
struct H { run: fn(), parse: fn() }
const C: fn() = parse;
static T: [fn(); 1] = [parse];
fn f() {
	take(parse);
	take(S::go);
	take(<S as Tr>::save);
	take(Tr::save);
	take(parse::<u8>);
	let a = parse;
	let b = H { run: parse, parse };
	let c = [parse];
	let d = &parse;
	let e = parse as fn();
	(parse)();
	assert_eq!(x, parse);
}
fn r() -> fn() { parse }
`;
	expect(await rows(source, "value")).toEqual([
		["go", "S.go", "S.me"],
		["parse", "parse", "C"],
		["parse", "parse", "T"],
		["parse", "parse", "f"],
		["go", "S.go", "f"],
		["save", "Tr.save", "f"],
		["save", "Tr.save", "f"],
		["parse", "parse", "f"],
		["parse", "parse", "f"],
		["parse", "parse", "f"],
		["parse", "parse", "f"],
		["parse", "parse", "f"],
		["parse", "parse", "f"],
		["parse", "parse", "f"],
		["parse", "parse", "f"],
		["parse", "parse", "f"],
		["parse", "parse", "r"],
	]);
});

it("gives a value row to a function whose `::` before the generic arguments is missing", async () => {
	const source = "fn parse() {}\nfn f() { let x = parse<u8>(1); }";
	expect(await rows(source, "value", "call")).toEqual([
		["parse", "parse", "f"],
	]);
});

it("gives no value row to what is certainly no repo function", async () => {
	const source = `
pub struct W(u8);
pub enum E { V(u8), U }
struct S;
impl S { fn drop(&self) {} fn len(&self) {} }
const N: u8 = 1;
fn f(x: V) {
	x.map(W);
	x.map(E::V);
	x.map(E::U);
	x.map(Some);
	x.map(std::mem::drop);
	x.map(drop);
	x.map(N);
	custom!(W, E::V, std::mem::drop, len, unknown, a::unknown);
}
`;
	expect(await rows(source, "value")).toEqual([]);
});

it("leaves to unset where a path to a repo function name does not resolve", async () => {
	const source = `
struct S;
impl S { fn go(&self) {} }
fn f<T>(x: V) {
	x.map(T::go);
	x.map(crate::nope::go);
	custom!(super::nope::go);
}
`;
	expect(await rows(source, "value")).toEqual([
		["go", undefined, "f"],
		["go", undefined, "f"],
		["go", undefined, "f"],
	]);
});

it("gives value rows in code that the tracker does not walk", async () => {
	const source = `
pub fn bench() {}
pub fn index() {}
pub struct S;
impl S { pub fn go() {} }
pub trait Tr { fn save() {} }
criterion_group!(benches, bench);
macro_rules! m { () => { take($crate::index); take(<S as Tr>::save) }; }
impl S { fn me() { custom!(Self::go); } }
fn f() { custom![S::go, index::<u8>]; custom!({ use crate::bench; }); }
fn g(x: u8) { matches!(x, n if take(bench)); }
`;
	expect(await rows(source, "value")).toEqual([
		["bench", "bench", undefined],
		["index", "index", "m"],
		["save", "Tr.save", "m"],
		["go", "S.go", "S.me"],
		["go", "S.go", "f"],
		["index", "index", "f"],
		["bench", "bench", "g"],
	]);
});

it("gives value rows in a region that did not parse, and in a file that the tracker cannot walk", async () => {
	expect(await rows("fn parse() {}\nfn f() { @ parse @ }", "value")).toEqual([
		["parse", undefined, "f"],
	]);
	// The tracker recurses into the calls around, and gives up on the file.
	const nest = `${"wrap(".repeat(5000)}0${")".repeat(5000)}`;
	const deep = `fn parse() {}\nfn f() { take(parse); ${nest}; }`;
	expect(await rows(deep, "value")).toEqual([["parse", "parse", "f"]]);
});

it("reads names and strings in attributes that are not built in", async () => {
	const source = `
mod m { pub fn parse() {} }
use m::parse;
pub fn id() {}
pub struct S;
impl S { pub fn go() {} }
#[derive(Debug)]
#[doc = "id"]
#[should_panic(expected = "id")]
struct A {
	#[arg(value_parser = parse)]
	a: u8,
	#[serde(default = "crate::m::parse", with = "S::go")]
	b: u8,
	#[serde(deserialize_with = "Self::nope", rename = "none such")]
	c: u8,
}
#[cfg_attr(feature = "parse", serde(default = r"parse"))]
struct B;
routes![id];
`;
	expect(await rows(source, "value")).toEqual([
		["parse", "m.parse", "A"],
		["parse", "m.parse", "A"],
		["go", "S.go", "A"],
		["parse", "m.parse", undefined],
		["id", "id", undefined],
	]);
	expect((await written(source, "value")).sort()).toEqual([
		"go",
		"id",
		"parse",
		"parse",
		"parse",
	]);
});

it("gives a type row for each written type name", async () => {
	const source = `
mod m { pub struct S; pub trait Tr { type Out; } }
use m::{S, Tr};
pub struct G<T, const N: usize>(T);
fn f<'a, U: Tr, const N: usize>(a: &'a m::S, b: G<U, N>, c: u8, d: Vec<S>) -> Option<Box<dyn Tr<Out = S>>> where U: Tr {}
struct W { x: <S as Tr>::Out, y: U::Out }
impl G<S, 1> { fn me() -> Self { let Missing { .. } = x; } }
`;
	expect(await rows(source, "type", "implements", "extends")).toEqual([
		["Tr", "m.Tr", "f"],
		["S", "m.S", "f"],
		["G", "G", "f"],
		["Vec", undefined, "f"],
		["S", "m.S", "f"],
		["Option", undefined, "f"],
		["Box", undefined, "f"],
		["Tr", "m.Tr", "f"],
		["Out", undefined, "f"],
		["S", "m.S", "f"],
		["Tr", "m.Tr", "f"],
		["S", "m.S", "W.x"],
		["Tr", "m.Tr", "W.x"],
		["Out", undefined, "W.x"],
		["Out", undefined, "W.y"],
		["G", "G", undefined],
		["S", "m.S", undefined],
		["Missing", undefined, "G.me"],
	]);
});

it("tells implemented traits and supertraits from other types", async () => {
	const source = `
pub trait A<T> {}
pub trait B {}
pub struct S;
impl<T> A<S> for T {}
impl crate::B for S {}
pub trait C: A<S> + B + for<'a> Fn(&'a S) where Self: B, S: B {}
`;
	expect(await rows(source, "implements")).toEqual([
		["A", "A", undefined],
		["B", "B", undefined],
	]);
	expect(await rows(source, "extends")).toEqual([
		["A", "A", "C"],
		["B", "B", "C"],
		["Fn", undefined, "C"],
		["B", "B", "C"],
	]);
});

it("gives one import or export row for each name of a use", async () => {
	const source = `
pub mod m { pub struct S; pub fn g() {} pub mod n {} pub mod o {} }
use m::{self as k, S as T, g};
use m::n::{self};
pub(crate) use m::o;
use m::*;
extern crate serde;
extern crate self as me;
fn f() { use m::S; }
`;
	expect(await rows(source, "import")).toEqual([
		["m", undefined, undefined],
		["S", "m.S", undefined],
		["g", "m.g", undefined],
		["n", undefined, undefined],
		["serde", undefined, undefined],
		["S", "m.S", "f"],
	]);
	expect(await rows(source, "export")).toEqual([["o", undefined, undefined]]);
	expect(await written(source, "import")).toEqual([
		"m",
		"S",
		"g",
		"n",
		"serde",
		"S",
	]);
});

describe("over all fixture files", () => {
	let a: RepoAnalysis;

	beforeAll(async () => {
		const names = await readdir(FIXTURE, { recursive: true });
		const wanted = names.filter((n) =>
			/(\.rs|Cargo\.toml|Cargo\.lock)$/u.test(n),
		);
		const files = Object.fromEntries(
			await Promise.all(
				wanted.map(async (n) => [
					n.split(path.sep).join("/"),
					await readFile(path.join(FIXTURE, n), "utf8"),
				]),
			),
		);
		a = await analyze(files);
	});

	it("has at most one ref at a position", () => {
		const places = a.refs!.map(
			(r) => `${r.file}:${r.range.line}:${r.range.column}`,
		);
		expect(places.length).toBeGreaterThan(100);
		expect(places.filter((p, i) => places.indexOf(p) !== i)).toEqual([]);
	});

	it("refs and calls agree on every linked call", () => {
		const calls = a.refs!.filter((r) => ["call", "new"].includes(r.kind));
		const groups = new Map(calls.map((r) => [`${r.from ?? ""} ${r.name}`, r]));
		let linked = 0;
		for (const { from, name } of groups.values()) {
			const refs = calls
				.filter((r) => r.name === name && r.from === from)
				.sort(
					(x, y) =>
						x.range.line - y.range.line || x.range.column - y.range.column,
				);
			const called = targets(a, from ?? null, name).map((t) =>
				t === "none" || t.startsWith("::")
					? undefined
					: t.replace(/(#\d+)?(\+trait)?$/u, ""),
			);
			expect([from, name, refs.map((r) => r.to)]).toEqual([from, name, called]);
			linked += called.filter(Boolean).length;
		}
		expect(linked).toBeGreaterThan(40);
	});
});

it("takes no value from a key, a field's owner or a pattern of matches!", async () => {
	const source = `
pub fn url() {}
pub fn env() {}
pub fn call() {}
pub fn arg() {}
fn f() { let a = format!("{url}", url = x); url = 1; url += 1; take(env.data); }
fn g() { json!([env.data, env.0]); matches!(r, R::A { call, .. } if call == c); }
fn h(x: u8) { custom!(arg.boxed()); matches!(x, n if take(arg)); }
`;
	expect(await rows(source, "value")).toEqual([
		["arg", "arg", "h"],
		["arg", "arg", "h"],
	]);
});

it("covers the whole of a raw name", async () => {
	const source =
		"fn r#type() {}\nfn f() { take(r#type); custom!(r#type); custom!(crate::r#type); }";
	expect(await written(source, "value")).toEqual([
		"r#type",
		"r#type",
		"r#type",
	]);
});

it("gives a value row without to where a lookup in doubt finds a repo function", async () => {
	const glob = `
pub fn parse(b: &u8) -> u8 { *b }
#[cfg(test)] mod tests {
	use super::*;
	proptest! { #[test] fn all(v in any::<Vec<u8>>()) { let x: Vec<u8> = v.iter().map(parse).collect(); } }
}
`;
	expect(await rows(glob, "value")).toEqual([["parse", undefined, undefined]]);
	const gated = `
#[cfg(feature = "fast")] fn bench_fast(c: &mut u8) {}
fn bench_slow(c: &mut u8) {}
criterion_group!(benches, bench_slow, bench_fast);
`;
	expect(await rows(gated, "value")).toEqual([
		["bench_slow", "bench_slow", undefined],
		["bench_fast", undefined, undefined],
	]);
});

it("reads generic arguments and a qualified type in an attribute string", async () => {
	const source = `
fn yes<const B: bool>() -> bool { B }
struct I<T>(T);
impl<T> I<T> { fn is_unset() {} }
trait Tr { fn is_zero() {} }
struct S {
	#[serde(default = "yes::<true>")]
	a: bool,
	#[serde(skip_serializing_if = "I::<u8>::is_unset", with = "<u8 as Tr>::is_zero")]
	b: u8,
	#[serde(bound = "T: Serialize", rename = "yes is_unset")]
	c: u8,
}
`;
	expect(await rows(source, "value")).toEqual([
		["yes", "yes", "S"],
		["is_unset", "I.is_unset", "S"],
		["is_zero", "Tr.is_zero", "S"],
	]);
	expect(await written(source, "value")).toEqual([
		"yes",
		"is_unset",
		"is_zero",
	]);
});

it("gives no value row to a path that names a module", async () => {
	const source = `
mod fmt { pub mod optional {} }
struct F;
impl F { fn optional(&self) {} }
#[serde(with = "fmt::optional")]
struct S;
custom!(fmt::optional);
`;
	expect(await rows(source, "value")).toEqual([]);
});

it("does not read a keyword as a part of a path", async () => {
	const source = `
struct S;
trait Tr { fn save() {} }
impl Tr for S {}
fn go() {}
fn f() {
	custom!({ return <S as Tr>::save });
	custom!(if <S as Tr>::save == x {});
	custom!(match ::go { _ => {} });
}
`;
	expect(await rows(source, "value")).toEqual([
		["save", "Tr.save", "f"],
		["save", "Tr.save", "f"],
	]);
});

it("finds the functions that a type names", async () => {
	const source = `
const fn size(x: fn()) -> usize { 1 }
fn parse() {}
struct U<const N: usize>;
struct T { a: [u8; size(parse)] }
type V = U<{ size(parse) }>;
`;
	expect(await rows(source, "value")).toEqual([
		["parse", "parse", "T.a"],
		["parse", "parse", "V"],
	]);
});

it("reads rare token shapes in macros", async () => {
	const source = `
fn parse() {}
fn go() {}
struct S;
impl S { fn go() {} }
fn f(x: u8) {
	custom!(Token![use], parse);
	matches!(x, go if it(S::go));
	custom!(parse.then::<u8>(1));
}
`;
	expect(await rows(source, "value")).toEqual([
		["parse", "parse", "f"],
		["go", "S.go", "f"],
		["parse", "parse", "f"],
	]);
});

it("takes no value from a const parameter with the name of a function", async () => {
	const source = `
fn width() {}
struct B<const N: usize>;
impl<const width: usize> B<width> { fn n(&self) -> usize { width * 2 } }
fn g<const width: usize>() { take(width); }
`;
	expect(await rows(source, "value")).toEqual([]);
});

const rep = (n: number, text: string) => text.repeat(n);

// Each of these took 20 s or more, and takes a few seconds at most where each part is read once.
it.each([
	[
		"strings in many attributes",
		`fn go() {} struct S { ${rep(80_000, '#[serde(default = "go")] a: u8, ')} }`,
	],
	["a long path", `fn go() {} fn f() { m!(${rep(80_000, "a::")}go); }`],
	[
		"deeply nested types",
		`struct A; struct S<T>(${rep(2_000, "Vec<")}T${rep(2_000, ">")});`,
	],
])(
	"reads %s in a short time",
	async (_, source) => {
		const started = process.cpuUsage();
		await analyze({ [LIB]: source });
		const { user, system } = process.cpuUsage(started);
		expect((user + system) / 1000).toBeLessThan(12_000);
	},
	120_000,
);

it("reads a metavariable named like a keyword as a part of a path", async () => {
	const source = `
struct S;
impl S { fn go() {} }
macro_rules! m { ($type:ident) => { take($type::go) }; }
`;
	expect(await rows(source, "value")).toEqual([["go", undefined, "m"]]);
});

it("gives a value row to a path that names a module and may name a function", async () => {
	const source = `
pub mod tag { pub fn tag() {} }
pub use tag::*;
item!{ pub struct Z; }
fn f() { custom!(crate::tag); }
struct U { #[serde(default = "crate::tag")] a: u8 }
`;
	expect(await rows(source, "value")).toEqual([
		["tag", undefined, "f"],
		["tag", undefined, "U"],
	]);
});

it("finds a glob's function behind an unresolved import of the same name", async () => {
	const source = `
pub mod facade { ext!{ pub use alloc::vec; } }
pub mod collection { pub fn vec() {} }
mod t { use crate::facade::vec; use crate::collection::*; impl_1!(Vec, => vec); }
`;
	expect(await rows(source, "value")).toEqual([["vec", undefined, undefined]]);
});

it("reads a string in an attribute as a path only when the path is all of it", async () => {
	const source = `
fn read() {}
fn parse() {}
#[error("read // write")] struct A;
#[error("'-' parse")] struct B;
#[error("parse /* all */")] struct C;
struct D { #[error(" parse ")] d: u8 }
`;
	expect(await rows(source, "value")).toEqual([["parse", "parse", "D"]]);
});

it("reads the string of an attribute that is given one with =", async () => {
	const source = `
fn parse() {}
struct A { #[helper = "parse"] a: u8 }
struct B { #[cfg_attr(unix, helper = "parse")] b: u8 }
`;
	expect(await rows(source, "value")).toEqual([
		["parse", "parse", "A"],
		["parse", "parse", "B"],
	]);
});

it("reads a name passed on behind a use line inside the same macro", async () => {
	const source = `
mod m { pub fn only() {} pub fn parse() {} }
mod n { pub fn parse() {} }
fn parse() {}
fn f() { custom!({ use m::only; take(only) }); }
fn g() { custom!({ use m::parse; take(parse) }); }
fn h() { custom!({ use m::parse as other; take(other) }); }
fn i() { custom!({ #[cfg(a)] use m::parse; #[cfg(b)] use n::parse; take(parse) }); }
fn j() { custom!({ use std::mem::take as parse; take(parse) }); }
`;
	expect(await rows(source, "value")).toEqual([
		["only", "m.only", "f"],
		["parse", "m.parse", "g"],
		["other", "m.parse", "h"],
		["parse", undefined, "i"],
	]);
});

it("takes no value from a lang item or from a use line that can name no function", async () => {
	const source = `
extern fn eh_personality() {}
#[lang = "eh_personality"] extern fn other() {}
struct S;
impl S { fn event(&self) {} }
feature! { mod m { use ffi::event as raw_event; struct T { a: raw_event } } }
`;
	expect(await rows(source, "value")).toEqual([]);
});

it("reads many use lines inside macros in a short time", async () => {
	const source = `mod m { pub fn go() {} }\n${rep(32_000, "custom!({ use m::go; take(go) });\n")}`;
	const started = process.cpuUsage();
	await analyze({ [LIB]: source });
	const { user, system } = process.cpuUsage(started);
	expect((user + system) / 1000).toBeLessThan(6_000);
}, 120_000);

const NAMED = `mod m { pub fn parse() {} pub mod inner { pub fn parse() {} } }
mod n { pub fn parse() {} }
`;

it.each<[string, string, [string, string | undefined, string | undefined][]]>([
	[
		"a module written in the macro does not see a use line around it",
		"custom! { use m::parse; mod inner { fn parse() {} fn f() { take(parse); } } }",
		[],
	],
	[
		"super in a module written in the macro is the module around it there",
		"fn parse() {}\nmod a { pub fn parse() {} custom! { mod t { use super::parse; fn f() { take(parse); } } } }",
		[["parse", undefined, undefined]],
	],
	[
		"the macro binds the name with let",
		"fn f() { custom!({ use m::parse; let parse = other(); take(parse) }); }",
		[["parse", undefined, "f"]],
	],
	[
		"the macro binds the name in a closure",
		"fn f() { custom!({ use m::parse; let c = |a, parse: fn()| take(parse); }); }",
		[["parse", undefined, "f"]],
	],
	[
		"the macro declares a function of the name",
		"fn f() { custom!({ use m::parse; { fn parse() {} take(parse) } }); }",
		[["parse", undefined, "f"]],
	],
	[
		"a relative path in a macro_rules body",
		"macro_rules! two { () => {{ use m::parse; take(parse) }}; }",
		[["parse", undefined, "two"]],
	],
	[
		"a path from the crate in a macro_rules body",
		"macro_rules! two { () => {{ use $crate::m::parse; take(parse) }}; }",
		[["parse", "m.parse", "two"]],
	],
	[
		"a glob in the macro may bring the name",
		"fn parse() {}\nfn f() { custom!({ use m::*; take(parse) }); }",
		[["parse", undefined, "f"]],
	],
	[
		"the head of a path is brought by a use line",
		"mod inner { pub fn parse() {} }\nfn f() { custom!({ use m::inner; take(inner::parse); }) }",
		[["parse", "m.inner.parse", "f"]],
	],
])(
	"links a name in a macro only where its use line settles it: %s",
	async (_, snippet, expected) =>
		expect(await rows(NAMED + snippet, "value")).toEqual(expected),
);

const ONLY_ROWS = `mod m { pub fn parse() {} pub mod inner { pub fn parse() {} } }
mod n { pub fn parse() {} }
mod imp { pub fn open() {} }
mod a { pub use crate::imp::open as p; }
fn parse() {}
`;

/** The `value` rows of a name, which must exist, as the keys that they link to. */
async function linked(
	source: string,
	name: string,
): Promise<(string | undefined)[]> {
	const found = await rows(ONLY_ROWS + source, "value");
	const named = found.filter(([n]) => n === name);
	expect(named.length).toBeGreaterThan(0);
	return [...new Set(named.map(([, to]) => to))];
}

it.each([
	[
		"by name, behind a glob of super",
		"custom! { use imp::open; mod t { use super::*; fn f() { spawn(open); } } }",
		"open",
	],
	[
		"behind a use of super",
		"custom! { use m::inner; mod t { use super::a; fn f() { take(a::p); } } }",
		"p",
	],
	[
		"a name that a glob brings and only its module sees",
		"mod k { fn only() {} }\nfn f() { custom!({ use k::*; take(only) }); }",
		"only",
	],
])(
	"keeps a value row without a target in a macro: %s",
	async (_, snippet, name) =>
		expect(await linked(snippet, name)).toEqual([undefined]),
);

it.each([
	[
		"a module named by quote",
		"mod b { quote! { mod #name { use super::parse; fn f() { take(parse) } } } }",
	],
	[
		"a module named by a metavariable",
		"macro_rules! two { ($name:ident) => { mod $name { use super::parse; fn f() { take(parse) } } }; }",
	],
	[
		"super in a module of a macro",
		"mod b { fn parse() {} custom! { mod t { fn f() { take(super::parse) } } } }",
	],
	[
		"self in a module of a macro",
		"custom! { mod t { fn f() { take(self::parse) } } }",
	],
	[
		"a plain name in a module of a macro",
		"custom! { mod t { fn f() { take(parse) } } }",
	],
	[
		"a path from crate in an exported macro",
		"#[macro_export]\nmacro_rules! two { () => {{ use crate::m::parse; take(parse) }}; }",
	],
	[
		"a path from crate in an exported macro with more attributes",
		"#[macro_export]\n#[doc(hidden)]\nmacro_rules! two { () => {{ use crate::m::parse; take(parse) }}; }",
	],
	[
		"a module that the macro declares over a brought one",
		"fn f() { custom!({ use m::inner; { mod inner { pub fn parse() {} } take(inner::parse) } }) }",
	],
	[
		"a glob of the module itself beside a line around it",
		"cfg_if! { if #[cfg(unix)] { use crate::m::parse; mod t { use crate::n::*; fn f() { take(parse); } } } }",
	],
	[
		"a glob beside a line around and a use of super",
		"cfg_if! { if #[cfg(unix)] { use crate::m::inner; mod t { use super::a; use crate::n::*; fn f() { take(inner::parse); } } } }",
	],
	["a closure behind &", "for_each(&|(a, parse)| take(parse));"],
	["a static closure", "let c = static |(a, parse)| take(parse);"],
	["a tuple parameter", "fn g((a, parse): (u8, u8)) { take(parse) }"],
	["a for over a tuple", "for (_, parse) in x { take(parse) }"],
	["a closure over a tuple", "let c = |(a, parse)| take(parse);"],
	["a closure with more parameters", "let c = |a, parse, b| take(parse);"],
	["an arm with a guard", "match v { (1, parse) if y => take(parse), }"],
	[
		"an arm over a tuple in a call",
		"match v { Some((_, parse)) => take(parse), }",
	],
	["an arm over a tuple", "match v { (parse, _) => take(parse), }"],
	[
		"an arm with a struct",
		"match v { S { a } | parse | T { a } => take(parse), }",
	],
	["an arm with @", "match v { parse @ _ => take(parse), }"],
])(
	"gives no target where a macro may mean something else: %s",
	async (_, snippet) => {
		// A case without an item of its own binds a name behind a use line.
		const inBody = /^(?:for|for_each|let|match|fn g)\b/u.test(snippet)
			? `fn f() { custom!({ use m::parse; ${snippet} }); }`
			: snippet;
		expect(await linked(inBody, "parse")).toEqual([undefined]);
	},
);

it.each([
	["a for over another name", "for x in y { take(parse) }"],
	["a closure over another name", "let c = |a| take(parse);"],
	["an arm over another name", "match v { Some(x) => x, _ => take(parse), }"],
	["a binary or", "let c = x | y; take(parse);"],
	[
		"a non-exported macro",
		"macro_rules! two { () => {{ use crate::m::parse; take(parse) }}; }",
	],
	[
		"a path from the crate in a module of a macro",
		"custom! { mod t { fn f() { take(crate::m::parse) } } }",
	],
])("keeps the target in a macro: %s", async (_, snippet) => {
	const inBody = /^(?:for|let|match) /u.test(snippet)
		? `fn f() { custom!({ use m::parse; ${snippet} }); }`
		: snippet;
	expect(await linked(inBody, "parse")).toEqual(["m.parse"]);
});

const BOTH_KINDS =
	"mod a { pub mod parse { pub fn x() {} } pub fn parse() {} } fn parse() {}\n";

it.each<[string, "import" | "value", [string, string | undefined][]]>([
	["use a::parse::{self};", "import", [["parse", undefined]]],
	["use a::parse;", "import", [["parse", "a.parse"]]],
	[
		"fn f() { custom!({ use a::parse::{self}; take(parse) }); }",
		"value",
		[["parse", "parse"]],
	],
	["fn f() { custom!({ use a::parse::{self as p}; take(p) }); }", "value", []],
	[
		"fn f() { custom!({ use a::parse::{self as p}; take(p::x) }); }",
		"value",
		[["x", "a.parse.x"]],
	],
	[
		"fn f() { custom!({ use a::{parse::{self as p}}; take(p::x) }); }",
		"value",
		[["x", "a.parse.x"]],
	],
	[
		"fn f() { custom!({ use a::{parse as p}; take(p) }); }",
		"value",
		[["p", "a.parse"]],
	],
])(
	"reads self in the braces of a use line as a module only: %s",
	async (source, kind, expected) => {
		const found = await rows(BOTH_KINDS + source, kind);
		expect(found.map(([name, to]) => [name, to])).toEqual(expected);
	},
);

const TWO_FNS =
	"mod a { pub fn parse() {} pub fn read() {} } mod b { pub fn parse() {} }\n";
const SAME = "#[cfg(x)] use a::parse as p; #[cfg(not(x))] use b::parse as p;\n";
const OTHER = "#[cfg(x)] use a::parse as p; #[cfg(not(x))] use a::read as p;\n";

type Original = [name: string, original?: string, to?: string];

it.each<[string, string, Original[]]>([
	["one original name", `${SAME}fn f() { let _ = p; }`, [["p", "parse"]]],
	["one original name, in a macro", `${SAME}custom!(p);`, [["p", "parse"]]],
	[
		"two original names",
		`${OTHER}fn f() { let _ = p; }`,
		[
			["p", "parse"],
			["p", "read"],
		],
	],
	[
		"two original names, in a macro",
		`${OTHER}custom!(p);`,
		[
			["p", "parse"],
			["p", "read"],
		],
	],
	[
		"two original names, by a path",
		"mod r { #[cfg(x)] pub use crate::a::parse as p; #[cfg(not(x))] pub use crate::a::read as p; } fn f() { let _ = r::p; custom!(r::p); }",
		[
			["p", "parse"],
			["p", "read"],
			["p", "parse"],
			["p", "read"],
		],
	],
	[
		"a name beside a rename to it",
		"#[cfg(x)] use a::parse as read; #[cfg(not(x))] use a::read; fn f() { let _ = read; custom!(read); }",
		[["read", "parse"], ["read"], ["read", "parse"], ["read"]],
	],
	[
		"no rename",
		"#[cfg(x)] use a::parse; #[cfg(not(x))] use b::parse; fn f() { let _ = parse; custom!(parse); }",
		[["parse"], ["parse"]],
	],
	[
		"a rename that is resolved",
		"use a::parse as p; fn f() { let _ = p; custom!(p); }",
		[
			["p", undefined, "a.parse"],
			["p", undefined, "a.parse"],
		],
	],
	[
		"a rename in code that does not parse",
		"use a::parse as p; fn f() { let g = p; let x = ; }",
		[["p", "parse"]],
	],
	[
		"a rename that super reaches in the same macro",
		"wrap! { use crate::a::parse as raw; mod child { const F: fn() = super::raw; } }",
		[["raw", "parse"]],
	],
	[
		"a string in an attribute",
		`${OTHER}#[serde(default = "p")]\nstruct D;`,
		[
			["p", "parse"],
			["p", "read"],
		],
	],
])("keeps the original names of a value: %s", async (_n, source, expected) => {
	const { refs } = await analyze({ [LIB]: TWO_FNS + source });
	const values = refs!
		.filter((r) => r.kind === "value")
		.sort((x, y) => x.range.column - y.range.column);
	expect(values.map((r) => [r.name, r.original, plain(r.to)])).toEqual(
		expected.map(([name, original, to]) => [name, original, to]),
	);
});

describe("the name of a generic parameter", () => {
	const KEEP = "macro_rules! keep { ($e:expr) => { $e }; }";
	const FN = `${KEEP} pub fn N() {}`;
	const INNER = `${KEEP} mod m { pub fn N() {} }`;
	const BOTH = "let a: fn() = N; let b: fn() = keep!(N);";
	const ASSOCIATED = `${KEEP} struct T; impl T { fn go() {} } trait Tr { fn go(); }`;
	const PATHS = "let a: fn() = T::go; let b: fn() = keep!(T::go);";
	const under = (cfg: string, lines: string): string =>
		lines.replaceAll("let ", `#[cfg(${cfg})] let `);

	it.each<[string, string, [string, string | undefined][]]>([
		[
			"a const that is not there",
			`${FN} fn f<#[cfg(x)] const N: usize>() { ${under("not(x)", BOTH)} }`,
			[
				["N", "N"],
				["N", "N"],
			],
		],
		[
			"a const that is there",
			`${FN} fn f<#[cfg(x)] const N: usize>() { ${under("x", BOTH)} }`,
			[],
		],
		[
			"a const that may be there",
			`${FN} fn f<#[cfg(x)] const N: usize>() { ${BOTH} }`,
			[
				["N", undefined],
				["N", undefined],
			],
		],
		[
			"a const that may be there, beside an import for the other build",
			`${INNER} #[cfg(not(x))] use m::N; fn f<#[cfg(x)] const N: usize>() { ${BOTH} }`,
			[
				["N", undefined],
				["N", undefined],
			],
		],
		[
			"a const in each build",
			`${FN} fn f<#[cfg(x)] const N: usize, #[cfg(not(x))] const N: u8>() { ${BOTH} }`,
			[],
		],
		[
			"a const that may be there, in the lines of a macro",
			`${FN} fn f<#[cfg(x)] const N: usize>() { dep::code! { ${under("not(x)", "let a: fn() = N;")} } }`,
			[["N", undefined]],
		],
		[
			"a type, which is no value",
			`${FN} fn f<N>() { ${BOTH} }`,
			[
				["N", "N"],
				["N", "N"],
			],
		],
		[
			"a const behind an import of the body",
			`${INNER} fn f<const N: usize>() { use m::N; ${BOTH} }`,
			[
				["N", "m.N"],
				["N", "m.N"],
			],
		],
		[
			"a const behind an import in the macro",
			`${INNER} fn f<const N: usize>() { let b: fn() = keep!({ use m::N; N }); }`,
			[["N", "m.N"]],
		],
		[
			"a const behind a glob in the macro",
			`${INNER} fn f<const N: usize>() { let b: fn() = keep!({ use m::*; N }); }`,
			[["N", undefined]],
		],
		[
			"a const behind a glob in the macro that does not bring it",
			`${FN} mod m {} fn f<const N: usize>() { let b = keep!({ use m::*; N }); }`,
			[],
		],
		[
			"a const beside a module",
			`${KEEP} mod T { pub fn go() {} } fn f<const T: usize>() { ${PATHS} }`,
			[
				["go", "T.go"],
				["go", "T.go"],
			],
		],
		[
			"a type at the head of a path",
			`${ASSOCIATED} fn f<T: Tr>() { ${PATHS} }`,
			[
				["go", "Tr.go"],
				["go", undefined],
			],
		],
		[
			"a type at the head of a path, beside one from outside",
			`${KEEP} use std::vec::Vec as T; trait Tr { fn go(); } fn f<T: Tr>() { ${PATHS} }`,
			[
				["go", "Tr.go"],
				["go", undefined],
			],
		],
		[
			"a type at the head of a path that is not there",
			`${ASSOCIATED} fn f<#[cfg(x)] T: Tr>() { ${under("not(x)", PATHS)} }`,
			[
				["go", "T.go"],
				["go", "T.go"],
			],
		],
		[
			"a type at the head of a path that may be there",
			`${ASSOCIATED} fn f<#[cfg(x)] T: Tr>() { ${PATHS} }`,
			[
				["go", undefined],
				["go", undefined],
			],
		],
	])("as a value: %s", async (_n, source, want) => {
		const found = await rows(source, "value");
		expect(found.map(([name, to]) => [name, to])).toEqual(want);
	});

	it.each<[string, string, [string, string | undefined][]]>([
		["that is there", "T", []],
		["that may be there", "#[cfg(x)] T", [["T", undefined]]],
		["that is a const", "const T: usize", [["T", "T"]]],
	])("as a type: %s", async (_n, parameter, want) => {
		const source = `struct T; fn f<${parameter}>() { let a: T; }`;
		const found = await rows(source, "type");
		expect(found.map(([name, to]) => [name, to])).toEqual(want);
	});

	it("as a type that is not there", async () => {
		const source =
			"struct T; fn f<#[cfg(x)] T>() { #[cfg(not(x))] let a: T; #[cfg(x)] let a: T; }";
		expect(await rows(source, "type")).toEqual([["T", "T", "f"]]);
	});

	it("as an argument that may be a const or a type", async () => {
		const source = (type: string): string =>
			`struct S<const M: usize>; ${type} fn f<const N: usize>(s: S<N>) {}`;
		expect(await rows(source(""), "type")).toEqual([["S", "S", "f"]]);
	});
});

it("links a path from Self beside a glob in a macro", async () => {
	const source = `
mod m {}
struct S;
impl S { fn go() {} fn f() { custom!({ use m::*; take(Self::go) }); } }
`;
	expect(await rows(source, "value")).toEqual([["go", "S.go", "S.f"]]);
});

it("reads use lines of super in nested modules of a macro in a short time", async () => {
	const lines = "#[cfg(x)] use super::a; #[cfg(y)] use super::a; ";
	const source = `fn parse() {}\ncustom! { ${`mod m { ${lines}`.repeat(22)}fn f() { take(a::parse) } ${"}".repeat(22)} }`;
	const started = process.cpuUsage();
	expect(await rows(source, "value")).toEqual([
		["parse", undefined, undefined],
	]);
	const { user, system } = process.cpuUsage(started);
	expect((user + system) / 1000).toBeLessThan(6_000);
}, 120_000);
