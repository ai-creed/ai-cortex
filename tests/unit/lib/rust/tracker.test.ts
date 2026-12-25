import { describe, expect, it } from "vitest";
import { POINTERS } from "../../../../src/lib/rust/std-table.js";
import { analyze, targets } from "../../../helpers/rust-analyze.js";

const PRELUDE = `
pub struct Store;
impl Store {
	pub fn hit(&self) {}
	pub fn me(&self) -> &Store { self }
	pub fn make() -> Self { Store }
	pub fn open() -> Result<Store, ()> { Ok(Store) }
	pub async fn later() -> Store { Store }
}
pub struct Decoy;
impl Decoy { pub fn hit(&self) {} }
pub struct Holder { pub store: Store, pub list: Vec<Store>, pub pair: (Store, u8) }
pub struct Wrap(pub Store);
pub enum Slot { Full(Store), Named { store: Store }, Empty }
pub fn build() -> Store { Store }
pub static GLOBAL: Store = Store;
pub const FIXED: Store = Store;
`;

const T = "src/lib.rs::t";
const HIT = "src/lib.rs::Store.hit";

/** The outcomes of the calls to `name` in `fn t(params) { body }`, after `items`. */
async function probe(
	items: string,
	params: string,
	body: string,
	name: string,
): Promise<string[]> {
	const a = await analyze({
		"src/lib.rs": `${items}\npub async fn t(${params}) { ${body} }`,
	});
	return targets(a, T, name);
}

it.each([
	["parameter", "s: Store", "s.hit();"],
	["let type", "", "let s: Store = todo!(); s.hit();"],
	["field", "h: Holder", "h.store.hit();"],
	["const", "", "FIXED.hit();"],
	["static", "", "GLOBAL.hit();"],
	["return type", "", "build().hit();"],
	["struct literal", "", "let s = Store {}; s.hit();"],
	["constructor", "", "Wrap(Store).0.hit();"],
	["Self", "", "Store::make().hit();"],
	["mut", "", "let mut s = Store; s.hit();"],
	["ref", "", "let ref s = Store; s.hit();"],
	["tuple", "h: Holder", "let (s, _) = h.pair; s.hit();"],
	["tuple struct", "w: Wrap", "let Wrap(s) = w; s.hit();"],
	[
		"struct shorthand",
		"h: Holder",
		"let Holder { store, .. } = h; store.hit();",
	],
	["struct renamed", "h: Holder", "let Holder { store: s, .. } = h; s.hit();"],
	["reference pattern", "p: &(Store, u8)", "let &(ref s, _) = p; s.hit();"],
	["slice pattern", "l: [Store; 2]", "let [first, ..] = l; first.hit();"],
	[
		"or pattern",
		"s: Slot",
		"match s { Slot::Full(x) | Slot::Named { store: x } => x.hit(), Slot::Empty => {} }",
	],
	[
		"captured pattern",
		"o: Option<Store>",
		"if let Some(x @ Store) = o { x.hit(); }",
	],
	["parameter pattern", "(s, _): (Store, u8)", "s.hit();"],
	["if let", "o: Option<Store>", "if let Some(s) = o { s.hit(); }"],
	["let chain", "o: Option<Store>", "if let Some(s) = o && true { s.hit(); }"],
	[
		"while let",
		"mut l: Vec<Store>",
		"while let Some(s) = l.pop() { s.hit(); }",
	],
	["let else", "o: Option<Store>", "let Some(s) = o else { return }; s.hit();"],
	[
		"match guard",
		"o: Option<Store>",
		"match o { Some(s) if { s.hit(); true } => {}, _ => {} }",
	],
	[
		"match value",
		"n: u8",
		"let s = match n { 0 => Store, _ => Store }; s.hit();",
	],
	["if value", "b: bool", "let s = if b { Store } else { Store }; s.hit();"],
	["block value", "", "let s = { let t = Store; t }; s.hit();"],
	["for", "h: Holder", "for s in &h.list { s.hit(); }"],
	[
		"for with a pattern",
		"h: Holder",
		"for (_, s) in h.list.iter().enumerate() { s.hit(); }",
	],
	["closure parameter", "o: Option<Store>", "o.map(|s| s.hit());"],
	["typed closure", "", "let f = |s: Store| s.hit();"],
	["closure result", "", "let f = || Store; f().hit();"],
	["question mark", "", "Store::open()?.hit();"],
	["await", "", "Store::later().await.hit();"],
	["reference", "", "(&Store).hit();"],
	["dereference", "s: &Store", "(*s).hit();"],
	["index", "h: Holder", "h.list[0].hit();"],
	["method chain", "", "Store.me().me().hit();"],
])("tracks a type through: %s", async (_n, params, body) => {
	expect(await probe(PRELUDE, params, body, "hit")).toEqual([HIT]);
});

const MODULES: Record<string, string> = {
	Box: "boxed",
	Rc: "rc",
	Arc: "sync",
	Cow: "borrow",
	Pin: "pin",
	MutexGuard: "sync",
	RwLockReadGuard: "sync",
	RwLockWriteGuard: "sync",
	Ref: "cell",
	RefMut: "cell",
	ManuallyDrop: "mem",
	LazyLock: "sync",
	LazyCell: "cell",
};

it.each([...POINTERS])("looks through %s", async (pointer) => {
	// A `Pin` holds a pointer and dereferences to what that points to.
	const inner = pointer === "Pin" ? "&mut Store" : "Store";
	const params = `p: std::${MODULES[pointer]}::${pointer}<${inner}>`;
	expect(await probe(PRELUDE, params, "p.hit();", "hit")).toEqual([HIT]);
});

const IMPORTS = `
use std::{borrow::Cow, mem::ManuallyDrop, pin::Pin, rc::Rc};
use std::sync::{Arc, MutexGuard};
`;

const CLONING = `${IMPORTS}
pub struct Store;
impl Store {
	pub fn hit(&self) {}
	pub fn clone(&self) -> Store { Store }
}
`;

it.each([
	["Rc<&Store>", "hit", HIT],
	["Box<&mut Store>", "hit", HIT],
	["Arc<Box<&Store>>", "hit", HIT],
	["Pin<&mut Store>", "hit", HIT],
	["&&Rc<&&Store>", "hit", HIT],
	["Rc<&Store>", "clone", "none"],
	["MutexGuard<&Store>", "clone", "src/lib.rs::Store.clone"],
	["MutexGuard<&&Store>", "clone", "none"],
])("keeps references inside pointers: %s.%s", async (type, method, want) => {
	const got = await probe(CLONING, `p: ${type}`, `p.${method}();`, method);
	expect(got).toEqual([want]);
});

it("looks through a repo type's own Deref", async () => {
	const items = `${PRELUDE}
pub struct Guard;
impl std::ops::Deref for Guard {
	type Target = Store;
	fn deref(&self) -> &Store { todo!() }
}`;
	expect(await probe(items, "g: Guard", "g.hit();", "hit")).toEqual([HIT]);
});

const NAMESAKES = `${IMPORTS}
pub struct Store;
impl Store {
	pub fn into_owned(&self) {}
	pub fn to_mut(&self) {}
	pub fn clone(&self) {}
	pub fn clone_from(&self) {}
	pub fn as_ref(&self) {}
	pub fn set(&self) {}
	pub fn write(&self) {}
	pub fn len(&self) {}
	pub fn get(&self) {}
}
`;

it.each([
	["Cow", "into_owned", "none"],
	["Cow", "to_mut", "none"],
	["Cow", "clone", "none"],
	["Cow", "clone_from", "none"],
	["Arc", "clone", "none"],
	["Arc", "clone_from", "none"],
	["Rc", "clone", "none"],
	["Rc", "clone_from", "none"],
	["Box", "as_ref", "none"],
	["Pin", "as_ref", "none"],
	["Pin", "set", "::set"],
	["Arc", "write", "src/lib.rs::Store.write"],
	["Box", "len", "src/lib.rs::Store.len"],
	["MutexGuard", "get", "src/lib.rs::Store.get"],
])(
	"checks the pointer's own methods first: %s.%s",
	async (pointer, method, want) => {
		const inner = pointer === "Pin" ? "&mut Store" : "Store";
		const got = await probe(
			NAMESAKES,
			`p: ${pointer}<${inner}>`,
			`p.${method}();`,
			method,
		);
		expect(got).toEqual([want]);
	},
);

const DEREFS = `
pub struct Store;
impl Store {
	pub fn deref(&self) {}
	pub fn deref_mut(&self) {}
}
`;

it.each([
	["Arc", "deref_mut", "", "src/lib.rs::Store.deref_mut"],
	[
		"Arc",
		"deref_mut",
		"use std::ops::DerefMut;",
		"src/lib.rs::Store.deref_mut",
	],
	["Arc", "deref", "", "src/lib.rs::Store.deref"],
	["Arc", "deref", "use std::ops::Deref;", "none"],
	["Box", "deref_mut", "", "src/lib.rs::Store.deref_mut"],
	["Box", "deref_mut", "use std::ops::DerefMut;", "none"],
	["Box", "deref_mut", "use dep::prelude::*;", "::deref_mut"],
])(
	"uses a pointer's trait only when it is in scope: %s.%s with '%s'",
	async (pointer, method, use, want) => {
		const items = `use std::sync::Arc;\n${use}\n${DEREFS}`;
		const got = await probe(
			items,
			`s: ${pointer}<Store>`,
			`s.${method}();`,
			method,
		);
		expect(got).toEqual([want]);
	},
);

it("an unknown binding hides the outer one", async () => {
	const body = "let s = Store; { let s = mystery(); s.hit(); }";
	expect(await probe(PRELUDE, "", body, "hit")).toEqual(["::hit"]);
});

it("skips a field that the call cannot see", async () => {
	const items = `${PRELUDE}
pub mod a {
	pub struct Guard { store: crate::Decoy }
	impl std::ops::Deref for Guard {
		type Target = crate::Holder;
		fn deref(&self) -> &crate::Holder { todo!() }
	}
	pub fn inside(g: Guard) { g.store.hit(); }
}`;
	const a = await analyze({
		"src/lib.rs": `${items}\npub fn t(g: a::Guard) { g.store.hit(); }`,
	});
	expect(targets(a, T, "hit")).toEqual([HIT]);
	expect(targets(a, "src/lib.rs::a.inside", "hit")).toEqual([
		"src/lib.rs::Decoy.hit",
	]);
});

it("never links by a unique name", async () => {
	const items = "pub struct S; impl S { pub fn only_here(&self) {} }";
	expect(await probe(items, "", "mystery().only_here();", "only_here")).toEqual(
		["::only_here"],
	);
});

it("never links a call to a local fn to the item outside", async () => {
	const a = await analyze({
		"src/lib.rs": "fn free() {}\nfn outer() { fn free() {} free(); }",
	});
	expect(targets(a, "src/lib.rs::outer", "free")).toEqual(["none"]);
});

it("records constructors as new in refs and calls", async () => {
	const a = await analyze({
		"src/lib.rs": `${PRELUDE}\npub fn t() {
	Holder { store: Store, list: vec![], pair: (Store, 0) };
	Wrap(Store);
	Slot::Full(Store);
	Slot::Named { store: Store };
}`,
	});
	const rows = <R extends { kind: string; from?: string }>(list: R[]) =>
		list.filter((r) => r.kind === "new" && r.from === T);
	expect(rows(a.refs).map((r) => [r.name, r.to])).toEqual([
		["Holder", "src/lib.rs::Holder"],
		["Wrap", "src/lib.rs::Wrap"],
		["Full", "src/lib.rs::Slot.Full"],
		["Named", "src/lib.rs::Slot.Named"],
	]);
	expect(rows(a.calls).map((c) => c.to)).toEqual([
		"src/lib.rs::Holder",
		"src/lib.rs::Wrap",
		"src/lib.rs::Slot.Full",
		"src/lib.rs::Slot.Named",
	]);
});

const TWO_PARSERS = `
mod a { pub fn parse() {} }
mod b { pub fn parse() {} }
#[cfg(x)]
use a::parse as p;
#[cfg(not(x))]
use b::parse as p;
`;

it("stores the original name of an aliased call", async () => {
	const a = await analyze({
		"src/lib.rs": `${TWO_PARSERS}\npub fn t() { p(); }`,
	});
	expect(a.calls.map((c) => c.to)).toEqual(["::parse"]);
	expect(a.refs.filter((r) => r.kind === "call").map((r) => r.name)).toEqual([
		"p",
	]);
});

