import { describe, expect, it } from "vitest";
import { callsOf } from "../../../helpers/rust-analyze.js";

const MANIFEST = `[package]
name = "fixture"
version = "0.1.0"
edition = "2021"
[dependencies]
dep = "1"
`;

// `ByValue` comes first for a receiver that has both traits.
const ITEMS = `
pub trait ByValue { fn hit(self); }
pub trait ByRef { fn hit(&self); }
pub trait Mark {}
pub trait Arg<T = u8> {}
#[derive(Clone, Copy)] pub struct S;
pub struct W<A, B>(pub A, pub B);
mod z { use super::*; impl<T> ByRef for T { fn hit(&self) {} } }
`;
const ANY = "src/lib.rs::z.T.hit";

/** What the calls of \`hit\` in the function `t` of \`source\` give. */
const hits = (source: string): Promise<string[]> =>
	callsOf(
		{ "Cargo.toml": MANIFEST, "src/lib.rs": `${ITEMS}\n${source}` },
		"src/lib.rs::t",
		"hit",
	);

const TWICE = `
impl<T> ByValue for W<T, T> { fn hit(self) {} }
impl<T> ByValue for (T, T) { fn hit(self) {} }
`;
const SAME = "src/lib.rs::W.hit";
const PAIR = "src/lib.rs::tuple.hit";

const variants = (a: string, b: string): string =>
	`#[cfg(x)] let v = ${a}; #[cfg(not(x))] let v = ${b}; v.hit();`;

describe("a type that a cfg picks", () => {
	it.each([
		["parameters", "W<A, A>", "W<A, B>"],
		["parameters, the other way round", "W<A, B>", "W<A, A>"],
		["references to parameters", "W<&'a A, &'a A>", "W<&'a A, &'a B>"],
		["parameters in a tuple", "(A, A)", "(A, B)"],
		["parameters in a list", "W<Vec<A>, Vec<A>>", "W<Vec<A>, Vec<B>>"],
		["types with a name", "W<u8, u8>", "W<u8, u16>"],
		["trait objects", "W<Box<dyn Arg>, u8>", "W<Box<dyn Arg<u16>>, u8>"],
	])("is not known where the two differ in %s", async (_n, a, b) => {
		const items = `${TWICE} impl ByValue for W<Box<dyn Arg>, u8> { fn hit(self) {} }`;
		const generics = "<'a, A: Mark, B: Mark>";
		const variable = `${items} pub fn t${generics}(p: ${a}, q: ${b}) { ${variants("p", "q")} }`;
		expect(await hits(variable)).toEqual(["::hit"]);
		const field = `${items} pub struct F${generics} { #[cfg(x)] v: ${a}, #[cfg(not(x))] v: ${b} }
pub fn t${generics}(f: F<'a, A, B>) { f.v.hit(); }`;
		expect(await hits(field)).toEqual(["::hit"]);
	});

	it.each([
		["the type", "W<A, A>", "W<A, A>", SAME],
		["the references", "W<A, A>", "&'a W<A, A>", "::hit"],
	])("is known as far as both have %s", async (_n, a, b, want) => {
		const source = `${TWICE} pub fn t<'a, A: Mark>(p: ${a}, q: ${b}) { ${variants("p", "q")} }`;
		expect(await hits(source)).toEqual([want]);
	});

	it.each([
		["a parameter", "W<A, u8>", "W<A, u16>"],
		["the first of them", "W<u8, A>", "W<S, A>"],
		["what a reference is to", "&'a W<u8, A>", "&'a W<S, A>"],
	])("keeps what holds for both: %s", async (_n, a, b) => {
		const source = `impl<A, B> W<A, B> { pub fn hit(&self) {} }
pub fn t<'a, A: Mark>(p: ${a}, q: ${b}) { ${variants("p", "q")} }`;
		expect(await hits(source)).toEqual(["src/lib.rs::W.hit"]);
	});

	it.each([
		["two types of one name", ["a::P", "b::P"], "::go"],
		["two types of another crate", ["dep::P", "dep::Q"], "::go"],
		["one type", ["a::P"], "src/lib.rs::y0.P.go"],
	])("is known behind a pointer only for %s", async (_n, types, want) => {
		const impls = types.map(
			(type, i) =>
				`mod y${i} { use super::*; impl Go for ${type} { fn go(&self) {} } }`,
		);
		const source = `
mod a { pub struct P; } mod b { pub struct P; }
pub trait Go { fn go(&self); }
${impls.join("\n")}
pub struct D;
impl std::ops::Deref for D {
	#[cfg(x)] type Target = ${types[0]};
	#[cfg(not(x))] type Target = ${types.at(-1)};
	fn deref(&self) -> &Self::Target { todo!() }
}
pub fn t(d: D) { d.go(); }`;
		const files = { "Cargo.toml": MANIFEST, "src/lib.rs": source };
		expect(await callsOf(files, "src/lib.rs::t", "go")).toEqual([want]);
	});
});

