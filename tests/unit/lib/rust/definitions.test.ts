import { readFile } from "node:fs/promises";
import { beforeAll, expect, it } from "vitest";
import type { SymbolNode } from "../../../../src/lib/models.js";
import type { Decl } from "../../../../src/lib/rust/declarations.js";
import {
	definitionNumbers,
	pickDefinition,
} from "../../../../src/lib/rust/definitions.js";
import { analyze, targets } from "../../../helpers/rust-analyze.js";

const LIB = "src/lib.rs";

let shared = "";

beforeAll(async () => {
	shared = await readFile(
		new URL(
			"../../../fixtures/rust-workspace/crates/core/src/shared.rs",
			import.meta.url,
		),
		"utf8",
	);
});

/** The outcomes of the calls to `name` in `caller` of src/lib.rs, without the file of a key of src/lib.rs. */
async function calls(
	source: string,
	name: string,
	caller = "call",
): Promise<string[]> {
	return targets(
		await analyze({ [LIB]: source }),
		`${LIB}::${caller}`,
		name,
	).map((t) => t.replace(`${LIB}::`, ""));
}

const symbol = (qualifiedName: string, line: number, column: number) =>
	({
		file: LIB,
		qualifiedName,
		nameRange: { line, column, endLine: line, endColumn: column + 1 },
	}) as SymbolNode;

const declOf = (own: SymbolNode): Decl =>
	({ key: `${own.file}::${own.qualifiedName}`, symbol: own }) as Decl;

it("counts definitions by name position", () => {
	const second = symbol("X.go", 3, 20);
	const first = symbol("X.go", 3, 5);
	const later = symbol("X.go", 9, 1);
	const single = symbol("X.stop", 1, 1);
	const numberOf = definitionNumbers([later, second, single, first]);
	expect([first, second, later].map((s) => numberOf(declOf(s)))).toEqual([
		1, 2, 3,
	]);
	expect(numberOf(declOf(single))).toBeUndefined();
});

it("picks a definition only when one is left", () => {
	const one = declOf(symbol("X.go", 1, 1));
	const two = declOf(symbol("X.go", 2, 1));
	expect(pickDefinition([one])).toBe(one);
	expect(pickDefinition([one, one])).toBe(one);
	expect(pickDefinition([one, two])).toBeNull();
});

it.each([
	["inherent before trait, same self form", "entry", "save", "X.save#1"],
	["path names the trait", "entry_named", "save", "X.save#2"],
	["two From impls", "entry_from", "from", "X.from#0"],
])("records which definition is called: %s", async (_n, caller, name, want) => {
	expect(await calls(shared, name, caller)).toEqual([want]);
});

it("records which definition is called: field and method with one name", async () => {
	const source = `
pub struct Store { name: u8 }
impl Store { pub fn name(&self) -> u8 { self.name } }
pub fn call(s: Store) { s.name(); }
`;
	expect(await calls(source, "name")).toEqual(["Store.name#2"]);
});

const FORMS = `
pub struct X;
impl X { pub fn go(&self) {} }
pub trait Tr { fn go(self); }
impl Tr for X { fn go(self) {} }
`;

it("records which definition is called: different self forms", async () => {
	const source = `${FORMS}
pub fn call(x: X, r: &X, m: &mut X) { x.go(); r.go(); m.go(); X::go(&x); }
pub fn named(x: X, y: X) { <X as Tr>::go(x); Tr::go(y); }
`;
	expect(await calls(source, "go")).toEqual(Array(4).fill("X.go#0"));
	expect(await calls(source, "go", "named")).toEqual(["X.go#2", "X.go#2"]);
});