it("names the caller", async () => {
	const a = await analyze({
		"src/lib.rs": `
const fn f() -> u8 { 1 }
pub fn outer() {
	let c = || f();
	fn nested() { f(); }
	struct Local;
	impl Local { fn m(&self) { f(); } }
}
pub const A: u8 = f();
pub static B: u8 = f();
pub struct X;
impl X { pub const A: u8 = f(); }
`,
	});
	const made = (from: string) => targets(a, `src/lib.rs::${from}`, "f");
	const F = "src/lib.rs::f";
	expect(made("outer")).toEqual([F, F, F]);
	expect(made("A")).toEqual([F]);
	expect(made("B")).toEqual([F]);
	expect(made("X.A")).toEqual([F]);
	expect(a.calls).toHaveLength(6);
});

it("reads every cfg branch", async () => {
	const a = await analyze({
		"src/lib.rs": "fn hit_me() {}\n#[cfg(any())]\nfn a() { hit_me(); }",
	});
	expect(targets(a, "src/lib.rs::a", "hit_me")).toEqual(["src/lib.rs::hit_me"]);
});

it("links same-file calls in a file no crate reaches", async () => {
	const a = await analyze({
		"src/lib.rs": "",
		"src/orphan.rs": "fn b() {}\nfn a() { b(); mystery::c(); }",
	});
	expect(targets(a, "src/orphan.rs::a", "b")).toEqual(["src/orphan.rs::b"]);
	expect(targets(a, "src/orphan.rs::a", "c")).toEqual(["::c"]);
});

it("treats two targets from two crates as unproved", async () => {
	const a = await analyze({
		"src/lib.rs": "mod shared;\npub fn pick() {}",
		"src/main.rs": "mod shared;\nfn pick() {}\nfn main() {}",
		"src/shared.rs": "pub fn t() { crate::pick(); }",
	});
	expect(targets(a, "src/shared.rs::t", "pick")).toEqual(["::pick"]);
});

it("does not link a build-only dependency from the library", async () => {
	const a = await analyze({
		"Cargo.toml":
			'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[build-dependencies]\ngen = { path = "gen" }\n',
		"gen/Cargo.toml":
			'[package]\nname = "gen"\nversion = "0.1.0"\nedition = "2021"\n',
		"gen/src/lib.rs": "pub fn make() {}",
		"src/lib.rs": "pub fn t() { gen::make(); }",
		"build.rs": "fn main() { gen::make(); }",
	});
	expect(targets(a, T, "make")).toEqual(["none"]);
	expect(targets(a, "build.rs::main", "make")).toEqual([
		"gen/src/lib.rs::make",
	]);
});

it("resolves T of a repo method without a match to unproved", async () => {
	expect(await probe(PRELUDE, "", "Store.nope();", "nope")).toEqual(["::nope"]);
});

const EDGES = `${PRELUDE}
use std::{collections::HashMap, rc::Rc};
impl Store {
	pub fn own(&self) -> Store { Store }
	pub fn id<T>(&self, t: T) -> T { t }
	pub const MAX: u8 = 1;
}
#[derive(Clone)]
pub struct Copyable;
impl Copyable { pub fn hit(&self) {} }
pub fn free() {}
pub fn id<T>(t: T) -> T { t }
pub mod helpers { pub fn assist() {} }
pub mod other { pub fn assist() {} }
pub struct Deep(pub (u8, Wrap));
pub fn matches_hit() {}
`;

it.each([
	[
		"a shadow in a nested block",
		"s: Store",
		"{ let s = Decoy; } s.hit();",
		[HIT],
	],
	[
		"a shadow in a match arm",
		"s: Store, o: Option<Decoy>",
		"match o { Some(s) => s.hit(), None => s.hit() }",
		["src/lib.rs::Decoy.hit", HIT],
	],
	[
		"a shadow in a closure",
		"s: Store",
		"let c = |s: Decoy| s.hit(); s.hit();",
		["src/lib.rs::Decoy.hit", HIT],
	],
	[
		"a binding made from the one it hides",
		"s: Copyable",
		"let s = s.clone(); s.hit();",
		["src/lib.rs::Copyable.hit"],
	],
	[
		"else if let",
		"a: Option<Store>, b: Option<Decoy>",
		"if let Some(x) = a { x.hit(); } else if let Some(x) = b { x.hit(); }",
		[HIT, "src/lib.rs::Decoy.hit"],
	],
	[
		"a binding that ends with its if",
		"s: Decoy, a: Option<Store>",
		"if let Some(s) = a { } else { s.hit(); } s.hit();",
		["src/lib.rs::Decoy.hit", "src/lib.rs::Decoy.hit"],
	],
	["a break value", "", "let s = loop { break Store; }; s.hit();", ["::hit"]],
	[
		"a labeled block",
		"b: bool",
		"let s = 'a: { if b { break 'a Decoy; } Store }; s.hit();",
		["::hit"],
	],
	[
		"a question mark in a closure",
		"",
		"let f = || { Store::open()?.hit(); Some(()) };",
		[HIT],
	],
	["an async block", "", "let s = async { Store }.await; s.hit();", [HIT]],
	[
		"branches that differ",
		"b: bool",
		"let s = if b { Store } else { Decoy }; s.hit();",
		["::hit"],
	],
	[
		"a branch that leaves",
		"o: Option<u8>",
		"let s = match o { Some(_) => Store, None => return }; s.hit();",
		[HIT],
	],
	[
		"a written type with a hole",
		"",
		"let v: Vec<_> = Vec::<Store>::new(); v[0].hit();",
		[HIT],
	],
	[
		"a hole that the value does not fill",
		"",
		"let v: Vec<_> = mystery(); v[0].hit();",
		["::hit"],
	],
	[
		"a written Arc with a hole",
		"",
		"let v: std::sync::Arc<_> = std::sync::Arc::new(Store); v.hit();",
		[HIT],
	],
	["vec!", "", "let v = vec![Store]; v[0].hit();", [HIT]],
	[
		"an index of unknown type",
		"h: Holder",
		"h.list[mystery()].hit();",
		["::hit"],
	],
	["a range index", "h: Holder", "h.list[1..].hit();", ["::hit"]],
	[
		"get with an index",
		"h: Holder",
		"if let Some(s) = h.list.get(0) { s.hit(); }",
		[HIT],
	],
	["a map index", "m: HashMap<u8, Store>", "m[&1].hit();", [HIT]],
	[
		"a tuple of a tuple",
		"d: Deep",
		"(d.0).1.0.hit(); d.0.1.0.hit();",
		[HIT, HIT],
	],
	["a reborrow", "s: &mut Store", "(&mut *s).hit();", [HIT]],
	[
		"a match on a tuple",
		"s: Store",
		"match (s, Decoy) { (a, b) => { a.hit(); b.hit(); } }",
		[HIT, "src/lib.rs::Decoy.hit"],
	],
	[
		"matches! is a bool",
		"s: Store",
		"let b = matches!(s, Store); b.hit();",
		["::hit"],
	],
	["a generic function", "", "id(Store).hit();", ["::hit"]],
	[
		"a generic method with a turbofish",
		"s: Store",
		"s.id::<Store>(todo!()).hit();",
		[HIT],
	],
	[
		"a closure that returns",
		"b: bool",
		"let f = || { if b { return Decoy; } Store }; f().hit();",
		["::hit"],
	],
])("follows the edge case: %s", async (_n, params, body, want) => {
	expect(await probe(EDGES, params, body, "hit")).toEqual(want);
});

it.each([
	["a closure in a variable", "let free = || (); free();", "free", ["none"]],
	[
		"a variable with the name of a function",
		"let free = mystery(); free();",
		"free",
		["none"],
	],
	[
		"a function declared further down",
		"free(); fn free() {}",
		"free",
		["none"],
	],
	["a body-local tuple struct", "struct Wrap(u8); Wrap(1);", "Wrap", ["none"]],
	[
		"a body-local module",
		"assist(); mod m {} m::assist();",
		"assist",
		["::assist", "::assist"],
	],
	[
		"a body-local use",
		"{ use helpers::assist; assist(); }",
		"assist",
		["src/lib.rs::helpers.assist"],
	],
	[
		"a body use beside the block",
		"{ use helpers::assist; } assist();",
		"assist",
		["::assist"],
	],
	[
		"a local variable outside a nested fn",
		"let free = 1; fn n() { free(); }",
		"free",
		["src/lib.rs::free"],
	],
	[
		"a body-local type",
		"struct Store; impl Store { fn hit(&self) {} } Store.hit(); Store::hit(&Store);",
		"hit",
		["::hit", "::hit"],
	],
	[
		"an alias of a type",
		"use Store as Other; Other::make();",
		"make",
		["src/lib.rs::Store.make"],
	],
	[
		"a variant through an import",
		"use Slot::Full; Full(Store);",
		"Full",
		["src/lib.rs::Slot.Full"],
	],
	["a std path", 'let x = String::from("a");', "from", ["none"]],
	["an outside value's method", '"a".trim();', "trim", ["none"]],
	["an unnamed receiver", "mystery().unheard_of();", "unheard_of", ["none"]],
])("names the callee: %s", async (_n, body, name, want) => {
	expect(await probe(EDGES, "", body, name)).toEqual(want);
});

it("reads Self in a literal, a constructor and a nested impl", async () => {
	const a = await analyze({
		"src/lib.rs": `
pub struct A { pub n: u8 }
pub struct B(u8);
impl A {
	pub fn hit(&self) {}
	pub fn t(&self) {
		let a = Self { n: 1 };
		a.hit();
		let c = Self { ..a };
		c.hit();
		struct L;
		impl L { fn go(&self) { self.hit(); } }
	}
}
impl B {
	pub fn hit(&self) {}
	pub fn t() { Self(1).hit(); }
}
`,
	});
	expect(targets(a, "src/lib.rs::A.t", "hit")).toEqual([
		"src/lib.rs::A.hit",
		"src/lib.rs::A.hit",
		"::hit",
	]);
	expect(targets(a, "src/lib.rs::B.t", "hit")).toEqual(["src/lib.rs::B.hit"]);
});

it.each([
	[
		"a by-value trait method",
		"pub trait Go { fn hit(self); }\nimpl Go for Store { fn hit(self) {} }",
		`${HIT}#0`,
	],
	[
		"a default of a by-value trait method",
		"pub trait Go { fn hit(self) {} }\nimpl Go for Store {}",
		"src/lib.rs::Go.hit",
	],
	[
		"an impl inside a function",
		"pub trait Go { fn hit(self); }\nfn f() { impl Go for Store { fn hit(self) {} } }",
		"::hit",
	],
	[
		"an impl inside a const block",
		"pub trait Go { fn hit(self); }\nconst _: () = { impl Go for Store { fn hit(self) {} } };",
		"::hit",
	],
	[
		"a blanket impl",
		"pub trait Go { fn hit(self) {} }\nimpl<T> Go for T {}",
		"src/lib.rs::Go.hit",
	],
	["a dependency import that may be a trait", "use dep::Other;", "::hit"],
])("does not link past what a trait may give: %s", async (_n, extra, want) => {
	const items = `${PRELUDE}\n${extra}`;
	expect(await probe(items, "s: Store", "s.hit();", "hit")).toEqual([want]);
});

it("does not link past a trait method that takes the pointer", async () => {
	const items = `${PRELUDE}\npub trait Go { fn hit(self: Box<Self>); }\nimpl Go for Store { fn hit(self: Box<Self>) {} }`;
	expect(await probe(items, "s: Box<Store>", "s.hit();", "hit")).toEqual([
		`${HIT}#0`,
	]);
});

it("links the inherent method that no trait can take the place of", async () => {
	const items = `${PRELUDE}\npub trait Go { fn hit(&self); }\nimpl Go for Store { fn hit(&self) {} }`;
	expect(await probe(items, "s: &Store", "s.hit();", "hit")).toEqual([
		`${HIT}#1`,
	]);
});

it("does not link an associated function that a repo trait may give", async () => {
	const a = await analyze({
		"src/lib.rs": `
pub struct A;
pub trait Make { fn from(n: u8) -> Self; }
impl Make for String { fn from(n: u8) -> Self { todo!() } }
pub struct B;
impl From<A> for B { fn from(a: A) -> B { B } }
pub fn t() { let s = String::from("a"); let v = Vec::<u8>::from([1]); }
`,
	});
	expect(targets(a, T, "from")).toEqual(["::from", "none"]);
});

it("puts a call outside any function into the module calls", async () => {
	const a = await analyze({
		"src/lib.rs":
			"const fn f() -> u8 { 1 }\nmod m { pub struct S { pub a: [u8; 1] } }\nthread_local!(static X: u8 = 1);\nconst _: u8 = f();",
	});
	expect(a.calls).toEqual([]);
	expect(a.moduleCalls).toEqual([
		expect.objectContaining({ file: "src/lib.rs", to: "src/lib.rs::f" }),
	]);
	expect(targets(a, null, "f")).toEqual(["src/lib.rs::f"]);
});

