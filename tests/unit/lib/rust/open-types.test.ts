import { describe, expect, it } from "vitest";
import { callsOf } from "../../../helpers/rust-analyze.js";

const table = (text: string): string[][] =>
	text
		.trim()
		.split("\n")
		.map((line) => line.trim().split(" | "));

const MANIFEST =
	'[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\ndep = "1"\n';

/** What `call` in `fn t` runs, where `items` stand beside it. */
const run = (items: string, call: string, name: string): Promise<string[]> =>
	callsOf(
		{ "Cargo.toml": MANIFEST, "src/lib.rs": `${items}\nfn t() { ${call} }` },
		"src/lib.rs::t",
		name,
	);

const K = `pub struct K;
pub struct J; impl J { pub fn go(&self) {} }
pub trait T { fn go(&self); } impl T for K { fn go(&self) {} }`;

/** What `K.go()` runs, where `items` stand in a module of their own, so that only they can lead to `K`. */
const goBeside = (items: string): Promise<string[]> =>
	callsOf(
		{
			"Cargo.toml": MANIFEST,
			"src/lib.rs": `${K}\nmod m;\nfn t() { K.go(); }`,
			"src/m.rs": `use crate::K; ${items}`,
		},
		"src/lib.rs::t",
		"go",
	);

describe("a type that a macro of the repo is given", () => {
	// What `mk!` writes never has a function `go`.
	const CLOSED = table(`
		an impl of a trait without functions | mod s { pub trait Sealed {} } macro_rules! mk { ($($t:ty),*) => { $(impl s::Sealed for $t {})* } } | mk!(K, J);
		an unsafe impl | macro_rules! mk { ($($t:ty),*) => { $(unsafe impl Send for $t {})* } } | mk!(K);
		an impl of a trait of the macro | macro_rules! mk { ($t:ty) => { const _: () = { trait Need {} impl Need for $t {} }; } } | mk!(K);
		a blanket impl | macro_rules! mk { ($t:ty) => { const _: () = { trait A<X> { fn some() {} } impl<X: ?Sized> A<()> for X {} fn f() { let _ = <$t as A<_>>::some; } }; } } | mk!(K);
		an impl of a trait of std | macro_rules! mk { ($l:ty, $r:ty) => { impl PartialEq<$r> for $l { fn eq(&self, _: &$r) -> bool { true } } } } | mk!(K, u8);
		another method | macro_rules! mk { ($t:ty) => { impl $t { pub fn other(&self) {} } } } | mk!(K);
		another method that it is given | macro_rules! mk { ($t:ty, $n:ident) => { impl $t { pub fn $n(&self) {} } } } | mk!(K, other);
		a method with macros of std in it | macro_rules! mk { ($t:ty) => { impl std::fmt::Display for $t { fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { if !(1 > 0) { panic!("x") } write!(f, "{}", stringify!($t)) } } } } | mk!(K);
		a method with attributes of rustc | macro_rules! mk { ($(#[$m:meta])* $t:ty) => { $(#[$m])* impl $t { #[inline] #[cfg_attr(windows, cold)] pub fn other(&self) {} } } } | mk!(#[allow(unused)] K);
		a method through a second macro | macro_rules! one { ($t:ty, $n:ident) => { impl $t { pub fn $n(&self) {} } } } macro_rules! mk { ($($t:ty),*) => { $(one!($t, other);)* } } | mk!(K, J);
		a type that holds it | macro_rules! mk { ($n:ident, $t:ty) => { #[derive(Default)] pub struct $n(Option<$t>); } } | mk!(Z, K);`);

	it.each(CLOSED)("gets no method by %s", async (_n, rules, call) => {
		for (const items of [
			`${K} ${rules} ${call}`,
			`${K} ${rules} fn chk() { ${call} }`,
		]) {
			expect(await run(items, "K.go();", "go")).toEqual(["src/lib.rs::K.go"]);
			expect(await run(items, "K::go(&K);", "go")).toEqual([
				"src/lib.rs::K.go",
			]);
			expect(await run(items, "J.go();", "go")).toEqual(["src/lib.rs::J.go"]);
		}
	});

	const GO = "pub trait Go { fn go(self); }";
	const DEFAULT = "pub trait Go { fn go(self) where Self: Sized {} }";
	// Here `K.go()` runs what a macro writes: rustc takes a method on the value itself first.
	const OPEN = table(`
		an impl with the method | ${GO} macro_rules! mk { ($t:ty) => { impl Go for $t { fn go(self) {} } } } | mk!(K);
		the method itself | macro_rules! mk { ($t:ty) => { impl $t { pub fn go(&self) {} } } } | mk!(K);
		the method in an impl with two parameters | macro_rules! mk { ($($t:ty),*) => { $(impl<'a, 'b> $t { pub fn go(&self) {} })* } } | mk!(K);
		the method through a second macro | macro_rules! one { ($t:ty, $n:ident) => { impl $t { pub fn $n(&self) {} } } } macro_rules! mk { ($t:ty) => { one!($t, go); } } | mk!(K);
		the method through a third macro | macro_rules! one { ($t:ty, $n:ident) => { impl $t { pub fn $n(&self) {} } } } macro_rules! two { ($n:ident, $t:ty) => { one!($t, $n); } } macro_rules! mk { ($t:ty) => { two!(go, $t); } } | mk!(K);
		the method in tokens | macro_rules! mk { ($($t:tt)*) => { $($t)* } } | mk! { impl K { pub fn go(&self) {} } }
		the method in tokens for a macro in the arguments | macro_rules! all { ($($t:tt)*) => { $($t)* } } macro_rules! mk { ($t:ty) => { impl $t { pub fn go(&self) {} } } } | all! { mk!(K); }
		a name that it is given | macro_rules! mk { ($t:ty, $n:ident) => { impl $t { pub fn $n(&self) {} } } } | mk!(K, go);
		a keyword that it is given | macro_rules! mk { ($k:tt $t:ty) => { impl $t { pub $k go(&self) {} } } } | mk!(fn K);
		keywords that it is given | macro_rules! mk { ($t:ty, $($k:tt)*) => { impl $t { $($k)* go(&self) {} } } } | mk!(K, pub fn);
		another name of the type | use self::K as Q; macro_rules! mk { ($t:ty) => { impl $t { pub fn go(&self) {} } } } | mk!(Q);
		a trait with the method as a default | ${DEFAULT} macro_rules! mk { ($t:ty) => { impl Go for $t {} } } | mk!(K);
		a trait with the method as a default that it is given | ${DEFAULT} macro_rules! mk { ($g:path, $t:ty) => { impl $g for $t {} } } | mk!(Go, K);
		a trait of another macro | macro_rules! def { ($n:ident) => { pub trait $n { fn go(self) where Self: Sized {} } } } def!(Go); macro_rules! mk { ($g:path, $t:ty) => { impl $g for $t {} } } | mk!(Go, K);
		a trait that another impl needs | ${GO} pub trait Mark {} impl<X: Mark> Go for X { fn go(self) {} } macro_rules! mk { ($t:ty) => { impl Mark for $t {} } } | mk!(K);
		an impl of a trait with two types | pub trait Go<A, B> { fn go(self); } macro_rules! mk { ($i:item) => { $i } } | mk! { impl Go<u8, u8> for K { fn go(self) {} } }
		an impl of a trait with two types in tokens | pub trait Go<A, B> { fn go(self); } macro_rules! mk { ($($t:tt)*) => { $($t)* } } | mk! { impl Go<u8, u8> for K { fn go(self) {} } }
		an impl of a trait with two types behind an argument | pub trait Go<A, B> { fn go(self); } macro_rules! mk { ($e:expr, $i:item) => { $i } } | mk!(1, impl Go<u8, u8> for K { fn go(self) {} });
		an impl of a trait with two constants | pub trait Go<const A: u8, const B: u8> { fn go(self); } macro_rules! mk { ($i:item) => { $i } } | mk! { impl Go<{ 1 }, { 2 }> for K { fn go(self) {} } }
		a macro that it is given | macro_rules! one { ($t:ty) => { impl $t { pub fn go(&self) {} } } } macro_rules! mk { ($m:ident, $t:ty) => { $m!($t); } } | mk!(one, K);
		a macro that it defines | macro_rules! def { ($n:ident) => { macro_rules! mk { ($t:ty) => { impl $t { pub fn $n(&self) {} } } } } } def!(go); | mk!(K);`);

	it.each(OPEN)("may get a method by %s", async (_n, rules, call) => {
		for (const items of [
			`${K} ${rules} ${call}`,
			`${K} ${rules} fn chk() { ${call} }`,
		])
			expect(await run(items, "K.go();", "go")).toEqual(["::go"]);
	});

	// Here the rules of the macro name `K` themselves.
	const CLOSED_BY_RULES = table(`
		an impl of a trait of std | macro_rules! mk { ($r:ty) => { impl PartialEq<$r> for K { fn eq(&self, _: &$r) -> bool { true } } } } | mk!(u8);
		a call of another method | macro_rules! mk { ($r:ty) => { impl PartialEq<$r> for J { fn eq(&self, _: &$r) -> bool { <K as Default>::default(); true } } } } | mk!(u8);
		another method that it is given | macro_rules! mk { ($n:ident) => { impl K { pub fn $n(&self) {} } } } | mk!(other);
		an argument of a second macro | macro_rules! one { ($t:ty) => { impl $t { pub fn other(&self) {} } } } macro_rules! mk { () => { one!(K); } } | mk!();
		an unread macro beside it | macro_rules! mk { () => { impl K { pub fn other(&self) {} } } } fn run() { dep::mk!(J); } | mk!();`);

	it.each(CLOSED_BY_RULES)(
		"gets no method by rules with %s",
		async (_n, rules, call) => {
			for (const chk of [call, `fn chk() { ${call} }`])
				expect(await run(`${K} ${rules} ${chk}`, "K.go();", "go")).toEqual([
					"src/lib.rs::K.go",
				]);
		},
	);

	const OPEN_BY_RULES = table(`
		the method itself | macro_rules! mk { () => { impl K { pub fn go(&self) {} } } } | mk!();
		a name that it is given | macro_rules! mk { ($n:ident) => { impl K { pub fn $n(&self) {} } } } | mk!(go);
		a name that a second macro gives | macro_rules! mk { ($n:ident) => { impl K { pub fn $n(&self) {} } } } macro_rules! two { () => { mk!(go); } } | two!();
		a function that it is given | macro_rules! mk { ($($t:tt)*) => { impl K { $($t)* } } } | mk! { pub fn go(&self) {} }
		a function that it is given as an item | macro_rules! mk { ($i:item) => { impl K { $i } } } | mk! { pub fn go(&self) {} }
		a macro that writes it | macro_rules! one { ($t:ty) => { impl $t { pub fn go(&self) {} } } } macro_rules! mk { () => { one!(K); } } | mk!();
		a trait with the method | ${GO} macro_rules! mk { () => { impl Go for K { fn go(self) {} } } } | mk!();
		a trait with the method as a default | ${DEFAULT} macro_rules! mk { () => { impl Go for K {} } } | mk!();
		a trait with the method as a default that it is given | ${DEFAULT} macro_rules! mk { ($g:path) => { impl $g for K {} } } | mk!(Go);
		a trait that another impl needs | ${GO} pub trait Mark {} impl<X: Mark> Go for X { fn go(self) {} } macro_rules! mk { () => { impl Mark for K {} } } | mk!();
		a macro of another crate | macro_rules! mk { () => { dep::gen!(K); } } | mk!();
		a macro of another crate in the impl | macro_rules! mk { () => { impl K { dep::gen!(); } } } | mk!();
		a macro of another crate that it is given | macro_rules! mk { ($($t:tt)*) => { impl K { $($t)* } } } | mk! { dep::gen!(); }
		a macro of another crate that a second macro gives | macro_rules! mk { ($($t:tt)*) => { impl K { $($t)* } } } macro_rules! two { () => { mk! { dep::gen!(); } } } | two!();
		a macro of another crate that a second macro hands on | macro_rules! mk { ($($t:tt)*) => { impl K { $($t)* } } } macro_rules! two { ($($t:tt)*) => { mk! { $($t)* } } } | two! { dep::gen!(); }
		an attribute that it is given | macro_rules! mk { ($(#[$m:meta])*) => { $(#[$m])* impl K {} } } | mk!(#[dep::methods]);
		an attribute that another name of it is given | macro_rules! mk { ($(#[$m:meta])*) => { $(#[$m])* impl K {} } } use mk as other; | other!(#[dep::methods]);
		a macro that it defines | macro_rules! def { ($n:ident) => { macro_rules! mk { () => { impl K { pub fn $n(&self) {} } } } } } def!(go); | mk!();`);

	it.each(OPEN_BY_RULES)(
		"may get a method by rules with %s",
		async (_n, rules, call) => {
			for (const chk of [call, `fn chk() { ${call} }`])
				expect(await run(`${K} ${rules} ${chk}`, "K.go();", "go")).toEqual([
					"::go",
				]);
		},
	);

	const GIVES =
		"macro_rules! mk { ($t:ty) => { impl $t { pub fn go(&self) {} } } }";
	const NAMES =
		"macro_rules! mk { ($($n:ident)?) => { impl Q { pub fn go(&self) {} } } }";
	// Other names of `K`.
	const ALIASES = table(`
		a type alias | type Q = K;
		an alias of an alias | type P = K; type Q = P;
		an alias of an alias, in the other order | type Q = P; type P = K;
		an alias of an import | use self::K as P; type Q = P;
		an alias in parentheses | type Q = (K);
		an alias of a path | type Q = crate::K;`);

	it.each(ALIASES)("may get a method by %s", async (_n, alias) => {
		for (const [rules, call] of [
			[GIVES, "mk!(Q);"],
			[NAMES, "mk!();"],
		]) {
			const inBody = `${GIVES} fn chk() { ${alias.replace("self::", "crate::")} mk!(Q); }`;
			for (const items of [`${alias} ${rules} ${call}`, inBody])
				expect(await run(`${K} ${items}`, "K.go();", "go")).toEqual(["::go"]);
		}
	});

	it.each(
		table(`
		an alias of a type that holds it | type Q = Vec<K>; pub trait Go { fn go(&self); } macro_rules! mk { ($t:ty) => { impl Go for $t { fn go(&self) {} } } } mk!(Q);
		an associated type | trait Tr { type Q; } impl Tr for J { type Q = K; } pub struct Z; macro_rules! mk { ($t:ty) => { impl Tr for $t { type Q = u8; } impl $t { pub fn go(&self) {} } } } mk!(Z);
		an import without a name | pub mod m { use super::K as _; } pub struct Z; ${GIVES} mk!(Z); macro_rules! wild { ($e:expr) => { match $e { _ => {} } } } fn any() { wild!(1); }
		an alias without a macro | type Q = K; pub struct Z; ${GIVES} mk!(Z);
		an alias for another method | type Q = K; macro_rules! mk { ($t:ty) => { impl $t { pub fn other(&self) {} } } } mk!(Q);`),
	)("gets no method by %s", async (_n, items) => {
		expect(await run(`${K} ${items}`, "K.go();", "go")).toEqual([
			"src/lib.rs::K.go",
		]);
	});

	it.each(
		table(`
		a macro of another crate | dep::mk!(Q);
		rules that hand it to one | macro_rules! mk { () => { dep::mk!(Q); } } mk!();
		rules that run one they are given | use dep::one; macro_rules! mk { ($m:ident) => { $m!(Q); } } mk!(one);
		rules that run one they are given as a path | macro_rules! mk { ($m:path) => { $m!(Q); } } mk!(dep::one);
		rules that run one of a glob | use dep::*; macro_rules! mk { ($m:ident) => { $m!(Q); } } mk!(one);
		rules that a second macro gives one | use dep::one; macro_rules! each { ($m:ident, $t:ty) => { $m!($t); } } macro_rules! mk { () => { each!(one, Q); } } mk!();`),
	)("may get a method by an alias in %s", async (_n, items) => {
		expect(await goBeside(`type Q = K; ${items}`)).toEqual(["::go"]);
		expect(await goBeside(`type Q = u8; ${items}`)).toEqual([
			"src/lib.rs::K.go",
		]);
	});

	const AL = "macro_rules! al { ($a:ident, $t:ty) => { type $a = $t; } }";
	const ITEMS = "macro_rules! items { ($($t:tt)*) => { $($t)* } }";
	it.each(
		table(`
		a macro writes | ${AL} al!(Q, K);
		a macro writes through a second one | ${AL} macro_rules! two { ($a:ident, $t:ty) => { al!($a, $t); } } two!(Q, K);
		a macro writes through one that it is given | ${AL} macro_rules! run { ($m:ident, $($t:tt)*) => { $m!($($t)*); } } run!(al, Q, K);
		a macro names | macro_rules! al { ($t:ty) => { type Q = $t; } } al!(K);
		a macro names in the call of a second one | ${AL} macro_rules! two { ($t:ty) => { al!(Q, $t); } } two!(K);
		a macro writes for a type that it names | macro_rules! al { ($a:ident) => { type $a = K; } } al!(Q);
		a macro writes without arguments | macro_rules! al { () => { type Q = K; } } al!();
		a macro writes beside an impl | macro_rules! al { ($a:ident, $t:ty) => { impl Drop for J { fn drop(&mut self) {} } type $a = $t; } } al!(Q, K);
		a macro is given | ${ITEMS} items! { type Q = K; }
		a macro is given as an item | macro_rules! one { ($i:item) => { $i } } one! { type Q = K; }
		a macro is given as an import | ${ITEMS} items! { use crate::K as Q; }
		a macro writes as an import | macro_rules! us { ($t:ident, $a:ident) => { use crate::$t as $a; } } us!(K, Q);
		a macro writes for another alias | ${AL} type P = K; al!(Q, P);
		stands for one that a macro writes | ${AL} al!(P, K); type Q = P;
		a macro writes for one that a macro writes | ${AL} al!(P, K); al!(Q, P);
		has a macro as its type | macro_rules! ty { ($t:ty) => { $t } } type Q = ty!(K);
		is generic | type Id<X> = X; type Q = Id<K>;
		is generic and has a default | type Q<X = K> = X;`),
	)("may get a method by an alias that %s", async (_n, alias) => {
		for (const [rules, call] of [
			[GIVES, "mk!(Q);"],
			["", "dep::mk!(Q);"],
		]) {
			for (const items of [
				`${alias} ${rules} ${call}`,
				`${rules} fn chk() { ${alias} ${call} }`,
			]) {
				expect(await goBeside(items)).toEqual(["::go"]);
				const other = items.replaceAll(/(?:crate::)?\bK\b/gu, "crate::J");
				expect(await goBeside(other)).toEqual(["src/lib.rs::K.go"]);
			}
		}
	});

	it.each(
		table(`
		an alias that no macro is given | ${AL} al!(Q, K); mk!(Z);
		an associated type | pub trait Tr { type Out; } macro_rules! out { ($t:ty, $o:ty) => { impl Tr for $t { type Out = $o; } } } out!(K, Z); mk!(Z);
		an associated type of several impls | pub trait Tr { type Out; } macro_rules! out { ($($t:ty),*) => { $(impl<'a, 'b> Tr for $t { type Out = Z; })* } } out!(K); mk!(Z); mk!(Out);
		an associated type of an impl with a constant | pub trait Tr<const N: u8> { type Out; } macro_rules! out { ($t:ty, $o:ty) => { impl Tr<{ 1 }> for $t { type Out = $o; } } } out!(K, Z); mk!(Z);
		an associated type that it is given |pub trait Tr { type Out; } ${ITEMS} items! { impl Tr for K { type Out = Z; } } mk!(Z);
		the type of a trait | macro_rules! def { ($n:ident, $t:ty) => { pub trait $n { type Out; fn of(_: &$t); } } } def!(Tr, K); mk!(Z);
		the word alone | macro_rules! word { (type $a:ident $t:ty) => { word!(type $a) }; (type $a:ident) => {}; } word!(type Q K); macro_rules! mq { ($q:ident) => { impl Z { pub fn go(&self) {} } } } mq!(Q);
		an import without a name | macro_rules! us { ($t:ty) => { use std::fmt::Debug as _; fn a(_: $t) {} } } us!(K); mk!(Z);
		a trait for the type that another one gives it | pub trait Tr { type Out; } impl Tr for K { type Out = Z; } type Q = <K as Tr>::Out; pub trait Go { fn go(&self) {} } macro_rules! im { ($t:ty) => { impl Go for $t {} } } im!(Q);
		an import of its own name |macro_rules! us { ($t:ident) => { use crate::$t; } } mod u { us!(K); } mk!(Z);
		an alias of the type beside it | ${AL} al!(Q, Z); al!(R, K); mk!(Q);`),
	)("gets no method by a macro that writes %s", async (_n, items) => {
		expect(await goBeside(`pub struct Z; ${GIVES} ${items}`)).toEqual([
			"src/lib.rs::K.go",
		]);
	});

	it("may get the methods of what it dereferences to", async () => {
		const items = `pub struct K; pub struct J; impl J { pub fn go(&self) {} }
macro_rules! mk { ($t:ty) => { impl std::ops::Deref for $t { type Target = J; fn deref(&self) -> &J { &J } } } }`;
		expect(await run(`${items} mk!(K);`, "K.go();", "go")).toEqual(["::go"]);
	});

	it("may get a trait of std", async () => {
		const items = `pub struct K; pub trait Make { fn default() -> K; } impl Make for K { fn default() -> K { K } }
macro_rules! mk { ($t:ty) => { impl Default for $t { fn default() -> $t { K } } } }`;
		const call = "K::default();";
		expect(await run(`${items} mk!(K);`, call, "default")).toEqual([
			"::default",
		]);
	});
});