it.each([
	[
		"the trait is not in scope",
		"pub mod a { pub struct X; impl X { pub fn go(&self) {} }\nimpl b::Tr for X { fn go(self) {} }\npub mod b { pub trait Tr { fn go(self); } } }\npub fn call(x: a::X) { x.go(); }",
		"a.X.go#1",
	],
	[
		"the trait impl does not cover the type",
		"pub struct W<T>(T);\nimpl W<u8> { pub fn go(&self) {} }\npub trait Tr { fn go(self); }\nimpl Tr for W<u16> { fn go(self) {} }\npub fn call(x: W<u8>) { x.go(); }",
		"W.go#1",
	],
	[
		"a by-value method on a reference takes self the same way",
		"pub struct X;\nimpl X { pub fn go(&self) {} }\npub trait Tr { fn go(self); }\nimpl Tr for &X { fn go(self) {} }\npub fn call(x: X) { x.go(); }",
		"X.go#1",
	],
	[
		"the trait's function takes no self",
		"pub struct X;\nimpl X { pub fn go(&self) {} }\npub trait Tr { fn go(); }\nimpl Tr for X { fn go() {} }\npub fn call(x: X) { x.go(); }",
		"X.go#1",
	],
	[
		"both functions take no self",
		"pub struct X;\nimpl X { pub fn go() {} }\npub trait Tr { fn go(); }\nimpl Tr for X { fn go() {} }\npub fn call() { X::go(); }",
		"X.go#1",
	],
	[
		"an impl for a tuple of another size",
		"pub struct X;\npub trait Tr { fn go(&self); }\nimpl Tr for (X,) { fn go(&self) {} }\nimpl Tr for (X, X) { fn go(&self) {} }\npub fn call(x: (X, X)) { x.go(); }",
		"tuple.go#2",
	],
])("records the definition when %s", async (_n, source, want) => {
	expect(await calls(source, "go")).toEqual([want]);
});

it("records no definition for different self forms behind a pointer or unseen references", async () => {
	const source = `${FORMS}
pub fn call(b: Box<X>, list: Vec<X>) { b.go(); for x in list.into_iter() { x.go(); } }
`;
	expect(await calls(source, "go")).toEqual(["X.go#0", "X.go#0"]);
});

it("records no definition for an inherent method of a dyn type that takes self another way", async () => {
	const source = `
pub trait P { fn go(&self); }
impl dyn P { pub fn go(self: Box<Self>) {} }
pub fn call(p: &dyn P) { p.go(); }
`;
	expect(await calls(source, "go")).toEqual(["P.go#0+trait"]);
});

it("does not count an impl for a reference in a path call", async () => {
	const source = `
pub struct X;
impl X { pub fn go(&self) {} }
pub trait Tr { fn go(self); }
impl Tr for &mut X { fn go(self) {} }
pub fn call(x: X) { X::go(&x); }
`;
	expect(await calls(source, "go")).toEqual(["X.go#1"]);
});

const NAMED_BY_PATH = `
pub struct X;
impl X {
	pub fn quiet() -> Self { X }
	pub fn again() { Self::quiet(); }
	pub fn go(&self) {}
}
pub trait Tr { fn quiet(&self); fn go(); }
impl Tr for X { fn quiet(&self) {} fn go() {} }
type A = X;
use X as Renamed;
`;

it.each([
	["the type", "X::quiet();", "quiet", "X.quiet#1"],
	["Self in the inherent impl", "", "quiet", "X.quiet#1"],
	["the type in angle brackets", "<X>::quiet();", "quiet", "X.quiet#1"],
	["a type alias", "A::quiet();", "quiet", "X.quiet#1"],
	["a renaming use", "Renamed::quiet();", "quiet", "X.quiet#1"],
	["the trait", "<X as Tr>::quiet(&x);", "quiet", "X.quiet#2"],
	["a value, which has only the trait's", "x.quiet();", "quiet", "X.quiet#2"],
	["the type, for a method beside a function", "X::go(&x);", "go", "X.go#1"],
	["a value, for a method beside a function", "x.go();", "go", "X.go#1"],
])(
	"records the only function that takes a call through %s",
	async (_n, body, name, want) => {
		const source = `${NAMED_BY_PATH}pub fn call(x: X) { ${body} }`;
		expect(await calls(source, name, body ? "call" : "X.again")).toEqual([
			want,
		]);
	},
);

it.each([
	["one parameter", "T = B", 2],
	["one behind a parameter under a cfg", "#[cfg(x)] U = A, T = B", 2],
	[
		"two under cfg that exclude each other",
		"#[cfg(x)] T = A, #[cfg(not(x))] T = B",
		0,
	],
])(
	"records the definition for the default of a parameter: %s",
	async (_n, parameters, def) => {
		const source = `pub struct A; pub struct B; pub struct W<T>(T);
impl W<A> { pub fn go(&self) {} }
impl W<B> { pub fn go(&self) {} }
pub struct D<${parameters}> { w: W<T> }
pub fn call(d: &D) { d.w.go(); }`;
		expect(await calls(source, "go", "call")).toEqual([`W.go#${def}`]);
	},
);