it("gives no rows for a listed macro and reads its arguments", async () => {
	const a = await analyze({
		"src/lib.rs":
			'fn f() -> u8 { 1 }\nfn t() { println!("{}", f()); assert_eq!(f(), 1); }',
	});
	expect(a.refs.filter((r) => r.kind === "call").map((r) => r.name)).toEqual([
		"f",
		"f",
	]);
	expect(a.calls).toHaveLength(2);
});

const ON = "#[cfg(windows)]";
const OFF = "#[cfg(not(windows))]";
const MISS = "::hit";
const DECOY = "src/lib.rs::Decoy.hit";

/** The `to` of the calls rows of `caller` to a function named `name`, or "none". */
async function rowsTo(
	items: string,
	caller: string,
	name: string,
): Promise<string[]> {
	const a = await analyze({ "src/lib.rs": items });
	return targets(a, `src/lib.rs::${caller}`, name);
}

it.each([
	[
		"named fields",
		`pub struct C { ${ON} imp: Store, ${OFF} imp: Decoy }`,
		"c: C",
		"c.imp.hit();",
		[MISS],
	],
	[
		"tuple fields",
		`pub struct C(${ON} Store, ${OFF} Decoy);`,
		"c: C",
		"c.0.hit(); let C(x) = c; x.hit();",
		[MISS, MISS],
	],
	[
		"a struct declared twice",
		`${ON} pub struct C { f: Store }\n${OFF} pub struct C { f: Decoy }`,
		"c: C",
		"c.f.hit(); let C { f } = c; f.hit(); C { f: Decoy }.f.hit();",
		[MISS, MISS, MISS],
	],
	[
		"a variant declared twice",
		`pub enum C { ${ON} V(Store), ${OFF} V(Decoy) }`,
		"c: C",
		"match c { C::V(x) => x.hit() }",
		[MISS],
	],
	[
		"a Deref target declared twice",
		`pub struct C;\nimpl std::ops::Deref for C { ${ON} type Target = Store; ${OFF} type Target = Decoy; fn deref(&self) -> &Self::Target { todo!() } }`,
		"c: C",
		"c.hit();",
		[MISS],
	],
	[
		"a type alias declared twice",
		`${ON} pub type C = Store;\n${OFF} pub type C = Decoy;`,
		"c: C",
		"c.hit();",
		[MISS],
	],
	[
		"two lets",
		"",
		"",
		`${OFF} let x = Decoy; ${ON} let x = Store; x.hit();`,
		[MISS],
	],
	[
		"a let over another one",
		"",
		"",
		`let x = Store; ${ON} let x = Decoy; x.hit();`,
		[MISS],
	],
	[
		"two tails",
		"",
		"",
		`let x = { ${OFF} { Decoy } ${ON} { Store } }; x.hit();`,
		[MISS],
	],
	[
		"parameters",
		"",
		"",
		`fn n(${ON} x: Store, ${OFF} x: Decoy) { x.hit(); }`,
		[MISS],
	],
	[
		"two local functions",
		"",
		"",
		`${ON} fn n() -> Store { Store } ${OFF} fn n() -> Decoy { Decoy } n().hit();`,
		[MISS],
	],
	[
		"two local constants",
		"",
		"",
		`${ON} const X: Store = Store; ${OFF} const X: Decoy = Decoy; X.hit();`,
		[MISS],
	],
	[
		"a statement that leaves",
		"",
		"b: bool",
		`let x = if b { ${ON} return; Store } else { Decoy }; x.hit();`,
		[MISS],
	],
	[
		"fields of one type",
		`pub struct C { ${ON} imp: Store, ${OFF} imp: Store }`,
		"c: C",
		"c.imp.hit();",
		[HIT],
	],
	[
		"lets of one type",
		"",
		"",
		`${ON} let x = Store; ${OFF} let x = Store; x.hit();`,
		[HIT],
	],
])("joins the cfg variants of %s", async (_n, items, params, body, want) => {
	expect(await probe(`${PRELUDE}\n${items}`, params, body, "hit")).toEqual(
		want,
	);
});

it.each([
	[
		"into",
		"impl Into<usize> for Sel { fn into(self) -> usize { 0 } }",
		"let n: usize = Sel.into();",
	],
	[
		"borrow",
		"impl std::borrow::Borrow<u8> for Sel { fn borrow(&self) -> &u8 { &0 } }",
		"use std::borrow::Borrow; let n: &u8 = Sel.borrow();",
	],
	[
		"borrow_mut",
		"impl std::borrow::Borrow<u8> for Sel { fn borrow(&self) -> &u8 { &0 } }\nimpl std::borrow::BorrowMut<u8> for Sel { fn borrow_mut(&mut self) -> &mut u8 { todo!() } }",
		"use std::borrow::BorrowMut; let mut s = Sel; let n: &mut u8 = s.borrow_mut();",
	],
	[
		"try_into",
		"impl TryInto<u16> for Sel { type Error = (); fn try_into(self) -> Result<u16, ()> { Ok(0) } }",
		"let n: u16 = Sel.try_into().unwrap();",
	],
])(
	"keeps a repo impl of a trait that std gives too: %s",
	async (name, impl, body) => {
		const items = `pub struct Sel;\n${impl}`;
		expect(await probe(items, "", body, name)).toEqual([`::${name}`]);
	},
);

const NAMED = `
pub struct Nm(String);
impl std::ops::Deref for Nm { type Target = str; fn deref(&self) -> &str { &self.0 } }
impl std::fmt::Display for Nm { fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { Ok(()) } }
pub struct Us { nm: Nm }
`;

it("has the trait of the enclosing impl in scope", async () => {
	const items = `${NAMED}
impl std::fmt::Display for Us { fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { self.nm.fmt(f) } }`;
	expect(await rowsTo(items, "Us.fmt", "fmt")).toEqual(["src/lib.rs::Nm.fmt"]);
});

it("has a repo trait of the enclosing impl in scope", async () => {
	const items = `${PRELUDE}
mod m { pub trait Go { fn go(&self) {} } }
impl m::Go for Store {}
pub struct U;
impl m::Go for U { fn go(&self) { Store.go() } }`;
	expect(await rowsTo(items, "U.go", "go")).toEqual(["src/lib.rs::m.Go.go"]);
});

it.each([
	["an impl Trait result", "make().next();", ["::next"]],
	[
		"a dyn trait",
		"let mut b: Box<dyn Iterator<Item = u8>> = boxed(); b.next();",
		["::next"],
	],
	["a trait that no repo type implements", 'text().write_str("a");', ["none"]],
])(
	"does not call a std trait method of %s outside when the repo implements it",
	async (_n, body, want) => {
		const items = `
pub struct Once;
impl Iterator for Once { type Item = u8; fn next(&mut self) -> Option<u8> { None } }
pub fn make() -> impl Iterator<Item = u8> { Once }
pub fn boxed() -> Box<dyn Iterator<Item = u8>> { Box::new(Once) }
pub fn text() -> impl std::fmt::Write { String::new() }`;
		const name = body.includes("write_str") ? "write_str" : "next";
		expect(await probe(items, "", body, name)).toEqual(want);
	},
);

it("does not link a trait path whose owner does not resolve", async () => {
	const items = `
pub mod stm { pub trait AsC { fn is_hex(self) -> bool; } impl AsC for u8 { fn is_hex(self) -> bool { true } } }
use crate::stm::*;
macro_rules! mk { ($n:ident) => { fn $n() {} } }`;
	const body = "AsC::is_hex(b'0');";
	const call = (macro: string) =>
		probe(`${items}\n${macro}`, "", body, "is_hex");
	expect(await call("dep::mk!(zz);")).toEqual(["::is_hex"]);
	expect(await call("mk!(zz);")).toEqual(["src/lib.rs::stm.u8.is_hex"]);
});

const GLOBS = `${PRELUDE}
pub enum Both { A, B }
mod values { pub const s: u8 = 0; }
`;

it.each([
	["a glob of variants", "use Both::*; s.hit();", [HIT]],
	["a glob that holds the name", "{ use values::*; s.hit(); }", [MISS]],
	["a glob that cannot be read", "{ use dep::all::*; s.hit(); }", [MISS]],
	["a let after the glob", "use values::*; let s = Store; s.hit();", [HIT]],
])("keeps a variable known behind %s", async (_n, body, want) => {
	expect(await probe(GLOBS, "s: Store", body, "hit")).toEqual(want);
});

it("keeps self known behind a glob", async () => {
	const items = `${GLOBS}
impl Both { fn x(&self) {} fn y(&self) { use Both::*; self.x(); } }`;
	expect(await rowsTo(items, "Both.y", "x")).toEqual(["src/lib.rs::Both.x"]);
});

it.each([
	["a name in a string", 'log!("the s is saved"); s.hit();', [HIT]],
	["a name in a comment", "log!(/* s */ 1); s.hit();", [HIT]],
	["a macro that is not a statement", "let a = log!(s); s.hit();", [HIT]],
	["a name in a path or field", "log!(s.a, s::b, s(), x.s); s.hit();", [HIT]],
	["a name inside an expression", "log!(1 + s); s.hit();", [HIT]],
	["a name alone", "pin!(s); s.hit();", [MISS]],
	["a name after let", "bind!(let s: u8); s.hit();", [MISS]],
	["a name after mut", "bind!(mut s = 1); s.hit();", [MISS]],
	["a name before in", "bind!(for s in list); s.hit();", [MISS]],
	["a name before =>", "bind!(s => 1); s.hit();", [MISS]],
	["a name after =>", "bind!(1 => s); s.hit();", [MISS]],
	["a name before its type", "bind!(s: Decoy); s.hit();", [MISS]],
	["a block that ends", "{ pin!(s); } s.hit();", [HIT]],
])("hides what a macro may bind: %s", async (_n, body, want) => {
	expect(await probe(PRELUDE, "s: Store", body, "hit")).toEqual(want);
});

it("keeps self known behind a macro", async () => {
	const items = `${PRELUDE}\nimpl Decoy { fn y(&self) { log!(self); self.hit(); } }`;
	expect(await rowsTo(items, "Decoy.y", "hit")).toEqual([DECOY]);
});

it.each([
	["die()"],
	["std::process::abort()"],
	["std::process::exit(1)"],
	["std::panic::resume_unwind(Box::new(1))"],
	["std::panic::panic_any(1)"],
	["unsafe { std::hint::unreachable_unchecked() }"],
	["Store.leave()"],
])("leaves out a branch that ends in %s", async (end) => {
	const items = `${PRELUDE}\nfn die() -> ! { loop {} }\nimpl Store { fn leave(&self) -> ! { loop {} } }`;
	const body = `let x = if b { Store } else { ${end} }; x.hit();`;
	expect(await probe(items, "b: bool", body, "hit")).toEqual([HIT]);
});

it("reads Self::Variant under the type of the impl", async () => {
	const items = `${PRELUDE}
pub mod other {
	pub enum Slot { Full(super::Decoy) }
	impl super::Slot { pub fn f(self) { match self { Self::Full(x) => x.hit(), _ => {} } } }
}`;
	expect(await rowsTo(items, "other.Slot.f", "hit")).toEqual([HIT]);
});

it.each([
	["a path call", "lt::<'static, Store, Decoy>(&1).hit();"],
	["a method call", "M.lt::<'_, Store, Decoy>(&1).hit();"],
])("leaves lifetimes out of the type arguments of %s", async (_n, body) => {
	const items = `${PRELUDE}
pub fn lt<'a: 'a, A, B>(x: &'a u8) -> B { todo!() }
pub struct M;
impl M { fn lt<'a: 'a, A, B>(&self, x: &'a u8) -> B { todo!() } }`;
	expect(await probe(items, "", body, "hit")).toEqual([DECOY]);
});

it("does not call a method of a boxed dyn trait outside", async () => {
	const items = "pub trait Cx { fn finish(self: Box<Self>) -> u8; }";
	const body = "use std::hash::Hasher; c.finish();";
	expect(await probe(items, "c: Box<dyn Cx>", body, "finish")).toEqual([
		"src/lib.rs::Cx.finish+trait",
	]);
});