describe("a type with an impl in a body that a macro may fill", () => {
	const OWN = "macro_rules! own { () => { fn go(self) {} } }";

	it.each(
		table(`
		in a constant | const _: () = { impl K { dep::gen!(); } };
		in a function | fn chk() { impl K { dep::gen!(); } }
		in a closure | const F: fn() = || { impl K { dep::gen!(); } };
		in a method | struct Z; impl Z { fn chk() { impl K { dep::gen!(); } } }
		in a module of a body | fn chk() { mod q { use crate::K; impl K { dep::gen!(); } } }
		with a macro of the repo | ${OWN} const _: () = { impl K { own!(); } };
		with a name for one | macro_rules! own { ($n:ident) => { pub fn $n(&self) {} } } fn chk() { impl K { own! { go } } }
		behind a function | const _: () = { impl K { pub fn other(&self) {} dep::gen!(); } };
		under another name | use crate::K as Q; const _: () = { impl Q { dep::gen!(); } };
		under a name that the body gives it | const _: () = { type Q = K; impl Q { dep::gen!(); } };
		of a trait | const _: () = { impl dep::Tr for K { dep::gen!(); } };
		with an attribute of a macro | const _: () = { #[dep::methods] impl K {} };`),
	)("may get any method %s", async (_n, items) => {
		expect(await goBeside(items)).toEqual(["::go"]);
	});

	it.each(
		table(`
		the method in one for every type | impl<X> Go for X { own!(); }
		the method in one for references | impl<X> Go for &X { own!(); }`),
	)("may get %s", async (_n, impl) => {
		const go = "pub trait Go { fn go(self) where Self: Sized; }";
		const deref =
			"pub struct D; impl std::ops::Deref for D { type Target = J; fn deref(&self) -> &J { &J } }";
		const items = `${K} ${deref} ${go} ${OWN} const _: () = { ${impl} };`;
		expect(await run(items, "D.go();", "go")).toEqual(["::go"]);
	});

	it.each(
		table(`
		without a macro | const _: () = { impl K { pub fn other(&self) {} } };
		with a macro in a function | const _: () = { impl K { pub fn other(&self) { dep::gen!(); } } };
		beside a macro | const _: () = { impl K {} dep::gen!(); };
		with an attribute of rustc | const _: () = { #[allow(unused)] impl K {} };
		for another type | struct Z; const _: () = { impl Z { dep::gen!(); } };
		for a type with it inside | struct Z<X>(X); const _: () = { impl Z<K> { dep::gen!(); } };`),
	)("gets no method by one %s", async (_n, items) => {
		expect(await goBeside(items)).toEqual(["src/lib.rs::K.go"]);
	});
});