describe("parameters with the same bounds", () => {
	it.each([
		["a type parameter", "<A: Mark + Copy, B: Mark + Copy>(a: A, b: B)"],
		["an impl type", "(a: impl Mark + Copy, b: impl Mark + Copy)"],
	])("are two types: %s", async (_n, header) => {
		const pairs = `${TWICE} pub fn t${header} { (a, a).hit(); (a, b).hit(); }`;
		expect(await hits(pairs)).toEqual([PAIR, ANY]);
		const joined = `${TWICE} pub fn t${header} { ${variants("(a, a)", "(a, b)")} }`;
		expect(await hits(joined)).toEqual(["::hit"]);
	});

	it("are two types for the traits that they lead to", async () => {
		const source = `pub trait Two {} impl<T> Two for (T, T) {}
impl<P: Two> ByValue for P { fn hit(self) {} }
pub fn t(a: impl Mark + Copy, b: impl Mark + Copy) { (a, a).hit(); (a, b).hit(); }`;
		expect(await hits(source)).toEqual(["src/lib.rs::P.hit", ANY]);
	});

	it("are two types where only one of them has arguments", async () => {
		const source = `pub trait Two {} impl Two for Box<dyn Arg> {}
impl<P: Two> ByValue for P { fn hit(self) {} }
pub fn t(a: Box<dyn Arg>, b: Box<dyn Arg<u16>>) { a.hit(); b.hit(); }`;
		expect(await hits(source)).toEqual(["src/lib.rs::P.hit", "::hit"]);
	});
});

const POINTER = `
impl ByValue for fn() -> u8 { fn hit(self) {} }
impl ByValue for Option<fn() -> u8> { fn hit(self) {} }
impl<T> ByValue for (T, T) { fn hit(self) {} }
`;