const GATED = "pub struct W<#[cfg(x)] T=u8, U=u16>(pub U, #[cfg(x)] pub T);";
const TWO =
	"pub trait A { fn go(&self) {} } pub trait B { fn go(&self) {} } impl A for W<u8> {} impl B for W<u16> {}";
const own = (type: string): string => `impl ${type} { pub fn go(&self) {} }`;

it.each([
	["two traits", `${GATED} ${TWO}`, "let w: W = make(); w.go()", "::go"],
	[
		"two impls of the type",
		`${GATED} ${own("W<u8>")} ${own("W<u16>")}`,
		"let w: W = make(); w.go()",
		"W.go#0",
	],
	[
		"an alias",
		`${GATED} ${TWO} type Al = W;`,
		"let w: Al = make(); w.go()",
		"::go",
	],
	[
		"a type around it",
		`${GATED} ${TWO.replace("W<u8>", "Vec<W<u8>>").replace("W<u16>", "Vec<W<u16>>")}`,
		"let w: Vec<W> = make(); w.go()",
		"::go",
	],
	[
		"a bound",
		`${GATED} pub trait M {} impl M for W<u8> {} ${TWO.replace("impl A for W<u8>", "impl<T: M> A for (T,)").replace("W<u16>", "(W<u16>,)")}`,
		"let w: (W,) = make(); w.go()",
		"::go",
	],
	[
		"one of two parameters",
		`pub struct W<#[cfg(x)] T=u8, #[cfg(not(x))] S=u16>(#[cfg(x)] pub T, #[cfg(not(x))] pub S); ${TWO}`,
		"let w: W = make(); w.go()",
		"::go",
	],
])(
	"does not prove one of the impls that a cfg on a parameter picks: %s",
	async (_n, items, body, want) => {
		const source = `${items} pub fn call() { ${body} }`;
		expect(await calls(source, "go")).toEqual([want]);
	},
);

it.each([
	[
		"both are of one trait",
		`${GATED} pub trait A { fn go(&self) {} } impl A for W<u8> {} impl A for W<u16> {}`,
		"let w: W = make(); w.go()",
		"A.go",
	],
	["there is one", `${GATED} ${own("W")}`, "let w: W = make(); w.go()", "W.go"],
	[
		"one is for all arguments",
		`${GATED} ${own("<U> W<U>")}`,
		"let w: W = make(); w.go()",
		"W.go",
	],
	[
		"another parameter tells them apart",
		`pub struct W<U, #[cfg(x)] T=u8>(pub U, #[cfg(x)] pub T); ${TWO}`,
		"let w: W<u8> = make(); w.go()",
		"A.go",
	],
	[
		"it is the type of a field",
		`pub struct K; ${own("K")} pub struct L; ${own("L")} pub struct D<#[cfg(x)] T=K, U=L>(pub U, #[cfg(x)] pub T);`,
		"#[cfg(x)] { let d: D = make(); d.1.go(); }",
		"K.go",
	],
	[
		"the cfg always holds",
		`${GATED.replaceAll("cfg(x)", "cfg(all())")} ${TWO}`,
		"let w: W = make(); w.go()",
		"A.go",
	],
])(
	"links beside a parameter under a cfg where %s",
	async (_n, items, body, want) => {
		const source = `${items} pub fn call() { ${body} }`;
		expect(await calls(source, "go")).toEqual([want]);
	},
);

const TK =
	"struct T; impl T { fn go(&self){} } struct K; impl K { fn go(&self){} }";
const OF_TRAIT =
	"pub trait Tr { fn go(&self) {} } pub struct T; impl T { pub fn go(&self) {} } impl Tr for T {}";
const HOLDER = "pub struct D<A>(A);";