describe("a type with an impl that a macro of the repo may fill", () => {
	const RULES = `macro_rules! own { () => { pub fn other(&self) {} } }
macro_rules! gen { () => { pub fn go(&self) {} } }
macro_rules! outer { () => { gen!(); } }
macro_rules! named { ($n:ident) => { pub fn $n(&self) {} } }
macro_rules! tts { ($($t:tt)*) => { $($t)* } }
macro_rules! al { ($a:ident, $t:ty) => { type $a = $t; } }
macro_rules! imp { ($t:ty) => { impl $t { pub fn go(&self) {} } } }
macro_rules! oth { ($t:ty) => { impl $t { pub fn other(&self) {} } } }
macro_rules! size { ($t:ty) => { const _: usize = std::mem::size_of::<$t>(); } }
macro_rules! items { ($($i:item)*) => { $($i)* } }`;
	const placesOf = (items: string): string[] => [
		`${RULES} ${items}`,
		`${RULES} fn chk() { ${items} }`,
	];

	it.each(
		table(`
		that writes another method | impl K { own!(); }
		that is given another method | impl K { named!(other); }
		that hands on another method | impl K { tts! { pub fn other(&self) {} } }
		in the impl of a trait | impl Mark for K { own!(); }
		for an alias of the type | type Q = K; impl Q { own!(); }
		for an alias of a macro | al!(Q, K); impl Q { own!(); }
		for another type, by an alias of a macro | al!(Q, crate::J); impl Q { gen!(); }
		for another type, by a generic alias | type Id<X> = X; impl Id<crate::J> { gen!(); }
		for another type | impl crate::J { gen!(); }
		for a list of the type | impl Mark for [K; 2] { gen!(); }
		for a type of std with it inside | impl Mark for Vec<K> { gen!(); }
		beside an alias of a macro that writes another method for it | al!(Q, K); oth!(Q);
		beside an alias of a macro that writes no impl for it | al!(Q, K); size!(Q);
		beside an alias of a macro in items without an impl | al!(Q, K); items! { fn f(_: Q) {} }`),
	)("gets no method by one %s", async (_n, items) => {
		for (const placed of placesOf(items))
			expect(await goBeside(placed)).toEqual(["src/lib.rs::K.go"]);
	});

	it.each(
		table(`
		that writes the method | impl K { gen!(); }
		that writes it beside another one | impl K { own!(); gen!(); }
		that writes it by a second macro | impl K { outer!(); }
		that is given its name | impl K { named!(go); }
		that is given it | impl K { tts! { pub fn go(&self) {} } }
		that is given a macro which writes it | impl K { tts! { gen!(); } }
		that writes it for an alias | type Q = K; impl Q { gen!(); }
		that writes it for an alias of a macro | al!(Q, K); impl Q { gen!(); }
		that writes it for a generic alias | type Id<X> = X; impl Id<K> { gen!(); }
		that writes it for an alias of a generic alias | type Id<X> = X; type Q = Id<K>; impl Q { gen!(); }
		that writes it for an alias of a macro for an alias | type P = K; al!(Q, P); impl Q { gen!(); }
		that writes it for an alias of an alias of a macro | al!(Q, K); type R = Q; impl R { gen!(); }
		that writes it where a cfg picks between an alias and a type | items! { #[cfg(x)] type Q = K; } #[cfg(not(x))] pub struct Q; impl Q { gen!(); }
		of another crate, for an alias of a macro | al!(Q, K); impl Q { dep::gen!(); }
		of another crate, for a generic alias | type Id<X> = X; impl Id<K> { dep::gen!(); }
		that writes it for an alias of a macro that a type elsewhere is called like | al!(Q, K); imp!(Q); mod z { pub struct Q; }
		that is given an impl of an alias of a macro | al!(Q, K); items! { impl Q { pub fn go(&self) {} } }`),
	)("may get the method by one %s", async (_n, items) => {
		for (const placed of placesOf(items))
			expect(await goBeside(placed)).toEqual(["::go"]);
	});

	it("gets no method by one for a type of the same name in another module", async () => {
		const items = `${RULES} mod z { pub struct K; impl K { gen!(); dep::gen!(); } }`;
		expect(await goBeside(items)).toEqual(["src/lib.rs::K.go"]);
	});

	it.each(
		table(`
		by one that writes it | impl dyn D { gen!(); } | ::go
		by one of another crate | impl dyn D { dep::gen!(); } | ::go
		by one in the impl of an alias | type Q = dyn D; impl Q { gen!(); } | ::go
		by one in the impl of an alias with a parameter | type Id<X> = X; impl Id<dyn D> { gen!(); } | ::go
		by one in the impl of it with a marker | impl dyn D + Send { gen!(); } | ::go
		by one in the impl of it behind a marker | impl dyn Send + D { gen!(); } | ::go
		by one that has the impl of it | macro_rules! mk { () => { impl dyn D { pub fn go(&self) {} } } } mk!(); | ::go
		but not by one that has a box of it | macro_rules! mk { () => { fn go(_: Box<dyn D>, _: &dyn D) {} } } mk!(); | src/lib.rs::D.go
		by one that is given it | imp!(dyn D); | ::go
		by one that is given a path to it | imp!(dyn crate::D); | ::go
		by one that is given it with a marker | imp!(dyn D + Send); | ::go
		by one that is given it behind a marker | imp!(dyn Send + D); | ::go
		by one that is given an alias of it | type Q = dyn D; imp!(Q); | ::go
		by one that is given an alias of it with a marker | type Q = dyn D + Send; imp!(Q); | ::go
		by one in the impl of an alias of it with a marker | type Q = dyn Send + D; impl Q { gen!(); } | ::go
		by one that is given an alias with a parameter | type Id<X> = X; imp!(Id<dyn D>); | ::go
		by one that is given an alias of a macro for it | al!(Q, dyn D); imp!(Q); | ::go
		by one that is given it under another name | use crate::D as Q; imp!(dyn Q); | ::go
		by one that is given it under a second name | use crate::D as P; use P as Q; imp!(dyn Q); | ::go
		by one that is given it under another name with a marker | use crate::D as Q; imp!(dyn Send + Q); | ::go
		by one that is given an alias of it under another name | use crate::D as Q; type A = dyn Q; imp!(A); | ::go
		by one that is given it under a name of a macro | macro_rules! us { ($t:ident, $a:ident) => { use crate::$t as $a; } } us!(D, Q); imp!(dyn Q); | ::go
		by one in the impl of it under another name | use crate::D as Q; impl dyn Q { gen!(); } | ::go
		by one of another crate in the impl of it under another name | use crate::D as Q; impl dyn Q { dep::gen!(); } | ::go
		by one of another crate that is given it | dep::imp!(dyn D); | ::go
		by one of another crate that is given it under another name | use crate::D as Q; dep::imp!(dyn Q); | ::go
		but not by one that is given another under another name | use crate::E as Q; imp!(dyn Q); | src/lib.rs::D.go
		but not by one that is given another | imp!(dyn E); | src/lib.rs::D.go
		but not by one that is given it and writes another | oth!(dyn D); | src/lib.rs::D.go
		but not by one that is given it and writes no impl | size!(dyn D); | src/lib.rs::D.go
		but not by one that writes another | impl dyn D { own!(); } | src/lib.rs::D.go
		but not by one for another trait | impl dyn E { gen!(); } | src/lib.rs::D.go
		but not by one for a type of the name | mod z { pub struct D; impl D { gen!(); } } | src/lib.rs::D.go`),
	)("may get the method for a trait object, %s", async (_n, items, row) => {
		const traits =
			"pub trait D {} pub trait E {} pub trait U { fn go(&self); } impl U for dyn D { fn go(&self) {} }";
		for (const placed of placesOf(items))
			expect(
				await run(
					`${traits} ${placed}`,
					"let x: &dyn D = make(); x.go();",
					"go",
				),
			).toEqual([row]);
	});

	const FOR_OBJECT = "{ impl $t { pub fn go(&self) {} } }";
	it.each(
		table(`
		a box | (Box<$t:ty>) => # | Box<dyn D>
		a box by its path | (std::boxed::Box<$t:ty>) => # | std::boxed::Box<dyn D>
		a reference | (&$t:ty) => # | &dyn D
		a mutable reference | (&mut $t:ty) => # | &mut dyn D
		a reference with a lifetime | (&'static $t:ty) => # | &'static dyn D
		a reference with any lifetime | (&$l:lifetime $t:ty) => # | &'static dyn D
		a pointer | (*const $t:ty) => # | *const dyn D
		a box in a list | ($(Box<$t:ty>),*) => { $(impl $t { pub fn go(&self) {} })* } | Box<dyn D>
		a box of its name | (Box<dyn $n:ident>) => { impl dyn $n { pub fn go(&self) {} } } | Box<dyn D>
		a box as tokens | ($b:tt $l:tt $t:ty > ) => # | Box<dyn D>
		a reference as a token | ($r:tt $t:ty) => # | &dyn D
		tokens one by one | ($($r:tt)? ; $($t:tt),*) => { impl $($t)* { pub fn go(&self) {} } } | ; dyn, D
		a word and the rest | ($b:ident $($t:tt)*) => { impl Id $($t)* { pub fn go(&self) {} } } | Box<dyn D>
		a box in one of two rules | ($a:ident) => {}; (Box<$t:ty>) => # | Box<dyn D>`),
	)(
		"may get the method for a trait object that rules take out of %s",
		async (_n, rule, given) => {
			const rules = `type Id<X> = X; macro_rules! un { ${rule.replaceAll("#", FOR_OBJECT)} }`;
			const traits =
				"pub trait D {} pub trait U { fn go(&self); } impl U for dyn D { fn go(&self) {} }";
			const call = "let x: &'static dyn D = make(); x.go();";
			for (const items of [
				`un!(${given});`,
				`macro_rules! two { ($($t:tt)*) => { un!($($t)*); } } two!(${given});`,
			])
				expect(await run(`${traits} ${rules} ${items}`, call, "go")).toEqual([
					"::go",
				]);
		},
	);

	it.each(
		table(`
		by rules that name it | macro_rules! mk { () => { un!(Box<dyn D>); } } mk!(); | ::go
		by rules that hand it to a macro that they are given | macro_rules! mk { ($m:ident) => { $m!(Box<dyn D>); } } mk!(un); | ::go
		by a macro that it is given | macro_rules! run { ($m:ident $($t:tt)*) => { $m!($($t)*); } } run!(un Box<dyn D>); | ::go
		by one that writes the word dyn | macro_rules! mk { ($n:ident) => { impl dyn $n { gen!(); } } } mk!(D); | ::go
		by one that writes the word dyn in front of a path | macro_rules! mk { ($($n:ident)::+) => { impl dyn $($n)::+ { gen!(); } } } mk!(crate::D); | ::go
		but not by one that writes the word dyn for another | macro_rules! mk { ($n:ident) => { impl dyn $n { gen!(); } } } mk!(E); | src/lib.rs::D.go
		but not by one that writes the word dyn in front of its own | pub mod n { pub trait O {} } macro_rules! mk { ($n:ident) => { impl dyn $crate::n::O { gen!(); } } } mk!(D); | src/lib.rs::D.go
		by a renamed one | use un as v; v!(Box<dyn D>); | ::go
		by one that hands it to another crate | macro_rules! mk { (Box<$t:ty>) => { dep::mk!($t); } } mk!(Box<dyn D>); | ::go
		by one that hands the trait to one which writes the word dyn | macro_rules! mk { ($n:ident) => { impl dyn $n { gen!(); } } } macro_rules! two { () => { mk!(D); } } two!(); | ::go
		but not by rules that name the trait beside a box that they take apart | macro_rules! mk { (Box<$t:ty>) => { impl D for Box<$t> { gen!(); } } } mk!(Box<K>); | src/lib.rs::D.go
		but not in one that takes the whole box | macro_rules! mk { ($t:ty) => { impl Mark for $t { gen!(); } } } mk!(Box<dyn D>); | src/lib.rs::D.go
		but not in one that hands on the whole box | macro_rules! mk { ($t:ty) => { impl Mark for $t { gen!(); } } } macro_rules! two { ($t:ty) => { mk!($t); } } two!(&'static dyn D); | src/lib.rs::D.go
		but not in items | items! { pub fn go(_: &dyn D, _: Box<dyn D>) {} } | src/lib.rs::D.go
		but not in tokens that stay as they are | tts! { pub fn go(_: &dyn D, _: Box<dyn D>) {} } | src/lib.rs::D.go`),
	)(
		"may get the method for a trait object in a box, %s",
		async (_n, items, row) => {
			const traits =
				"pub trait Mark {} pub trait D {} pub trait U { fn go(&self); } impl U for dyn D { fn go(&self) {} }";
			const un = `macro_rules! un { (Box<$t:ty>) => ${FOR_OBJECT} }`;
			const call = "let x: &dyn D = make(); x.go();";
			expect(
				await run(`${traits} ${RULES} ${un} ${items}`, call, "go"),
			).toEqual([row]);
		},
	);

	it.each(
		table(`
		it is given | dep::imp!(dyn D); | ::go
		it is given with a marker | dep::imp!(dyn D + Send); | ::go
		it is given by an alias | type Q = dyn D; dep::imp!(Q); | ::go
		it is given by an alias with a parameter | type Id<X: ?Sized> = X; dep::imp!(Id<dyn D>); | ::go
		a box of it is given | dep::lazy! { static ref X: Box<dyn D> = make(); } | src/lib.rs::U.go
		a list of boxes of it is given | dep::lazy! { static ref X: Vec<Arc<Mutex<dyn D>>> = Mutex::<dyn D>::all(); } | src/lib.rs::U.go
		a reference to it is given | dep::lazy! { static ref X: &'static dyn D = make::<&mut dyn D>(); } | src/lib.rs::U.go
		another is given | dep::imp!(dyn E); | src/lib.rs::U.go`),
	)(
		"may get a method from a macro of another crate that %s",
		async (_n, items, row) => {
			const traits =
				"pub trait D { fn own(&self); } pub trait E {} pub trait U { fn go(&self) {} } impl U for dyn D {}";
			const at = (name: string): Promise<string[]> =>
				run(`${traits} ${items}`, `let x: &dyn D = make(); x.${name}();`, name);
			expect(await at("go")).toEqual([row]);
			// One more with the name of a method of the trait itself could not be called.
			expect(await at("own")).toEqual(["src/lib.rs::D.own+trait"]);
		},
	);

	it.each(["dyn D", "dyn D + Send", "dyn Send + D"])(
		"is not the trait for a macro that is given an alias of the object %s",
		async (object) => {
			const items = `${RULES} pub trait D { fn go(&self); } pub struct K; impl D for K { fn go(&self) {} } type Q = ${object}; imp!(Q);`;
			const call = "let x: Box<K> = make(); x.go();";
			expect(await run(items, call, "go")).toEqual(["src/lib.rs::K.go"]);
		},
	);

	it("may get another method of the trait by one", async () => {
		const items = `${RULES} pub struct K; pub trait T { fn go(&self) {} fn other(&self) {} } impl T for K { own!(); }`;
		expect(await run(items, "K.go();", "go")).toEqual(["src/lib.rs::T.go"]);
		expect(await run(items, "K.other();", "other")).toEqual(["::other"]);
	});
});