const GAINS = `${PRELUDE}
#[derive(Clone)]
pub struct Kept;
impl Kept { pub const X: Self = Kept; pub fn hit(&self) {} }
pub struct Stage { pub change: fn(&Store), pub many: [(u8, Change); 1] }
type Change = fn(&Store);
pub fn each(f: impl Fn(&Store)) {}
pub fn bound<F: Fn(Store)>(f: F) {}
pub fn clause<F>(n: u8, f: F) where F: FnMut(&Store) -> u8 {}
pub fn pointer(f: fn(&Store)) {}
pub fn any<T>(t: T, f: impl Fn(&T)) {}
pub fn kept(f: Box<dyn Fn(&Store)>) {}
pub struct Each;
impl Each { pub fn each(&self, f: &dyn Fn(&Store)) {} pub fn of(f: Change) {} }
`;
const KEPT = "src/lib.rs::Kept.hit";

it.each([
	[
		"Arc::clone",
		"let a = std::sync::Arc::new(Store); let b = std::sync::Arc::clone(&a); b.hit();",
		[HIT],
	],
	[
		"Rc::clone",
		"use std::rc::Rc; let a = Rc::new(Store); let b = Rc::clone(&a); b.hit();",
		[HIT],
	],
	["a derived clone", "let x = Kept; Kept::clone(&x).hit();", [KEPT]],
	[
		"None",
		"let x = if b { Some(Store) } else { None }; x.unwrap().hit();",
		[HIT],
	],
	[
		"Ok and Err",
		"let x = match b { true => Ok(Store), false => Err(Decoy) }; x.unwrap().hit();",
		[HIT],
	],
	[
		"an empty vec!",
		"let v = if b { vec![Store] } else { vec![] }; v[0].hit();",
		[HIT],
	],
	[
		"Vec::new",
		"let v = if b { Vec::new() } else { vec![Store] }; v[0].hit();",
		[HIT],
	],
	[
		"two known parts",
		"let x = if b { Some(Store) } else { Some(Decoy) }; x.unwrap().hit();",
		[MISS],
	],
	[
		"a part that is not known",
		"let x = if b { Some(mystery()) } else { Some(Store) }; x.unwrap().hit();",
		[MISS],
	],
	["a local function", "fn n() -> Store { Store } n().hit();", [HIT]],
	["a local alias", "type A = Store; let x: A = todo!(); x.hit();", [HIT]],
	["a path on a local alias", "type A = Store; A::make().hit();", [HIT]],
	[
		"a local alias in a generic",
		"type A = Store; let x: Vec<A> = todo!(); x[0].hit();",
		[HIT],
	],
	[
		"a local struct as a written type",
		"struct Store; let x: Store = todo!(); x.hit();",
		[MISS],
	],
	["a constant of type Self", "Kept::X.hit();", [KEPT]],
	["impl Fn", "each(|s| s.hit());", [HIT]],
	["a bound", "bound(|s| s.hit());", [HIT]],
	["a where clause", "clause(1, |s| s.hit());", [HIT]],
	["a function pointer", "pointer(|s| s.hit());", [HIT]],
	["a method", "Each.each(&|s| s.hit());", [HIT]],
	["an associated function", "Each::of(|s| s.hit());", [HIT]],
	["a struct field", "Stage { change: |s| s.hit(), many: todo!() };", [HIT]],
	[
		"an array of tuples",
		"Stage { change: todo!(), many: [(1, |s| s.hit())] };",
		[HIT],
	],
	["a written type", "let f: Change = |s| s.hit();", [HIT]],
	["a written array", "let f: [(u8, Change); 1] = [(1, |s| s.hit())];", [HIT]],
	["a generic that the call decides", "any(Store, |s| s.hit());", [MISS]],
	["a boxed closure", "kept(Box::new(|s| s.hit()));", [HIT]],
])("knows the type through %s", async (_n, body, want) => {
	expect(await probe(GAINS, "b: bool", body, "hit")).toEqual(want);
});

const RECEIVERS = `${PRELUDE}
use std::{rc::Rc, sync::Arc};
pub struct On;
impl On {
	pub fn by_rc(self: &Rc<Self>, ok: impl Fn(Store), err: impl Fn(Decoy)) {}
	pub fn by_arc(self: Arc<Self>, ok: impl Fn(&Store), err: impl Fn(&Decoy)) {}
	pub fn by_box(mut self: Box<Self>, ok: fn(&Store), err: fn(&Decoy)) {}
	pub fn by_ref(self: &Self, ok: fn(&Store), err: fn(&Decoy)) {}
	pub fn short(&self, ok: fn(&Store), err: fn(&Decoy)) {}
}
`;

it.each([
	["self: &Rc<Self>", "Rc::new(On).by_rc("],
	["self: Arc<Self>", "Arc::new(On).by_arc("],
	["mut self: Box<Self>", "Box::new(On).by_box("],
	["self: &Self", "On.by_ref("],
	["&self", "On.short("],
	["self: Arc<Self> in a path", "On::by_arc(Arc::new(On), "],
	["self: &Self in a path", "On::by_ref(&On, "],
	["&self in a path", "On::short(&On, "],
])(
	"gives two closures the types of their own parameters behind %s",
	async (_n, call) => {
		const body = `${call}|v| v.hit(), |e| e.hit());`;
		expect(await probe(RECEIVERS, "", body, "hit")).toEqual([HIT, DECOY]);
	},
);

const LISTS = `${PRELUDE}
use std::ops::Deref;
pub fn two(a: impl Fn(&Store), b: impl Fn(&Decoy)) {}
pub fn front(${ON} w: fn(&Store), a: fn(&Decoy), b: fn(&Store)) {}
pub fn middle(a: fn(&Decoy), ${ON} w: u8, b: fn(&Store)) {}
pub fn twice<${ON} F: Fn(&Store), ${OFF} F: Fn(&Decoy)>(f: F) {}
pub fn agrees<${ON} F: Fn(&Store), ${OFF} F: Fn(&Store) + Send>(f: F) {}
pub fn turbo<${ON} W, A>() -> A { todo!() }
pub struct Front<${ON} W, A, B> { pub a: A, pub b: B }
pub struct Back<A, ${ON} W> { pub a: A }
pub enum Ends { ${ON} V(Decoy, Store), ${OFF} V(Store, Store, Decoy) }
pub struct Over { ${ON} pub store: Decoy, pub inner: Holder }
impl Deref for Over { type Target = Holder; fn deref(&self) -> &Holder { &self.inner } }
pub struct Alone { ${ON} pub store: Store }
`;

it.each([
	[
		"a parameter in front",
		"",
		"front(|x| x.hit(), |y| y.hit());",
		[MISS, MISS],
	],
	[
		"a parameter in the middle",
		"",
		"middle(|x| x.hit(), |y| y.hit());",
		[DECOY, MISS],
	],
	[
		"an argument",
		"",
		`two(${ON} |x| x.hit(), |x| x.hit(), |x| x.hit());`,
		[HIT, MISS, DECOY],
	],
	[
		"an argument of Some",
		"",
		`Some(${ON} Store, ${OFF} Decoy).unwrap().hit();`,
		[MISS],
	],
	[
		"an argument of Box::new",
		"",
		`Box::new(${ON} Store, ${OFF} Decoy).hit();`,
		[MISS],
	],
	[
		"an index of get",
		"h: Holder",
		`h.list.get(${ON} 0, ${OFF} 0..1).unwrap().hit();`,
		[MISS],
	],
	[
		"a closure whose result counts",
		"o: Option<u8>",
		`o.map(${OFF} |n| Decoy, ${ON} |n| Store).unwrap().hit();`,
		[MISS],
	],
	["a generic with two bounds", "", "twice(|x| x.hit());", [MISS]],
	["a generic with one bound twice", "", "agrees(|x| x.hit());", [HIT]],
	["a turbofish", "", "turbo::<Store, Decoy>().hit();", [MISS]],
	[
		"a generic in front",
		"p: Front<Store, Decoy>",
		"p.a.hit(); p.b.hit();",
		[MISS, MISS],
	],
	["a generic behind", "p: Back<Store>", "p.a.hit();", [HIT]],
	[
		"tuple elements",
		"",
		`let t = (${ON} Store, Decoy, Store); t.0.hit(); t.1.hit(); let (p, q) = t; p.hit(); q.hit();`,
		[MISS, MISS, MISS, MISS],
	],
	[
		"closures in a tuple",
		"",
		`let f: (fn(&Store), fn(&Decoy)) = (${ON} |x| x.hit(), |x| x.hit(), |x| x.hit());`,
		[HIT, MISS, DECOY],
	],
	[
		"array elements",
		"",
		`let v = [${ON} Some(Store), ${OFF} None]; v[0].unwrap().hit();`,
		[MISS],
	],
	[
		"match arms",
		"n: u8",
		`let x = match n { ${ON} _ => Some(Store), ${OFF} _ => None }; x.unwrap().hit();`,
		[MISS],
	],
	[
		"a match arm that the others decide",
		"n: u8",
		`let x = match n { ${ON} 1 => None, _ => Some(Store) }; x.unwrap().hit();`,
		[HIT],
	],
	[
		"variants of two lengths",
		"e: Ends",
		"match e { Ends::V(.., x) => x.hit() }",
		[MISS],
	],
	[
		"a field over one behind a Deref",
		"o: Over",
		"o.store.hit(); o.inner.store.hit();",
		[MISS, HIT],
	],
	["the only field of a name", "a: Alone", "a.store.hit();", [HIT]],
])("reads the cfg on %s", async (_n, params, body, want) => {
	expect(await probe(LISTS, params, body, "hit")).toEqual(want);
});

it.each([
	["another name", "impl Deref for crate::lost::Guard", HIT],
	["the name of the type", "impl Deref for crate::lost::Alone", MISS],
	[
		"an alias",
		`${ON} type Twin = Alone; ${OFF} type Twin = Wrap; impl Deref for Twin`,
		MISS,
	],
])("reads a field under cfg next to a Deref for %s", async (_n, impl, want) => {
	const items = `${PRELUDE}
use std::ops::Deref;
pub struct Alone { ${ON} pub store: Store }
${impl} { type Target = Holder; fn deref(&self) -> &Holder { todo!() } }`;
	expect(await probe(items, "a: Alone", "a.store.hit();", "hit")).toEqual([
		want,
	]);
});

const ZAPPED = "src/lib.rs::m.Zap.hit";

const ZAP = `${PRELUDE}
mod m { pub trait Zap { fn hit(&self) {} } }
pub struct G;
impl std::ops::Deref for G { type Target = Store; fn deref(&self) -> &Store { todo!() } }
impl m::Zap for G {}
pub struct U;
`;

it.each([
	["a fn", "fn n(g: G) { g.hit(); }", ZAPPED],
	["a fn in a fn", "fn n() { fn k(g: G) { g.hit(); } }", ZAPPED],
	["a const", "const K: fn(G) = |g: G| g.hit();", ZAPPED],
	["a static", "static K: fn(G) = |g: G| g.hit();", ZAPPED],
	[
		"a default method of a trait",
		"trait N { fn n(&self, g: G) { g.hit(); } }",
		ZAPPED,
	],
	["an inherent impl", "struct L; impl L { fn n(g: G) { g.hit(); } }", HIT],
	[
		"an impl of another trait",
		"struct L; impl Clone for L { fn clone(&self) -> L { G.hit(); L } }",
		HIT,
	],
])("has the trait of the enclosing impl in %s", async (_n, body, want) => {
	const items = `${ZAP}\nimpl m::Zap for U { fn hit(&self) { ${body} } }`;
	expect(await rowsTo(items, "U.hit", "hit")).toEqual([want]);
});

const INNER = `${PRELUDE}
pub trait Go { const X: Decoy; fn hit(&self); }
pub struct T;
impl T { pub const X: Store = Store; pub fn hit(&self) {} }
pub const N: Store = Store;
`;