it.each([
	["a field", `${TK} struct D<#[cfg(x)] T=K>{v:T} fn run(d:&D){d.v.go();}`],
	["an alias", `${TK} type D<#[cfg(x)] T=K> = T; fn run(d:&D){d.go();}`],
	[
		"a tuple field",
		`${TK} struct D<#[cfg(x)] T=K>(T); fn run(d:&D){d.0.go();}`,
	],
	[
		"a field of a variant",
		`${TK} enum D<#[cfg(x)] T=K>{A(T)} fn run(d:&D){match d { D::A(t) => t.go() }}`,
	],
	[
		"what a list holds",
		`${TK} struct D<#[cfg(x)] T=K>{v:Vec<T>} fn run(d:&D){for t in &d.v { t.go(); }}`,
	],
	[
		"the default of another parameter",
		`${TK} struct D<#[cfg(x)] T=K, U=T>{#[cfg(x)] a:T, v:U} fn run(d:&D){d.v.go();}`,
	],
	[
		"the parameter of a function",
		`${OF_TRAIT} fn run<#[cfg(x)] T: Tr>(d:&T){d.go();}`,
	],
	[
		"a path with it as the head",
		`${OF_TRAIT} fn run<#[cfg(x)] T: Tr>(d:&T){T::go(d);}`,
	],
	[
		"the result of a method",
		`${TK} ${HOLDER} impl<#[cfg(x)] T> D<T> { fn get(&self) -> &T { &self.0 } } #[cfg(x)] fn run(d:&D<K>){d.get().go();}`,
	],
	[
		"an argument in the header of an impl",
		`struct T; struct K; ${HOLDER} trait P { fn go(&self) {} } trait Q { fn go(&self) {} } impl<#[cfg(x)] T> P for D<T> {} #[cfg(not(x))] impl Q for D<K> {} fn run(d:&D<K>){d.go();}`,
	],
	[
		"the type of an impl",
		"struct T; struct K; trait P { fn go(&self) {} } trait Q { fn go(&self) {} } impl<#[cfg(x)] T> P for T {} #[cfg(not(x))] impl Q for K {} fn run(d:&K){d.go();}",
	],
	[
		"what a closure is given",
		`${TK} type F = fn(&T); fn take<#[cfg(x)] F: Fn(&K)>(f: F) {} fn run(){take(|k| k.go())}`,
	],
	[
		"a constant",
		"struct T; impl T { fn go(&self){} } static N: T = T; fn run<#[cfg(x)] const N: usize>(){N.go();}",
	],
	[
		"an import of the name",
		"mod m { pub struct T; impl T { pub fn go(&self){} } } #[cfg(not(x))] use m::T; struct K; impl K { fn go(&self){} } struct D<#[cfg(x)] T=K>{v:T} fn run(d:&D){d.v.go();}",
	],
])(
	"counts what the name of a parameter means without it where a cfg may leave it out: %s",
	async (_n, source) => {
		expect(await calls(source, "go", "run")).toEqual(["::go"]);
	},
);

it.each([
	[
		"the use is under its cfg",
		`${TK} struct D<#[cfg(x)] T=K>{#[cfg(x)] v:T} #[cfg(x)] fn run(d:&D){d.v.go();}`,
		"K.go",
	],
	[
		"the use is under a cfg that implies its",
		`${TK} struct D<#[cfg(any(x, y))] T=K>{#[cfg(x)] v:T} #[cfg(x)] fn run(d:&D){d.v.go();}`,
		"K.go",
	],
	[
		"the use is under the opposite cfg",
		`${TK} struct D<#[cfg(x)] T=K>{#[cfg(not(x))] v:T, #[cfg(x)] a:T} #[cfg(not(x))] fn run(d:&D){d.v.go();}`,
		"T.go",
	],
	[
		"the path is under its cfg",
		`${OF_TRAIT} fn run<#[cfg(x)] T: Tr>(d:&T){#[cfg(x)] T::go(d);}`,
		"Tr.go+trait",
	],
	[
		"the path is under the opposite cfg",
		`${OF_TRAIT} fn run<#[cfg(x)] T: Tr>(d:&T){#[cfg(not(x))] T::go(d);}`,
		"T.go",
	],
	[
		"nothing else has the name",
		"struct K; impl K { fn go(&self){} } struct D<#[cfg(x)] T=K>{v:T} fn run(d:&D){d.v.go();}",
		"K.go",
	],
	[
		"it is the same type both ways",
		"struct K; impl K { fn go(&self){} } type T = K; struct D<#[cfg(x)] T=K>{v:T} fn run(d:&D){d.v.go();}",
		"K.go",
	],
	[
		"the cfg always holds",
		`${TK} struct D<#[cfg(all())] T=K>{v:T} fn run(d:&D){d.v.go();}`,
		"K.go",
	],
	[
		"the attribute is no cfg",
		`${TK} struct D<#[allow(unused)] T=K>{v:T} fn run(d:&D){d.v.go();}`,
		"K.go",
	],
	[
		"an impl is for one type both ways",
		`${TK} ${HOLDER} impl<#[cfg(x)] T> D<T> { fn go(&self) {} } fn run(d:&D<T>){d.go();}`,
		"D.go",
	],
	[
		"an impl of a trait is for one type both ways",
		"struct T; trait P { fn go(&self) {} } impl<#[cfg(x)] T> P for T {} fn run(d:&T){d.go();}",
		"P.go",
	],
	[
		"a method gives back one type both ways",
		`${TK} ${HOLDER} impl<#[cfg(x)] T> D<T> { fn get(&self) -> &T { &self.0 } } fn run(d:&D<T>){d.get().go();}`,
		"T.go",
	],
])(
	"links through a parameter that a cfg may leave out where %s",
	async (_n, source, want) => {
		expect(await calls(source, "go", "run")).toEqual([want]);
	},
);