describe("a method of a trait object beside a macro", () => {
	const OBJECT =
		"trait D{} trait U {fn go(&self);} impl U for dyn D {fn go(&self){}} fn run(x:&'static dyn D){x.go()}";
	const GO = "{fn go(&self){}}";
	/** What the call runs beside `items`, where a `#` of its own is the body of an `impl`. */
	const goBesideObject = (items: string): Promise<string[]> =>
		callsOf(
			{
				"Cargo.toml": MANIFEST,
				"src/lib.rs": `${OBJECT} ${items.replace(/ #(?![![])/gu, ` ${GO}`)}`,
			},
			"src/lib.rs::run",
			"go",
		);

	it.each(
		table(`
		the word dyn | macro_rules! mk { ($d:ident) => { impl $d D # } } mk!(dyn);
		the word dyn in a body | macro_rules! mk { ($d:ident) => { impl $d D # } } fn b() { mk!(dyn); }
		the word dyn in an expression | macro_rules! mk { ($d:ident) => { { impl $d D # 1u8 } } } fn b() { println!("{}", mk!(dyn)); }
		the word dyn and the method | macro_rules! mk { ($t:ident => $d:ident $n:ident) => { impl $d $t { fn $n(&self) {} } } } mk!(D => dyn go);
		the word dyn for a trait by its path | macro_rules! mk { ($d:ident) => { impl $d crate::D # } } mk!(dyn);
		the word dyn for a raw name | macro_rules! mk { ($d:ident) => { impl $d r#D # } } mk!(dyn);
		the word dyn for another name of the trait | use D as Z; macro_rules! mk { ($d:ident) => { impl $d Z # } } mk!(dyn);
		the word dyn for any lifetime | macro_rules! mk { ($d:ident) => { impl $d for<'a> D # } } mk!(dyn);
		the word dyn as a token | macro_rules! mk { ($d:tt) => { impl $d D # } } mk!(dyn);
		both words | macro_rules! mk { ($a:ident $b:ident) => { impl $a $b # } } mk!(dyn D);
		both words in groups of its rules | macro_rules! mk { ($t:ty) => { impl ((($t))) # } } mk!((dyn D));
		both words in a list | macro_rules! mk { ($($a:ident $b:ident),*) => { $(impl $a $b #)* } } mk!(dyn E, dyn D);
		the word dyn by a second macro | macro_rules! mk { ($d:ident) => { impl $d D # } } macro_rules! b { ($($t:tt)*) => { mk!($($t)*); } } macro_rules! a { () => { b!(dyn); } } a!();
		the word dyn by itself | macro_rules! mk { (@ $d:ident) => { impl $d D # }; ($($t:tt)*) => { mk!(@ $($t)*); } } mk!(dyn);
		the word dyn for its second rule | macro_rules! mk { (x $d:ident) => { impl $d E # }; ($d:ident y) => { impl $d D # }; } mk!(dyn y);
		the word dyn for a macro that it writes | macro_rules! def { ($d:ident) => { macro_rules! mk { () => { impl $d D # } } } } def!(dyn); mk!();
		the word dyn by another crate | macro_rules! mk { ($d:ident) => { impl $d D # } } dep::run!(mk dyn);
		the word impl by another crate | macro_rules! mk { ($i:ident, [$($d:tt)*]) => { $i $($d)* D # } } dep::run!(mk impl, [dyn]);
		both words by one that another crate runs | macro_rules! mk { ([$($d:tt)*]) => { $($d)* D # } } macro_rules! two { ($m:ident) => { $m!([impl dyn]); } } dep::run!(two mk);
		the trait by one that another crate runs | macro_rules! mk { ($t:tt) => { impl (dyn $t) # } } macro_rules! two { ($m:ident) => { $m!(D); } } dep::run!(two mk);`),
	)("may be another one where the macro is given %s", async (_n, items) => {
		expect(await goBesideObject(items)).toEqual(["::go"]);
	});

	it.each(
		table(`
		$t:ty | Box<(dyn D)>
		$t:ty | Box<dyn D>
		$t:ty | r#Box<dyn D>
		$t:ty | Box<((dyn D + Send))>
		$t:ty | &'static (dyn D)
		$t:ty | &'static (dyn D + Send)
		$t:ty | *const (dyn D + Send)
		$t:ty | [&'static dyn D; 1]
		$t:ty | dyn E
		$($t:tt)* | Box<(dyn D)>`),
	)("stays the same where %s of an impl is %s", async (matcher, given) => {
		const type = matcher.startsWith("$(") ? "$($t)*" : "$t";
		const rules = `trait E {} trait Mark {fn go(&self);} macro_rules! mk { (${matcher}) => { impl Mark for ${type} # } }`;
		for (const items of [
			`mk!(${given});`,
			`fn b() { mk!(${given}); }`,
			`macro_rules! two { ($($u:tt)*) => { mk!($($u)*); } } two!(${given});`,
		])
			expect(await goBesideObject(`${rules} ${items}`)).toEqual([
				"src/lib.rs::D.go",
			]);
	});

	it.each(
		table(`
		an item with a group | macro_rules! items { ($($i:item)*) => { $($i)* } } items! { pub fn go(_: &(dyn D + Send)) {} }
		tokens with a group | macro_rules! tts { ($($t:tt)*) => { $($t)* } } tts! { pub fn go(_: &(dyn D + Send)) {} }
		the word dyn for a rule that names another trait | trait E {} macro_rules! mk { (x $d:ident) => { impl $d E # }; ($d:ident y) => { impl $d D # }; } mk!(x dyn);
		the word dyn for another method | macro_rules! mk { ($d:ident) => { impl $d D { fn other(&self) {} } } } mk!(dyn);
		a function type with a lifetime beside a box | trait M { fn go(&self); } macro_rules! mk { ($t:ty, $u:ty) => { impl M for ($t, $u) # } } mk!(for<'a> fn(&'a u8), Box<dyn D>);
		an object with a lifetime beside a box | trait T<'a, A> {} trait M { fn go(&self); } macro_rules! mk { ($t:ty, $u:ty) => { impl M for (Box<$t>, $u) # } } mk!(dyn for<'a> T<'a, u8>, Box<dyn D>);
		an impl with a constant beside a box | trait T<const N: u8> {} trait M { fn go(&self); } macro_rules! items { ($($i:item)*) => { $($i)* } } items! { impl T<{ 1 }> for u8 {} impl M for Box<dyn D> # }
		an impl with a lifetime as a type | trait T<'a, A: ?Sized> {} macro_rules! mk { ($e:expr, $t:ty) => { mod q { use super::*; fn go(_: $t) {} } } } fn b() { mk!(1, impl for<'a> T<'a, dyn D>); }
		a sum with a lifetime as a type | trait T<'a, A: ?Sized> {} macro_rules! mk { ($e:expr, $t:ty) => { mod q { use super::*; fn go(_: $t) {} } } } fn b() { mk!(1, impl Send + for<'a> T<'a, dyn D>); }
		another object with a bound | trait E {} struct Z; impl D for Z {} macro_rules! mk { ($t:ty) => { impl $t where Z: D # } } mk!(dyn E);`),
	)("stays the same where the macro is given %s", async (_n, items) => {
		expect(await goBesideObject(items)).toEqual(["src/lib.rs::D.go"]);
	});

	it.each(
		table(`
		an alias | type Box<T> = T;
		an alias of another module | mod o { pub type Box<T> = T; } use o::Box;
		another name of an alias | mod o { pub type Id<T> = T; } use o::Id as Box;
		an alias of a macro | macro_rules! al { ($n:ident) => { type $n<T> = T; } } al!(Box);`),
	)("may be another one where Box is %s", async (_n, items) => {
		const rules = "macro_rules! mk { ($t:ty) => { impl $t # } }";
		for (const call of [
			"mk!(Box<dyn D>);",
			"dep::items! { impl Box<dyn D> # }",
		])
			expect(await goBesideObject(`${items} ${rules} ${call}`)).toEqual([
				"::go",
			]);
	});

	it("may be the one of a macro that an included file calls", async () => {
		const source = `pub trait D {} pub trait U { fn go(&self); } impl U for dyn D { fn go(&self) {} }
macro_rules! mk { () => { impl dyn D { fn go(&self) {} } } } include!("t.in"); pub fn run(x: &'static dyn D) { x.go(); }`;
		const files = { "src/lib.rs": source, "src/t.in": "mk!();" };
		expect(await callsOf(files, "src/lib.rs::run", "go")).toEqual(["::go"]);
	});

	it.each(
		table(`
		the word dyn by a second one | macro_rules! mk { ($d:ident) => { impl $d D # } } macro_rules! mk0 { () => { mk!(dyn); } } | ::go
		the word dyn by a second one, beside another crate | macro_rules! mk { ($d:ident) => { dep::none!(); impl $d D # } } macro_rules! mk0 { () => { mk!(dyn); } } | ::go
		the object by a second one, beside another crate | macro_rules! mk { ($t:ty) => { dep::none!(); impl $t # } } macro_rules! mk0 { () => { mk!(dyn D); } } | ::go
		both words by two others, beside another crate | macro_rules! mk { ($d:ident $t:ident) => { dep::none!(); impl $d $t # } } macro_rules! a { ($d:ident) => { mk!($d D); } } macro_rules! mk0 { () => { a!(dyn); } } | ::go
		the word dyn by one that is given its name | macro_rules! mk { ($d:ident) => { dep::none!(); impl $d D # } } macro_rules! mk0 { ($m:ident) => { $m!(dyn); } } | ::go
		the word dyn for another trait, beside another crate | trait E {} macro_rules! mk { ($d:ident) => { dep::none!(); impl $d E # } } macro_rules! mk0 { () => { mk!(dyn); } } | src/lib.rs::D.go`),
	)(
		"beside a file that is not read, where a macro is given %s",
		async (_n, items, row) => {
			expect(await goBesideObject(`${items} include!("t.in");`)).toEqual([row]);
		},
	);

	it.each(
		table(`
		two lifetimes | trait D<'a,'b>{} | dyn for<'a,'b> D<'a,'b>
		one lifetime | trait D<'a>{} | dyn for<'a> D<'a>
		two types | trait D<A,B>{} | dyn D<u8,u8>
		a list of types | trait D<A,B>{} | dyn D<(u8,u8),[u8;2]>
		a constant | trait D<const N:usize,const M:usize>{} | dyn D<{ 1 },{ 2 }>
		a type of its own | trait D{type A; type B;} | dyn D<A=u8,B=u8>
		a marker in front | trait D<A,B>{} | dyn Send+D<u8,u8>
		parentheses | trait D<A,B>{} | (dyn (D<u8,u8>)+Send)`),
	)(
		"may be another one where a macro writes an impl for one with %s",
		async (_n, trait, object) => {
			const type = object.startsWith("(") ? object : `(${object})`;
			const shown = `${trait} trait U{fn go(&self);} impl U for ${object}{fn go(&self){}} fn run(x:&'static ${type}){x.go()}`;
			for (const mk of [
				`macro_rules! mk {()=>{impl ${object}{fn go(&self){}}}} mk!();`,
				`macro_rules! mk {($t:ty)=>{impl $t{fn go(&self){}}}} mk!(${object});`,
				`dep::mk!(${object});`,
			])
				expect(
					await callsOf(
						{ "src/lib.rs": `${shown} ${mk}` },
						"src/lib.rs::run",
						"go",
					),
				).toEqual(["::go"]);
		},
	);

	it.each(
		table(`
		in a box | Box<dyn for<'a,'b> D<'a,'b>>
		behind a reference | &'static dyn for<'a,'b> D<'a,'b>
		behind another one | dyn for<'a,'b> E<'a,'b>, Box<dyn for<'a,'b> D<'a,'b>>
		in a list | K, Box<dyn for<'a,'b> D<'a,'b>>, K`),
	)(
		"stays the same where a macro is given one with two lifetimes %s",
		async (_n, given) => {
			const items =
				"struct K; trait D<'a,'b>{} trait E<'a,'b>{} trait Mark{fn go(&self);} trait U{fn go(&self);} impl U for dyn for<'a,'b> D<'a,'b>{fn go(&self){}} fn run(x:&'static dyn for<'a,'b> D<'a,'b>){x.go()}";
			const mk =
				"macro_rules! mk {($($t:ty),*)=>{$(impl Mark for $t{fn go(&self){}})*}}";
			const files = { "src/lib.rs": `${items} ${mk} mk!(${given});` };
			expect(await callsOf(files, "src/lib.rs::run", "go")).toEqual([
				"src/lib.rs::D.go",
			]);
		},
	);

	const HELD = "macro_rules! mk { () => {{ impl dyn D # true }} }";
	const HELD_BY_WORD =
		"macro_rules! mk { ($d:ident) => {{ impl $d D # true }} }";
	const HELD_BY_TYPE = "macro_rules! mk { ($t:ty) => {{ impl $t # true }} }";
	it.each(
		table(`
		the guard of matches | ${HELD} pub fn b() -> bool { matches!(1u8, _ if mk!()) }
		such a guard in an assertion | ${HELD} pub fn b() { assert!(matches!(1u8, _ if mk!())); }
		such a guard in another one | ${HELD} pub fn b() -> bool { matches!(1u8, _ if matches!(2u8, _ if mk!())) }
		such a guard, with the word dyn | ${HELD_BY_WORD} pub fn b() -> bool { matches!(1u8, _ if mk!(dyn)) }
		such a guard, with the object | ${HELD_BY_TYPE} pub fn b() -> bool { matches!(1u8, _ if mk!(dyn D)) }
		such a guard, by a second macro | ${HELD} macro_rules! two { () => { mk!() } } pub fn b() -> bool { matches!(1u8, _ if two!()) }
		such a guard, by another name | ${HELD} use mk as other; pub fn b() -> bool { matches!(1u8, _ if other!()) }
		such a guard, by another crate | ${HELD} pub fn b() -> bool { matches!(1u8, _ if dep::run!(mk)) }
		such a guard, without a macro | pub fn b() -> bool { matches!(1u8, _ if { impl dyn D # true }) }
		an argument of another crate | ${HELD} pub fn b() -> bool { dep::run!(mk!()) }
		an argument of another crate, with the word dyn | ${HELD_BY_WORD} pub fn b() -> bool { dep::run!(mk!(dyn)) }
		an argument of another crate, with the object | ${HELD_BY_TYPE} pub fn b() -> bool { dep::run!(mk!(dyn D)) }
		an argument of another crate, by another name | ${HELD} use mk as other; pub fn b() -> bool { dep::run!(other) }
		a static of a thread | ${HELD} thread_local! { static X: bool = mk!(); }
		an argument that is pinned | ${HELD} pub fn b() { std::pin::pin!(mk!()); }
		a text | ${HELD} pub fn b() { println!("{}", mk!()); }
		an attribute of another crate | ${HELD} #[dep::run(mk)] pub struct Z;
		an inner attribute | ${HELD} mod z { #![dep::run(mk)] }
		an attribute under a cfg | ${HELD} #[cfg_attr(x, dep::run(mk))] pub struct Z;
		code that does not parse | ${HELD} fn broken( { mk!() }
		the type arguments of a pattern | macro_rules! mk { () => {{ impl dyn D # 1u8 }} } pub struct K<const N: u8> { a: u8 } pub fn b() { let K::<{ mk!() }> { a: _a } = K::<1> { a: 1 }; }
		such arguments, with the word dyn | macro_rules! mk { ($d:ident) => {{ impl $d D # 1u8 }} } pub struct K<const N: u8> { a: u8 } pub fn b(k: K<1>) { let K::<{ mk!(dyn) }> { a: _a } = k; }
		such arguments, with the object | macro_rules! mk { ($t:ty) => {{ impl $t # 1u8 }} } pub struct K<const N: u8> { a: u8 } pub fn b(k: K<1>) { let K::<{ mk!(dyn D) }> { a: _a } = k; }
		such arguments, in a match | macro_rules! mk { () => {{ impl dyn D # 1u8 }} } pub struct K<const N: u8> { a: u8 } pub fn b(k: K<1>) { match k { K::<{ mk!() }> { .. } => {} } }
		such arguments, in a pattern in another one | macro_rules! mk { () => {{ impl dyn D # 1u8 }} } pub struct K<const N: u8> { a: u8 } pub struct L { k: K<1> } pub fn b(l: L) { let L { k: K::<{ mk!() }> { a: _a } } = l; }
		such arguments, in a parameter | macro_rules! mk { () => {{ impl dyn D # 1u8 }} } pub struct K<const N: u8> { a: u8 } pub fn b(K::<{ mk!() }> { a: _a }: K<1>) {}
		such arguments, without a macro | pub struct K<const N: u8> { a: u8 } pub fn b(k: K<1>) { let K::<{ impl dyn D # 1u8 }> { a: _a } = k; }`),
	)("may be the one of a macro that runs in %s", async (_n, items) => {
		expect(await goBesideObject(items)).toEqual(["::go"]);
	});

	it.each(
		table(`
		a guard without the macro | ${HELD} pub fn b(k: u8) -> bool { matches!(1u8, 1 if k > 1) }
		a guard with another one | ${HELD} macro_rules! yes { () => { true } } pub fn b() -> bool { matches!(1u8, _ if yes!()) }
		a guard with one for another trait | trait E {} macro_rules! mk { () => {{ impl dyn E # true }} } pub fn b() -> bool { matches!(1u8, _ if mk!()) }
		the type arguments of a pattern with another macro | ${HELD} macro_rules! one { () => { 1u8 } } pub struct K<const N: u8> { a: u8 } pub fn b(k: K<1>) { let K::<{ one!() }> { a: _a } = k; }
		the type arguments of a pattern with the object | pub struct K<T: ?Sized> { a: u8, t: Box<T> } pub fn b(k: K<dyn D>) { let K::<dyn D> { a: _a, t: _t } = k; }
		a pattern with the trait | mod n { pub const D: u8 = 1; } pub fn b() -> bool { matches!(1u8, n::D) }
		an attribute of another crate | ${HELD} #[dep::run(two)] pub struct Z;`),
	)("stays the same beside %s", async (_n, items) => {
		expect(await goBesideObject(items)).toEqual(["src/lib.rs::D.go"]);
	});
});