it.each([
	[
		"an import over an alias",
		"type A = Decoy; { use crate::Store as A; let x: A = todo!(); x.hit(); A::make().hit(); } let y: A = todo!(); y.hit();",
		[HIT, HIT, DECOY],
	],
	[
		"an alias over an import",
		"use crate::Store as A; { type A = Decoy; let x: A = todo!(); x.hit(); } let y: A = todo!(); y.hit();",
		[DECOY, HIT],
	],
	[
		"an import over a generic",
		"fn n<T: Clone>(t: T) { use crate::Store as T; let x: T = todo!(); x.hit(); T::make().hit(); }",
		[HIT, HIT],
	],
	[
		"an impl for a body alias",
		"type A = Store; impl A { fn n(&self) { self.hit(); } }",
		[HIT],
	],
	[
		"an impl for a generic under a body alias",
		"type T = Store; impl<T> Iterator for T { fn next(&mut self) { self.hit(); } }",
		[MISS],
	],
	[
		"a constant of a generic",
		"fn n<T: Go>() { T::X.hit(); } T::X.hit();",
		[MISS, HIT],
	],
	[
		"a const generic over a constant",
		"fn n<const N: u8>() { N.hit(); } N.hit();",
		[MISS, HIT],
	],
	[
		"a generic result under a module type",
		"fn n<T>(t: T) -> T { t } n(Decoy).hit();",
		[MISS],
	],
	[
		"a generic result under a body alias",
		"type T = Store; fn n<T>(t: T) -> T { t } n(Decoy).hit();",
		[MISS],
	],
	[
		"a generic parameter under a body alias",
		"type T = Store; fn n<T: Go>(t: T) { t.hit(); }",
		["src/lib.rs::Go.hit+trait"],
	],
	[
		"a result named where the function stands",
		"type A = Store; fn n() -> A { Store } { type A = Decoy; n().hit(); }",
		[HIT],
	],
	[
		"a constant typed where it stands",
		"type A = Store; const X: A = Store; { type A = Decoy; X.hit(); }",
		[HIT],
	],
])("reads the names of inner blocks: %s", async (_n, body, want) => {
	expect(await probe(INNER, "", body, "hit")).toEqual(want);
});

const CAPITALS = `${PRELUDE}
pub fn Run() {}
${ON} pub fn Gated() {}
pub mod far { pub fn Away() {} pub const Fixed: crate::Store = crate::Store; }
pub const K: Store = Store;
`;
const RUN = "src/lib.rs::Run";

it.each([
	["a parameter", "Run: fn()", "Run();", ["none"]],
	["a parameter of a pair", "(Run, _): (fn(), u8)", "Run();", ["none"]],
	["a let", "f: fn()", "let Run = f; Run();", ["none"]],
	["a mut let", "f: fn()", "let mut Run = f; Run();", ["none"]],
	["a closure parameter", "", "let c = |Run: fn()| Run();", ["none"]],
	["a match arm", "f: fn()", "match f { Run => Run() }", ["none"]],
	["an if let", "o: Option<fn()>", "if let Some(Run) = o { Run(); }", ["none"]],
	["a for loop", "l: Vec<fn()>", "for Run in l { Run(); }", ["none"]],
	["a loop, not after it", "l: Vec<fn()>", "for Run in l {} Run();", [RUN]],
	["a captured pattern", "f: fn()", "match f { Run @ _ => Run() }", ["none"]],
	["an item", "f: fn()", "fn Run() {} { let Run = f; Run() }", ["none"]],
	[
		"a foreign item",
		"f: fn()",
		'extern "C" { fn Run(); } { let Run = f; Run() }',
		["none"],
	],
	[
		"an imported function of the body",
		"f: fn()",
		"fn Go() {} { use Go as Run; let Run = f; Run(); }",
		["none"],
	],
	["a lower case name", "run: fn()", "run(); Run();", [RUN]],
])(
	"takes a capitalised name for a variable where only a function has it: %s",
	async (_n, params, body, want) => {
		expect(await probe(CAPITALS, params, body, "Run")).toEqual(want);
	},
);

it.each([
	["a function under cfg", "", "let Gated = f; Gated();", "Gated"],
	["an imported function", "use far::Away;", "let Away = f; Away();", "Away"],
	["a renamed function", "use far::Away as Go;", "let Go = f; Go();", "Go"],
])("and where it is %s", async (_n, items, body, name) => {
	const code = `${CAPITALS}${items}`;
	expect(await probe(code, "f: fn()", body, name)).toEqual(["none"]);
});

it.each([
	["a constant", "match s { K => K.hit(), _ => {} }"],
	["a unit struct", "match s { Store => Store.hit() }"],
	["an imported constant", "use far::Fixed; match s { Fixed => Fixed.hit() }"],
	["a const of the body", "const C: Store = Store; match s { C => C.hit() }"],
])("binds nothing in a pattern that names %s", async (_n, body) => {
	expect(await probe(CAPITALS, "s: Decoy", body, "hit")).toEqual([HIT]);
});

const RESTS = `${PRELUDE}
pub trait Hit { fn hit(&self); }
impl Hit for [Store] { fn hit(&self) {} }
impl Hit for [Store; 2] { fn hit(&self) {} }
`;
const DEEP = `${RESTS}impl Hit for [Vec<Store>] { fn hit(&self) {} }`;
const SLICE = "src/lib.rs::slice.hit";

it.each([
	["an array", "a: [Store; 3]", "let [_, rest @ ..] = a;", MISS],
	["a referenced array", "a: &[Store; 3]", "let [_, rest @ ..] = a;", MISS],
	["one behind two", "a: &&[Store; 3]", "let [_, rest @ ..] = a;", MISS],
	["an array by ref", "a: [Store; 3]", "let [_, ref rest @ ..] = a;", MISS],
	["an array by mut", "a: [Store; 3]", "let [_, mut rest @ ..] = a;", MISS],
	["a slice", "a: &[Store]", "let [_, rest @ ..] = a else { return };", SLICE],
	[
		"a slice by ref",
		"a: &[Store]",
		"let &[_, ref rest @ ..] = a else { return };",
		SLICE,
	],
])("knows the rest of %s", async (_n, params, body, want) => {
	const code = `${body} rest.hit();`;
	expect(await probe(RESTS, params, code, "hit")).toEqual([want]);
});

it.each([
	["an array", "a: [Vec<Store>; 3]"],
	["a slice", "a: &[Vec<Store>]"],
])("does not take the rest of %s for one of its items", async (_n, params) => {
	const body = "let [_, ref rest @ ..] = a; rest[0][0].hit(); rest.hit();";
	expect(await probe(DEEP, params, body, "hit")).toEqual([HIT, `${SLICE}#2`]);
});

it("links the rest of an array to the one impl for every length", async () => {
	const items = `${PRELUDE}
pub trait Hit { fn hit(&self); }
impl<T, const N: usize> Hit for [T; N] { fn hit(&self) {} }`;
	const body = "let [_, rest @ ..] = a; rest.hit(); rest[0].hit();";
	expect(await probe(items, "a: [Store; 3]", body, "hit")).toEqual([
		"src/lib.rs::array.hit",
		HIT,
	]);
});

const COERCED = `
use std::ops::Deref;
use std::rc::Rc;
pub struct A(B);
pub struct B;
impl Deref for A { type Target = B; fn deref(&self) -> &B { &self.0 } }
impl A { pub fn hit(&self) {} }
impl B { pub fn hit(&self) {} }
pub type Held<'a> = Box<&'a B>;
pub type Any<T> = Box<T>;
pub type Lost<'a> = Box<&'a gone::B>;
`;
const IN_A = "src/lib.rs::A.hit";
const IN_B = "src/lib.rs::B.hit";

it.each([
	["Box::<&B>::new(a).hit()", IN_B],
	["Rc::<&B>::new(a).hit()", IN_B],
	["std::boxed::Box::<&B>::new(a).hit()", IN_B],
	["<Box<&B>>::new(a).hit()", IN_B],
	["Held::new(a).hit()", IN_B],
	["Any::<&B>::new(a).hit()", IN_B],
	["Some::<&B>(a).unwrap().hit()", IN_B],
	["Option::<&B>::Some(a).unwrap().hit()", IN_B],
	["Ok::<&B, ()>(a).unwrap().hit()", IN_B],
	["Ok::<&B, _>(a).unwrap().hit()", IN_B],
	["Result::<&B, ()>::Ok(a).unwrap().hit()", IN_B],
	["Err::<(), &B>(a).unwrap_err().hit()", IN_B],
	["Err::<A, &B>(a).unwrap().hit()", IN_A],
	["Box::<&gone::B>::new(a).hit()", MISS],
	["Some::<&gone::B>(a).unwrap().hit()", MISS],
	["Ok::<&gone::B, _>(a).unwrap().hit()", MISS],
	["Box::<(&gone::B, _)>::new((a, a)).0.hit()", MISS],
	["Box::<(&gone::B, _)>::new((a, a)).1.hit()", IN_A],
	["Lost::new(a).hit()", MISS],
	["Box::new(a).hit()", IN_A],
	["Any::new(a).hit()", IN_A],
	["Box::<_>::new(a).hit()", IN_A],
	["Box::<&_>::new(a).hit()", IN_A],
	["<Box<_>>::new(a).hit()", IN_A],
	["Some(a).unwrap().hit()", IN_A],
	["Some::<_>(a).unwrap().hit()", IN_A],
	["Ok::<_, ()>(a).unwrap().hit()", IN_A],
	["Err::<(), _>(a).unwrap_err().hit()", IN_A],
	["Box::<Rc<_>>::new(Rc::new(a)).hit()", IN_A],
])("takes the written type argument over the value: %s", async (code, want) => {
	expect(await probe(COERCED, "a: &A", `${code};`, "hit")).toEqual([want]);
});

it.each([
	["o.map::<T, _>(|_| a).unwrap()"],
	["o.map::<T, fn(u8) -> &A>(f).unwrap()"],
	["o.and_then::<T, _>(|_| Some(a)).unwrap()"],
	["o.ok_or_else::<T, _>(|| a).unwrap_err()"],
	["r.map::<T, _>(|_| a).unwrap()"],
	["r.map_err::<T, _>(|_| a).unwrap_err()"],
	["r.and_then::<T, _>(|_| Ok(a)).unwrap()"],
	["r.or_else::<T, _>(|_| Err(a)).unwrap_err()"],
	["v.iter().map::<T, _>(|_| a).next().unwrap()"],
	["v.iter().filter_map::<T, _>(|_| Some(a)).next().unwrap()"],
	["v.iter().map_while::<T, _>(|_| Some(a)).next().unwrap()"],
	["v.iter().find_map::<T, _>(|_| Some(a)).unwrap()"],
	["v.iter().flat_map::<Vec<T>, _>(|_| vec![a]).next().unwrap()"],
	["[1].map::<_, T>(|_| a)[0]"],
	["true.then::<T, _>(|| a).unwrap()"],
])("takes the written type argument of a method: %s", async (code) => {
	const params = "a: &A, o: Option<u8>, r: Result<u8, u8>, v: Vec<u8>";
	const of = (type: string) =>
		probe(COERCED, params, `${code.replace("T", type)}.hit();`, "hit");
	expect(await of("&B")).toEqual([IN_B]);
	expect(await of("&gone::B")).toEqual([MISS]);
	expect(await of("_")).toEqual([code.includes("(f)") ? MISS : IN_A]);
});

it("takes a trait object that a type argument of a method writes", async () => {
	const items = `${COERCED}
pub trait Tr { fn hit(&self) {} }
impl Tr for A {}`;
	const made = "|_| Box::new(A(B))";
	for (const code of [`o.map(${made})`, `o.map::<Box<_>, _>(${made})`])
		expect(
			await probe(items, "o: Option<u8>", `${code}.unwrap().hit();`, "hit"),
		).toEqual([IN_A]);
	const code = `o.map::<Box<dyn Tr>, _>(${made}).unwrap().hit();`;
	expect(await probe(items, "o: Option<u8>", code, "hit")).toEqual([
		"src/lib.rs::Tr.hit+trait",
	]);
});

/** Adds the file to the keys of a list, except to "none" and to an unproved name. */
const keys = (...names: string[]): string[] =>
	names.map((name) =>
		name === "none" || name.startsWith("::") ? name : `src/lib.rs::${name}`,
	);

const NESTED = `${PRELUDE}
impl Decoy { pub fn make() -> Self { Decoy } }
pub fn free() {}
pub fn decoy() -> Decoy { Decoy }
pub mod deep {
	pub struct Store;
	impl Store { pub fn hit(&self) {} pub fn make() -> Self { Store } }
	pub fn free() {}
	pub fn build() -> Store { Store }
	pub const FIXED: super::Decoy = super::Decoy;
	fn decoy() {}
}
pub mod types { pub struct free {} pub struct build {} }
pub mod kinds { pub enum Kind { Store(super::Decoy), Other } }
`;