describe("the type of a closure", () => {
	it.each([
		["a variable", "let f = || 1u8; f.hit();"],
		["a value", "(|| 1u8).hit();"],
		["one that moves", "let f = move || 1u8; f.hit();"],
		["one with a written result", "let f = || -> u8 { 1 }; f.hit();"],
		["an argument of a path", "ByRef::hit(&|| 1u8);"],
		["inside another type", "Some(|| 1u8).hit();"],
		["a copy", "let f = || 1u8; let g = f; g.hit();"],
		["two in a tuple", "(|| 1u8, || 1u8).hit();"],
		["two variables", "let f = || 1u8; let g = || 1u8; (f, g).hit();"],
	])("is no function pointer: %s", async (_n, body) => {
		expect(await hits(`${POINTER} pub fn t() { ${body} }`)).toEqual([ANY]);
	});

	it.each([
		["one twice", "let f = || 1u8; (f, f).hit();", PAIR],
		["one and its copy", "let f = || 1u8; let g = f; (f, g).hit();", PAIR],
		[
			"a written type",
			"let f: fn() -> u8 = || 1u8; f.hit();",
			"src/lib.rs::fn.hit",
		],
		["a cast", "((|| 1u8) as fn() -> u8).hit();", "src/lib.rs::fn.hit"],
		[
			"the branches of one value",
			"let f = if c { || 1u8 } else { || 2u8 }; f.hit();",
			"src/lib.rs::fn.hit",
		],
		[
			"the arms of one value",
			"let f = match c { true => || 1u8, false => || 2u8 }; f.hit();",
			"src/lib.rs::fn.hit",
		],
		[
			"one closure in both branches",
			"let g = || 1u8; let f = if c { g } else { g }; f.hit();",
			ANY,
		],
		[
			"the elements of a list",
			"let f = [|| 1u8, || 2u8]; f[0].hit();",
			"src/lib.rs::fn.hit",
		],
		["one that a cfg picks", variants("|| 1u8", "|| 2u8"), "::hit"],
		[
			"an arm that a cfg may leave out",
			"let f = match c { true => || 1u8, #[cfg(x)] false => || 2u8, _ => loop {} }; f.hit();",
			"::hit",
		],
	])("is told by %s", async (_n, body, want) => {
		const source = `${POINTER} pub fn t(c: bool) { ${body} }`;
		expect(await hits(source)).toEqual([want]);
	});

	it.each([
		["its result", "let f = |_: u8| S; f(1).hit();"],
		["the result of a value", "(|_: u8| S)(1).hit();"],
		["its parameter", "let f = |s: S| s.hit(); f(S);"],
		["the parameter that a signature gives", "takes(|s| s.hit());"],
		["the result of a copy", "let f = |_: u8| S; let g = f; g(1).hit();"],
		[
			"the result of one of two",
			"let f = if c { |_: u8| S } else { |_: u8| S }; f(1).hit();",
		],
	])("keeps %s", async (_n, body) => {
		const source = `impl ByValue for S { fn hit(self) {} } fn takes(f: impl Fn(S)) {}
pub fn t(c: bool) { ${body} }`;
		const found = await hits(source);
		expect(found).toEqual(["src/lib.rs::S.hit"]);
	});

	it("gives a call of it no row", async () => {
		const files = {
			"src/lib.rs": "pub fn t() { let f = || 1u8; f(); (|| 1u8)(); }",
		};
		expect(await callsOf(files, "src/lib.rs::t", "f")).toEqual(["none"]);
	});
});

const RANGES = [
	["n..n", "Range"],
	["n..<S as One>::C", "Range"],
	["n..=n", "RangeInclusive"],
	["n..=<S as One>::C", "RangeInclusive"],
	["..n", "RangeTo"],
	["..<S as One>::C", "RangeTo"],
	["..=n", "RangeToInclusive"],
	["..=n + 1", "RangeToInclusive"],
	["..=<S as One>::C", "RangeToInclusive"],
	["n..", "RangeFrom"],
	["..", "RangeFull"],
];
const ONE =
	"pub trait One { const C: usize; } impl One for S { const C: usize = 1; }";
const implFor = (type: string): string =>
	`impl ByValue for ${type} { fn hit(self) {} }`;