const REFS = `
use super::Foo;
pub trait Bar { fn bar(&self); }
impl Bar for Foo { fn bar(&self) {} }
impl Bar for &&&Foo { fn bar(&self) {} }
pub fn deep(list: Vec<&&&Foo>) { for x in list { x.bar(); } }
pub fn flat(list: Vec<Foo>) { for x in list { x.bar(); } }
pub fn deep_iter(list: Vec<&&&Foo>) { for x in list.into_iter() { x.bar(); } }
pub fn flat_iter(list: Vec<Foo>) { for x in list.into_iter() { x.bar(); } }
`;

it.each([
	["deep", 2],
	["flat", 1],
	["deep_iter", 0],
	["flat_iter", 0],
])(
	"records which definition is called: a shared key and references: %s",
	async (caller, def) => {
		const all = await analyze({
			[LIB]: "pub mod b;\npub struct Foo;",
			"src/b.rs": REFS,
		});
		expect(targets(all, `src/b.rs::${caller}`, "bar")).toEqual([
			`src/b.rs::Foo.bar#${def}`,
		]);
	},
);

it("records no definition when an impl lies behind more references than are tried", async () => {
	const source = `
pub struct Foo;
pub trait Bar { fn bar(&self) {} }
impl Bar for Foo { fn bar(&self) {} }
impl Bar for &&&&&&Foo { fn bar(&self) {} }
pub fn call(list: Vec<Foo>) { for x in list.into_iter() { x.bar(); } }
`;
	expect(await calls(source, "bar")).toEqual(["Foo.bar#0"]);
});

it.each([
	[
		"a trait with the method",
		"pub trait ty { fn go(&self); }\npub fn call<T: ty>(v: &T) { v.go(); T::go(v); ty::go(v); <T as ty>::go(v); }",
		Array(4).fill("ty.go#2+trait"),
	],
	[
		"a trait without the method",
		"pub trait ty { fn other(&self); }\npub fn call(v: &dyn ty) { v.go(); ty::go(v); <dyn ty>::go(v); }",
		Array(3).fill("::go"),
	],
	[
		"a trait without the method in a use line",
		"pub trait ty { fn other(&self); }\nuse ty::go;\npub fn call() { go(); }",
		["::go"],
	],
	[
		"a trait that inherits the method",
		"pub trait Base { fn go(&self); }\npub trait ty: Base {}\npub fn call<T: ty>(v: &T) { v.go(); T::go(v); }",
		Array(2).fill("Base.go+trait"),
	],
	[
		"a struct with the method",
		"pub struct ty;\nimpl ty { pub fn go(&self) {} }\npub fn call(v: ty) { v.go(); ty::go(&v); }",
		Array(2).fill("ty.go#2"),
	],
	[
		"a struct without the method",
		"pub struct ty;\npub fn call(v: ty) { v.go(); ty::go(&v); }",
		Array(2).fill("::go"),
	],
	[
		"an enum without the method",
		"pub enum ty { A }\npub fn call(v: ty) { v.go(); ty::go(&v); }",
		Array(2).fill("::go"),
	],
	[
		"a module without the function",
		"pub mod ty {}\npub fn call() { ty::go(); }",
		["::go"],
	],
])(
	"does not reach the impl for the type of a macro through the name of %s",
	async (_n, source, want) => {
		const own =
			"macro_rules! ty { () => { S } }\npub struct S;\nimpl ty!() { pub fn go(&self) {} }\n";
		expect(await calls(own + source, "go")).toEqual(want);
	},
);

