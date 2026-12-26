import { describe, expect, it } from "vitest";
import { analyze, targets } from "../../../helpers/rust-analyze.js";

const MANIFEST = `[package]
name = "fixture"
version = "0.1.0"
edition = "2021"
[dependencies]
dep = "1"
libc = "0.2"
`;

const ITEMS = `
pub use std::collections::{HashMap, HashSet};
use std::rc::Rc;
pub trait ByValue { fn hit(self); }
pub trait ByRef { fn hit(&self); }
pub trait Make { fn make(); }
pub trait Own { type Out; }
pub struct S;
pub struct T;
pub struct W<A, B>(pub A, pub B);
impl Own for u8 { type Out = S; }
macro_rules! bytes { () => { [u8; 1] } }
`;
/** What the calls of \`name\` in \`fn t(params) { body }\` give, beside \`ITEMS\` and \`items\`. */
async function probe(
	items: string,
	params: string,
	body: string,
	name = "hit",
): Promise<string[]> {
	const a = await analyze({
		"Cargo.toml": MANIFEST,
		"src/lib.rs": `${ITEMS}\n${items}\npub fn t(${params}) { ${body} }`,
	});
	return targets(a, "src/lib.rs::t", name);
}

const byValue = (target: string, generics = ""): string =>
	`impl${generics} ByValue for ${target} { fn hit(self) {} }\n`;
const byRef = (target: string, generics = ""): string =>
	`mod z { use super::*; impl${generics} ByRef for ${target} { fn hit(&self) {} } }\n`;

const key = (type: string): string => `src/lib.rs::z.${type}.hit`;