describe("an impl of a trait that a macro may fill", () => {
	const ITEMS = `pub struct X; impl X { pub fn go(&self) {} pub fn new() {} }
pub struct Y; pub trait U { fn go(&self) {} fn hit(&self) {} fn new() {} } impl U for Y {}
pub struct R<A>(A); pub struct D<A> { a: A } impl<A> D<R<A>> { pub fn go(&self) {} pub fn mk(a: A) {} }
pub trait T { fn go(&self); fn more(&self) {} }
pub trait V: Sized { fn go(self); }
pub trait N { fn new(); }
pub trait O {} pub trait P { fn go(&self) {} } impl P for dyn O {}
macro_rules! own { () => { fn go(&self) {} } }
macro_rules! own_more { () => { fn go(&self) {} fn more(&self) {} } }`;
	const D_GO = "let d = D { a: R(1u8) }; d.go();";
	const D_OF_R = "let d: D<R<u8>> = make(); d.go();";
	const OBJECT = "let o: &dyn O = make(); o.go();";
	const D_OF_U8 = "let mut d = D { a: 1u8 }; (&mut d).go();";

	it.each<[string, string, string]>([
		["impl<A> dep::T for &mut D<A> { dep::gen!(); }", "D::mk(1u8);", "D.mk"],
		["impl<A> dep::T for D<A> { dep::gen!(); }", "D::mk(1u8);", "D.mk"],
		["impl<A> T for &mut D<A> { dep::gen!(); }", "D::mk(1u8);", "D.mk"],
		["impl<A> T for D<A> { dep::gen!(); }", "D::mk(1u8);", "D.mk"],
		["impl<A> dep::T for &mut D<A> { dep::gen!(); }", D_GO, "D.go"],
		["impl<A> T for D<A> { dep::gen!(); }", D_OF_R, "D.go"],
		["impl T for X { dep::gen!(); }", "X.go();", "X.go"],
		["impl T for &X { dep::gen!(); }", "(&mut X).go();", "X.go"],
		["impl V for &X { dep::gen!(); }", "X.go();", "X.go"],
		["impl N for X { dep::gen!(); }", "X::new();", "X.new"],
		["impl dep::T for Y { dep::gen!(); }", "Y.go();", "U.go"],
		["impl N for &Y { dep::gen!(); }", "Y::new();", "U.new"],
		// A second `new` in scope would make the call ambiguous.
		["use dep::W; impl W for Y { dep::gen!(); }", "Y::new();", "U.new"],
		["impl N for Y { dep::gen!(); }", "Y.go();", "U.go"],
		["impl T for Y { dep::gen!(); }", "Y.hit();", "U.hit"],
		["impl Iterator for Y { dep::gen!(); }", "Y.hit();", "U.hit"],
		["impl T for Y { fn go(&self) {} dep::gen!(); }", "T::go(&Y);", "Y.go"],
		["impl T for u8 { own!(); }", "1u8.more();", "T.more"],
		["impl T for X { own!(); }", "X.more();", "T.more"],
		["impl N for dyn O { dep::gen!(); }", OBJECT, "P.go"],
	])(
		"leaves the type what it has without it: %s %s",
		async (impl, call, to) => {
			const name = to.split(".")[1];
			expect(await run(`${ITEMS} ${impl}`, call, name)).toEqual([
				`src/lib.rs::${to}`,
			]);
		},
	);

	it.each<[string, string, string]>([
		["impl T for u8 { dep::gen!(); }", "1u8.go();", "go"],
		["impl T for u8 { dep::gen!(); }", "1u8.more();", "more"],
		["impl T for u8 { own_more!(); }", "1u8.more();", "more"],
		["impl T for Vec<u8> { dep::gen!(); }", "vec![1u8].more();", "more"],
		["impl<A> T for A { dep::gen!(); }", "1u8.more();", "more"],
		["impl T for X { dep::gen!(); }", "X.more();", "more"],
		["impl T for X { dep::gen!(); }", "<X as T>::more(&X);", "more"],
		["impl T for X { own_more!(); }", "X.more();", "more"],
		["impl T for X { fn go(&self) {} dep::gen!(); }", "X.more();", "more"],
		// rustc takes a method on the value itself in front of one on a reference to it.
		["impl V for X { dep::gen!(); }", "X.go();", "go"],
		["impl V for &mut X { dep::gen!(); }", "(&mut X).go();", "go"],
		["impl T for &mut X { dep::gen!(); }", "(&mut X).go();", "go"],
		["impl<A> T for D<A> { dep::gen!(); }", D_OF_U8, "go"],
		["impl<A> T for &mut D<A> { dep::gen!(); }", D_OF_U8, "go"],
		["type Q = X; impl V for Q { dep::gen!(); }", "X.go();", "go"],
		[
			"impl T for dyn O { dep::gen!(); }",
			"let o: &dyn O = make(); o.more();",
			"more",
		],
		["trait S { dep::gen!(); } impl S for Y { dep::gen!(); }", "Y.go();", "go"],
		["impl Iterator for X { dep::gen!(); }", "X.next();", "next"],
		["impl Default for Y { dep::gen!(); }", "Y::default();", "default"],
		["use dep::*; impl dep::T for Y { dep::gen!(); }", "Y.go();", "go"],
		["use dep::W; impl W for X { dep::gen!(); }", "X.other();", "other"],
		["use dep::W; impl W for Y { dep::gen!(); }", "Y.go();", "go"],
	])(
		"may bring what it leaves to the trait: %s %s",
		async (impl, call, name) => {
			const functions =
				"pub trait Z { fn next(&self) {} fn default() {} fn other(&self) {} }";
			expect(await run(`${ITEMS} ${functions} ${impl}`, call, name)).toEqual([
				`::${name}`,
			]);
		},
	);

	it.each<[string, string, string]>([
		["use dep::W; impl W for X { dep::gen!(); }", "dep::make().len();", "len"],
		[
			"use dep::W; impl W for dep::Q { dep::gen!(); }",
			"vec![1u8].len();",
			"len",
		],
		["use dep::W; impl W for dep::Q { dep::gen!(); }", "dep::Q.len();", "len"],
		[
			"use crate::no::{W, Q}; impl W for Q { dep::gen!(); }",
			"1u8.pow(2);",
			"pow",
		],
		[
			"use crate::no::{W, Q}; impl W for Q { tts! { fn a(&self) { self.x.len(); } } }",
			"let v: Vec<u8> = make(); v.len();",
			"len",
		],
	])(
		"brings nothing to a value from outside where the repo has no such function: %s %s",
		async (impl, call, name) => {
			const tts = "macro_rules! tts { ($($t:tt)*) => { $($t)* } }";
			expect(await run(`${ITEMS} ${tts} ${impl}`, call, name)).toEqual([
				"none",
			]);
		},
	);

	it.each<[string, string]>([
		["fn go(&self) { self.x.more(); }", "src/lib.rs::T.more"],
		[
			"fn go() -> [u8; 2] { D::more(); dep::more::<u8>() }",
			"src/lib.rs::T.more",
		],
		[
			"fn go(&self) { if b { c.more::<u8>(1); } } fn d();",
			"src/lib.rs::T.more",
		],
		["fn go(&self) { more(); }", "src/lib.rs::T.more"],
		["fn go(&self) { crate::more(); }", "src/lib.rs::T.more"],
		["fn go(&self) { let f = more; f(); }", "src/lib.rs::T.more"],
		["fn go(&self) { cfg!(more); }", "src/lib.rs::T.more"],
		["fn go(&self); self.x.more()", "src/lib.rs::T.more"],
		["self.more() => { self.more() }", "src/lib.rs::T.more"],
		["fn(self) { self.more() }", "src/lib.rs::T.more"],
		["fn go(&self) { self.x.more(); } fn more(&self) {}", "::more"],
		["fn go(&self) {} fn /* it */ r#more(&self) {}", "::more"],
	])(
		"may bring what it is given, but not what a function there calls: %s",
		async (given, to) => {
			const cfg = "macro_rules! cfg { ($($i:item)*) => { $($i)* } }";
			const items = `${ITEMS} ${cfg} impl T for u8 { cfg! { ${given} } }`;
			expect(await run(items, "1u8.more();", "more")).toEqual([to]);
		},
	);

	it.each([
		[
			"that hands on items",
			"($i:item) => { inner!($i); }",
			"src/lib.rs::T.more",
		],
		[
			"that names one from there",
			"(fn $n:ident() { D::$m:ident() }) => { fn $m(&self) {} }",
			"::more",
		],
		[
			"that has another one name it",
			"(fn $n:ident() { D::$m:ident() }) => { inner!($m); }",
			"::more",
		],
	])(
		"may bring a method with the name of what a function there calls by one %s",
		async (_n, rule, to) => {
			const inner = to.startsWith("::")
				? "macro_rules! inner { ($m:ident) => { fn $m(&self) {} } }"
				: "macro_rules! inner { ($i:item) => { #[cfg(test)] $i } }";
			const items = `${ITEMS} ${inner} macro_rules! mk { ${rule} } impl T for u8 { mk!(fn go() { D::more() }); }`;
			expect(await run(items, "1u8.more();", "more")).toEqual([to]);
		},
	);

	const DEREF =
		"pub struct J; impl J { pub fn go(&self) {} } pub struct K; impl std::ops::Deref for K { type Target = J; fn deref(&self) -> &J { &J } }";
	const WRITE = "macro_rules! w { ($m:ident) => { pub fn $m(&self) {} } }";
	const RENAMED = `mod q { ${WRITE} pub(crate) use w; pub(crate) use w as v; }`;

	it.each(
		table(`
		fn and a call on a value | ($k:tt $n:ident(&$s:ident) { $r:ident.$m:ident() }) => { pub $k $m(&self) {} } | fn a(&self) { J.go() }
		fn as a name | ($k:ident $r:ident.$m:ident) => { pub $k $m(&self) {} } | fn J.go
		fn and the parameters | ($k:tt $p:tt $r:ident.$m:ident) => { pub $k $m $p {} } | fn (&self) J.go
		fn and type arguments | ($k:tt $r:ident.$m:ident) => { pub $k $m<A: Copy>(&self) {} } | fn J.go
		fn and all behind the name | ($k:tt $r:ident.$m:ident $($p:tt)*) => { pub $k $m $($p)* } | fn J.go (&self) {}
		the tokens in front of the name | ([$($k:tt)*] $r:ident.$m:ident) => { $($k)* $m(&self) {} } | [pub fn] J.go
		what may stand between | ($k:tt $($x:literal)? ; $m:tt) => { pub $k $($x)? $m(&self) {} } | fn; go
		many names | ($k:tt $($r:ident.$m:ident),*) => { $(pub $k $m(&self) {})* } | fn J.go, J.other
		pairs | ($($k:tt = $m:tt),*) => { $($k $m)* } | fn = go, (&self) = {}
		a list | ($($k:tt),*) => { $($k)* } | pub, fn, go, (&self), {}
		the name in front | ($m:tt $k:tt $($r:tt)*) => { pub $k $m $($r)* } | go fn (&self) {}
		two groups | ([$($a:tt)*] [$($b:tt)*]) => { $($a)* $($b)* } | [pub fn] [go(&self) {}]
		one that hands it on | ($r:ident.$m:ident) => { q::w!($m); } | J.go
		one that hands it on to a renamed macro | ($r:ident.$m:ident) => { q::v!($m); } | J.go`),
	)("may name a method by %s", async (_n, rule, given) => {
		const items = `${DEREF} ${RENAMED} macro_rules! mk { ${rule} } impl K { mk!(${given}); }`;
		expect(await run(items, "K.go();", "go")).toEqual(["::go"]);
	});

	it.each(
		table(`
		in an expression | ($e:expr) => { fn a(&self) { $e; } } | go()
		in a block | ($b:block) => { fn a(&self) $b } | { go(); }
		with the visibility | ($v:vis $b:block) => { $v fn a(&self) $b } | pub { go(); }
		behind a type | ($r:ty, $e:expr) => { fn a(&self) { let x: $r = $e; } } | (), go()
		behind an attribute | ($(#[$m:meta])* $e:expr) => { $(#[$m])* fn a(&self) { $e } } | #[inline] go()
		in what is handed on | ($($t:tt)*) => { inner!($($t)*); } | fn a(&self) { go(); }`),
	)("names no method by a call %s", async (_n, rule, given) => {
		const inner = "macro_rules! inner { ($i:item) => { $i } }";
		const items = `${DEREF} ${RENAMED} ${inner} macro_rules! mk { ${rule} } impl K { mk!(${given}); }`;
		expect(await run(items, "K.go();", "go")).toEqual(["src/lib.rs::J.go"]);
	});

	const READ = "1.0.228";
	const TAKER = "serde::Deserializer";
	it.each<[string, string, string, string, string]>([
		[READ, TAKER, "X", "let x = X; x.go();", "X.go"],
		[READ, TAKER, "X", "let x: Box<X> = make(); x.go();", "X.go"],
		[READ, "serde::de::Deserializer", "X", "X.go();", "X.go"],
		[READ, "serde::Deserializer as Other", "X", "X.go();", "X.go"],
		[READ, TAKER, "Y", "Y.go();", "U.go"],
		[READ, TAKER, "&mut Y", "(&mut Y).go();", "U.go"],
		[READ, "serde::ser::SerializeMap", "Y", "Y.end();", "::end"],
		// Only the methods that take `self` were read.
		[READ, "serde::Deserialize", "Y", "Y::take();", "::take"],
		[READ, "serde::Unlisted", "X", "X.go();", "::go"],
		["1.999.0", TAKER, "X", "X.go();", "::go"],
		["0.9.0", TAKER, "X", "X.go();", "::go"],
	])(
		"brings what the trait of a dependency has where that was read: %s %s for %s, %s",
		async (version, path, type, call, to) => {
			const trait = path.split(/::| as /u).at(-1);
			const items = `${ITEMS} pub trait Z { fn end(&self) {} fn take() {} } use ${path}; impl ${trait} for ${type} { serde::forward_to_deserialize_any! { bool } }`;
			const files = {
				"Cargo.toml": `${MANIFEST}serde = "1"\n`,
				"Cargo.lock": `[[package]]\nname = "serde"\nversion = "${version}"\n`,
				"src/lib.rs": `${items}\nfn t() { ${call} }`,
			};
			const name = to.split(/::|\./u).at(-1)!;
			expect(await callsOf(files, "src/lib.rs::t", name)).toEqual([
				to.startsWith("::") ? to : `src/lib.rs::${to}`,
			]);
		},
	);

	it("may bring the target of a Deref", async () => {
		const items = `${ITEMS} pub struct K; impl std::ops::Deref for K { dep::gen!(); }`;
		expect(await run(items, "K.go();", "go")).toEqual(["::go"]);
	});
});