it("does not take the type of a macro in an impl for that of a receiver", async () => {
	const source = `
macro_rules! ty { () => { S } }
pub struct S;
pub struct K;
pub trait Tr { fn go(&self); }
impl Tr for ty!() { fn go(&self) {} }
impl Tr for K { fn go(&self) {} }
pub fn call(s: S, text: String, k: K) { s.go(); text.go(); k.go(); }
`;
	expect(await calls(source, "go")).toEqual(["::go", "::go", "K.go"]);
});

it.each([
	["r#go", "go", "::go"],
	["go", "r#go", "::go"],
	["r#go", "r#go", "::go"],
	["r#other", "go", "S.go"],
])(
	"compares names without r#: fn %s in an impl for the type of a macro, called as %s",
	async (own, called, want) => {
		const source = `struct S; macro_rules! ty { () => { S } } impl ty!() { fn ${own}(&self) {} } trait T { fn go(&self); } impl T for S { fn go(&self) {} } fn run(s:S){ s.${called}(); }`;
		expect(await calls(source, "go", "run")).toEqual([want]);
	},
);

it.each([
	["a type parameter", "impl<r#K> Tr for K { fn go(&self) {} }", "K.go"],
	["its use", "impl<K> Tr for r#K { fn go(&self) {} }", "K.go"],
	["no parameter", "impl Tr for r#K { fn go(&self) {} }", "::go"],
])("compares names without r#: %s", async (_n, impl, want) => {
	const source = `pub struct K; pub struct S; pub trait Tr { fn go(&self); } ${impl} pub fn call(s: S) { s.go(); }`;
	expect(await calls(source, "go")).toEqual([want]);
});

it.each(["<r#P: Tr>(p: P)", "<P: Tr>(p: r#P)", "<r#P>(p: P) where P: Tr"])(
	"compares names without r#: the bound in %s",
	async (header) => {
		const source = `pub trait Tr { fn go(&self); } pub fn call${header} { p.go(); P::go(&p); }`;
		expect(await calls(source, "go")).toEqual(Array(2).fill("Tr.go+trait"));
	},
);

const DEFAULT = "impl Default for @ { fn default() -> Self { S } }";
const NEXT =
	"impl Iterator for @ { type Item = u8; fn next(&mut self) -> Option<u8> { None } }";
const WRITE_STR =
	"use std::fmt::Write; impl Write for @ { fn write_str(&mut self, s: &str) -> std::fmt::Result { Ok(()) } }";
const DEP_GO = "impl dep::Tr for @ { fn go(&self) {} }";
const OWNED =
	"use std::borrow::Cow; pub struct O; impl O { pub fn go(&self) {} } impl S { pub fn go(&self) {} } impl ToOwned for @ { type Owned = O; fn to_owned(&self) -> O { O } }";