describe("an impl whose type is not read", () => {
	it.each([
		["a macro", "bytes!()", "[u8; 1]", "array"],
		["a macro and a type of the repo", "bytes!()", "S", "S"],
		["a macro in brackets", "(bytes!())", "[u8; 1]", "array"],
		["a projection to a list", "<[u16] as ToOwned>::Owned", "Vec<u16>", "Vec"],
		["a projection to a string", "<str as ToOwned>::Owned", "String", "String"],
		["a projection to a type of the repo", "<u8 as Own>::Out", "S", "S"],
		["an alias of a projection", "Projected", "S", "S"],
	])("may cover the receiver: %s", async (_n, header, type, plain) => {
		const items = `pub type Projected = <u8 as Own>::Out;\n${byRef(type)}`;
		expect(await probe(items, `x: ${type}`, "x.hit();")).toEqual([key(plain)]);
		const both = items + byValue(header);
		expect(await probe(both, `x: ${type}`, "x.hit();")).toEqual(["::hit"]);
	});

	const STRUCT = "macro_rules! mk { ($n:ident) => { pub struct $n; } }";
	const ALIAS = "macro_rules! alias { ($n:ident) => { pub type $n = i32; } }";
	// A macro of the module may define what a glob brings.
	const GLOB =
		"pub mod q { pub struct Q; } use q::*; macro_rules! m { () => {} } m!();";

	it.each([
		[
			"an alias of its body",
			"macro_rules! m { () => { pub type Q = i32; } } m!();",
		],
		["an alias that it is given", `${ALIAS} alias!(Q);`],
		[
			"an import of another name",
			"macro_rules! m { ($n:ident) => { pub use std::primitive::i32 as $n; } } m!(Q);",
		],
		[
			"an alias through another macro",
			`${ALIAS} macro_rules! m { ($n:ident) => { alias!($n); } } m!(Q);`,
		],
		["an alias of a macro of another crate", "dep::alias!(Q = i32);"],
		["an alias in a module", `${ALIAS} pub mod q { alias!(Q); } use q::*;`],
		[
			"an alias whose keyword is given apart",
			"macro_rules! m { ($k:ident, $n:ident) => { pub $k $n = i32; } } m!(type, Q);",
		],
		[
			"an alias whose keyword stands right before it",
			"macro_rules! m { ($k:ident $n:ident) => { pub $k $n = i32; } } m!(type Q);",
		],
		[
			"an alias whose keyword stands behind it",
			"macro_rules! m { ($n:ident : $k:tt) => { pub $k $n = i32; } } m!(Q : type);",
		],
		[
			"an alias whose keyword is given with another sign",
			"macro_rules! m { ($k:tt: $n:ident) => { pub $k $n = i32; } } m!(type: Q);",
		],
		[
			"an import in a list of another name",
			"macro_rules! m { ($n:ident) => { pub use std::{primitive::i32 as $n, fmt}; } } m!(Q);",
		],
		[
			"an alias of a macro that it is given",
			`${ALIAS} macro_rules! m { ($m:ident, $n:ident) => { $m!($n); } } m!(alias, Q);`,
		],
		[
			"an alias of a macro with a space before its sign",
			`${ALIAS} macro_rules! m { ($n:ident) => { alias ! ($n); } } m!(Q);`,
		],
		[
			"an alias of a macro that another one calls",
			`${ALIAS} macro_rules! m { () => { alias!(Q); } } m!();`,
		],
		[
			"an alias of a macro behind two others",
			`${ALIAS} macro_rules! m { () => { alias!(Q); } } macro_rules! n { () => { m!(); } } n!();`,
		],
		[
			"an alias of a macro of another crate that one here calls",
			"macro_rules! m { () => { dep::alias!(Q); } } m!();",
		],
		["a raw name", "macro_rules! m { () => { pub type r#Q = i32; } } m!();"],
		[
			"an alias of a macro of another crate",
			"dep::alias!(/* the type */ Q = i32);",
		],
		[
			"an alias of a macro that hands on to another crate",
			"macro_rules! m { ($n:ident) => { dep::alias!($n); } } m!(Q);",
		],
		["nothing here, beside a macro of another crate", "dep::all!();"],
		["nothing here, beside a file that is not there", "pub mod lost;"],
		["a struct and a glob of another crate", `${GLOB} use dep::*;`],
	])("may cover the receiver by a hidden name: %s", async (_n, items) => {
		const both = `${items}\n${byRef("i32")}${byValue("Q")}`;
		expect(await probe(both, "x: i32", "x.hit();")).toEqual(["::hit"]);
	});

	it.each([
		["a struct", "macro_rules! m { ($n:ident) => { pub struct $n; } } m!(Q);"],
		["a struct for another crate", "dep::pin! { pub struct Q { a: i32 } }"],
		[
			"a struct of a macro, beside one of another crate",
			"macro_rules! m { ($n:ident) => { pub struct $n; } } m!(Q); dep::all!();",
		],
		["an alias of another name", `${ALIAS} ${GLOB} alias!(P);`],
		["an import of std", "use std::net::IpAddr as Q; dep::all!();"],
		[
			"a comment that ends in a keyword",
			`${STRUCT} mk!(Q /* of this type; */);`,
		],
		[
			"a comment in its rule",
			"macro_rules! mk { ($n:ident) => { /* a type, */ pub struct $n; } } mk!(Q);",
		],
		[
			"a comment on what it is given",
			"dep::pin! { /// of this type, or another\n pub struct Q { a: i32 } }",
		],
		[
			"a string that names a keyword",
			'dep::pin! { #[serde(tag = "type")] #[doc = "a type;"] pub struct Q { a: i32 } }',
		],
		[
			"a comment that reads like an import",
			"dep::pin! { /* use this as Q; */ pub struct Q { a: i32 } }",
		],
		[
			"a raw name",
			"dep::pin! { pub struct Q { a: i32 } pub fn f(r#type: i32) -> Q { Q { a: r#type } } }",
		],
		[
			"the types that a function captures",
			"dep::pin! { pub struct Q { a: i32 } pub fn f<'a>() -> impl Sized + use<'a> { } }",
		],
		[
			"a comparison",
			"macro_rules! mk { ($n:ident) => { pub struct $n; pub fn f(a: u8) -> bool { a != 1 } } } mk!(Q);",
		],
		[
			"an associated type of its name",
			"dep::pin! { pub struct Q { a: i32 } } pub trait Rt { type Q; } impl Rt for u8 { type Q = u8; }",
		],
	])("cannot cover the receiver by a macro: %s", async (_n, items) => {
		const other = `pub mod m { use super::ByValue; ${items} ${byValue("Q")} }\n`;
		expect(await probe(other + byRef("i32"), "x: i32", "x.hit();")).toEqual([
			key("i32"),
		]);
	});

	it.each([
		["$type", "macro_rules! mk { ($type:ident) => { pub struct $type; } }"],
		["$use", "macro_rules! mk { ($use:ident) => { pub struct $use; } }"],
		[
			"$type in its own impl",
			"macro_rules! mk { ($type:ident) => { pub struct $type; impl $type { pub fn id(x: $type) {} } } }",
		],
	])(
		"takes the name of a variable for no keyword: %s",
		async (_n, definition) => {
			const items = `${definition} mk!(Q); impl Q { pub fn make() {} }
pub struct B<R>(R); impl<R: Clone> B<R> { pub fn make(r: R) {} }`;
			expect(await probe(items, "", "B::make(1u8);", "make")).toEqual([
				"src/lib.rs::B.make",
			]);
		},
	);

	it.each([
		["a type of C", "std::ffi::c_int", "i32"],
		["a type of C in core", "core::ffi::c_uchar", "u8"],
		["a type of C from libc", "libc::c_int", "i32"],
		["a file descriptor", "std::os::fd::RawFd", "i32"],
		["a type of another crate", "dep::Text", "String"],
		["a reference of another crate", "dep::Text", "&'static str"],
		["a list of another crate", "Vec<dep::Byte>", "Vec<u8>"],
		["what holds a type of the repo", "dep::Id<S>", "S"],
	])("may cover the receiver as another name: %s", async (_n, header, type) => {
		const items = byRef(type) + byValue(header);
		expect(await probe(items, `x: ${type}`, "x.hit();")).toEqual(["::hit"]);
	});

	it.each([
		["a type of another crate", "dep::Text", "S"],
		["a type of std", "std::net::IpAddr", "S"],
		["a type of std beside another", "std::net::IpAddr", "String"],
		["another type", "T", "S"],
		["a list of another type", "Vec<T>", "Vec<S>"],
		["a list", "Vec<S>", "S"],
		["an array", "[S; 1]", "S"],
	])("cannot cover the receiver: %s", async (_n, header, type) => {
		const items = byRef(type) + byValue(header);
		const want = key(type.replace(/<.*/u, ""));
		expect(await probe(items, `x: ${type}`, "x.hit();")).toEqual([want]);
	});

	it.each([
		["a macro", "bytes!()", "S"],
		["a projection", "<u8 as Own>::Out", "S"],
		["a type that nothing defines", "Missing", "S"],
		["a type of another crate", "dep::Text", "String"],
		["a type of C", "libc::c_int", "String"],
	])(
		"does not count beside an impl of the same trait that is certain: %s",
		async (_n, header, type) => {
			const other = `impl ByRef for ${header} { fn hit(&self) {} }`;
			for (const items of [other, `fn other() { ${other} }`])
				expect(
					await probe(byRef(type) + items, `x: ${type}`, "x.hit();"),
				).toEqual([key(type)]);
		},
	);

	it.each([
		["another argument", "ByArg<u8>", "impl ByArg<S>", "::hit"],
		["a bounded argument", "ByArg<u8>", "impl<T: Own> ByArg<T>", "::hit"],
		["a lifetime", "ByLife<'static>", "impl<'a> ByLife<'a>", key("String")],
	])("may count beside a trait with %s", async (_n, of, impl, want) => {
		const items = `
pub trait ByArg<T> { fn hit(&self); }
pub trait ByLife<'a> { fn hit(&self); }
mod z { use super::*; impl ${of} for String { fn hit(&self) {} } }
${impl} for dep::Text { fn hit(&self) {} }`;
		expect(await probe(items, "x: String", "x.hit();")).toEqual([want]);
	});

	const OF_ARG = "pub trait ByArg<T> { fn hit(self); }";

	// rustc wants each parameter in the type itself, and `String` can hold neither of the two.
	it.each([
		["", byValue("dep::Either<L, R>", "<L, R>")],
		["with bounds", byValue("dep::Either<L, R>", "<L: Own, R: Own + Copy>")],
		[
			"with a where clause",
			"impl<L, R> ByValue for dep::Either<L, R> where L: Own, R: Own { fn hit(self) {} }",
		],
		[
			"beside a parameter of the trait",
			`${OF_ARG} impl<L, R, T> ByArg<T> for dep::Either<L, R> where L: ByArg<T>, R: ByArg<T> { fn hit(self) {} }`,
		],
	])("cannot cover a plain type with two parameters %s", async (_n, impl) => {
		for (const type of ["String", "u8"])
			expect(
				await probe(byRef(type) + impl, `x: ${type}`, "x.hit();"),
				type,
			).toEqual([key(type)]);
		expect(
			await probe(byRef("Vec<u8>") + impl, "x: Vec<u8>", "x.hit();"),
		).toEqual(["::hit"]);
	});

	it.each([
		["one parameter", byValue("dep::Id<T>", "<T>")],
		["one parameter and a lifetime", byValue("dep::Id<'a, T>", "<'a, T>")],
		[
			"a parameter that the trait has too",
			`${OF_ARG} impl<L, R> ByArg<R> for dep::Either<L, R> { fn hit(self) {} }`,
		],
		[
			"a parameter that an associated type gives",
			`${OF_ARG} impl<L, R, T: Iterator<Item = R>> ByArg<T> for dep::Either<L, R> { fn hit(self) {} }`,
		],
		[
			"a parameter that an associated type gives after where",
			`${OF_ARG} impl<L, R, T> ByArg<T> for dep::Either<L, R> where T: Iterator<Item = (L, R)> { fn hit(self) {} }`,
		],
	])("may cover a plain type with %s", async (_n, impl) => {
		expect(
			await probe(byRef("String") + impl, "x: String", "x.hit();"),
		).toEqual(["::hit"]);
	});

	it("may cover a receiver whose type is another name", async () => {
		for (const type of ["libc::c_int", "std::ffi::c_int", "dep::Number"])
			expect(await probe(byRef("i32"), `x: ${type}`, "x.hit();")).toEqual([
				"::hit",
			]);
		expect(await probe(byRef("S"), "x: dep::Id<S>", "x.hit();")).toEqual([
			"::hit",
		]);
	});

	it.each([
		["a macro", "impl ByValue for bytes!() { fn hit(self) {} }"],
		["an alias", "type L = S; impl ByValue for L { fn hit(self) {} }"],
		["a projection", "impl ByValue for <u8 as Own>::Out { fn hit(self) {} }"],
	])("may cover the receiver from a body: %s", async (_n, impl) => {
		const items = `${byRef("S")}fn other() { ${impl} }`;
		expect(await probe(items, "x: S", "x.hit();")).toEqual(["::hit"]);
	});

	it("cannot cover the receiver from a body for another type", async () => {
		const impl = "struct L; impl ByValue for L { fn hit(self) {} }";
		const items = `${byRef("S")}fn other() { ${impl} ${byValue("T")} }`;
		expect(await probe(items, "x: S", "x.hit();")).toEqual([key("S")]);
	});
});