describe("a type that a macro of the repo is given under another name", () => {
	const Q = `mod q {
macro_rules! imp { ($t:ty) => { impl $t { pub fn go(&self) {} } } }
macro_rules! oth { ($t:ty) => { impl $t { pub fn other(&self) {} } } }
macro_rules! al { ($a:ident, $t:ty) => { type $a = $t; } }
macro_rules! named { ($n:ident) => { fn $n(&self) {} } }
pub(crate) use {imp, oth, al, named}; }`;
	// Those of std add nothing to a type, those of a log crate neither.
	const NAMES =
		"assert debug_assert_eq concat thread_local include env stringify format_args println vec column info v".split(
			" ",
		);

	it.each(NAMES)("may get the method by one that is called %s", async (as) => {
		const by = (macro: string): Promise<string[]> =>
			goBeside(`${Q} use q::${macro} as ${as}; ${as}!(K);`);
		expect(await by("imp")).toEqual(["::go"]);
		expect(await by("oth")).toEqual(["src/lib.rs::K.go"]);
	});

	const FORMS = table(`
		in a body | use q::@ as #; fn chk() { #!(K); }
		in rules | use q::@ as #; macro_rules! a { ($t:ty) => { #!($t); } } a!(K);
		in the rules of a renamed one | use q::@ as #; macro_rules! a { ($t:ty) => { #!($t); } } use a as w; macro_rules! b { ($t:ty) => { w!($t); } } b!(K);
		under a second name | use q::@ as x; use x as #; macro_rules! a { ($t:ty) => { #!($t); } } a!(K);`);

	it.each(
		FORMS.flatMap(([form, items]) => [
			[form, "imp", items, "::go"],
			[form, "oth", items, "src/lib.rs::K.go"],
		]),
	)("gets what one writes %s: %s", async (_n, macro, items, to) => {
		for (const as of ["v", "env"]) {
			const called = items.replaceAll("@", macro).replaceAll("#", as);
			expect(await goBeside(`${Q} ${called}`)).toEqual([to]);
		}
	});

	it("may get the method by one in rules that name the type", async () => {
		const items =
			"use q::imp as env; macro_rules! a { () => { env!(K); } } a!();";
		expect(await goBeside(`${Q} ${items}`)).toEqual(["::go"]);
	});

	it.each(NAMES)("may get it by an alias of one called %s", async (as) => {
		const impl = "impl Q { pub fn go(&self) {} }";
		for (const items of [
			`${as}!(Q, K);`,
			`macro_rules! a { ($t:ty) => { ${as}!(Q, $t); } } a!(K);`,
		])
			expect(
				await goBeside(`${Q} use q::al as ${as}; ${items} ${impl}`),
			).toEqual(["::go"]);
	});

	it.each(NAMES)("may get a trait whose method %s writes", async (as) => {
		const deref =
			"pub struct J; impl J { pub fn go(&self) {} } pub struct K; impl std::ops::Deref for K { type Target = J; fn deref(&self) -> &J { &J } }";
		const items = `${Q} ${deref} use q::named as ${as}; macro_rules! def { () => { pub trait Go { ${as}!(go); } } } def!(); macro_rules! im { ($t:ty) => { impl Go for $t {} } } im!(K);`;
		expect(await run(items, "K.go();", "go")).toEqual(["::go"]);
	});
});