it.each([
	[
		"a glob over an alias",
		"type Store = Decoy; { use crate::deep::*; let x: Store = todo!(); x.hit(); Store::make().hit(); } let x: Store = todo!(); x.hit();",
		"hit",
		["deep.Store.hit", "deep.Store.hit", "Decoy.hit"],
	],
	[
		"a glob over an import of a type",
		"use crate::Decoy as Store; { use crate::deep::*; Store::make(); } Store::make();",
		"make",
		["deep.Store.make", "Decoy.make"],
	],
	[
		"a glob over a function",
		"fn free() {} { use crate::deep::*; free(); } free();",
		"free",
		["deep.free", "none"],
	],
	[
		"a glob over an import of a function",
		"use crate::decoy as build; { use crate::deep::*; build(); } build();",
		"build",
		["deep.build", "decoy"],
	],
	[
		"a glob over a constant",
		"const FIXED: Store = Store; { use crate::deep::*; FIXED.hit(); } FIXED.hit();",
		"hit",
		["Decoy.hit", "Store.hit"],
	],
	[
		"a glob over a variable",
		"let free = || Store; { use crate::deep::*; free(); } free();",
		"free",
		["deep.free", "none"],
	],
	[
		"a glob over a generic",
		"fn n<Store: Clone>(t: Store) { use crate::deep::*; let y: Store = todo!(); y.hit(); }",
		"hit",
		["deep.Store.hit"],
	],
	[
		"an import over a glob of the same block",
		"use crate::deep::*; use crate::free; free(); { use crate::deep::free; free(); }",
		"free",
		["free", "deep.free"],
	],
	[
		"an item over a glob of the same block",
		"fn free() {} use crate::deep::*; free(); build();",
		"free",
		["none"],
	],
	[
		"an import over an import",
		"use crate::free; { use crate::deep::free; free(); } free();",
		"free",
		["deep.free", "free"],
	],
	[
		"three blocks",
		"use crate::deep::*; free(); { use crate::free; free(); { use crate::deep::*; free(); { fn free() {} free(); } } }",
		"free",
		["deep.free", "free", "deep.free", "none"],
	],
	[
		"a type over a function",
		"fn free() {} { use crate::types::free; free(); }",
		"free",
		["none"],
	],
	[
		"a type over a function of the module",
		"{ use crate::types::*; free(); build(); }",
		"free",
		["free"],
	],
	[
		"a type over a variable",
		"let build = Store; { use crate::types::build; build.hit(); }",
		"hit",
		["Store.hit"],
	],
	[
		"a module over a function",
		"fn free() {} { use crate::deep as free; free(); free::free(); }",
		"free",
		["none", "deep.free"],
	],
	[
		"a name that the glob may not bring",
		"fn decoy() {} { use crate::deep::*; decoy(); } { use crate::deep::*; }",
		"decoy",
		["none"],
	],
	[
		"an unreadable glob over a function",
		"fn free() {} { use dep::all::*; free(); } free();",
		"free",
		["::free", "none"],
	],
	[
		"an unreadable glob over an alias",
		"type Store = Decoy; { use dep::all::*; let x: Store = todo!(); x.hit(); }",
		"hit",
		["::hit"],
	],
	[
		"an unreadable glob below a readable one",
		"use dep::all::*; { use crate::deep::*; free(); }",
		"free",
		["deep.free"],
	],
	[
		"an unreadable glob above a readable one",
		"use crate::deep::*; { use dep::all::*; free(); }",
		"free",
		["::free"],
	],
	[
		"an import from a dependency over a function",
		"fn free() {} { use dep::free; free(); }",
		"free",
		["::free"],
	],
	[
		"a function of std over a function",
		"fn swap() {} { use std::mem::swap; swap(); } swap();",
		"swap",
		["none", "none"],
	],
	[
		"a glob seen from a nested function",
		"use crate::deep::*; fn n() { free(); { use crate::free; free(); } }",
		"free",
		["deep.free", "free"],
	],
	[
		"a glob seen from a method of the body",
		"struct L; use crate::deep::*; impl L { fn n(&self) { free(); } }",
		"free",
		["deep.free"],
	],
	[
		"a glob and the variables of a closure",
		"use crate::deep::*; let f = |free: fn()| free(); free();",
		"free",
		["none", "deep.free"],
	],
	[
		"a glob inside a closure",
		"let free = || (); let f = || { use crate::deep::*; free(); };",
		"free",
		["deep.free"],
	],
	[
		"variants of an enum of the module",
		"fn free() {} { use crate::kinds::Kind::*; free(); let s = Store(Decoy); }",
		"Store",
		["kinds.Kind.Store"],
	],
	[
		"variants of an enum of the body",
		"enum Kind { Store(u8), Other } use Kind::*; Store(1); free();",
		"free",
		["free"],
	],
	[
		"an enum of the body under the name of one of the module",
		"enum Kind { Store(u8) } use Kind::Store; Store(1); { use crate::kinds::Kind; use Kind::Store; Store(Decoy); }",
		"Store",
		["none", "kinds.Kind.Store"],
	],
	[
		"an import through an import of an outer block",
		"use crate::deep as tools; { use tools::free; free(); { use crate::types as tools; use tools::free; free(); } }",
		"free",
		["deep.free", "deep.free"],
	],
	[
		"a struct literal through an alias of the body",
		"type Free = crate::types::free; { use crate::types::free as Free; } Free {};",
		"Free",
		["types.free"],
	],
	[
		"an item under cfg over one of the module",
		`${ON} fn free() {} free();`,
		"free",
		["::free"],
	],
	["an item under cfg alone", `${ON} fn only() {} only();`, "only", ["none"]],
	[
		"an import under cfg over a function of the module",
		`{ ${ON} use crate::deep::free; free(); }`,
		"free",
		["::free"],
	],
	[
		"an import in a block under cfg",
		`${ON} { use crate::deep::free; free(); }`,
		"free",
		["deep.free"],
	],
	[
		"a variable under cfg over a function of the module",
		`{ ${ON} let free = || Store; free(); } free();`,
		"free",
		["::free", "free"],
	],
	[
		"a variable under cfg over a glob",
		`use crate::deep::*; { ${ON} let free = || Store; free(); }`,
		"free",
		["::free"],
	],
	[
		"what a macro may bind over a function",
		"{ kw!(1 free); free(); } free();",
		"free",
		["::free", "free"],
	],
	[
		"a variant through an alias of the body",
		"type Kind = crate::kinds::Kind; { use crate::types::*; Kind::Store(Decoy); }",
		"Store",
		["kinds.Kind.Store"],
	],
	[
		"a pattern through an alias of the body",
		"type Kind = crate::kinds::Kind; if let Kind::Store(x) = todo!() { x.hit(); }",
		"hit",
		["Decoy.hit"],
	],
	[
		"a unit struct under a generic of its name",
		"fn n<Store: Clone>(t: Store) { let s = Store; s.hit(); }",
		"hit",
		["Store.hit"],
	],
])("ranks the names of nested blocks: %s", async (_n, body, name, want) => {
	expect(await probe(NESTED, "", body, name)).toEqual(keys(...want));
});

it("has a trait of a glob in scope beside an item of its name", async () => {
	const items = `${ZAP}\npub struct Zap;`;
	const body = "g.hit(); { use crate::m::*; g.hit(); }";
	expect(await probe(items, "g: G", body, "hit")).toEqual([HIT, ZAPPED]);
});

it("keeps a trait of an outer block in scope under an item of its name", async () => {
	const body = "{ use crate::m::Zap; { struct Zap; g.hit(); } } g.hit();";
	expect(await probe(ZAP, "g: G", body, "hit")).toEqual([ZAPPED, HIT]);
});

const DEFAULTS = `${PRELUDE}
impl Store { pub fn len(&self) {} }
pub struct Slim<T = Decoy> { pub t: T }
impl<T> Slim<T> {
	pub fn new(t: T) -> Slim<T> { Slim { t } }
	pub fn get(&self) -> &T { &self.t }
	pub fn run(t: T, f: impl Fn(&T)) { f(&t) }
}
pub struct Tup<T = Decoy>(pub T);
pub struct Two<A, B = A> { pub a: A, pub b: B }
impl<A, B> Two<A, B> { pub fn two(a: A, b: B) -> Self { Two { a, b } } }
pub struct List<T = Vec<u8>> { pub t: T }
impl<T> List<T> { pub fn new(t: T) -> Self { List { t } } }
pub enum Kind<T = Decoy> { V(T), W }
impl<T> Kind<T> { pub fn of(t: T) -> Self { Kind::V(t) } }
pub type Alias<T = Store> = Slim<T>;
pub type Fixed = Slim;
pub fn takes(s: &Slim) { s.t.hit(); }
`;

it.each([
	["a function on a type", "Slim::new(Store).t.hit();", [MISS]],
	[
		"a method on the result",
		"let x = Slim::new(Store); x.get().hit();",
		[MISS],
	],
	["a closure parameter", "Slim::run(Store, |x| x.hit());", [MISS]],
	["a struct literal", "Slim { t: Store }.t.hit();", [MISS]],
	["a tuple constructor", "Tup(Store).0.hit();", [MISS]],
	["a pattern", "let Slim { t } = Slim::new(Store); t.hit();", [MISS]],
	["an enum", "if let Kind::V(x) = Kind::of(Store) { x.hit(); }", [MISS]],
	["an alias with a default", "Alias::new(Decoy).t.hit();", [MISS]],
	["a hole", "Slim::<_>::new(Store).t.hit();", [MISS]],
	["only a lifetime", "Slim::<'static>::new(Store).t.hit();", [MISS]],
	["an alias without parameters", "Fixed::new(Decoy).t.hit();", [DECOY]],
	["a turbofish", "Slim::<Store>::new(Store).t.hit();", [HIT]],
	[
		"a turbofish that leaves one out",
		"Two::<Store>::two(Store, Store).b.hit();",
		[HIT],
	],
	["a written type", "let x: Slim = Slim::new(Decoy); x.t.hit();", [DECOY]],
	["a type in brackets", "<Slim>::run(Decoy, |x| x.hit());", [DECOY]],
	["a type in a turbofish", "Vec::<Slim>::new()[0].t.hit();", [DECOY]],
	[
		"an alias of the body",
		"type A = Slim; A::new(Decoy).t.hit(); let x: A = todo!(); x.t.hit();",
		[DECOY, DECOY],
	],
])("leaves a missing type argument open in %s", async (_n, body, want) => {
	expect(await probe(DEFAULTS, "", body, "hit")).toEqual(want);
});

it("keeps the default of a parameter in a signature", async () => {
	expect(await rowsTo(DEFAULTS, "takes", "hit")).toEqual([DECOY]);
});

it("does not call a method outside for a default that is not meant", async () => {
	const body = "List::new(Store).t.len();";
	expect(await probe(DEFAULTS, "", body, "len")).toEqual(["::len"]);
});

it.each([
	[
		"a renamed function",
		"2021",
		"pub fn helper() {}",
		"use helper as h; g.hit();",
	],
	[
		"a renamed static",
		"2021",
		"pub static helper: u8 = 0;",
		"use helper as h; g.hit();",
	],
	[
		"a function in edition 2015",
		"2015",
		"pub fn helper() {}",
		"use helper; g.hit();",
	],
	[
		"a function from a glob",
		"2021",
		"mod tools { pub fn helper() {} } use tools::*;",
		"use helper as h; g.hit();",
	],
	[
		"a function from a glob of the body",
		"2021",
		"mod tools { pub fn helper() {} }",
		"use crate::tools::*; use helper as h; g.hit();",
	],
	[
		"a function of the body",
		"2021",
		"",
		"fn helper() {} use helper as h; g.hit();",
	],
])(
	"does not take a lone name in a use line for a crate: %s",
	async (_n, edition, items, body) => {
		const guard = `${PRELUDE}
pub struct G;
impl std::ops::Deref for G { type Target = Store; fn deref(&self) -> &Store { todo!() } }`;
		const a = await analyze({
			"Cargo.toml": `[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "${edition}"\n`,
			"src/lib.rs": `${guard}\n${items}\npub fn t(g: G) { ${body} }`,
		});
		expect(targets(a, T, "hit")).toEqual([HIT]);
	},
);

const FREE_FNS = `${PRELUDE}
pub fn free() {}
pub fn swap() {}
mod tools { pub fn free() {} }
mod pre { pub use std::mem::*; }
`;

it.each([
	["variants of std", "use std::cmp::Ordering::*; s.hit();", "hit", HIT],
	["a module of std", "use std::fmt::*; s.hit();", "hit", HIT],
	["a dependency", "use dep::all::*; s.hit();", "hit", MISS],
	["variants, a call", "use std::cmp::Ordering::*; free();", "free", "free"],
	[
		"variants, a path",
		"use std::cmp::Ordering::*; tools::free();",
		"free",
		"tools.free",
	],
	[
		"variants, a path on a type",
		"use std::sync::atomic::Ordering::*; Store::make();",
		"make",
		"Store.make",
	],
	["a module without the name", "use std::fmt::*; free();", "free", "free"],
	["a module with the name", "use std::mem::*; swap();", "swap", "::swap"],
	["a module of the repo, the name", "use pre::*; swap();", "swap", "::swap"],
	["a module of the repo, a call", "use pre::*; free();", "free", "free"],
	["a dependency, a call", "use dep::all::*; free();", "free", "::free"],
])("knows what a glob in a body hides: %s", async (_n, body, name, want) => {
	const key = want.includes("::") ? want : `src/lib.rs::${want}`;
	expect(await probe(FREE_FNS, "s: Store", body, name)).toEqual([key]);
});