describe("the number of type arguments", () => {
	it.each([
		["a hasher", "HashMap<u8, u8>", "HashMap<u8, u8, S>", "HashMap"],
		["a hasher of a set", "HashSet<u8>", "HashSet<u8, S>", "HashSet"],
		["an allocator", "Vec<u8>", "Vec<u8, S>", "Vec"],
		["another hasher", "HashMap<u8, u8, T>", "HashMap<u8, u8, S>", "HashMap"],
		["a hasher only there", "HashMap<u8, u8, T>", "HashMap<u8, u8>", "HashMap"],
		["the parameters", "fn(u8) -> u8", "fn(u8, u8) -> u8", "fn"],
		["no parameters", "fn()", "fn(u8)", "fn"],
		["the items", "(u8, u8)", "(u8, u8, u8)", "tuple"],
	])("tells two types apart by %s", async (_n, header, type, plain) => {
		const items = byRef(type) + byValue(header);
		expect(await probe(items, `x: ${type}`, "x.hit();")).toEqual([key(plain)]);
	});

	it.each([
		[
			"the hasher of std",
			"HashMap<u8, u8, std::hash::RandomState>",
			"HashMap<u8, u8>",
		],
		["one that is not known", "HashMap<u8, u8>", "HashMap<u8, u8, gone::H>"],
		["one of another crate", "HashMap<u8, u8>", "HashMap<u8, u8, dep::H>"],
	])("may be one type with %s", async (_n, header, type) => {
		const items = byRef(type) + byValue(header);
		expect(await probe(items, `x: ${type}`, "x.hit();")).toEqual(["::hit"]);
	});

	it("covers every hasher with a parameter", async () => {
		const items = byRef("HashMap<K, V, H>", "<K, V, H>");
		for (const type of ["HashMap<u8, u8>", "HashMap<u8, u8, S>"])
			expect(await probe(items, `x: ${type}`, "x.hit();")).toEqual([
				key("HashMap"),
			]);
	});

	const TWICE = `impl<T> W<T, T> { pub fn hit(self) {} }\n${byRef("W<A, B>", "<A, B>")}`;

	it.each([
		["a hasher", "HashMap<u8, u8>", "HashMap<u8, u8, S>"],
		["the parameters", "fn(u8) -> u8", "fn(u8, u8) -> u8"],
		["one that is not there", "HashMap<u8, u8, S>", "HashMap<u8, u8>"],
	])("tells what stands twice apart by %s", async (_n, a, b) => {
		expect(await probe(TWICE, `x: W<${a}, ${b}>`, "x.hit();")).toEqual([
			key("W"),
		]);
	});

	it.each([
		["a list", "Vec<u8>", "src/lib.rs::W.hit"],
		["a trait object", "Box<dyn Make>", "src/lib.rs::W.hit"],
		["one that may be sent", "Rc<dyn Make + Send>", "src/lib.rs::W.hit"],
		["one with arguments", "Box<dyn Iterator<Item = u8>>", "::hit"],
		["a type of another crate", "dep::Text", "src/lib.rs::W.hit"],
	])("takes what is written twice for one type: %s", async (_n, type, want) => {
		const params = `x: W<${type}, ${type}>`;
		expect(await probe(TWICE, params, "x.hit();")).toEqual([want]);
	});

	it.each([
		["the type", "dep::X", "dep::X", "src/lib.rs::z.X.hit"],
		[
			"the type and its arguments",
			"dep::Y<u8>",
			"dep::Y<u8>",
			"src/lib.rs::z.Y.hit",
		],
		["another argument", "dep::Y<u8>", "dep::Y<u16>", "::hit"],
		["an argument that is left out", "dep::Y", "dep::Y<u8>", "::hit"],
		["another type of the crate", "dep::X", "dep::Z", "::hit"],
		["another number", "dep::Y<1>", "dep::Y<2>", "::hit"],
		["another list", "dep::Y<[u8; 1]>", "dep::Y<[u8; 2]>", "::hit"],
	])("knows a type of another crate by %s", async (_n, target, type, want) => {
		// The macro may write an impl for any type that has none yet.
		const items = `${byRef(target)} macro_rules! more { ($n:ty) => { impl ByRef for $n { fn hit(&self) {} } } } more!(u8);`;
		const calls = await probe(items, `x: &${type}`, "ByRef::hit(x);");
		expect(calls).toEqual([want]);
	});

	const TRAIT_HIT = "src/lib.rs::ByRef.hit+trait";

	it.each([
		["let x = dep::Y { a: 1 }; ByRef::hit(&x);", TRAIT_HIT],
		["let x = dep::Y(1); ByRef::hit(&x);", TRAIT_HIT],
		["let x = dep::Y; ByRef::hit(&x);", TRAIT_HIT],
		["let x: dep::Y<_> = make(); ByRef::hit(&x);", "::hit"],
	])(
		"does not know the arguments that rustc infers: %s",
		async (body, want) => {
			const items = `${byRef("dep::Y")} macro_rules! more { ($n:ty) => { impl ByRef for $n { fn hit(&self) {} } } } more!(dep::Y<u16>);`;
			expect(await probe(items, "", body)).toEqual([want]);
		},
	);

	it("does not tell a type of another crate from one of std", async () => {
		const params = "x: W<libc::c_int, i32>";
		expect(await probe(TWICE, params, "x.hit();")).toEqual(["::hit"]);
	});
});