describe("the type of a range", () => {
	const types = [...new Set(RANGES.map(([, type]) => type))];
	const implForAll = (type: string): string =>
		type === "RangeFull"
			? implFor("std::ops::RangeFull")
			: `impl<T> ByValue for std::ops::${type}<T> { fn hit(self) {} }`;

	it.each(
		RANGES.flatMap(([value, type]) => [
			[`(${value}).hit();`, type],
			[`let r = ${value}; r.hit();`, type],
			[`ByValue::hit(${value});`, type],
		]),
	)("is that of its ends: %s", async (body, type) => {
		const source = `${ONE} ${types.map(implForAll).join(" ")} ${implFor("()")}
pub fn t(n: usize) { ${body} }`;
		expect(await hits(source)).toEqual([`src/lib.rs::${type}.hit`]);
	});

	it.each(RANGES)("is no other one: %s", async (value, type) => {
		const others = types.filter((other) => other !== type).map(implForAll);
		const source = `${ONE} ${others.join(" ")} ${implFor("()")} ${implFor("bool")}
pub fn t(n: usize) { let r = ${value}; r.hit(); }`;
		expect(await hits(source)).toEqual([ANY]);
	});

	it.each([
		["one type", "ops::Range<usize>", "n..n", "src/lib.rs::Range.hit"],
		["another type", "ops::Range<u8>", "n..n", ANY],
		["a type that is open", "ops::Range<usize>", "0..1", "::hit"],
		["a type that is not known", "ops::RangeTo<usize>", "..=n + 1", ANY],
		["the other range of std", "range::Range<usize>", "n..n", "::hit"],
	])("counts its ends: %s", async (_name, type, value, expected) => {
		const source = `${implFor(`std::${type}`)} pub fn t(n: usize) { (${value}).hit(); }`;
		expect(await hits(source)).toEqual([expected]);
	});

	it.each(RANGES.filter(([, type]) => type !== "RangeFull"))(
		"picks a part of a slice: %s",
		async (value) => {
			const source = `${ONE} impl S { pub fn hit(&self) {} }
pub fn t(n: usize, s: &[S]) { s[${value}][0].hit(); s.get(${value}).unwrap()[0].hit(); }`;
			expect(await hits(source)).toEqual(Array(2).fill("src/lib.rs::S.hit"));
		},
	);

	it.each([
		["n..n", "src/lib.rs::S.hit"],
		["n..=n", "src/lib.rs::S.hit"],
		["n..", "src/lib.rs::S.hit"],
	])("gives numbers in a loop: %s", async (value, expected) => {
		const source = `impl S { pub fn hit(&self) {} }
pub fn t(n: usize, s: &[S]) { for i in ${value} { s[i].hit(); } }`;
		expect(await hits(source)).toEqual([expected]);
	});

	it("is none in an assignment to parts of a tuple", async () => {
		const source = `${types.map(implForAll).join(" ")} ${implFor("()")}
pub fn t(n: usize) { let a; ({ (.., a) = (n, n) }).hit(); }`;
		expect(await hits(source)).toEqual(["src/lib.rs::tuple.hit"]);
	});
});

describe("the type of a raw borrow", () => {
	it.each([
		["const", "ByValue::hit(&raw const n);"],
		["mut", "ByValue::hit(&raw mut n);"],
		["in a variable", "let p = &raw const n; ByValue::hit(p);"],
		["of a field", "ByValue::hit(&raw const w.0);"],
	])("is a pointer: %s", async (_name, body) => {
		const kind = body.includes("mut") ? "mut" : "const";
		const impls = [`*${kind} usize`, "&usize", "&mut usize", "usize", "()"];
		const source = `${impls.map(implFor).join(" ")}
pub fn t(mut n: usize, w: W<usize, u8>) { ${body} }`;
		expect(await hits(source)).toEqual(["src/lib.rs::pointer.hit"]);
	});

	it("does not reach the methods of what it points to", async () => {
		const source = `impl S { pub fn hit(&self) {} }
pub fn t(s: S) { (&raw const s).hit(); (&s).hit(); unsafe { (*&raw const s).hit() }; }`;
		const own = "src/lib.rs::S.hit";
		expect(await hits(source)).toEqual([ANY, own, own]);
	});

	it("is a borrow of a variable that is named raw", async () => {
		const source =
			"impl S { pub fn hit(&self) {} } pub fn t(raw: S) { (&raw).hit(); }";
		expect(await hits(source)).toEqual(["src/lib.rs::S.hit"]);
	});
});

describe("a value of which only a trait is known", () => {
	it.each([
		["two async blocks", "(async { 1u8 }, async { 1u8 }).hit();"],
		["two async functions", "(one(), two()).hit();"],
		["two iterators", "(v.iter(), v.iter().rev()).hit();"],
	])("may be of the same type as another one or not: %s", async (_n, body) => {
		const source = `${TWICE} async fn one() -> u8 { 1 } async fn two() -> u8 { 2 }
pub fn t(v: Vec<u8>) { ${body} }`;
		expect(await hits(source)).toEqual(["::hit"]);
	});
});