describe("a type in the arguments of a macro of std", () => {
	it("may get the method by an impl there", async () => {
		const items =
			"thread_local! { static X: u8 = { impl K { pub fn go(&self) {} } 0 } }";
		expect(await goBeside(items)).toEqual(["::go"]);
	});

	it.each([
		"thread_local! { static X: K = K; }",
		"thread_local! { static X: u8 = { K.go(); 0 } }",
		"thread_local! { static X: fn(K) -> Box<dyn Fn()> = { fn go(_: K) -> Box<dyn Fn()> { make() } go } }",
		"const X: () = assert!(std::mem::size_of::<K>() == 0);",
		"const X: &str = concat!(stringify!(K.go()), 1);",
	])("gets no method by %s", async (items) => {
		expect(await goBeside(items)).toEqual(["src/lib.rs::K.go"]);
	});
});

describe("a type that a macro is given whose rules are not read", () => {
	const OPEN = table(`
		one of another crate | mod none {} | dep::mk!(K);
		one that is imported | use dep::mk; | mk!(K);
		a macro that hands on to one | macro_rules! mk { ($t:ty) => { dep::mk!($t); } } | mk!(K);
		one in an impl | macro_rules! mk { ($t:ty) => { impl $t { dep::gen!(); } } } | mk!(K);
		one in the arguments | macro_rules! mk { ($($t:tt)*) => { $($t)* } } | mk! { dep::gen!(K); }
		an attribute of a macro | macro_rules! mk { ($t:ty) => { #[dep::methods] impl $t {} } } | mk!(K);
		an attribute that it is given | macro_rules! mk { ($(#[$m:meta])* $t:ty) => { $(#[$m])* impl $t {} } } | mk!(#[dep::methods] K);
		an attribute that it is given by its name | macro_rules! mk { ($m:path, $t:ty) => { #[$m] impl $t {} } } | mk!(dep::methods, K);`);

	it.each(OPEN)("may get any method: %s", async (_n, rules, call) => {
		const items = `${K} ${rules} ${call}`;
		expect(await run(items, "K.go();", "go")).toEqual(["::go"]);
	});

	// An `impl` in a body holds everywhere.
	const OPEN_IN_BODY = table(`
		one that is given a path to it | mod none {} | dep::mk!(crate::K);
		one that is given it between others | mod none {} | dep::mk!(u8, K, "x");
		one that is given it in brackets | mod none {} | dep::mk!([u8, K]);
		one that is given it with what it gets | mod none {} | dep::mk!(K => go);
		one that is given it in braces | mod none {} | dep::mk! { K; u8 }
		one that is given it with a type argument | mod none {} | dep::mk!(K<u8>);
		one that is given it with a lifetime | mod none {} | dep::mk!(K<'static>);
		one that is given it with a type argument in a path | mod none {} | dep::mk!(u8, crate::K::<u8>);
		one that is given it with a type argument that has some | mod none {} | dep::mk!(K<Vec<Vec<u8>>>, u8);
		one that is given it with a function as type argument | mod none {} | dep::mk!(K<fn(u8) -> u8>);
		one that is given it behind for | mod none {} | dep::mk!(for K);
		one that is given it with a trait | mod none {} | dep::mk!(dep::T for K);
		one that is given it with a trait and arguments | mod none {} | dep::mk!(dep::T<u8> for crate::K<u8> { x });
		one that is given it with a trait and a bound | mod none {} | dep::mk!(dep::T for K where u8: Copy);
		one that is given a reference to it behind for | mod none {} | dep::mk!(dep::T for &K);
		one that is given a mutable one behind for | mod none {} | dep::mk!(dep::T for &mut crate::K<u8>, u8);
		one that is given one with a lifetime behind for | mod none {} | dep::mk!(<'a> dep::T for &'a K);
		one that is given a mutable one with a lifetime behind for | mod none {} | dep::mk!(dep::T for &'static mut K where u8: Copy);
		one that is given a reference to one behind for | mod none {} | dep::mk!(dep::T for &&K);
		one that is given a header of it | mod none {} | dep::mk! { impl K { dep::gen!(); } }
		one that is given a header of a trait for it | mod none {} | dep::mk! { impl<X> dep::Tr<X> for K { dep::gen!(); } }
		one as an expression | mod none {} | let _ = dep::mk!(K);
		one in a call of std | mod none {} | println!("{}", dep::mk!(K));
		one in a condition | mod none {} | assert!(dep::mk!(K));`);

	it.each([...OPEN, ...OPEN_IN_BODY])(
		"may get any method in a body: %s",
		async (_n, rules, call) => {
			const goOf = (type: string): Promise<string[]> =>
				goBeside(
					`${rules} pub struct Z; fn chk() { ${call.replace(/\bK\b/u, type)} }`,
				);
			expect(await goOf("K")).toEqual(["::go"]);
			expect(await goOf("Z")).toEqual(["src/lib.rs::K.go"]);
		},
	);

	it("may get any method by one in `thread_local!`", async () => {
		const items = "thread_local! { static X: bool = dep::mk!(K); }";
		expect(await goBeside(items)).toEqual(["::go"]);
	});

	it.each(
		table(`
		a macro of std | println!("{:?}", K); let _ = vec![K]; assert!(matches!(K, K));
		a macro of log | log::info!("{:?}", K);
		a macro of tracing | tracing::info!(k = ?K);
		an imported macro of tracing | use tracing::debug; debug!(k = ?K);
		only a value | let k = K; dep::show!(k, 1);
		only a value of it | dep::show!(K.x, K.y());
		only a value that has the method | macro_rules! own { ($n:ident) => { impl K { fn $n() {} } } } let k = 1; dep::show!(k.go(), k.go);
		only a path that goes on behind it | dep::show!(K::new(), crate::K::A);
		only code with a variable of it | dep::seq!(N in 0..2 { let m: K = K::new(); });
		only code with a closure on it | dep::seq!(N in 0..2 { let f = |k: &K| k.x; });
		only code with a pointer to it | dep::seq!(N in 0..2 { let p = &K as *const K; });
		only code that builds it | dep::seq!(N in 0..2 { let k = K { x: 1 }; f(k) });
		only a call of it | dep::show!(K(1), 2);
		only a type with it inside | dep::show!(Vec<K>, u8);
		only a type of a variable | dep::show!(x: K, y: K<u8>);
		only a path that goes on behind its arguments | dep::show!(K::<u8>::A, K::<u8>::new());
		only a loop over it | dep::show!(for x in K {}, for _ in K<u8> {});
		only a loop over a reference to it | dep::show!(for x in &K {}, for _ in &mut K {});
		only a bound for each lifetime | dep::show!(where for<'a> &'a K: Copy);
		only comparisons with it | dep::show!(K < 1, 2 > K, K << 1, K >> 1);
		only a match on it | dep::show!(match x { K<1 => 2, _ => 3 });
		only a type argument | dep::show!(size_of::<K>(), "1".parse::<K>());
		only a question about its traits | dep::assert_impl_all!(K: Send, Sync);
		only code to write | let q = dep::quote! { let m: K = K::new(); fn f(a: &K) -> K { a.x } };
		only a variable with the name of a macro | macro_rules! k { () => { K::new() } } let k = 1; dep::show!(k);
		only a string with its name | dep::show!("K", "{K}");
		a macro of the repo | macro_rules! size { ($t:ty) => { std::mem::size_of::<$t>() } } size!(K);`),
	)("gets no method in a body by %s", async (_n, statements) => {
		expect(await goBeside(`fn chk() { ${statements} }`)).toEqual([
			"src/lib.rs::K.go",
		]);
	});
});