describe("a method that std gives to a type of the repo", () => {
	// A macro writes the trait, so its methods are not known.
	const EXT = `use std::io::Read;
		macro_rules! io { ($($i:item)*) => { $($i)* } }
		mod ext { io! { pub trait Ext { fn read_exact(&mut self, b: &mut [u8]) {} } } impl<T> Ext for T {} }
		`;
	const read = (target: string, generics = ""): string =>
		`impl${generics} Read for ${target} { fn read(&mut self, b: &mut [u8]) -> std::io::Result<usize> { todo!() } }\n`;

	it.each([
		["a type that a macro makes", `dep::mock! { File }\n${read("MockFile")}`],
		["a type of another crate", read("dep::File")],
		["a macro", read("bytes!()")],
		["a projection", read("<u8 as Own>::Out")],
	])("is not shown by an impl for %s", async (_n, items) => {
		const all = `${EXT} use ext::Ext; ${items}`;
		const types = ["T", "&mut T", "Box<T>", "&mut (dyn Make2 + Unpin)"];
		for (const type of types) {
			const calls = await probe(
				`${all} pub trait Make2 { fn other(&self); }`,
				`mut x: ${type}, b: &mut [u8]`,
				"x.read_exact(b);",
				"read_exact",
			);
			expect(calls, type).toEqual(["::read_exact"]);
		}
	});

	it.each([
		["for the type", read("T"), "T"],
		["for what a reference leads to", read("T"), "&mut T"],
		["for what is in a box", read("T"), "Box<T>"],
		["with a bound", read("W<A, u8>", "<A: Read>"), "W<dep::Y, u8>"],
	])("is shown by an impl %s", async (_n, items, type) => {
		const params = `mut x: ${type}, b: &mut [u8]`;
		const calls = await probe(
			EXT + items,
			params,
			"x.read_exact(b);",
			"read_exact",
		);
		expect(calls).toEqual(["none"]);
	});

	it("is shown by a derive on a type with arguments", async () => {
		const items = `#[derive(Clone)] pub struct G<A>(A); ${read("dep::File")}`;
		expect(await probe(items, "x: G<dep::Y>", "x.clone();", "clone")).toEqual([
			"none",
		]);
	});
});