it("makes a struct with named fields next to a glob of a dependency", async () => {
	const items = "use dep::*;\npub struct Point { pub n: u8 }";
	const made = await probe(items, "", "Point { n: 1 };", "Point");
	expect(made).toEqual(["src/lib.rs::Point"]);
});

it("takes a lone name in a use line for a crate that no manifest names", async () => {
	const items = `use std::io::prelude::*;\nuse other::{self, Thing};\n${PRELUDE}`;
	expect(await probe(items, "", "Thing::make();", "make")).toEqual(["none"]);
});

it.each([
	["std", "use std::mem::*;"],
	["a module of the repo", "use pre::*;"],
])("lets a function from a glob of %s hide a variable", async (_n, use) => {
	const body = `{ ${use} swap.hit(); } swap.hit();`;
	expect(await probe(FREE_FNS, "swap: Store", body, "hit")).toEqual([
		MISS,
		HIT,
	]);
});

it.each([
	["a name after a word", "kw!(with s); s.hit();", MISS],
	["a name in front of a word", "kw!(s with 1); s.hit();", MISS],
	["a name after if", "log!(if s { 1 } else { 2 }); s.hit();", HIT],
	["a name after return", "log!(return s); s.hit();", HIT],
	["a name in front of as", "log!(s as u8); s.hit();", HIT],
	["a name after as", "kw!(y as s); s.hit();", MISS],
	["a name after in", "kw!(in s); s.hit();", MISS],
	["a name after in of a for", "log!(for x in s {}); s.hit();", HIT],
	["a name after a name and in", "kw!(content in s); s.hit();", HIT],
	["a name in angle brackets", "kw!(<s>); s.hit();", MISS],
	["a name in a list in angle brackets", "kw!(<a, s>); s.hit();", MISS],
	["a name between comparisons", "log!(a < s, s > b); s.hit();", HIT],
	["a name after a generic type", "kw!(Vec<u8> s); s.hit();", MISS],
	["a name after #", "kw!(#s); s.hit();", MISS],
	["a name after $", "kw!($s); s.hit();", MISS],
	["a name after ~", "kw!(~s); s.hit();", MISS],
	["a name in front of ~", "kw!(s ~ 1); s.hit();", MISS],
	["a name after a number", "kw!(1 s); s.hit();", MISS],
	["a name in front of a number", "kw!(s 1); s.hit();", MISS],
	["a name in front of if", "kw!(s if true); s.hit();", MISS],
	["a name after a group", "kw!((1) s); s.hit();", MISS],
	["a name in a comparison", "log!(s == 1, s != 1); s.hit();", HIT],
	["a name behind &", "log!(1, &s); s.hit();", HIT],
	["a name with an operator", "log!(s + 1, !s, *s, 1..s); s.hit();", HIT],
	["a name with a question mark", "log!(s?, s?.n, s? + 1); s.hit();", HIT],
	["a name in front of ? and a word", "kw!(s ? 1); s.hit();", MISS],
	["a name in front of a lone operator", "kw!(s +); s.hit();", MISS],
	["a name after a lone operator", "kw!(+ s); s.hit();", MISS],
	["a name between strings", 'kw!("a" s "b"); s.hit();', MISS],
	["a name after a lifetime", "kw!('a s); s.hit();", MISS],
	["a name in a list with a string", 'log!("a", s + 1, "b"); s.hit();', HIT],
	["a value of a break", "log!(loop { break 'a s }); s.hit();", HIT],
	["a value of let-else", "log!(let y = s else {}); s.hit();", HIT],
])(
	"hides what a macro with its own words may bind: %s",
	async (_n, body, want) => {
		expect(await probe(PRELUDE, "s: Store", body, "hit")).toEqual([want]);
	},
);

it.each([
	["a field of tracing", "", "tracing::trace!(?s, n = 1); s.hit();", HIT],
	["a shown field", "", 'tracing::info!(%s, "x"); s.hit();', HIT],
	["a field alone", "", 'tracing::debug!(s, "x"); s.hit();', HIT],
	["a span", "", 'tracing::debug_span!("x", ?s); s.hit();', HIT],
	["a macro without a path", "", "warn!(s:? = 1); s.hit();", HIT],
	[
		"a macro of the repo",
		"macro_rules! trace { (? $a:ident) => { let $a = Decoy; }; }",
		"trace!(?s); s.hit();",
		MISS,
	],
	["another macro", "", "kw!(?s); s.hit();", MISS],
	[
		"an alias of a macro of the repo",
		"macro_rules! bindit { ($a:ident) => { let $a = Decoy; }; }\nuse bindit as info;",
		"info!(s); s.hit();",
		MISS,
	],
	[
		"an alias in a body",
		"macro_rules! bindit { ($a:ident) => { let $a = Decoy; }; }",
		"use bindit as info; info!(s); s.hit();",
		MISS,
	],
	[
		"an alias of a macro of another crate",
		"use dep::bindit as info;",
		"info!(s); s.hit();",
		MISS,
	],
	[
		"a proc macro of the repo",
		"#[proc_macro]\npub fn warn(input: TokenStream) -> TokenStream { input }",
		"warn!(s); s.hit();",
		MISS,
	],
	[
		"the path of the crate beside an alias",
		"macro_rules! bindit { ($a:ident) => { let $a = Decoy; }; }\nuse bindit as info;",
		"tracing::info!(s); s.hit();",
		HIT,
	],
])(
	"keeps a variable that a logging macro reads: %s",
	async (_n, items, body, want) => {
		const code = `${items}\n${PRELUDE}`;
		expect(await probe(code, "s: Store", body, "hit")).toEqual([want]);
	},
);

const BIND = "macro_rules! bind { ($i:ident) => { let $i = Decoy; } }";

it.each([
	["with ..", "($i:ident ..) => { let $i = Decoy; }", "m!(s ..);", MISS],
	[
		"with an operator and an expression",
		"($i:ident <= $e:expr) => { let $i = Decoy; }",
		"m!(s <= 1);",
		MISS,
	],
	[
		"with a number",
		"($i:ident + 1) => { let $i = Decoy; }",
		"m!(s + 1);",
		MISS,
	],
	["with a dot", "($i:ident . go) => { let $i = Decoy; }", "m!(s . go);", MISS],
	["with ::", "($i:ident :: go) => { let $i = Decoy; }", "m!(s::go);", MISS],
	[
		"with ( behind it",
		"($i:ident ()) => { let $i = Decoy; }",
		"m!(s());",
		MISS,
	],
	["alone", "($i:ident) => { let $i = Decoy; }", "m!(s);", MISS],
	[
		"in a tuple",
		"(($i:ident) ..) => { let ($i, _) = d(); }",
		"m!((s) ..);",
		MISS,
	],
	["as a pattern", "($p:pat, ..) => { let $p = Decoy; }", "m!(s, ..);", MISS],
	["behind mut", "($i:ident ..) => { let mut $i = Decoy; }", "m!(s ..);", MISS],
	[
		"in a list",
		"($($i:ident ..),*) => { $(let $i = Decoy;)* }",
		"m!(s .., t ..);",
		MISS,
	],
	[
		"in the list of a pattern",
		"($($i:ident)+) => { let ($($i,)+) = d(); }",
		"m!(t s);",
		MISS,
	],
	[
		"by its second rule",
		"(1) => {}; ($i:ident ..) => { let $i = Decoy; }",
		"m!(s ..);",
		MISS,
	],
	[
		"through tokens that it writes as they are",
		"($($t:tt)*) => { $($t)* }",
		"m!(let s = Decoy;);",
		MISS,
	],
	[
		"through tokens behind its own let",
		"($($t:tt)*) => { let $($t)*; }",
		"m!(s = Decoy);",
		MISS,
	],
	[
		"through a word that may be let",
		"($k:ident $i:ident) => { $k $i = Decoy; }",
		"m!(let s);",
		MISS,
	],
	[
		"through another macro of the repo",
		"($i:ident ..) => { bind!($i); }",
		"m!(s ..);",
		MISS,
	],
	[
		"through a macro that is not known",
		"($i:ident ..) => { tokio::pin!($i); }",
		"m!(s ..);",
		MISS,
	],
	[
		"through a macro that a metavariable names",
		"($m:ident $i:ident ..) => { $m!($i); }",
		"m!(bind s ..);",
		MISS,
	],
	[
		"through itself",
		"(@go $i:ident) => { let $i = Decoy; }; ($i:ident ..) => { m!(@go $i); }",
		"m!(s ..);",
		MISS,
	],
	[
		"through a let that it gives to another macro",
		"($i:ident ..) => { pass!(let $i = Decoy;); }",
		"m!(s ..);",
		MISS,
	],
	[
		"in a block of its own",
		"($i:ident ..) => {{ let $i = Decoy; $i.hit() }}",
		"m!(s ..);",
		HIT,
	],
	[
		"in a block of its own, alone",
		"($i:ident) => {{ let $i = Decoy; $i.hit() }}",
		"m!(s);",
		HIT,
	],
	["nothing, an expression", "($e:expr) => { drop($e) }", "m!(s);", HIT],
	["nothing, a receiver", "($i:ident) => { $i.go(1) }", "m!(s);", HIT],
	["nothing, a value", "($i:ident) => { let _x = $i; }", "m!(s);", HIT],
	["nothing, a type", "($t:ty) => { let _x: $t; }", "m!(s);", HIT],
	["nothing, if let", "($p:pat) => { if let $p = d() {} }", "m!(s);", HIT],
	["nothing, a loop", "($i:ident) => { for $i in d() {} }", "m!(s);", HIT],
	[
		"nothing, a log line",
		'($i:ident) => { println!("{}", $i); }',
		"m!(s);",
		HIT,
	],
	["nothing, tracing", "($i:ident) => { tracing::info!($i); }", "m!(s);", HIT],
	[
		"nothing, a macro in an expression",
		"($i:ident) => { let _x = other!($i); }",
		"m!(s);",
		HIT,
	],
	[
		"nothing, another macro of the repo that binds nothing",
		"($i:ident) => { shown!($i); }",
		"m!(s);",
		HIT,
	],
	["nothing, itself", "() => {}; ($e:expr) => { m!($e); }", "m!(s);", HIT],
])(
	"hides what a macro of the repo binds: %s",
	async (_n, rules, body, want) => {
		const items = `${PRELUDE}
macro_rules! m { ${rules} }
macro_rules! pass { ($($t:tt)*) => { $($t)* } }
macro_rules! shown { ($i:ident) => { drop(&$i) } }
${BIND}`;
		const rows = await probe(items, "s: Store", `${body} s.hit();`, "hit");
		expect(rows.at(-1)).toBe(want);
	},
);

const ONLY_READS = "macro_rules! m { ($e:expr) => { drop($e) } }";

it.each([
	["the path of another crate", ONLY_READS, "dep::m!(s);", MISS],
	["a use line of another crate", `use dep::m;\n${ONLY_READS}`, "m!(s);", MISS],
	[
		"an alias of a macro that binds",
		`${ONLY_READS}\n${BIND}\nmod n { use bind as m; }`,
		"m!(s);",
		MISS,
	],
	[
		"a macro in a macro",
		`${ONLY_READS}\nmacro_rules! mk { () => { macro_rules! m { ($i:ident) => { let $i = Decoy; } } } }\nmk!();`,
		"m!(s);",
		MISS,
	],
	[
		"a macro in a macro that is never called",
		`${ONLY_READS}\nmacro_rules! mk { () => { macro_rules! m { ($i:ident) => { let $i = Decoy; } } } }`,
		"m!(s);",
		HIT,
	],
	["the path of the crate", ONLY_READS, "crate::m!(s);", HIT],
	[
		"a use line of the crate",
		`#[macro_export]\n${ONLY_READS}\nuse crate::m;`,
		"m!(s);",
		HIT,
	],
	["a macro of the body", "", `${ONLY_READS} m!(s);`, HIT],
	["a macro of the body that binds", "", `${BIND} bind!(s);`, MISS],
	["a macro that cannot be read", "macro_rules! m { broken }", "m!(s);", MISS],
])(
	"takes the macro that is meant for one that binds: %s",
	async (_n, items, body, want) => {
		const code = `${items}\n${PRELUDE}`;
		const rows = await probe(code, "s: Store", `${body} s.hit();`, "hit");
		expect(rows.at(-1)).toBe(want);
	},
);