it.each([
	["a type that is written", DEFAULT, "()", "let s: S = Default::default()"],
	[
		"a path of std",
		DEFAULT,
		"()",
		"let s: S = std::default::Default::default()",
	],
	[
		"an argument",
		`${DEFAULT} fn take(s: S) {}`,
		"()",
		"take(Default::default())",
	],
	["a parameter", DEFAULT, "<T: Default>()", "<T as Default>::default()"],
	["another bound", DEFAULT, "<T: Default + P>()", "T::default()"],
	[
		"a trait with arguments",
		"impl From<u8> for @ { fn from(n: u8) -> Self { S } }",
		"()",
		"let s: S = From::from(1u8)",
	],
	[
		"an imported trait",
		"use std::str::FromStr; impl FromStr for @ { type Err = (); fn from_str(s: &str) -> Result<Self, ()> { Err(()) } }",
		"()",
		'let s: Result<S, ()> = FromStr::from_str("")',
	],
	["dyn Iterator", NEXT, "(w: &mut dyn Iterator<Item = u8>)", "w.next()"],
	["impl Iterator", NEXT, "(w: &mut (impl Iterator + P))", "w.next()"],
	["dyn Write", WRITE_STR, "(w: &mut dyn Write)", 'w.write_str("")'],
	["two bounds", WRITE_STR, "<W: Write + P>(w: &mut W)", 'w.write_str("")'],
	["dyn of another crate", DEP_GO, "(w: &dyn dep::Tr)", "w.go()"],
	["what a Cow owns", OWNED, "(w: Cow<'_, S>)", "w.into_owned().go()"],
])(
	"keeps a call unproved that may run the impl for the type of a macro: %s",
	async (_n, items, signature, code) => {
		const name = code.match(/(\w+)\([^(]*\)+$/u)![1];
		const source = `macro_rules! ty { () => { S } } pub struct S; pub trait P {} impl P for S {} ${items}
fn known() {} pub fn call${signature} { known(); ${code}; }`;
		for (const target of ["S", "ty!()"]) {
			const text = source.replace("@", target);
			expect(await calls(text, "known")).toEqual(["known"]);
			expect(await calls(text, name), target).toEqual([`::${name}`]);
		}
	},
);

it("keeps a call in a static unproved that may run the impl for the type of a macro", async () => {
	const { moduleCalls, calls: all } = await analyze({
		[LIB]: `macro_rules! ty { () => { S } } pub struct S; ${DEFAULT.replace("@", "ty!()")}
pub static X: u8 = { let s: S = Default::default(); 0 };`,
	});
	expect([...moduleCalls!, ...all].map((c) => c.to)).toEqual(["::default"]);
});

it("records which definition is called: cfg variants", async () => {
	const source = `
#[cfg(unix)]
pub fn os() {}
#[cfg(not(unix))]
pub fn os() {}
pub fn call() { os(); }
const _: () = os();
`;
	const all = await analyze({ [LIB]: source });
	expect(targets(all, `${LIB}::call`, "os")).toEqual([`${LIB}::os#0`]);
	expect(all.moduleCalls?.map((c) => c.toDef)).toEqual([0]);
});

it.each([
	["a tuple struct", "S(1);", "S", "S#0"],
	["a struct literal", "T {};", "T", "T#0"],
	["a variant that cfg writes twice", "G::V(1);", "V", "G.V#0"],
	["the same with braces", "G::W {};", "W", "G.W#0"],
	["the same behind Self", "", "V", "G.V#0"],
	["a variant", "E::V(1);", "V", "E.V#0"],
	["a variant with braces", "E::W {};", "W", "E.W#0"],
	["a struct of a function's name", "F {};", "F", "F#1"],
	["a function of a struct's name", "F();", "F", "F#2"],
])(
	"records the definition that a constructor makes: %s",
	async (_n, body, name, want) => {
		const source = `
#[cfg(unix)]
pub struct S(u8);
#[cfg(not(unix))]
pub struct S(u8);
#[cfg(unix)]
pub struct T {}
#[cfg(not(unix))]
pub struct T {}
pub enum G {
	#[cfg(unix)]
	V(u8),
	#[cfg(not(unix))]
	V(u8),
	#[cfg(unix)]
	W {},
	#[cfg(not(unix))]
	W {},
}
impl G { fn make() { Self::V(1); } }
#[cfg(unix)]
pub enum E { V(u8), W {} }
#[cfg(not(unix))]
pub enum E { V(u8), W {} }
pub struct F {}
pub fn F() {}
pub fn call() { ${body} }
`;
		expect(await calls(source, name, body ? "call" : "G.make")).toEqual([want]);
	},
);

it("records which definition makes the call", async () => {
	const all = await analyze({ [LIB]: shared });
	const from = (to: string) =>
		all.calls
			.filter((c) => c.to === `${LIB}::${to}`)
			.map((c) => [c.from.replace(`${LIB}::`, ""), c.fromDef, c.toDef]);
	expect(from("helper")).toEqual([["X.save", 2, undefined]]);
	expect(from("helper_two")).toEqual([["X.save", 1, undefined]]);
	expect(from("helper_three")).toEqual([["X.from", 1, undefined]]);
});

it("records the definition that makes an unproved call", async () => {
	const all = await analyze({
		[LIB]:
			"#[cfg(unix)]\npub fn os(x: X) { x.gone(); }\n#[cfg(not(unix))]\npub fn os(x: X) {}\npub struct X;",
	});
	expect(all.calls).toHaveLength(1);
	expect(all.calls[0]).toMatchObject({ to: "::gone", fromDef: 1 });
	expect(all.calls[0].toDef).toBeUndefined();
});

const AUTO = `
pub trait P {}
pub trait Tr { fn go(&self); }
impl dyn P + Send { pub fn go(&self) {} }
`;

it.each([
	[
		"an impl of the trait for that type",
		"impl Tr for dyn P + Send { fn go(&self) {} }",
		["P.go#1", "P.go#1", "P.go#1"],
	],
	[
		"a blanket impl of the trait",
		"impl<T: ?Sized> Tr for T { fn go(&self) {} }",
		// A `Box` of the type is itself a `T`, which rustc reaches first.
		["P.go", "T.go", "P.go"],
	],
])(
	"finds the inherent method of a dyn type with an auto trait before %s",
	async (_n, impl, want) => {
		const source = `${AUTO}${impl}
pub fn call(x: &'static (dyn P + Send), b: Box<dyn P + Send>) { x.go(); b.go(); <dyn P + Send>::go(x); }
`;
		expect(await calls(source, "go")).toEqual(want);
	},
);

it("keeps the inherent method of a dyn type with an auto trait from the type without it", async () => {
	const source = `${AUTO}impl<T: ?Sized> Tr for T { fn go(&self) {} }
pub fn call(x: &dyn P) { x.go(); }
`;
	expect(await calls(source, "go")).toEqual(["T.go"]);
});

it("takes self written the same way as the same form, whatever the target of the impl", async () => {
	const source = `
pub struct St;
impl St { pub fn save(&self) {} }
pub trait Sg { fn save(&self); }
impl Sg for St { fn save(&self) {} }
impl Sg for &St { fn save(&self) {} }
pub fn call(s: &St, t: St) { s.save(); t.save(); }
pub fn twice(s: &&St) { s.save(); }
`;
	expect(await calls(source, "save")).toEqual(["St.save#1", "St.save#1"]);
	expect(await calls(source, "save", "twice")).toEqual(["St.save#0"]);
});

it("reads a supertrait that stands after where with a lifetime", async () => {
	const source = `
pub mod m { pub trait C<'a> { fn go(&self) {} } }
pub trait Tz where for<'a> Self: m::C<'a> { fn z(&self) { self.go(); } }
`;
	expect(await calls(source, "go", "Tz.z")).toEqual(["m.C.go+trait"]);
});

it("does not take an array by value as the slice that it unsizes to", async () => {
	const source = `
pub struct A;
pub trait Tr { fn go(self) where Self: Sized {} }
impl Tr for [A] {}
impl Tr for &[A] { fn go(self) {} }
pub fn call(x: [A; 2]) { x.go(); }
`;
	expect(await calls(source, "go")).toEqual(["slice.go"]);
});

it("sees the type arguments of a dyn trait written after an auto trait", async () => {
	const source = `
pub trait P<T> {}
pub trait Tr { fn go(&self); }
impl<T: ?Sized> Tr for T { fn go(&self) {} }
impl dyn Send + P<u16> { pub fn go(&self) {} }
pub fn call(x: &'static (dyn P<u8> + Send)) { x.go(); }
`;
	// rustc runs the blanket impl; that the arguments differ is not read, so nothing is linked.
	expect(await calls(source, "go")).toEqual(["::go"]);
});

it("marks a call behind unseen references as one of the trait's method", async () => {
	const source = `
pub trait P { fn go(&mut self); }
impl dyn P { pub fn go(&self) {} }
pub fn call(x: &mut Box<dyn P>) { x.as_mut().go(); }
`;
	expect(await calls(source, "go")).toEqual(["P.go#0+trait"]);
});