describe("a trait object with a lifetime in front", () => {
	const BLANKET =
		"pub trait Tr { fn go(&self); } impl<T: ?Sized> Tr for T { fn go(&self) {} }";
	const OWN = "impl dyn Port + 'static { pub fn go(&self) {} }";
	const plain = "dyn Port + 'static";

	/** The members and calls of an item with `object` as a type, beside `w.go()` on the plain object. */
	const read = async (item: string, object: string) => {
		const a = await analyze({
			"src/lib.rs": `pub trait Port {} pub trait Q {} fn helper() {} ${item.replaceAll("@", object)}`,
		});
		return {
			symbols: a.symbols.map(
				(s) => `${s.qualifiedName} in ${s.containerQualifiedName}`,
			),
			calls: a.calls.map((c) => [c.from, c.to, c.toDef, c.traitDispatch]),
			moduleCalls: a.moduleCalls.map((c) => c.to),
			traitImpls: a.traitImpls,
		};
	};

	const items: [string, string, string][] = [
		[
			"an impl",
			`${BLANKET} impl<'a> @ { pub fn go(&self) { helper(); } }
				pub fn call(w: &(${plain})) { w.go(); <${plain}>::go(w); }`,
			"Port.go",
		],
		[
			"an impl in parentheses",
			`${BLANKET} impl<'a> (@) { pub fn go(&self) { helper(); } }
				pub fn call(w: &(${plain})) { w.go(); }`,
			"Port.go",
		],
		[
			"an impl of a trait",
			`pub trait Tr { fn go(&self); } impl<'a> Tr for @ { fn go(&self) { helper(); } }
				pub fn call(w: &(${plain})) { w.go(); }`,
			"Port.go",
		],
		[
			"an impl that a macro fills",
			`${BLANKET} impl<'a> @ { dep::gen!(); } pub fn call(w: &(${plain})) { w.go(); }`,
			"::go",
		],
		[
			"an alias",
			`${BLANKET} type W<'a> = @; impl<'a> W<'a> { pub fn go(&self) {} }
				pub fn call(w: &(${plain})) { w.go(); }`,
			"::go",
		],
		[
			"an alias that a macro fills",
			`${BLANKET} type W<'a> = @; impl<'a> W<'a> { dep::gen!(); }
				pub fn call(w: &(${plain})) { w.go(); }`,
			"::go",
		],
		[
			"a field",
			`${BLANKET} ${OWN} pub struct H<'a> { w: &'a (@) } pub fn call(h: H) { h.w.go(); }`,
			"Port.go",
		],
		[
			"a type argument",
			`${BLANKET} ${OWN} pub struct H<'a> { w: Vec<Box<@>> } pub fn call(h: H) { (*h.w[0]).go(); }`,
			"Port.go",
		],
		[
			"a result",
			`${BLANKET} ${OWN} fn make<'a>() -> Box<@> { loop {} } pub fn call() { (*make()).go(); }`,
			"Port.go",
		],
	];

	it.each(items)("is the one without it: %s", async (_n, item, want) => {
		const expected = await read(item, plain);
		expect(expected.calls).toContainEqual([
			"src/lib.rs::call",
			want.startsWith("::") ? want : `src/lib.rs::${want}`,
			undefined,
			undefined,
		]);
		for (const object of [
			"dyn 'static + Port",
			"dyn 'static + /* c */ Port",
			"dyn /* c */ 'static + Port",
			"dyn '_ + Port",
			"dyn 'a + Port",
			"dyn 'a + /* c */ Port",
			"dyn for<'b> Port + 'static",
		])
			expect(await read(item, object), object).toEqual(expected);
	});

	const first = (traits: string): string[] => [
		`dyn 'static + ${traits}`,
		`dyn 'a + ${traits}`,
	];

	it.each([
		["two traits", "dyn Port + Q + 'static", first("Port + Q")],
		["an auto trait", "dyn Port + Send + 'static", first("Port + Send")],
		["an auto trait first", "dyn Send + Port + 'static", first("Send + Port")],
		["a path", "dyn self::Port + 'static", first("self::Port")],
		["a trait of another crate", "dyn dep::P + 'static", first("dep::P")],
		["a trait that is not found", "dyn Missing + 'static", first("Missing")],
		["a trait of functions", "dyn Fn(&u8) + 'static", first("Fn(&u8)")],
		["a trait for any lifetime", "dyn Port", ["dyn for<'b> Port"]],
		["functions for any lifetime", "dyn Fn(&u8)", ["dyn for<'b> Fn(&'b u8)"]],
	])("is the one without it: %s", async (_n, object, forms) => {
		for (const [, item] of items) {
			const text = item.replaceAll(plain, object);
			const expected = await read(text, object);
			for (const form of forms)
				expect(await read(text, form), `${form}: ${text}`).toEqual(expected);
		}
	});

	it("leaves the calls in a function that writes it unproved", async () => {
		for (const object of first("Port")) {
			const { calls } = await read(
				`${BLANKET} ${OWN} pub fn call<'a>(w: &(@)) { w.go(); }`,
				object,
			);
			expect(calls.map(([, to]) => to)).toEqual(["::go"]);
		}
	});
});