it.each([
	["a function", "mk!(free);", "::free"],
	["a function of an unknown macro", "stmts! { fn free() {} }", "::free"],
	["a use line of an unknown macro", "stmts! { use tools::free; }", "::free"],
	["a list of a use line", "stmts! { use tools::{free, other}; }", "::free"],
	["an uppercase name", "bind!(Run);", "::Run"],
	["a call", "stmts! { free(); }", "src/lib.rs::free"],
])("hides a function behind a macro that brings %s", async (_n, body, want) => {
	const items = `
pub fn free() {}
#[allow(non_snake_case)]
pub fn Run() {}
mod tools { pub fn free() {} }
macro_rules! mk { ($n:ident) => { fn $n() {} } }
${BIND}`;
	const name = want.replace(/^.*::/u, "");
	const rows = await probe(items, "", `${body} ${name}();`, name);
	expect(rows.at(-1)).toBe(want);
});

it.each([
	["of std", "use std::vec::Vec;", "none"],
	["of the repo", "use crate::own::Vec;", "::new"],
])(
	"reads a name of the prelude beside a gated import %s and an item macro",
	async (_n, use, want) => {
		const items = `make_items! {}
#[cfg(feature = "x")]
${use}
mod own { pub struct Vec; impl Vec { pub fn new() -> Vec { Vec } } }`;
		expect(await probe(items, "", "Vec::new();", "new")).toEqual([want]);
	},
);

describe("types that are made of other types", () => {
	/** The items, parameters and body of code that reaches a `Store` through a type of `n` levels. */
	type Shape = (n: number) => [items: string, params: string, body: string];
	const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
	/** `n` variables, each made from the one before, and the way back from the last one to the `Store`. */
	const chain =
		(next: (x: string) => string, back: string): Shape =>
		(n) => {
			const lines = range(n).map((i) => `let x${i + 1} ${next(`x${i}`)};`);
			const body = `let x0 = Store; ${lines.join(" ")} x${n}${back.repeat(n)}`;
			return ["", "", body];
		};
	const doubling: [string, Shape][] = [
		["a tuple", chain((x) => `= (${x}, ${x})`, ".0")],
		["an array", chain((x) => `= [(${x}, ${x})]`, "[0].1")],
		["an Option", chain((x) => `= Some((${x}, ${x}))`, ".unwrap().0")],
		["a written type", chain((x) => `: (_, _) = (${x}, ${x})`, ".1")],
		[
			"branches",
			chain(
				(x) =>
					`= if b() { (Some(${x}), None) } else { (None, Some((${x}, ${x}))) }`,
				".0.unwrap()",
			),
		],
		[
			"the results of a method",
			(n) => [
				"pub struct W<T> { pub v: T } impl<T> W<T> { pub fn twice(self) -> W<(T, T)> { todo!() } }",
				"a: W<Store>",
				`a${".twice()".repeat(n)}.v${".0".repeat(n)}`,
			],
		],
		[
			"an alias",
			(n) => [
				`${range(n)
					.map((i) => `type A${i} = (A${i + 1}, A${i + 1});`)
					.join("\n")}\ntype A${n} = Store;`,
				"a: A0",
				`a${".0".repeat(n)}`,
			],
		],
		[
			"a generic alias",
			(n) => [
				"type Pair<T> = (T, T);",
				`a: ${"Pair<".repeat(n)}Store${">".repeat(n)}`,
				`a${".0".repeat(n)}`,
			],
		],
		[
			"the defaults of a struct",
			(n) => [
				`${range(n)
					.map((i) => `pub struct S${i}<T = (S${i + 1}, S${i + 1})>(T);`)
					.join("\n")}\ntype S${n} = Store;`,
				"a: S0",
				`a${".0.0".repeat(n)}`,
			],
		],
		[
			"the steps of a dereference",
			(n) => [
				`${range(n)
					.map(
						(i) =>
							`pub struct D${i}<T>(Box<T>); impl<T> std::ops::Deref for D${i}<T> { type Target = D${i + 1}<(T, T)>; fn deref(&self) -> &Self::Target { todo!() } }`,
					)
					.join("\n")}\npub struct D${n}<T> { pub v: T }`,
				"a: D0<Store>",
				`a.v${".0".repeat(n)}`,
			],
		],
	];

	it.each(doubling)("follows %s", async (_n, shape) => {
		const [items, params, body] = shape(4);
		const code = `${PRELUDE}\n${items}`;
		expect(await probe(code, params, `${body}.hit();`, "hit")).toEqual([HIT]);
	});

	// Each level doubles the parts, so that a few lines more would take all memory.
	it.each(doubling)("gives up on %s with too many parts", async (_n, shape) => {
		const [items, params, body] = shape(9);
		const code = `${PRELUDE}\n${items}`;
		expect(await probe(code, params, `${body}.hit();`, "hit")).toEqual([
			"::hit",
		]);
	});
});

describe("deep expressions", () => {
	const HITS = `${PRELUDE}\npub fn t(s: &Store, b: bool) {`;

	it.each([
		["a long chain", `s${".me()".repeat(3000)}.hit();`],
		["nested parentheses", `${"(".repeat(2000)}s${")".repeat(2000)}.hit();`],
		["a long sum", `let n = ${"1 + ".repeat(5000)}1; s.hit();`],
		["a long else chain", `${"if b {} else ".repeat(3000)}{} s.hit();`],
	])("reads %s", async (_n, body) => {
		const a = await analyze({ "src/lib.rs": `${HITS} ${body} }` });
		expect(targets(a, T, "hit")).toEqual([HIT]);
	});

	it("keeps the rows of the other files when one file cannot be read", async () => {
		const depth = 50_000;
		const a = await analyze({
			"src/lib.rs": "mod deep;\nfn f() {}\nfn t() { f(); }",
			"src/deep.rs": `fn g(x: u8) -> u8 { x }\nfn u() { ${"g(".repeat(depth)}1${")".repeat(depth)}; }`,
		});
		expect(targets(a, T, "f")).toEqual(["src/lib.rs::f"]);
	});
});

it("names the variant as the caller in its discriminant", async () => {
	const a = await analyze({
		"src/lib.rs":
			"pub const fn parse() -> isize { 0 }\npub enum E { A = parse(), B = custom!(parse()) }",
	});
	expect(a.calls.map((c) => [c.from, c.to])).toEqual([
		["src/lib.rs::E.A", "src/lib.rs::parse"],
		["src/lib.rs::E.B", "::parse"],
	]);
});

const IN_TYPES = `
pub const fn n() -> usize { 1 }
pub struct K<const N: usize>;
impl<const N: usize> K<N> { pub fn new() -> Self { K } pub fn get<const M: usize>(&self) {} }
pub mod m { pub const fn n() -> usize { 2 } }
`;

it.each<[string, string, (string | null)[]]>([
	["a tuple field", "pub struct A(pub [u8; n()]);", ["A"]],
	["a named field", "pub struct A { pub f: [u8; n()] }", ["A.f"]],
	["a field of a union", "pub union A { pub f: [u8; n()] }", ["A.f"]],
	["a variant", "pub enum E { V([u8; n()]), W }", ["E.V"]],
	["a type alias", "pub type A = [u8; n()];", ["A"]],
	["a const argument", "pub type A = K<{ n() }>;", ["A"]],
	["a default", "pub struct A<const M: usize = { n() }>;", ["A"]],
	["a parameter", "pub fn f(x: [u8; n()]) {}", ["f"]],
	["a result", "pub fn f() -> [u8; n()] { todo!() }", ["f"]],
	["a bound", "pub fn f<T>() where T: Into<[u8; n()]> {}", ["f"]],
	["a reference", "pub fn f(x: &mut [K<{ n() }>]) {}", ["f"]],
	["an array in an array", "pub fn f(x: [[u8; n()]; n()]) {}", ["f", "f"]],
	["a function type", "pub type A = fn([u8; n()]) -> [u8; n()];", ["A", "A"]],
	["a const", "pub const C: [u8; n()] = [0; n()];", ["C", "C"]],
	["a static", "pub static C: [u8; n()] = [0; 1];", ["C"]],
	["a trait", "pub trait T: Into<[u8; n()]> {}", ["T"]],
	["a method of a trait", "pub trait T { fn d(x: [u8; n()]); }", ["T.d"]],
	["a const of a trait", "pub trait T { const C: [u8; n()]; }", ["T.C"]],
	["an impl", "impl K<{ n() }> { fn o() {} }", [null]],
	["a trait of an impl", "impl From<[u8; n()]> for K<3> {}", [null]],
	["a method", "impl K<3> { fn o(x: [u8; n()]) {} }", ["K.o"]],
	["a foreign function", 'extern "C" { fn e(x: [u8; n()]); }', ["e"]],
	["a let", "pub fn f() { let x: [u8; n()] = todo!(); }", ["f"]],
	["a cast", "pub fn f() { x as [u8; n()]; }", ["f"]],
	[
		"a closure",
		"pub fn f() { |x: [u8; n()]| -> [u8; n()] { x }; }",
		["f", "f"],
	],
	["a turbofish", "pub fn f() { g::<{ n() }>(); }", ["f"]],
	["a turbofish of a type", "pub fn f() { K::<{ n() }>::new(); }", ["f"]],
	[
		"a turbofish of a method",
		"pub fn f(k: K<1>) { k.get::<{ n() }>(); }",
		["f"],
	],
	["a turbofish of a value", "pub fn f() { take(g::<{ n() }>); }", ["f"]],
	["a type in front of a path", "pub fn f() { <[u8; n()]>::new(); }", ["f"]],
	["a struct literal", "pub fn f() { K::<{ n() }> {}; }", ["f"]],
	["a struct in a body", "pub fn f() { struct A([u8; n()]); }", ["f"]],
	[
		"an impl in a body",
		"pub fn f() { struct A; impl From<[u8; n()]> for A {} }",
		["f"],
	],
	["a module", "pub mod q { use super::n; pub type A = [u8; n()]; }", ["q.A"]],
])("links a call in the type of %s", async (_n, source, callers) => {
	const a = await analyze({ "src/lib.rs": IN_TYPES + source });
	const rows = [
		...a.calls.map((c) => [c.from.replace("src/lib.rs::", ""), c.to]),
		...a.moduleCalls!.map((c) => [null, c.to]),
	].filter(([, to]) => /::(?:.*\.)?n$/u.test(to!));
	expect(rows).toEqual(callers.map((from) => [from, "src/lib.rs::n"]));
	expect(
		a.refs!.filter((r) => r.kind === "call" && r.name === "n").map((r) => r.to),
	).toEqual(callers.map(() => "src/lib.rs::n"));
});

it.each([
	["another function", "use m::n as k; type A = [u8; k()];", "A", "k", ["m.n"]],
	[
		"two functions",
		"#[cfg(x)] use m::n as k; #[cfg(not(x))] use n as k; type A = [u8; k()];",
		"A",
		"k",
		["::n"],
	],
	[
		"a function of the body",
		"fn f() { const fn n() -> usize { 3 } let x: [u8; n()] = y; }",
		"f",
		"n",
		["none"],
	],
	[
		"no variable of the body",
		"fn f(n: u8) { let x: [u8; n()] = y; }",
		"f",
		"n",
		["n"],
	],
	["a macro", "type A = [u8; custom!(n())];", "A", "n", ["::n"]],
	[
		"code that does not parse",
		"fn f(x: [u8; n()]) { let y = ; }",
		"f",
		"n",
		["::n"],
	],
])(
	"takes a call in a type for %s",
	async (_n, source, caller, name, expected) => {
		const found = await rowsTo(IN_TYPES + source, caller, name);
		expect(found.map((to) => to.replace("src/lib.rs::", ""))).toEqual(expected);
	},
);

it("reads each type once", async () => {
	const a = await analyze({
		"src/lib.rs": `${IN_TYPES}
pub fn f(x: [u8; n()]) -> K<{ n() }> { let y: [K<{ n() }>; n()] = |z: [u8; n()]| z as [u8; n()]; }`,
	});
	const sites = a.calls.map((c) => `${c.site!.line}:${c.site!.column}`);
	expect(sites).toHaveLength(6);
	expect(new Set(sites).size).toBe(6);
});

it("gives no row for a call without a name", async () => {
	const a = await analyze({
		"src/lib.rs": "pub struct S;\nimpl S { fn f(&self) { self.(); } }",
	});
	expect(a.calls).toEqual([]);
	expect(a.refs!.filter((r) => r.kind === "call")).toEqual([]);
});