describe("a function of a type through another name", () => {
	const make = (target: string): string =>
		`impl Make for ${target} { fn make() {} }`;

	it.each([
		["a type of C", make("i32"), "libc::c_int::make()"],
		["a type of std for C", make("i32"), "std::ffi::c_int::make()"],
		["an import", `use libc::c_int;\n${make("i32")}`, "c_int::make()"],
		["a renamed import", `use libc::c_int as N;\n${make("i32")}`, "N::make()"],
		["an alias of another crate", make("String"), "dep::Text::make()"],
		["an alias in lower case", make("i32"), "dep::number::make()"],
		["an impl for a type of C", make("std::ffi::c_int"), "i32::make()"],
		["an impl for one from libc", make("libc::c_int"), "i32::make()"],
		["an impl through a macro", make("bytes!()"), "<[u8; 1]>::make()"],
		["a macro and a number", make("bytes!()"), "i32::make()"],
		["a projection", make("<[u16] as ToOwned>::Owned"), "Vec::<u16>::make()"],
		["a value", make("i32"), "let f = i32::make; libc::c_int::make()"],
	])("may be the one of the repo: %s", async (_n, items, code) => {
		expect(await probe(items, "", `${code};`, "make")).toEqual(["::make"]);
	});

	it.each([
		["a type of the repo", make("S"), "libc::c_int::make()"],
		["another function", make("i32"), "libc::c_int::other()"],
		["a crate", make("i32"), "libc::make()"],
		["a module of std", make("i32"), "std::mem::make()"],
	])("cannot be one of the repo: %s", async (_n, items, code) => {
		const name = code.includes("other") ? "other" : "make";
		expect(await probe(items, "", `${code};`, name)).toEqual(["none"]);
	});

	it("is linked where the impl names the type", async () => {
		const items = make("i32") + make("std::ffi::c_int") + make("S");
		expect(await probe(items, "", "S::make();", "make")).toEqual([
			"src/lib.rs::S.make",
		]);
	});
});
