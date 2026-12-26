import { describe, expect, it } from "vitest";
import { callsOf } from "../../../helpers/rust-analyze.js";

const rep = (n: number, text: (i: number) => string): string =>
	Array.from({ length: n }, (_, i) => text(i)).join("");

/** The rows of a table with one line for each and ` | ` between the cells. */
const table = (text: string): string[][] =>
	text
		.trim()
		.split("\n")
		.map((line) => line.trim().split(" | "));

/** The outcome of the last call to `go` in `fn t`, which the root of the crate holds: others stand in arguments. */
const goIn = async (
	source: string,
	more: Record<string, string> = {},
): Promise<string[]> => {
	const files = { "src/lib.rs": source, ...more };
	return (await callsOf(files, "src/lib.rs::t", "go")).slice(-1);
};

const T = `pub fn go() -> u8 { 1 }
pub fn go2() {}
pub struct V; impl V { pub fn go() -> u8 { 1 } }`;
const OWN = "src/lib.rs::go";

const INNER = `
macro_rules! func { ($n:ident) => { fn $n() {} } }
macro_rules! typed { ($n:ident, $t:ty) => { struct $n($t); } }
macro_rules! any { ($($t:tt)*) => { $($t)* } }
macro_rules! split { ($a:ident + $b:ident) => { fn $b() {} }; ($e:expr) => {} }
macro_rules! first { ($n:ident $($t:tt)*) => { fn $n() {} } }
macro_rules! last { ($n:ident) => { fn $n() {} }; ($h:ident, $($t:tt)+) => { last!($($t)+); } }
macro_rules! shown { (fn $n:ident) => {}; ($v:vis fn $n:ident) => { $v fn $n() {} } }
macro_rules! bare { (fn $n:ident) => { fn $n() {} }; ($($t:tt)*) => {} }
macro_rules! tree { ($t:tt fn $n:ident) => { fn $n() {} }; ($($t:tt)*) => {} }
macro_rules! each { ($($v:vis fn $n:ident)*) => { $($v fn $n() {})* }; ($($t:tt)*) => {} }`;

/** `go()` behind `call` in a body, where `rules` are those of `mk!`. */
const inBody = (
	rules: string,
	call: string,
	then = "go();",
): Promise<string[]> => {
	const macros = `macro_rules! mk { ${rules} }\n${INNER}`;
	return goIn(`${T}\n${macros}\nfn t() { ${call} ${then} }`);
};

describe("a name in the arguments of a macro", () => {
	const VALUES = table(`
		the value of a constant | ($n:ident, $v:expr) => { const $n: u8 = $v; } | mk!(X, go());
		a value without a call | ($n:ident, $v:expr) => { const $n: fn() -> u8 = $v; } | mk!(X, go);
		a parameter | ($n:ident, $p:ident) => { fn $n($p: u8) {} } | mk!(free, go);
		the type of a result | ($n:ident, $t:ident) => { fn $n() -> $t { $t } } | mk!(free, go);
		a field | ($n:ident { $($f:ident: $t:ty),* }) => { struct $n { $($f: $t),* } } | mk!(W { a: u8, go: Vec<V> });
		a list | ($($n:ident = $v:expr),* $(,)?) => { $(const $n: u8 = $v;)* } | mk!(X = 1, Y = go(),);
		a list without an end | ($($n:ident = $v:expr),*) => { $(const $n: u8 = $v;)* } | mk!(X = go(), Y = go());
		a list with ; behind each | ($($n:ident = $v:expr;)*) => { $(const $n: u8 = $v;)* } | mk!(X = 1; Y = go() + 2;);
		a list in a list | ($($m:ident { $($n:ident),* })*) => { $(mod $m { $(pub fn $n() {})* })* } | mk!(a { go } b { go, x });
		its second rule | (@def $n:ident) => { fn $n() {} }; ($n:ident) => { const _: u8 = 1; } | mk!(go);
		its second rule, for another first token | (1 $n:ident) => { fn $n() {} }; (2 $n:ident) => {} | mk!(2 go);
		its second rule, for more tokens | ($n:ident) => { fn $n() {} }; ($n:ident, $m:ident) => { fn $n() {} } | mk!(x, go);
		its second rule, for other brackets | ([$n:ident]) => { fn $n() {} }; (($n:ident)) => {} | mk!((go));
		a rule for a text | ("def" $n:ident) => { fn $n() {} }; ("use" $n:ident) => {} | mk!("use" go);
		what stands behind the name | ($n:ident $($t:tt)*) => { struct $n; } | mk!(W go V);
		a type | ($n:ident, $t:ty) => { struct $n($t); } | mk!(W, &'static [Option<go>; 2]);
		the bound of a type | ($n:ident: $t:ty) => { type $n = $t; } | mk!(W: Box<dyn Fn(u8) -> go>);
		a path | ($n:ident $p:path) => { type $n = $p; } | mk!(W crate::go);
		a block | ($n:ident $b:block) => { fn $n() $b } | mk!(free { go(); });
		a pattern | ($n:ident $p:pat => $e:expr) => { fn $n(x: u8) -> u8 { match x { $p => $e, _ => 1 } } } | mk!(free 1 => go());
		an attribute | ($(#[$m:meta])* $n:ident) => { $(#[$m])* struct $n; } | mk!(#[doc = "a"] #[cfg(go)] W);
		behind a visibility | ($v:vis $n:ident $t:ident) => { $v struct $n; } | mk!(pub(crate) W go);
		behind no visibility | ($v:vis struct $n:ident $t:ident) => { $v struct $n; } | mk!(struct W go);
		behind a lifetime | ($l:lifetime $n:ident $t:ident) => { struct $n; } | mk!('go W go);
		a literal | ($n:ident $l:literal $t:ident) => { const $n: i8 = $l; } | mk!(X -1 go);
		a closure | ($n:ident, $e:expr, $m:ident) => { fn $n() { let _ = $e; } } | mk!(free, |a: u8, b| a + b, go);
		type arguments of a call | ($n:ident, $e:expr) => { fn $n() { $e; } } | mk!(free, f::<u8, V>(go(), 1)[2].x?);
		another macro | ($n:ident, $t:ident) => { typed!($n, $t); } | mk!(W, go);
		another macro, as a type | ($n:ident, $t:ty) => { typed!($n, $t); } | mk!(W, go);
		another macro that cannot see into it | ($e:expr) => { split!($e); } | mk!(x + go);
		a macro that calls itself | (@one $n:ident) => { fn $n() {} }; ($n:ident $($t:ident)*) => { mk!(@one $n); } | mk!(x go);
		an impl for it | ($t:ident) => { impl Clone for $t { fn clone(&self) -> Self { $t } } } | mk!(go);
		a parameter in an extern block | ($n:ident, $p:ident) => { extern "C" { fn $n($p: u8); } } | mk!(free, go);
		what stands behind no visibility for another macro | ($v:vis $n:ident) => { bare!($v fn $n); } | mk!(go);
		what stands behind a visibility for another macro | ($v:vis $n:ident) => { bare!($v fn $n); } | mk!(pub go);
		a function in the body of an extern function | ($n:ident, $m:ident) => { extern "C" fn $n() { fn $m() {} } } | mk!(free, go);`);

	it.each(VALUES)("is not defined as %s", async (_n, rules, call) => {
		expect(await inBody(rules, call)).toEqual([OWN]);
	});

	const DEFINED = table(`
		the name of a constant | ($n:ident, $v:expr) => { const $n: u8 = $v; } | mk!(go, 1);
		one of a list | ($($n:ident = $v:expr),* $(,)?) => { $(const $n: u8 = $v;)* } | mk!(X = 1, go = 2,);
		one of a list in a list | ($([$($n:ident)*])*) => { $($(fn $n() {})*)* } | mk!([a b] [c go]);
		what its second rule defines | ($n:ident) => {}; ($a:ident $n:ident) => { fn $n() {} } | mk!(x go);
		what its second rule defines behind an expression | ($e:expr) => {}; ($a:ident $n:ident) => { fn $n() {} } | mk!(x go);
		what its second rule defines behind a type | ($t:ty) => {}; ($a:ident $n:ident) => { fn $n() {} } | mk!(x go);
		what its second rule defines for a word | ($t:ty) => {}; (const $n:ident) => { fn $n() {} } | mk!(const go);
		what its first rule defines | ($n:ident) => { fn $n() {} }; ($t:ty) => {} | mk!(go);
		a rule behind @ | (@a $n:ident) => { fn $n() {} }; ($($t:tt)*) => {} | mk!(@a go);
		a tuple struct | ($n:ident, $t:ty) => { struct $n($t); } | mk!(go, u8);
		what stands behind a type with commas | ($t:ty, $n:ident) => { fn $n() {} } | mk!(Map<u8, V>, go);
		what stands behind a call with commas | ($e:expr, $n:ident) => { fn $n() {} } | mk!(f::<u8, V>(1, 2), go);
		what stands behind a closure | ($e:expr, $n:ident) => { fn $n() {} } | mk!(|a, b| a + b, go);
		what stands behind an expression that is not read | ($e:expr, $n:ident) => { fn $n() {} } | mk!(if a { b } else { c }, go);
		what stands behind a visibility | ($v:vis $n:ident) => { $v fn $n() {} } | mk!(pub(crate) go);
		what stands behind no visibility | ($v:vis $n:ident) => { $v fn $n() {} } | mk!(go);
		what another macro defines | ($n:ident, $t:ident) => { typed!($t, $n); } | mk!(V, go);
		what another macro takes from tokens | ($($t:tt)*) => { first!($($t)*); } | mk!(go x);
		what another macro takes at the end | ($($t:tt)*) => { last!($($t)*); } | mk!(x, y, go);
		what a macro that it is given defines | ($m:ident $($t:tt)*) => { $m!($($t)*); } | mk!(func go);
		what a macro that calls itself defines | (@one $n:ident) => { fn $n() {} }; ($($n:ident)*) => { $(mk!(@one $n);)* } | mk!(x go);
		an item that it is given | ($($i:item)*) => { $($i)* } | mk!(struct W; fn go() {});
		a word that is put in front | ($k:ident $n:ident) => { $k $n() {} } | mk!(fn go);
		a name that is put together | ($n:ident) => { fn [<$n>]() {} } | mk!(go);
		what another macro takes behind no visibility | ($v:vis $n:ident) => { shown!($v fn $n); } | mk!(go);
		what another macro takes behind a visibility | ($v:vis $n:ident) => { shown!($v fn $n); } | mk!(pub go);
		what a third macro takes behind no visibility | (@ $($t:tt)*) => { shown!($($t)*); }; ($v:vis $n:ident) => { mk!(@ $v fn $n); } | mk!(go);
		what another macro takes behind no visibility as a token | ($v:vis $n:ident) => { tree!($v fn $n); } | mk!(go);
		what another macro takes from a list without visibilities | ($v:vis $n:ident) => { each!($v fn $n $v fn other); } | mk!(go);
		what another macro does not take as a type | ($t:ty) => {}; (@ $v:vis $n:ident) => { mk!($v $n); }; ($v:vis $n:ident) => { fn $n() {} } | mk!(@ go);
		a function of an extern block | ($n:ident) => { extern "C" { fn free(); fn $n(); } } | mk!(go);
		a static of an extern block | ($n:ident) => { unsafe extern "C" { static $n: u8; } } | mk!(go);
		a function of an extern block without a text | ($n:ident) => { extern { fn $n(); } } | mk!(go);
		a function of an extern block with a text that it is given | ($a:literal $n:ident) => { extern $a { fn $n(); } } | mk!("C" go);
		a function of an extern block with a text that may be there | ($($a:literal)? $n:ident) => { extern $($a)? { fn $n(); } } | mk!(r"C" go);
		what another macro defines in an extern block | ($n:ident) => { extern "C" { func!($n); } } | mk!(go);
		what a macro defines in a written extern block | ($n:ident) => { fn $n(); } | extern "C" { mk!(go); }
		both of two macros of one name | ($n:ident) => {} } mod other { macro_rules! mk { ($n:ident) => { fn $n() {} } } | mk!(go);`);

	it.each(DEFINED)("is defined as %s", async (_n, rules, call) => {
		expect(await inBody(rules, call)).toEqual(["::go"]);
	});

	it("is not one of a name that another rule writes", async () => {
		const rules = "(1) => { fn go() {} }; (2) => { fn other() {} }";
		expect(await inBody(rules, "mk!(1);")).toEqual(["::go"]);
		expect(await inBody(rules, "mk!(2);")).toEqual([OWN]);
	});

	const TYPES = table(`
		typed! | ($n:ident, $t:ty) => { typed!($n, $t); } | mk!(W, V); | mk!(V, u8);
		what stands in front | ($h:ident $($t:tt)*) => { any!($($t)*); } | mk!(V struct W;); | mk!(W struct V;);
		one by one | ($($t:tt)*) => { last!($($t)*); } | mk!(V, V, x); | mk!(x, V, V);`);

	it.each(TYPES)(
		"counts for a type as well: %s",
		async (_n, rules, without, withIt) => {
			const at = (call: string) => inBody(rules, call, "V::go();");
			expect(await at(without)).toEqual(["src/lib.rs::V.go"]);
			expect(await at(withIt)).toEqual(["::go"]);
		},
	);

	it("does not take long lists apart for ever", async () => {
		const rules =
			"() => {}; ($n:ident $($t:tt)*) => { struct $n; mk!($($t)*); }";
		const call = `mk!(${rep(3000, (i) => `X${i} `)});`;
		expect(await inBody(rules, call)).toEqual([OWN]);
		expect(await inBody(rules, call.replace("X2999", "go"))).toEqual(["::go"]);
	});
});

const X = "pub struct X; impl X { pub fn go(&self) {} }";

describe("an impl that a macro writes in a body", () => {
	const ROWS = table(`
		in a constant | ($t:ident) => { const _: () = { impl Go for $t { fn go(self) {} } }; } | mk!(X); | ::go
		for a trait that it is given | ($g:ident $t:ident) => { const _: () = { impl $g for $t { fn go(self) {} } }; } | mk!(Go X); | ::go
		in a module | ($t:ident) => { mod hidden { impl super::Go for super::$t { fn go(self) {} } } } | mk!(X); | ::go
		in a function | ($t:ident) => { fn hidden() { impl Go for $t { fn go(self) {} } } } | mk!(X); | ::go
		as the type of a result | ($t:ident) => { fn hidden(x: $t) -> impl Sized { x } } | mk!(X); | src/lib.rs::X.go`);

	it.each(ROWS)("may give a method: %s", async (_n, rules, call, want) => {
		const source = `${X}\npub trait Go { fn go(self); }
macro_rules! mk { ${rules} }
fn t() { ${call} X.go(); }`;
		expect(await goIn(source)).toEqual([want]);
	});
});

describe("a macro of the repo that hands on to one for logging", () => {
	const ROWS = table(`
		as it is | log::trace!($($t)*); | src/lib.rs::X.go
		beside a word | log::trace!("a {}", stringify!($($t)*)); | src/lib.rs::X.go
		to another one | dep::trace_it!($($t)*); | ::go`);

	it.each(ROWS)("keeps what a variable is: %s", async (_n, body, want) => {
		const source = `${X}
macro_rules! trace { ($($t:tt)*) => { ${body} } }
fn t(x: X) { trace!("{:?}", x); x.go(); }`;
		expect(await goIn(source)).toEqual([want]);
	});
});

describe("a macro with a name of those for logging", () => {
	const manifest = (dependencies: string): Record<string, string> => ({
		"Cargo.toml": `[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\n${dependencies}`,
	});
	const BIND = "macro_rules! bind { ($n:ident) => { let $n = Y; } }";
	const BOUND = `struct Y; impl Y { fn go(self) {} } struct Z; impl Z { fn go(self) {} } ${BIND}`;
	const inside = (items: string, body: string): string =>
		`${BOUND} ${items} fn t() { let x = Z; ${body} x.go(); }`;

	it.each(
		table(`
		its path | - | dep::info!(bind, x);
		an import | use dep::info; | info!(bind, x);
		an import of another name | use dep::run as info; | info!(bind, x);
		an import in the body | - | use dep::info; info!(bind, x);
		macro_use | #[macro_use] extern crate dep; | info!(bind, x);
		a glob | use dep::*; | info!(bind, x);
		another name for the crate | use dep as log; | log::info!(bind, x);
		extern crate with another name | extern crate dep as log; | log::info!(bind, x);
		a module of that name | mod log { pub use dep::info; } | log::info!(bind, x);
		a re-export | mod a { pub use dep::info; } | crate::a::info!(bind, x);
		a re-export by a glob | mod a { pub use dep::*; } use a::info; | info!(bind, x);
		a module that a macro writes | macro_rules! m { () => { mod log { pub use dep::run as info; } } } m!(); | log::info!(bind, x);
		a module that a macro names | macro_rules! m { ($n:ident) => { mod $n { pub use dep::run as info; } } } m!(log); | log::info!(bind, x);
		a macro that names the crate | macro_rules! m { () => { extern crate dep as log; } } m!(); | log::info!(bind, x);
		the rules of a macro | macro_rules! m { ($($t:tt)*) => { dep::info!($($t)*); } } | m!(bind, x);`),
	)(
		"may bind a variable where it is reached by %s",
		async (_n, items, body) => {
			const source = inside(items === "-" ? "" : items, body);
			expect(await goIn(source, manifest('dep = "1"'))).toEqual(["::go"]);
		},
	);

	it.each(
		table(`
		its path | - | log::info!(bind, x);
		its full path | - | ::log::info!(bind, x);
		an import | use log::info; | info!(bind, x);
		an import beside a glob | use dep::*; use log::info; | info!(bind, x);
		an import of another name | use log::info as say; | say!(bind, x);
		an import in the body | - | use log::info; info!(bind, x);
		macro_use | #[macro_use] extern crate log; | info!(bind, x);
		the rules of a macro | macro_rules! m { ($($t:tt)*) => { log::info!($($t)*); } } | m!(bind, x);`),
	)("binds none where %s leads to log", async (_n, items, body) => {
		const source = inside(items === "-" ? "" : items, body);
		const files = manifest('dep = "1"\nlog = "0.4"');
		expect(await goIn(source, files)).toEqual(["src/lib.rs::Z.go"]);
	});

	it.each([
		["tracing", 'trace = { package = "tracing", version = "0.1" }', "Z.go"],
		["another crate", 'trace = { package = "dep", version = "1" }', undefined],
	])("goes by the package behind the name: %s", async (_n, line, want) => {
		const source = inside("", "trace::info!(bind, x);");
		expect(await goIn(source, manifest(line))).toEqual([
			want ? `src/lib.rs::${want}` : "::go",
		]);
	});

	const BOTH = manifest('dep = "1"\nlog = "0.4"');

	it.each([
		["a glob", "use dep::*;"],
		["macro_use", "#[macro_use] extern crate dep;"],
		["macro_use with its name", "#[macro_use(info)] extern crate dep;"],
		["a glob of the repo", "mod a { pub use dep::*; } use a::*;"],
		["a glob of another name", "use dep as d; use self::d::*;"],
		["a glob of what is imported", "use dep::d; use self::d::*;"],
		["a glob of a name of std", "extern crate dep as alloc; use alloc::*;"],
		["an import in rules", "macro_rules! m { () => { use dep::info; } } m!();"],
		[
			"a glob in rules",
			"macro_rules! m { ($p:ident) => { use $p::*; } } m!(dep);",
		],
		[
			"an import that is given",
			"macro_rules! m { ($n:ident) => { use dep::$n; } } m!(info);",
		],
		["an import for a macro", "dep::m! { use dep::run as info; }"],
		["a crate for a macro", "dep::m! { #[macro_use] extern crate dep; }"],
		["a file that is not read", 'include!("t.in");'],
	])("may be another one beside %s", async (_n, items) => {
		const files = {
			...BOTH,
			"src/t.in": "use dep::info;",
			"src/other.rs": 'use log::info; pub fn x() { info!("a"); }',
		};
		const source = inside(`mod other; ${items}`, "info!(bind, x);");
		expect(await goIn(source, files)).toEqual(["::go"]);
	});

	it("may define the function that is called behind it", async () => {
		const files = {
			...BOTH,
			"src/other.rs": 'use log::info; pub fn x() { info!("a"); }',
			"src/lib.rs": `mod other; use dep::*; pub fn helper() {}
macro_rules! def { ($n:ident) => { fn $n() {} } }
pub fn run() { info!(def, helper); helper(); }`,
		};
		expect(await callsOf(files, "src/lib.rs::run", "helper")).toEqual([
			"::helper",
		]);
	});

	/** The outcome of `x.go()` behind the body, in a module whose parent has the items beside a glob of `dep`. */
	const goInModule = (items: string, own: string, body: string) => {
		const source = `use dep::*; ${items} mod m { ${inside(own, body)} }`;
		const files = { ...BOTH, "src/lib.rs": source.replaceAll(" - ", " ") };
		return callsOf(files, "src/lib.rs::m.t", "go");
	};

	it.each(
		table(`
		the module around | use log::info; | use super::*; | info!(bind, x);
		another module | mod a { use log::info; } | use dep::*; | info!(bind, x);
		another body | - | use dep::*; fn u() { use log::info; } | info!(bind, x);
		a block beside it | - | use dep::*; | { use log::info; } info!(bind, x);
		a build of its own | - | use dep::*; #[cfg(y)] use log::info; | info!(bind, x);
		the module, and another one in the body | - | use log::info; | use dep::info; info!(bind, x);
		the module of the macro that calls it | use log::info; macro_rules! m { ($($t:tt)*) => { info!($($t)*); } } | use dep::*; | m!(bind, x);`),
	)(
		"may be another one beside a glob where the import is in %s",
		async (_n, items, own, body) => {
			expect(await goInModule(items, own, body)).toEqual(["::go"]);
		},
	);

	it.each(
		table(`
		the module | - | use dep::*; use log::info; | info!(bind, x);
		the body around | - | use dep::*; | use log::info; { info!(bind, x); }
		the body, beside another one in the module | - | use dep::info; | use log::info; info!(bind, x);
		the module, beside another one around it | use dep::info; | use log::info; | info!(bind, x);
		one build and in all | - | use dep::*; use log::info; #[cfg(y)] use log::info as say; | info!(bind, x);`),
	)("is the one that is imported in %s", async (_n, items, own, body) => {
		const found = await goInModule(items, own, body);
		expect(found).toEqual(["src/lib.rs::m.Z.go"]);
	});

	it.each([
		["a glob", "use dep::*; #[cfg(x)] use log::info;"],
		["a line", "#[cfg(not(x))] use dep::info; #[cfg(x)] use log::info;"],
	])(
		"is the one of the import that the function is under, beside %s of another build",
		async (_n, uses) => {
			const source = `${uses} #[derive(Debug)] struct Z; impl Z {fn go(self){}} #[cfg(x)] fn run(){let x=Z; info!("{:?}",x); x.go();}`;
			const files = { ...BOTH, "src/lib.rs": source };
			expect(await callsOf(files, "src/lib.rs::run", "go")).toEqual([
				"src/lib.rs::Z.go",
			]);
		},
	);

	const X = "#[cfg(x)]";
	const NOT_X = "#[cfg(not(x))]";
	const NOT_Y = "#[cfg(not(y))]";
	const LOG_OR_GLOB = `use dep::*; ${X} use log::info;`;
	const LOG_OR_LINE = `${NOT_X} use dep::info; ${X} use log::info;`;
	const CRATE_OR_GLOB = `use dep::*; ${X} use log as journal;`;
	const CRATE_OR_LINE = `${NOT_X} use dep as journal; ${X} use log as journal;`;
	const INFO = "info!(bind, x);";
	const JOURNAL = "journal::info!(bind, x);";

	/** The outcome of `x.go()` behind the body of a function under `attribute`. */
	const goUnder = (
		attribute: string,
		items: string,
		body: string,
	): Promise<string[]> => {
		const source = `${BOUND} ${items} ${attribute} fn t() { let x = Z; ${body} x.go(); }`;
		return goIn(source, BOTH);
	};

	it.each([
		["the function is under its cfg", X, LOG_OR_GLOB, INFO],
		[
			"the cfg of the function implies its one",
			X,
			LOG_OR_GLOB.replace("(x)", "(any(x, y))"),
			INFO,
		],
		[
			"one line for each build brings it",
			"",
			`${LOG_OR_GLOB} ${NOT_X} use log::info;`,
			INFO,
		],
		[
			"the cfg of the other line in the body is excluded",
			NOT_X,
			"use log::info;",
			`${X} use dep::info; ${INFO}`,
		],
		[
			"its line in the body is under the cfg of the function",
			X,
			"use dep::*;",
			`${X} use log::info; ${INFO}`,
		],
		[
			"a path goes through a glob or a line under the cfg",
			X,
			CRATE_OR_GLOB,
			JOURNAL,
		],
		["a path goes through one of two lines", X, CRATE_OR_LINE, JOURNAL],
		[
			"an import goes through one of two lines",
			X,
			`${CRATE_OR_LINE} ${X} use journal::info;`,
			INFO,
		],
	])("is certain where %s", async (_n, attribute, items, body) => {
		expect(await goUnder(attribute, items, body)).toEqual(["src/lib.rs::Z.go"]);
	});

	it("is certain where the statement is under the cfg of the import", async () => {
		const source = `${BOUND} ${LOG_OR_GLOB} fn t() { ${X} { let x = Z; ${INFO} x.go(); } }`;
		expect(await goIn(source, BOTH)).toEqual(["src/lib.rs::Z.go"]);
	});

	it.each([
		["a glob, and no cfg", "", LOG_OR_GLOB, INFO],
		["a glob, and the other cfg", NOT_X, LOG_OR_GLOB, INFO],
		[
			"a glob, and a cfg that does not imply it",
			X,
			LOG_OR_GLOB.replace("(x)", "(all(x, y))"),
			INFO,
		],
		["a line, and no cfg", "", LOG_OR_LINE, INFO],
		["a line, and the other cfg", NOT_X, LOG_OR_LINE, INFO],
		[
			"a line in the body that may be there",
			"",
			"use log::info;",
			`${X} use dep::info; ${INFO}`,
		],
		["a glob for the path, and no cfg", "", CRATE_OR_GLOB, JOURNAL],
		["a glob for the path, and the other cfg", NOT_X, CRATE_OR_GLOB, JOURNAL],
		["a line for the path, and no cfg", "", CRATE_OR_LINE, JOURNAL],
		[
			"a line around the body for the path",
			"",
			"use dep as journal;",
			`${X} use log as journal; ${JOURNAL}`,
		],
		[
			"a glob behind an import, and no cfg",
			"",
			`${CRATE_OR_GLOB} use journal::info;`,
			INFO,
		],
	])("may be another one beside %s", async (_n, attribute, items, body) => {
		expect(await goUnder(attribute, items, body)).toEqual(["::go"]);
	});

	const YZ =
		"macro_rules! bind { ($n:ident) => { let $n = Y; } } struct Z; impl Z { fn go(self) {} } struct Y; impl Y { fn go(self) {} }";
	const RUN_JOURNAL = `fn run() { let x = Z; ${JOURNAL} x.go(); }`;
	const goInRun = (source: string): Promise<string[]> =>
		callsOf({ ...BOTH, "src/lib.rs": source }, "src/lib.rs::run", "go");

	const LINE_BEHIND_LINE = `mod m { ${X} pub use log as journal; pub use dep::g::*; } use dep::g::*; #[cfg(y)] use m::journal; ${YZ}`;
	const ONE_OF_TWO_MODULES = `mod a { ${X} pub use log as journal; pub use dep::g::*; } mod b { #[cfg(y)] pub use log as journal; pub use dep::g::*; } #[cfg(p)] use a::journal; #[cfg(not(p))] use b::journal; ${YZ}`;

	it.each([
		["the line has a cfg of its own", X, LINE_BEHIND_LINE],
		["there is one line for each build", X, ONE_OF_TWO_MODULES],
		["there is one line for each build", "#[cfg(p)]", ONE_OF_TWO_MODULES],
	])(
		"may be another one behind a re-export under a cfg where %s, as under %s",
		async (_n, attribute, items) => {
			const source = `${items} ${attribute} ${RUN_JOURNAL}`;
			expect(await goInRun(source)).toEqual(["::go"]);
		},
	);

	it.each([
		["#[cfg(all(x, y))]", LINE_BEHIND_LINE],
		["#[cfg(all(x, p))]", ONE_OF_TWO_MODULES],
		["#[cfg(all(y, not(p)))]", ONE_OF_TWO_MODULES],
		["#[cfg(all(x, y))]", ONE_OF_TWO_MODULES],
	])(
		"is certain where %s holds for the re-export and for the line",
		async (attribute, items) => {
			const source = `${items} ${attribute} ${RUN_JOURNAL}`;
			expect(await goInRun(source)).toEqual(["src/lib.rs::Z.go"]);
		},
	);

	const Z_GO = "src/lib.rs::Z.go";
	const LINE_OR_GLOB = `mod a { ${X} pub use log::info; pub use dep::g::*; } use a::info;`;
	const LINE_OR_LINE = `mod k { ${X} pub use log::info; ${NOT_X} pub use dep::g::info; } use k::info;`;
	const TWICE = `mod a { ${X} pub use log::info; pub use dep::g::*; } mod b { pub use crate::a::info; } use b::info;`;
	const TWO_GLOBS = `mod k { ${X} pub use log::*; ${NOT_X} pub use dep::g::*; } use k::info;`;
	const RUN_INFO = `fn run() { let x = Z; ${INFO} x.go(); }`;
	it.each(
		[
			[X, Z_GO],
			["#[cfg(all(x, y))]", Z_GO],
			["#[cfg(y)]", "::go"],
			[NOT_X, "::go"],
			["", "::go"],
		].flatMap(([attribute, want]) => [
			[attribute, "a glob", LINE_OR_GLOB, want],
			[attribute, "a line", LINE_OR_LINE, want],
			[attribute, "a glob behind two re-exports", TWICE, want],
			[attribute, "a glob, itself a glob", TWO_GLOBS, want],
		]),
	)(
		"goes by the cfg '%s' of the call where an import leads to a line beside %s",
		async (attribute, _n, items, want) => {
			const source = `${items} ${YZ} ${attribute} ${RUN_INFO}`;
			expect(await goInRun(source)).toEqual([want]);
		},
	);

	it("goes by the cfg of the import and of the call together", async () => {
		const items = `mod k { #[cfg(all(x, y))] pub use log::info; #[cfg(not(all(x, y)))] pub use dep::g::info; } #[cfg(y)] use k::info; ${NOT_Y} use log::info;`;
		expect(await goInRun(`${items} ${YZ} ${X} ${RUN_INFO}`)).toEqual([Z_GO]);
	});

	const RUN_LOG = "fn run() { let x = Z; log::info!(bind, x); x.go(); }";
	it.each([
		["another", X, "::go"],
		["one of the two", NOT_X, Z_GO],
		["either", "", "::go"],
	])(
		"is %s where a line under a cfg gives the name of log away, as under '%s'",
		async (_n, attribute, want) => {
			const source = `${X} use dep as log; ${YZ} ${attribute} ${RUN_LOG}`;
			expect(await goInRun(source)).toEqual([want]);
		},
	);

	it.each([
		["another", X, "::go"],
		["one of the two", NOT_X, "src/lib.rs::m.Z.go"],
		["either", "", "::go"],
	])(
		"is %s in a module where extern crate does so, as under '%s'",
		async (_n, attribute, want) => {
			const source = `${X} extern crate dep as log; mod m { ${YZ} ${attribute} ${RUN_LOG} }`;
			const files = { ...BOTH, "src/lib.rs": source };
			expect(await callsOf(files, "src/lib.rs::m.run", "go")).toEqual([want]);
		},
	);

	it.each([
		["may be another one", NOT_X, "::go"],
		["is certain under the cfg of the line", X, Z_GO],
	])(
		"%s where a line in the body stands before two globs",
		async (_n, attribute, want) => {
			const run = RUN_JOURNAL.replace("Z;", `Z; ${X} use log as journal;`);
			const source = `use log::*; use dep::g::*; ${YZ} ${attribute} ${run}`;
			expect(await goInRun(source)).toEqual([want]);
		},
	);

	it("may be another one where the name of the crate log is given to that", async () => {
		const source = inside("", "log::info!(bind, x);");
		const files = manifest('log = { package = "dep", version = "1" }');
		expect(await goIn(source, files)).toEqual(["::go"]);
	});

	it("leaves a variable as it is where the crate log has another name", async () => {
		const files = {
			...manifest('log = "0.4"'),
			"src/lib.rs":
				'use log as journal; #[derive(Debug)] struct Z; impl Z {fn go(self){}} fn run(){let x=Z; journal::info!("{:?}",x); x.go();}',
		};
		expect(await callsOf(files, "src/lib.rs::run", "go")).toEqual([
			"src/lib.rs::Z.go",
		]);
	});

	const RULES = "($($t:tt)*) =>";

	it.each(
		table(`
		a use line | use log as journal; | journal::info!(bind, x);
		a use line for tracing | use tracing as journal; | journal::info!(bind, x);
		a use line in the body | - | use log as journal; journal::info!(bind, x);
		a use line behind another | use log as l; use l as journal; | journal::info!(bind, x);
		extern crate | extern crate log as journal; | journal::info!(bind, x);
		extern crate, from its root | extern crate log as journal; | ::journal::info!(bind, x);
		extern crate in the body | - | extern crate log as journal; journal::info!(bind, x);
		a re-export | mod a { pub use log; } | a::log::info!(bind, x);
		a re-export with another name | mod a { pub use log as journal; } | crate::a::journal::info!(bind, x);
		a re-export of a re-export | mod a { pub use log; } mod b { pub use crate::a::log as journal; } | self::b::journal::info!(bind, x);
		a re-export of the macro | mod a { pub use log::info; } | a::info!(bind, x);
		a re-export of the macro with another name | mod a { pub use log::info as say; } use a::say; | say!(bind, x);
		an import behind another name | use log as journal; use journal::info; | info!(bind, x);
		an import from a re-export | mod a { pub use log; } use a::log::info; | info!(bind, x);
		an import from a re-export in the body | mod a { pub use log; } | use a::log::info; info!(bind, x);
		one line for each build | #[cfg(y)] use log as journal; #[cfg(not(y))] use tracing as journal; | journal::info!(bind, x);
		its own name beside a module of that name elsewhere | mod a { pub mod log {} } | log::info!(bind, x);
		a use line for the rules of a macro | use log as journal; macro_rules! m { ${RULES} { journal::info!($($t)*); } } | m!(bind, x);
		a re-export for the rules of a macro | mod a { pub use log; } macro_rules! m { ${RULES} { $crate::a::log::info!($($t)*); } } | m!(bind, x);`),
	)("binds none where log is reached by %s", async (_n, items, body) => {
		const source = inside(items === "-" ? "" : items, body);
		const files = manifest('log = "0.4"\ntracing = "0.1"');
		expect(await goIn(source, files)).toEqual(["src/lib.rs::Z.go"]);
	});

	it("leaves the items around as they are where the crate log has another name", async () => {
		const source = `${T} use log as journal; fn t() { journal::info!("{}", go()); go(); }`;
		expect(await goIn(source, manifest('log = "0.4"'))).toEqual([OWN]);
	});

	it.each(
		table(`
		a module with the name of the crate | mod log { pub use dep::info; } | log::info!(bind, x);
		a re-export with the name of the crate | mod a { pub use dep as log; } | a::log::info!(bind, x);
		a line in the body | use log as journal; | use dep as journal; journal::info!(bind, x);
		extern crate in the body | use log as journal; | extern crate dep as journal; journal::info!(bind, x);
		extern crate with the name of the crate | mod a {} | extern crate dep as log; log::info!(bind, x);
		a line of another build | #[cfg(y)] use log as journal; #[cfg(not(y))] use dep as journal; | journal::info!(bind, x);
		a re-export of another build | mod a { #[cfg(y)] pub use log; #[cfg(not(y))] pub use dep as log; } | a::log::info!(bind, x);
		an import behind another name | use dep as journal; use journal::info; | info!(bind, x);
		rules with a line of their own | use log as journal; macro_rules! m { ${RULES} { use dep as journal; journal::info!($($t)*); } } | m!(bind, x);
		rules with a line for the name of the crate | macro_rules! m { ${RULES} { use dep as log; log::info!($($t)*); } } | m!(bind, x);
		rules with a module of the name | macro_rules! m { ${RULES} { mod log { pub use dep::info; } log::info!($($t)*); } } | m!(bind, x);
		rules that are given the name | use log as journal; macro_rules! m { ($n:ident $($t:tt)*) => { use dep as $n; $($t)* } } | m!(journal journal::info!(bind, x););
		rules that are called beside another crate | use log as journal; macro_rules! m { ${RULES} { journal::info!($($t)*); } } | use dep as journal; m!(bind, x);
		a re-export for the rules of a macro | mod a { pub use dep as log; } macro_rules! m { ${RULES} { $crate::a::log::info!($($t)*); } } | m!(bind, x);`),
	)(
		"may bind a variable where the name of log means %s",
		async (_n, items, body) => {
			expect(await goIn(inside(items, body), BOTH)).toEqual(["::go"]);
		},
	);

	it.each(
		table(`
		a macro in the body writes a module of its name | macro_rules! w { () => { mod log { pub use dep::info; } } } | w!(); log::info!(bind, x);
		a macro in the body writes a line for its name | macro_rules! w { () => { use dep as log; } } | w!(); log::info!(bind, x);
		a macro in the body is given its name | macro_rules! w { ($n:ident) => { use dep as $n; } } | w!(log); log::info!(bind, x);
		a glob brings a module of its name | use dep::*; | log::info!(bind, x);
		a glob brings a module for a line | use dep::*; use log as journal; | journal::info!(bind, x);
		a glob of a re-exported crate brings the macro | mod a { pub use dep; } use a::dep::*; mod b { use log::info; pub fn f() { info!("a"); } } | info!(bind, x);`),
	)(
		"may bind a variable where no manifest has log and %s",
		async (_n, items, body) => {
			const found = await goIn(inside(items, body), manifest('dep = "1"'));
			expect(found).toEqual(["::go"]);
		},
	);

	it("may bind a variable where a glob gives the other name of log to an inner module", async () => {
		const found = await goInModule(
			"use log as journal;",
			"use dep::*;",
			"journal::info!(bind, x);",
		);
		expect(found).toEqual(["::go"]);
	});

	const DEF =
		"struct V; impl V { fn go() {} } macro_rules! def { ($n:ident) => { struct $n; impl $n { fn go() {} } } }";
	/** The outcomes of `V::go()` in `run`, where the macro of `dep` runs the one that it is given. */
	const goOfType = (
		items: string,
		body: string,
		more: Record<string, string> = BOTH,
	): Promise<string[]> => {
		const written = items === "-" ? "" : items;
		const source = `${written} ${DEF} fn run() { ${body} }`;
		return callsOf({ ...more, "src/lib.rs": source }, "src/lib.rs::run", "go");
	};
	const GLOB = "pub mod a { pub use dep::*; }";
	const OWN_V = "src/lib.rs::V.go";

	it.each(
		table(`
		a glob of another crate | ${GLOB} use a::log; | log::info!(def, V); V::go();
		a line in the body | ${GLOB} | use crate::a::log; log::info!(def, V); V::go();
		a macro of another crate | pub mod a { dep::mk_mod!(log); } use a::log; | log::info!(def, V); V::go();
		two lines | ${GLOB} pub mod b { pub use crate::a::log; } use b::log; | log::info!(def, V); V::go();
		another name | ${GLOB} use a::log as l; | l::info!(def, V); V::go();
		a path | ${GLOB} | crate::a::log::info!(def, V); V::go();
		a macro of another crate that a line names | dep::mk_mod!(log); use self::log::info; | info!(def, V); V::go();`),
	)("may define a type where log may come from %s", async (_n, items, body) => {
		expect(await goOfType(items, body)).toEqual(["::go"]);
	});

	it.each(
		table(`
		by its path | dep::mk_mod!(log); | log::info!(def, V); V::go();
		by its name | dep::mk_mod!(log); use log::info; | info!(def, V); V::go();`),
	)(
		"may define a type where no manifest has log and a macro is given that name: %s",
		async (_n, items, body) => {
			const found = await goOfType(items, body, manifest('dep = "1"'));
			expect(found).toEqual(["::go"]);
		},
	);

	it("may define a type where log comes from a crate of the repo with a glob", async () => {
		const crate = (name: string, dependencies: string): string =>
			`[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\n${dependencies}`;
		const files = {
			"Cargo.toml": '[workspace]\nmembers = ["app", "lib2"]\n',
			"app/Cargo.toml": crate(
				"app",
				'lib2 = { path = "../lib2" }\ndep = "1"\nlog = "0.4"\n',
			),
			"app/src/lib.rs": `use lib2::log; ${DEF} fn run() { log::info!(def, V); V::go(); }`,
			"lib2/Cargo.toml": crate("lib2", 'dep = "1"\n'),
			"lib2/src/lib.rs": "pub use dep::*;",
		};
		expect(await callsOf(files, "app/src/lib.rs::run", "go")).toEqual(["::go"]);
	});

	it("tells the blocks of a body apart by the lines in each", async () => {
		const other = "{ use a::log; log::info!(def, V); V::go(); }";
		const crate = "{ log::info!(def, V); V::go(); }";
		expect(await goOfType(GLOB, `${other} ${crate} V::go();`)).toEqual([
			"::go",
			OWN_V,
			OWN_V,
		]);
		expect(await goOfType(GLOB, `${crate} ${other} V::go();`)).toEqual([
			OWN_V,
			"::go",
			OWN_V,
		]);
	});

	it.each(
		table(`
		its name | - | log::info!(def, V); V::go();
		its name beside a module with a glob | ${GLOB} | log::info!(def, V); V::go();
		its root beside a line of that name | ${GLOB} use a::log; | ::log::info!(def, V); V::go();
		a re-export | pub mod a { pub use log; } use a::log; | log::info!(def, V); V::go();
		an import | use log::info; | info!(def, V); V::go();`),
	)("defines no type where log is certain by %s", async (_n, items, body) => {
		expect(await goOfType(items, body)).toEqual([OWN_V]);
	});

	const SAY = "macro_rules! say { ($($t:tt)*) => { log::info!($($t)*); } }";
	const VALUES =
		"struct Z; impl Z { fn go(self) {} } struct Y; impl Y { fn go(self) {} } macro_rules! bind { ($n:ident) => { let $n = Y; } }";
	/** The outcome of `x.go()` in `run`, where the macro of `dep` runs `bind!(x)` and so makes `x` another value. */
	const goOfValue = (
		items: string,
		body = "say!(bind, x);",
		more: Record<string, string> = BOTH,
	): Promise<string[]> => {
		const source = `${items} ${VALUES} fn run() { let x = Z; ${body} x.go(); }`;
		return callsOf({ ...more, "src/lib.rs": source }, "src/lib.rs::run", "go");
	};

	it.each(
		table(`
		a glob of another crate | ${GLOB} use a::log; ${SAY} | say!(bind, x);
		a macro of another crate | pub mod a { dep::mk_mod!(log); } use a::log; ${SAY} | say!(bind, x);
		another name | ${GLOB} use a::log as l; macro_rules! say { ${RULES} { l::info!($($t)*); } } | say!(bind, x);
		a path from the crate | ${GLOB} macro_rules! say { ${RULES} { $crate::a::log::info!($($t)*); } } | say!(bind, x);
		a line for the bare name | ${GLOB} use a::log::info; macro_rules! say { ${RULES} { info!($($t)*); } } | say!(bind, x);
		a line where the macro is called | ${GLOB} ${SAY} | use a::log; say!(bind, x);
		a line in the rules | ${GLOB} macro_rules! say { ${RULES} { use crate::a::log; log::info!($($t)*); } } | say!(bind, x);
		rules that a macro writes | ${GLOB} use a::log; macro_rules! mk { () => { ${SAY.replaceAll("$($t:tt)*", "$m:ident, $x:ident").replaceAll("$($t)*", "$m, $x")} } } mk!(); | say!(bind, x);
		a metavariable of that name | use dep::log as other; macro_rules! say { ($log:ident, $m:ident, $x:ident) => { $log::info!($m, $x); } } | say!(other, bind, x);
		a crate line in the body | ${SAY} | extern crate dep as log; say!(bind, x);
		the arguments of a macro | ${GLOB} use a::log; macro_rules! w { ${RULES} { $($t)* } } | w! { log::info!(bind, x); }
		the arguments of a macro of another crate | ${GLOB} use a::log; | dep::code! { log::info!(bind, x); }`),
	)(
		"may bind a variable where log in a macro may come from elsewhere: %s",
		async (_n, items, body) => {
			expect(await goOfValue(items, body)).toEqual(["::go"]);
		},
	);

	it.each(
		table(`
		a line for it | pub mod a { dep::mk_mod!(log); } use a::log; ${SAY}
		its name in the rules | dep::mk_mod!(log); ${SAY}`),
	)(
		"may bind a variable where no manifest has log and a macro is given that name: %s",
		async (_n, items) => {
			const files = manifest('dep = "1"');
			expect(await goOfValue(items, "say!(bind, x);", files)).toEqual(["::go"]);
		},
	);

	it("may define a type where log in the rules of a macro may come from elsewhere", async () => {
		const items = `${GLOB} use a::log; ${SAY} macro_rules! def { ($n:ident) => { struct $n; impl $n { fn go(self) {} } } }`;
		expect(await goOfValue(items, "say!(def, W); let x = W;")).toEqual([
			"::go",
		]);
	});

	it.each(
		table(`
		its name | ${SAY}
		its root | macro_rules! say { ${RULES} { ::log::info!($($t)*); } }
		its root beside a line of that name | ${GLOB} use a::log; macro_rules! say { ${RULES} { ::log::info!($($t)*); } }
		a re-export of the crate | pub mod a { pub use log; } use a::log; ${SAY}
		a path from the crate | pub mod a { pub use log; } macro_rules! say { ${RULES} { $crate::a::log::info!($($t)*); } }
		the bare name | use log::info; macro_rules! say { ${RULES} { info!($($t)*); } }
		its name beside a function of that name | mod f { pub fn log() {} } use f::log; ${SAY}`),
	)("binds none where log in a macro is certain by %s", async (_n, items) => {
		expect(await goOfValue(items)).toEqual(["src/lib.rs::Z.go"]);
	});

	it.each([
		["does not name log", "fn f() { other(); }", "Z.go"],
		["has a line that brings another log", "use dep::log;", "::go"],
		["has a glob of another crate", "use dep::*;", "::go"],
		["gives the name to a macro", "dep::mk_mod!(log);", "::go"],
		["has a module log", "mod log { pub use dep::log::*; }", "::go"],
		["has a module log in a file", "mod log;", "::go"],
		["gives the name to a crate", "extern crate dep as log;", "::go"],
		["has the line in a body", "fn f() { use dep::log; other(); }", "::go"],
	])(
		"knows log in the rules of a macro beside a file of no crate that %s",
		async (_n, source, want) => {
			const files = { ...BOTH, "ui/orphan.rs": source };
			expect(await goOfValue(SAY, "say!(bind, x);", files)).toEqual([
				want === "::go" ? want : `src/lib.rs::${want}`,
			]);
		},
	);

	it("does not know log in the rules of a macro that a file of no crate has", async () => {
		const files = {
			...BOTH,
			"src/lib.rs": `${SAY} pub fn f() { say!(1); }`,
			"ui/orphan.rs": `${SAY} ${VALUES} fn run() { let x = Z; say!(bind, x); x.go(); }`,
		};
		expect(await callsOf(files, "ui/orphan.rs::run", "go")).toEqual(["::go"]);
	});

	it.each([
		["may be another one by a glob", "pub use dep::*;", "", "::go"],
		["is the crate by a re-export", "pub use log;", 'log = "0.4"', "Z.go"],
	])(
		"resolves a line for log from a crate of the repo: the macro %s",
		async (_n, library, dependency, want) => {
			const crate = (name: string, dependencies: string): string =>
				`[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\ndep = "1"\n${dependencies}\n`;
			const files = {
				"Cargo.toml": '[workspace]\nmembers = ["app", "lib2"]\n',
				"app/Cargo.toml": crate(
					"app",
					'log = "0.4"\nlib2 = { path = "../lib2" }',
				),
				"app/src/lib.rs": `use lib2::log; ${SAY} ${VALUES} fn run() { let x = Z; say!(bind, x); x.go(); }`,
				"lib2/Cargo.toml": crate("lib2", dependency),
				"lib2/src/lib.rs": library,
			};
			expect(await callsOf(files, "app/src/lib.rs::run", "go")).toEqual([
				want === "::go" ? want : `app/src/lib.rs::${want}`,
			]);
		},
	);

	const Z = "#[derive(Debug)] pub struct Z; impl Z { pub fn go(&self) {} }";

	it.each(
		table(`
		a parameter | - | log: &Z | log::info!("{:?}", log); log.go();
		the variable of a loop | - | logs: &[Z] | for log in logs { log::info!("{:?}", log); log.go(); }
		a variable of a let | - | x: &Z | let log = x; log::info!("{:?}", log); log.go();
		the parameter of a closure | - | x: &Z | let f = |log: &Z| { log::info!("{:?}", log); log.go(); }; f(x);
		a variable of a pattern | - | x: Option<&Z> | if let Some(log) = x { log::info!("{:?}", log); log.go(); }
		a field of the short form | struct H { log: Z } | h: H | let H { log } = h; log::info!("{:?}", log); log.go();
		a parameter called tracing | - | tracing: &Z | tracing::info!("{:?}", tracing); tracing.go();
		another variable of the block | - | log: &Z, x: &Z | log::info!("{:?}", log); x.go();
		one that format! is given | - | log: &Z | log::info!("{}", format!("{:?}", log)); log.go();
		one that rules log | macro_rules! say { ${RULES} { log::info!($($t)*); } } | log: &Z | say!("{:?}", log); log.go();
		a variable of the rules | macro_rules! say { ($e:expr) => { let log = $e; log::info!("{:?}", log); } } | x: &Z | say!(x); x.go();
		one with the other name of the crate | use log as journal; | journal: &Z | journal::info!("{:?}", journal); journal.go();`),
	)(
		"knows log beside a variable of that name: %s",
		async (_n, items, parameters, body) => {
			const source = `${items === "-" ? "" : items} ${Z} pub fn run(${parameters}) { ${body} }`;
			const files = {
				...manifest('log = "0.4"\ntracing = "0.1"'),
				"src/lib.rs": source,
			};
			expect(await callsOf(files, "src/lib.rs::run", "go")).toEqual([
				"src/lib.rs::Z.go",
			]);
		},
	);

	it.each(
		table(`
		nothing else has it | - | log::info!(bind, x);
		a glob may have it | use dep::*; | log::info!(bind, x);
		an import has it in some builds | #[cfg(y)] use dep::journal as log; | log::info!(bind, x);
		a function has it | fn log() {} | log::info!(bind, x);
		rules log beside that | macro_rules! both { ($n:ident) => { log::trace!($n); dep::mk_mod!($n); } } | both!(log); log::info!(bind, x);
		the rules of a macro have the path | ${SAY} | say!(bind, x);`),
	)(
		"does not know log where a macro is given the name and %s",
		async (_n, items, call) => {
			const source = inside(
				items === "-" ? "" : items,
				`dep::mk_mod!(log); ${call}`,
			);
			expect(await goIn(source, manifest('dep = "1"'))).toEqual(["::go"]);
		},
	);

	const SAY_LOG =
		'macro_rules! say { ($($t:tt)*) => { log::info!($($t)*); } } #[derive(Debug)] pub struct Z; impl Z { pub fn go(&self) {} } pub fn run(x: &Z) { say!("{:?}", x); x.go(); }';
	/** A crate of a workspace with a manifest that has the lines for its dependencies. */
	const member = (
		name: string,
		dependencies: string,
		source: string,
	): Record<string, string> => ({
		[`${name}/Cargo.toml`]: `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\n${dependencies}\n`,
		[`${name}/src/lib.rs`]: source,
	});
	const workspace = (
		...members: Record<string, string>[]
	): Record<string, string> => {
		const root = '[workspace]\nmembers = ["app", "lib2", "lib3"]\n';
		return Object.assign({ "Cargo.toml": root }, ...members);
	};
	const LAZY = "lazy_static::lazy_static! { static ref A: u8 = 1; }";
	const EXPORTED = `#[macro_export] ${SAY_LOG}`;
	const APP = 'app = { path = "../app" }\n';

	it.each([
		["has an item macro of another crate", 'lazy_static = "1"', LAZY],
		["has a glob of another crate", 'dep = "1"', "use dep::*;"],
		["gives the name to a module", "", "pub mod log { pub fn f() {} }"],
		["gives the name to a macro", 'dep = "1"', "dep::mk_mod!(log);"],
		["has the line in a macro", 'dep = "1"', "dep::m! { use dep::log; }"],
		["may call the crate", `${APP}lazy_static = "1"`, LAZY],
	])(
		"knows log in the rules of a macro beside a crate that %s",
		async (_n, dependencies, source) => {
			const files = workspace(
				member("app", 'log = "0.4"', SAY_LOG),
				member("lib2", dependencies, source),
			);
			expect(await callsOf(files, "app/src/lib.rs::run", "go")).toEqual([
				"app/src/lib.rs::Z.go",
			]);
		},
	);

	it("knows log in the arguments of a macro beside a crate without it", async () => {
		const source = `${BOUND} macro_rules! w { ($($t:tt)*) => { $($t)* } } pub fn t() { let x = Z; w! { log::info!("{:?}", 1); } x.go(); }`;
		const files = workspace(
			member("app", 'log = "0.4"', source),
			member("lib2", 'lazy_static = "1"', LAZY),
		);
		expect(await callsOf(files, "app/src/lib.rs::t", "go")).toEqual([
			"app/src/lib.rs::Z.go",
		]);
	});

	it("knows log in the rules of an exported macro beside a crate that cannot call it", async () => {
		const files = workspace(
			member("app", 'log = "0.4"', EXPORTED),
			member("lib2", 'lazy_static = "1"', LAZY),
		);
		expect(await callsOf(files, "app/src/lib.rs::run", "go")).toEqual([
			"app/src/lib.rs::Z.go",
		]);
	});

	const USES_DEP = 'dep = "1"\n';
	it.each([
		["", EXPORTED, member("lib2", APP + USES_DEP, "use dep::*;")],
		[
			" through another one",
			EXPORTED,
			{
				...member("lib2", APP, "pub use app::say;"),
				...member(
					"lib3",
					`lib2 = { path = "../lib2" }\n${USES_DEP}`,
					"use dep::*;",
				),
			},
		],
		[
			", which a macro writes",
			"macro_rules! mk { ($d:tt $(#[$m:meta])*) => { $(#[$m])* macro_rules! say { ($d($d t:tt)*) => { log::info!($d($d t)*); } } } } mk!($ #[macro_export]);",
			member("lib2", APP + USES_DEP, "use dep::*;"),
		],
	])(
		"does not know log in the rules of an exported macro that another crate may call%s",
		async (_n, source, callers) => {
			const app = `${source} ${BOUND.replaceAll("Z", "W")} pub fn t() { let x = W; say!(bind, x); x.go(); }`;
			const files = workspace(member("app", 'log = "0.4"', app), callers);
			expect(await callsOf(files, "app/src/lib.rs::t", "go")).toEqual(["::go"]);
		},
	);

	it("does not know log where a crate that the macro is called beside gives the name", async () => {
		const files = workspace(
			member(
				"app",
				'log = "0.4"\nlib2 = { path = "../lib2" }',
				`${SAY} ${VALUES} lib2::mk!(); fn run() { let x = Z; say!(bind, x); x.go(); }`,
			),
			member(
				"lib2",
				USES_DEP,
				"#[macro_export] macro_rules! mk { () => { use dep::log; } }",
			),
		);
		expect(await callsOf(files, "app/src/lib.rs::run", "go")).toEqual(["::go"]);
	});

	const PROC_MACRO = "\n[lib]\nproc-macro = true\n";
	const QUOTE =
		"macro_rules! quote { ($($t:tt)*) => { stringify!($($t)*).parse::<TokenStream>().unwrap() } }";
	/** An attribute macro that writes the tokens in front of its item. */
	const attribute = (tokens: string): string =>
		`extern crate proc_macro; use proc_macro::TokenStream; ${QUOTE} #[proc_macro_attribute] pub fn with(_: TokenStream, item: TokenStream) -> TokenStream { let mut all: TokenStream = ${tokens}; all.extend(item); all }`;
	const USE_LOG = "quote! { use dep::log; }.into()";
	const LOG = 'log = "0.4"\n';
	const USES_LIB2 = 'lib2 = { path = "../lib2" }\n';
	const OPTIONAL = 'log = { version = "0.4", optional = true }\n';
	const ON_RUN = `${SAY} ${YZ} #[lib2::with] fn run() { let x = Z; say!(bind, x); x.go(); }`;
	const ON_STRUCT = `${SAY} ${YZ} #[lib2::with] struct Q; fn run() { let x = Z; say!(bind, x); x.go(); }`;
	const goBesideMacros = (
		app: Record<string, string>,
		...others: Record<string, string>[]
	): Promise<string[]> =>
		callsOf(workspace(app, ...others), "app/src/lib.rs::run", "go");

	it.each([
		["in front of a function", LOG, ON_RUN, USE_LOG],
		[
			"in front of a struct, where log is optional",
			OPTIONAL,
			ON_STRUCT,
			USE_LOG,
		],
		[
			"from a string",
			LOG,
			ON_RUN,
			'"use dep::log;\\nuse dep::x;".parse().unwrap()',
		],
		[
			"from a string with places",
			LOG,
			ON_RUN,
			'format!("mod log {{ pub use {}::info; }}", "dep").parse().unwrap()',
		],
		["from a raw string", LOG, ON_RUN, 'r#"use dep::log;"#.parse().unwrap()'],
	])(
		"does not know log where a proc macro of the repo writes the name %s",
		async (_n, log, source, tokens) => {
			const app = member("app", `dep = "1"\n${log}${USES_LIB2}`, source);
			const macros = member("lib2", PROC_MACRO, attribute(tokens));
			expect(await goBesideMacros(app, macros)).toEqual(["::go"]);
		},
	);

	it("does not know log where a proc macro takes the name from a library", async () => {
		const app = member("app", `dep = "1"\n${LOG}${USES_LIB2}`, ON_RUN);
		const uses = `lib3 = { path = "../lib3" }${PROC_MACRO}`;
		const macros = member("lib2", uses, attribute("lib3::line().into()"));
		const line =
			"pub fn line() -> proc_macro2::TokenStream { quote::quote! { use dep::log; } }";
		const library = member("lib3", 'quote = "1"\nproc-macro2 = "1"', line);
		expect(await goBesideMacros(app, macros, library)).toEqual(["::go"]);
	});

	it.each([
		["writes nothing of the name", "quote! { const _: () = (); }.into()"],
		[
			"only speaks of the name",
			'{ let _ = "use log or dep"; quote! {} }.into()',
		],
		["cannot be called there", USE_LOG, ""],
	])(
		"knows log beside a proc macro of the repo that %s",
		async (_n, tokens, uses = USES_LIB2) => {
			const source = uses ? ON_RUN : ON_RUN.replace("#[lib2::with]", "");
			const app = member("app", `dep = "1"\n${LOG}${uses}`, source);
			const macros = member("lib2", PROC_MACRO, attribute(tokens));
			expect(await goBesideMacros(app, macros)).toEqual([
				"app/src/lib.rs::Z.go",
			]);
		},
	);

	const SAY_NOTHING = "macro_rules! say { ($($t:tt)*) => {} }";

	it.each([
		'include!("../../app/src/m.rs");',
		'include!(concat!("../../app/src/", "m", ".rs"));',
		'include!(env!("FILE"));',
	])(
		"does not know log in the rules of a file that another crate may bring: %s",
		async (line) => {
			const source = `#[macro_use] mod inc { ${line} } use dep::log; mod k { ${SAY_NOTHING} } ${YZ} fn run() { let x = Z; say!(bind, x); x.go(); }`;
			const files = workspace(
				member("app", LOG, "#[macro_use] mod m;"),
				member("lib2", `dep = "1"\n${LOG}`, source),
				{ "app/src/m.rs": SAY },
			);
			const caller = "lib2/src/lib.rs::run";
			expect(await callsOf(files, caller, "go")).toEqual(["::go"]);
		},
	);

	it.each([
		["another log", "pub use dep::log;", "::go"],
		["the same log", "pub use log;", "app/src/shared.rs::Z.go"],
	])(
		"knows log in a file that a macro brings to the library too by %s there",
		async (_n, line, want) => {
			const say = SAY.replace("log::info", "crate::log::info");
			const files = {
				...workspace(
					member("app", `dep = "1"\n${LOG}`, `cfg! { mod shared; } ${line}`),
				),
				"app/src/main.rs": "mod shared; pub use log; fn main() {}",
				"app/src/shared.rs": `${say} ${YZ} pub fn run() { let x = Z; say!(bind, x); x.go(); }`,
			};
			const caller = "app/src/shared.rs::run";
			expect(await callsOf(files, caller, "go")).toEqual([want]);
		},
	);

	const SAY_BIND = "macro_rules! say { ($m:ident, $n:ident) => { $m!($n); } }";
	const SHOWS_Z = `${SAY} #[derive(Debug)] struct Z; impl Z { fn go(&self) {} } fn run() { let x = Z; say!("{:?}", x); x.go(); }`;
	const RUN_SAY = `${YZ} fn run() { let x = Z; say!(bind, x); x.go(); }`;
	const RUN_BARE = `use log::info; ${YZ} fn run() { let x = Z; info!(bind, x); x.go(); }`;
	const CALLS_INNER = `macro_rules! say { ($m:ident, $n:ident) => { inner!($m, $n); } } macro_rules! inner { ($m:ident, $n:ident) => {} } ${RUN_SAY}`;

	it.each([
		[
			"leads to log in doubt",
			SHOWS_Z,
			`${SAY} pub enum E { A } #[cfg(test)] mod tests { use super::*; fn f() { use self::E::*; } dep::none!{} }`,
		],
		["leads to another log", SHOWS_Z, `${SAY} use dep::log;`],
		[
			"leads to a module log",
			SHOWS_Z,
			`${SAY} mod log { pub use dep::g::info; }`,
		],
		["binds what it is given", `${SAY_NOTHING} ${RUN_SAY}`, SAY_BIND],
		[
			"has the name of one that the other calls",
			CALLS_INNER,
			SAY_BIND.replace("say", "inner"),
		],
		["has the name of one of log", RUN_BARE, SAY_BIND.replace("say", "info")],
		["is exported", `${SAY_NOTHING} ${RUN_SAY}`, `#[macro_export] ${SAY_BIND}`],
	])(
		"follows a call past a macro of its name in a crate that it cannot reach, which %s",
		async (_n, source, other) => {
			const app = member("app", `dep = "1"\n${LOG}`, source);
			const lib2 = member("lib2", `dep = "1"\n${LOG}`, other);
			expect(await goBesideMacros(app, lib2)).toEqual(["app/src/lib.rs::Z.go"]);
		},
	);

	it("follows a call past what a macro of its name defines in a crate that it cannot reach", async () => {
		const files = workspace(
			member(
				"app",
				"",
				"macro_rules! decl { () => {} } fn go() {} fn run() { decl!(); go(); }",
			),
			member("lib2", "", "macro_rules! decl { () => { fn go() {} } }"),
		);
		expect(await callsOf(files, "app/src/lib.rs::run", "go")).toEqual([
			"app/src/lib.rs::go",
		]);
	});

	it("takes a macro of another crate for no private one of its name next door", async () => {
		const files = workspace(
			member(
				"app",
				'dep = "1"',
				"#[macro_use] extern crate dep; use k::*; mod k { pub fn go() {} } code! { fn go() {} } fn run() { go(); }",
			),
			member("lib2", "", "macro_rules! code { ($($t:tt)*) => {} }"),
		);
		expect(await callsOf(files, "app/src/lib.rs::run", "go")).toEqual(["::go"]);
	});

	const BESIDE_OWN = `mod k { ${SAY_NOTHING} } ${RUN_SAY}`;
	const EXPORTS = `#[macro_export] ${SAY_BIND}`;
	const HAS_FILE = { "lib2/src/m.rs": SAY_BIND };
	it.each<[string, string, Record<string, string>]>([
		[
			"is exported and brought by #[macro_use]",
			`#[macro_use] extern crate lib2; ${BESIDE_OWN}`,
			member("lib2", "", EXPORTS),
		],
		[
			"is exported behind a cfg",
			`use lib2::say; ${BESIDE_OWN}`,
			member("lib2", "", `#[cfg_attr(x, macro_export)] ${SAY_BIND}`),
		],
		[
			"is exported by a crate behind that one",
			`use lib2::say; ${BESIDE_OWN}`,
			{
				...member("lib2", 'lib3 = { path = "../lib3" }', "pub use lib3::say;"),
				...member("lib3", "", EXPORTS),
			},
		],
		[
			"is written by an exported one",
			`lib2::mk!(); ${BESIDE_OWN}`,
			member(
				"lib2",
				"",
				`#[macro_export] macro_rules! mk { () => { ${SAY_BIND} } }`,
			),
		],
		[
			"has its name from a call",
			`use lib2::say; ${BESIDE_OWN}`,
			member(
				"lib2",
				"",
				"macro_rules! mk { ($s:ident) => { #[macro_export] macro_rules! $s { ($m:ident, $n:ident) => { $m!($n); } } } } mk!(say);",
			),
		],
		[
			"has another one of its name around the exported call",
			`macro_rules! inner { ($m:ident, $n:ident) => { $m!($n); } } ${YZ} fn run() { let x = Z; lib2::say!(bind, x); x.go(); }`,
			member(
				"lib2",
				"",
				"#[macro_export] macro_rules! say { ($($t:tt)*) => { inner!($($t)*); } } macro_rules! inner { ($($t:tt)*) => {} }",
			),
		],
		[
			"stands in a file of both crates",
			`#[path = "../../lib2/src/m.rs"] #[macro_use] mod m; ${BESIDE_OWN}`,
			{ ...member("lib2", "", "mod m;"), ...HAS_FILE },
		],
		[
			"stands in a file that include! reads",
			`#[macro_use] mod inc { include!("../../lib2/src/m.rs"); } ${BESIDE_OWN}`,
			{ ...member("lib2", "", "mod m;"), ...HAS_FILE },
		],
		[
			"stands in a file whose path is put together",
			`#[macro_use] mod inc { include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../lib2/src/m.rs")); } ${BESIDE_OWN}`,
			{ ...member("lib2", "", "mod m;"), ...HAS_FILE },
		],
		[
			"stands in a file that another one includes",
			`#[macro_use] mod inc { include!("../../lib2/src/a.rs"); } ${BESIDE_OWN}`,
			{
				...member("lib2", "", "mod a; mod m;"),
				"lib2/src/a.rs": 'include!("m.rs");',
				...HAS_FILE,
			},
		],
		[
			"stands in a file of a line in a macro",
			`dep::code! { #[path = "../../lib2/src/m.rs"] #[macro_use] mod m; } ${BESIDE_OWN}`,
			{ ...member("lib2", "", "mod m;"), ...HAS_FILE },
		],
		[
			"stands in a file of no crate",
			BESIDE_OWN,
			{ ...member("lib2", "", ""), "lib2/lost/m.rs": SAY_BIND },
		],
	])(
		"follows a call to a macro of its name in another crate that %s",
		async (_n, source, others) => {
			const uses = `dep = "1"\n${USES_LIB2}`;
			const app = member("app", uses, source);
			expect(await goBesideMacros(app, others)).toEqual(["::go"]);
		},
	);

	const NEXT_DOOR = {
		...member("lib2", "", "#[macro_use] mod m;"),
		...HAS_FILE,
	};
	it.each([
		'include!(concat!("../../lib2/src/", "m", ".rs"));',
		'include!(concat!("../../lib2/src/", "m.rs",),);',
		'include!(env!("FILE"));',
		'include!("../../lib2/src/\\x6d.rs");',
		'dep::inc!("../../lib2/src/m.rs");',
		'macro_rules! inc { ($f:ident) => { include!(concat!("../../lib2/src/", stringify!($f), ".rs")); } } inc!(m);',
		'#[macro_use] #[path = "../../lib2/src/\\x6d.rs"] mod m;',
		'dep::code! { #[macro_use] #[path = "../../lib2/src/\\x6d.rs"] mod m; }',
		'#[macro_use] mod inc { include!("../../lib2/src/lib.rs"); }',
	])(
		"follows a call to the macros of a file next door that this line may bring: %s",
		async (line) => {
			const app = member("app", 'dep = "1"', `${line} ${BESIDE_OWN}`);
			expect(await goBesideMacros(app, NEXT_DOOR)).toEqual(["::go"]);
		},
	);

	it.each([
		"#[macro_use] mod gone;",
		'include!("gone.rs");',
		'include!(concat!(env!("OUT_DIR"), "/gone.rs"));',
		'println!("../../lib2/src/m.rs");',
	])(
		"follows a call past the macros of a file next door that this line cannot bring: %s",
		async (line) => {
			const app = member("app", "", `${line} ${BESIDE_OWN}`);
			expect(await goBesideMacros(app, NEXT_DOOR)).toEqual([
				"app/src/lib.rs::Z.go",
			]);
		},
	);

	it.each([
		["log::info", "app/src/lib.rs::Z.go"],
		["dep::other", "::go"],
	])(
		"tells what the rules of a macro with %s name past one next door that is not read",
		async (macro, want) => {
			const app = member(
				"app",
				`dep = "1"\n${LOG}`,
				`macro_rules! say { ($($t:tt)*) => { ${macro}!($($t)*); let _: Option<Z> = None; } } struct Z; trait G { fn go(&self); } impl G for Z { fn go(&self) {} } fn run() { let x = Z; x.go(); }`,
			);
			const lib2 = member(
				"lib2",
				'dep = "1"',
				"macro_rules! say { ($($t:tt)*) => { dep::other!($($t)*); } }",
			);
			expect(await goBesideMacros(app, lib2)).toEqual([want]);
		},
	);

	it.each([
		["", "::go"],
		[SAY_NOTHING, "app/tests/t.rs::Z.go"],
	])(
		"follows a call in a test to the macros of its target alone: '%s'",
		async (own, want) => {
			const files = {
				...workspace(member("app", "", "mod m;")),
				"app/src/m.rs": SAY_BIND,
				"app/tests/t.rs": own
					? `${own} ${RUN_SAY}`
					: `#[path = "../src/m.rs"] #[macro_use] mod m; ${BESIDE_OWN}`,
			};
			expect(await callsOf(files, "app/tests/t.rs::run", "go")).toEqual([want]);
		},
	);

	it.each([
		["in a line of its own", "mod shared;", "::go"],
		["in a macro of another crate", "cfg! { mod shared; }", "::go"],
		[
			"in a macro that is given its name",
			"macro_rules! mods { ($($n:ident),*) => { $(mod $n;)* } } mods!(a, shared);",
			"::go",
		],
		[
			"nowhere",
			'cfg! { shared::run("shared.rs"); }',
			"app/src/shared.rs::Z.go",
		],
	])(
		"follows a call in a file of two targets, which the library names %s, to the macros of both",
		async (_n, line, want) => {
			const files = {
				...workspace(member("app", "", `${SAY_BIND} ${line}`)),
				"app/src/main.rs": `${SAY_NOTHING} mod shared; fn main() {}`,
				"app/src/shared.rs": RUN_SAY.replace("fn run", "pub fn run"),
			};
			const caller = "app/src/shared.rs::run";
			expect(await callsOf(files, caller, "go")).toEqual([want]);
		},
	);

	it("reads the rules of a crate of the repo that is named log", async () => {
		const info = "macro_rules! info { ($m:ident, $x:ident) => { $m!($x); } }";
		const files = {
			"Cargo.toml": '[workspace]\nmembers = ["app", "log"]\n',
			"app/Cargo.toml":
				'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nlog = { path = "../log" }\n',
			"app/src/lib.rs": inside(
				"use log as journal;",
				"journal::info!(bind, x);",
			),
			"log/Cargo.toml":
				'[package]\nname = "log"\nversion = "0.1.0"\nedition = "2021"\n',
			"log/src/lib.rs": `#[macro_export] ${info}`,
		};
		const found = await callsOf(files, "app/src/lib.rs::t", "go");
		expect(found.slice(-1)).toEqual(["::go"]);
	});
});

const M = "mod m { pub fn go() {} pub fn other() {} }";
const DEP = {
	"Cargo.toml":
		'[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\ndep = "1"\n',
};
/** `go()` in a module with `items` that takes it from a glob. */
const besideGlob = (items: string): Promise<string[]> =>
	goIn(`${M}\nuse m::*;\n${items}\nfn t() { go(); }`, DEP);

describe("an item macro beside a glob", () => {
	const LEFT = table(`
		compile_error! | #[cfg(windows)] compile_error!("no");
		a path to compile_error! | #[cfg(windows)] std::compile_error!("no");
		compile_error! with words | compile_error!(concat!("go", stringify!(go)));
		thread_local! | thread_local! { static X: u8 = 1; }
		thread_local! with a call | thread_local! { pub static X: u8 = const { m::go() }; static Y: u8 = 1 }
		thread_local! in parentheses | thread_local!(static X: u8 = go());
		an assertion | const _: () = (); assert!(true);
		a macro with another name | macro_rules! mk { ($n:ident) => { fn $n() {} } } mk!(other);
		a macro that is given it as a value | macro_rules! mk { ($n:ident, $e:expr) => { static $n: u8 = $e; } } mk!(X, go());
		a macro that only writes an impl | struct S; macro_rules! mk { ($t:ty) => { impl Clone for $t { fn clone(&self) -> Self { S } } } } mk!(S);
		a macro that only writes a constant without a name | macro_rules! mk { ($e:expr) => { const _: () = assert!($e); } } mk!(true);
		a macro that writes nothing | macro_rules! mk { ($($t:tt)*) => {} } mk!(fn go() {});
		a macro of another module | #[macro_use] mod mac { macro_rules! mk { ($n:ident) => { fn $n() {} } } } mk!(other);
		a macro beside one of its name that does not take the call | macro_rules! mk { ($n:ident) => {} } mod n { macro_rules! mk { ($a:ident $n:ident) => { fn $n() {} } } } mk!(go);
		a macro behind one of its name that does not take the call | mod n { macro_rules! mk { ($a:ident $n:ident) => { fn $n() {} } } } macro_rules! mk { ($n:ident) => {} } mk!(go);
		a macro by its path | mod mac { macro_rules! mk { ($n:ident) => { fn $n() {} } } pub(crate) use mk; } mac::mk!(other); crate::mac::mk!(x);
		a macro of the file beside a glob of another crate | macro_rules! mk { ($n:ident) => { fn $n() {} } } mod n { use dep::*; mk!(other); }
		a macro that is imported | mod mac { macro_rules! mk { ($n:ident) => { fn $n() {} } } pub(crate) use mk; } use mac::mk; mk!(other);
		an item without a visibility for a macro that drops it | macro_rules! omit { ($i:item) => {}; ($($t:tt)*) => { $($t)* } } macro_rules! mk { ($v:vis $n:ident) => { omit!($v fn $n() {}); } } mk!(go);
		an item with a visibility for a macro that drops it | macro_rules! omit { ($i:item) => {}; ($($t:tt)*) => { $($t)* } } macro_rules! mk { ($v:vis $n:ident) => { omit!(#[inline] $v fn $n() {}); } } mk!(pub go);
		a macro with an extern block | macro_rules! mk { ($n:ident) => { extern "C" { fn $n(); } } } mk!(other);
		a macro in an extern block | macro_rules! mk { ($n:ident) => { fn $n(); } } extern "C" { mk!(other); }
		a macro in the extern block of another module | macro_rules! mk { ($n:ident) => { fn $n(); } } mod n { extern "C" { mk!(go); } }`);

	it.each(LEFT)("leaves the name to the glob: %s", async (_n, items) => {
		expect(await besideGlob(items)).toEqual(["src/lib.rs::m.go"]);
	});

	it("reads a macro that writes many calls, and leaves more of them open", async () => {
		const items = (calls: number) => {
			const each = rep(calls, () => "$m!($t, (|x| x + 1), [a b c d]); ");
			return `macro_rules! one { ($t:ty, $e:expr, [$($n:ident)*]) => { impl Tr for $t { $(fn $n() { $e; })* } } }
macro_rules! mk { ($m:ident, $t:ident) => { ${each} } } mk!(one, W);`;
		};
		expect(await besideGlob(items(60))).toEqual(["src/lib.rs::m.go"]);
		expect(await besideGlob(items(400))).toEqual(["::go"]);
	});

	const TAKEN = table(`
		a macro that is given it | macro_rules! mk { ($n:ident) => { fn $n() {} } } mk!(go);
		a macro that writes it | macro_rules! mk { () => { fn go() {} } } mk!();
		the other of two macros of one name | macro_rules! mk { ($a:ident $n:ident) => {} } mod n { macro_rules! mk { ($n:ident) => { fn $n() {} } } } mk!(go);
		one of two macros of one name that may take the call | macro_rules! mk { ($e:expr) => {} } mod n { macro_rules! mk { ($($e:expr)? $(, $n:ident)?) => { fn $n() {} } } } mk!(go);
		one of two macros of one name that both do not take the call | macro_rules! mk { ($a:ident $n:ident) => {} } mod n { macro_rules! mk { ($n:ident + $a:ident) => { fn $n() {} } } } mk!(go);
		a macro with a glob | mod n { pub fn go() {} } macro_rules! mk { () => { use n::go; } } mk!();
		thread_local! | thread_local! { static go: u8 = 1; }
		thread_local! of another crate | use dep::thread_local; thread_local! { static X: u8 = 1; }
		compile_error! of the repo | macro_rules! compile_error { ($t:tt) => { fn go() {} } } compile_error!(1);
		compile_error! of another crate | dep::compile_error!("no");
		compile_error! that is imported | use dep::compile_error; compile_error!("no");
		a macro of another crate | dep::mk!(other);
		one of another crate with a name of the repo | macro_rules! mk { ($n:ident) => {} } dep::mk!(other);
		one that is imported with a name of the repo | mod mac { macro_rules! mk { ($n:ident) => {} } } use dep::mk; mk!(other);
		one that a glob of another crate may bring | mod mac { macro_rules! mk { ($n:ident) => {} } } use dep::*; mk!(other);
		one that a glob of another crate may bring in front of the own one | use dep::*; mk!(other); macro_rules! mk { ($n:ident) => {} }
		one that a glob of another crate may bring beside one in a body | fn f() { macro_rules! mk { ($n:ident) => {} } } use dep::*; mk!(other);
		include! | include!("x.in");
		a macro that calls one of another crate | macro_rules! mk { () => { dep::gen!(); } } mk!();
		a macro that includes a file | macro_rules! mk { () => { include!("x.in"); } } mk!();
		a macro that calls one that it is given | macro_rules! mk { ($m:ident) => { $m!(); } } mk!(gen);
		a macro that hands on to one of another crate | macro_rules! mk { ($($t:tt)*) => { dep::gen! { $($t)* } } } mk!(x);
		a macro with an extern block | macro_rules! mk { ($n:ident) => { extern "C" { fn $n(); } } } mk!(go);
		a macro that is given an extern block | macro_rules! mk { ($($t:tt)*) => { $($t)* } } mk!(extern "C" { fn go(); });
		a macro in an extern block | macro_rules! mk { ($n:ident) => { fn $n(); } } extern "C" { mk!(go); }
		one of another crate in an extern block | extern "C" { dep::mk!(other); }`);

	it.each(TAKEN)("may define the name: %s", async (_n, items) => {
		expect(await besideGlob(items)).toEqual(["::go"]);
	});

	it("counts in each of two modules of one name", async () => {
		const source = `${M}\nmacro_rules! mk { ($n:ident) => { pub fn $n() {} } }
#[cfg(unix)] mod a { mk!(go); pub use crate::m::*; }
#[cfg(not(unix))] mod a { mk!(x); pub use crate::m::*; }
fn t() { a::go(); }`;
		expect(await goIn(source)).toEqual(["::go"]);
	});

	const SUB = "mod n { pub mod sub { pub fn go() {} } }";
	const PATHS = table(`
		a macro of the repo | a::sub::go(); | macro_rules! mk { ($n:ident) => { pub mod $n { pub fn go() {} } } } | mk!
		one of another crate | a::sub::go(); | mod none {} | dep::mk!
		one of another crate, through an import | use a::sub; sub::go(); | mod none {} | dep::mk!
		a macro of the repo, through a glob | use a::sub::*; go(); | macro_rules! mk { ($n:ident) => { pub mod $n { pub fn go() {} } } } | mk!
		one of another crate, through a glob | use a::sub::*; go(); | mod none {} | dep::mk!
		one of another crate, through the glob of a module | b::go(); | mod b { pub use crate::a::sub::*; } | dep::mk!`);

	it.each(PATHS)(
		"counts for a path through the module: %s",
		async (_n, call, rules, macro) => {
			const at = (name: string, items: string): Promise<string[]> =>
				goIn(
					`${SUB} ${rules} mod a { ${macro}(${name}); ${items} } fn t() { ${call} }`,
					DEP,
				);
			const glob = "pub use crate::n::*;";
			// A macro of another crate may define a name that it is not given.
			const besideGlob = macro === "mk!" ? "src/lib.rs::n.sub.go" : "::go";
			expect(await at("other", glob)).toEqual([besideGlob]);
			expect(await at("sub", glob)).toEqual(["::go"]);
			const own = "#[cfg(x)] pub mod sub { pub fn go() {} }";
			expect(await at("sub", own)).toEqual(["::go"]);
			const line = "pub use crate::n::sub;";
			expect(await at("other", line)).toEqual(["src/lib.rs::n.sub.go"]);
		},
	);

	it("counts for what a glob of a module behind it brings", async () => {
		const at = (call: string, items: string): Promise<string[]> =>
			goIn(
				`pub struct K; pub struct J; impl J { pub fn go(&self) {} }
impl std::ops::Deref for K { type Target = J; fn deref(&self) -> &J { &J } }
mod n { pub mod sub { pub struct D; impl D { pub fn go() {} }
pub trait T { fn go(&self); } impl T for crate::K { fn go(&self) {} } } }
mod a { ${items} } use a::sub::*; fn t() { ${call} }`,
				DEP,
			);
		const glob = "pub use crate::n::*;";
		for (const [call, to] of [
			["D::go();", "n.sub.D.go"],
			["K.go();", "n.sub.K.go"],
		]) {
			expect(await at(call, `${glob} dep::mk!();`)).toEqual(["::go"]);
			expect(await at(call, glob)).toEqual([`src/lib.rs::${to}`]);
		}
	});

	const BEHIND_GLOB = table(`
		a module | pub mod c { pub fn go() {} } | c::go(); | c.go
		a type | pub struct C; impl C { pub fn go() {} } | C::go(); | C.go
		a trait | pub trait C { fn go() {} } impl C for u8 {} | <u8 as C>::go(); | C.go`);

	it.each(BEHIND_GLOB)(
		"counts for the first name of a path: %s",
		async (_n, items, call, to) => {
			const inModule = (use: string, macro: string): Promise<string[]> =>
				callsOf(
					{
						...DEP,
						"src/lib.rs": `${items} mod m { ${use} ${macro} fn t() { ${call} } }`,
					},
					"src/lib.rs::m.t",
					"go",
				);
			const name = /\bc\b/u.test(items) ? "c" : "C";
			const own = "macro_rules! mk { ($n:ident) => {} } mk!(other);";
			expect(await inModule("use super::*;", "dep::mk!(other);")).toEqual([
				"::go",
			]);
			for (const [use, macro] of [
				["use super::*;", own],
				["use super::*;", "thread_local! { static X: u8 = 1; }"],
				[`use super::${name};`, "dep::mk!(other);"],
			])
				expect(await inModule(use, macro)).toEqual([`src/lib.rs::${to}`]);
		},
	);

	it("brings no trait where its rules write no use line", async () => {
		const source = (rules: string): string =>
			`${X}
mod z { pub trait Zap { fn go(self); } impl Zap for super::X { fn go(self) {} } }
macro_rules! mk { ${rules} } mk!(a);
fn t(x: X) { x.go(); }`;
		const plain = '($n:ident) => { /* use */ const _: &str = "use"; }';
		const bring = "($n:ident) => { use z::Zap; }";
		expect(await goIn(source(plain))).toEqual(["src/lib.rs::X.go"]);
		expect(await goIn(source(bring))).toEqual(["::go"]);
	});
});

describe("a comment in the arguments of a macro", () => {
	const REST = "($($t:tt)*) => {}";
	const OUTER = `($i:ident) => {}; ($(#[$m:meta])* $i:ident) => { fn $i() {} }; ${REST}`;
	const INNER = `($i:ident) => {}; ($(#![$m:meta])* $i:ident) => { fn $i() {} }; ${REST}`;
	const STEP =
		"(@a $i:ident) => {}; (@a $(#[$m:meta])* $i:ident) => { fn $i() {} }";
	const FROM_GLOB = "src/lib.rs::m.go";

	const beside = (rules: string, call: string): Promise<string[]> =>
		besideGlob(`macro_rules! mk { ${rules} } ${call}`);

	it.each([
		["a line", OUTER, "mk! { /// x\ngo }"],
		["a line without text", OUTER, "mk! { ///\ngo }"],
		["a line with a bracket", OUTER, "mk! { /// {\ngo }"],
		["a block", OUTER, "mk! { /** x */ go }"],
		["a block that touches the name", OUTER, "mk! { /** x */go }"],
		["a block in a block", OUTER, "mk! { /** x /* y */ z */ go }"],
		["two that touch", OUTER, "mk! { /** x *//** y */ go }"],
		["a line about what is around", INNER, "mk! { //! x\ngo }"],
		["a block about what is around", INNER, "mk! { /*! x */ go }"],
		[
			"one in brackets",
			"({ $i:ident }) => {}; ({ #[$m:meta] $i:ident }) => { fn $i() {} }",
			"mk!({ /** x */ go });",
		],
		[
			"one that counts as two",
			`($a:tt $i:ident) => {}; ($a:tt $b:tt $i:ident) => { fn $i() {} }; ${REST}`,
			"mk!(/** x */ go);",
		],
		[
			"one that counts as three",
			`($a:tt $b:tt $i:ident) => {}; ($a:tt $b:tt $c:tt $i:ident) => { fn $i() {} }; ${REST}`,
			"mk!(/*! x */ go);",
		],
		[
			"one that is handed on",
			`${STEP}; ($($t:tt)*) => { mk!(@a $($t)*); }`,
			"mk!(/** x */ go);",
		],
		[
			"one that the macro writes",
			`${STEP}; ($i:ident) => { mk!(@a /** x */ $i); }`,
			"mk!(go);",
		],
	])("is an attribute: %s", async (_n, rules, call) => {
		expect(await beside(rules, call)).toEqual(["::go"]);
	});

	it.each([
		["a line", OUTER, "mk! { // x\ngo }"],
		["a line with four slashes", OUTER, "mk! { //// x\ngo }"],
		["a block", OUTER, "mk! { /* x */ go }"],
		["a block with three stars", OUTER, "mk! { /*** x */ go }"],
		["an empty block", OUTER, "mk! { /**/ go }"],
		["a block of stars", OUTER, "mk! { /***/ go }"],
		["one of the other kind", OUTER, "mk! { //! x\ngo }"],
		["one of the first kind", INNER, "mk! { /// x\ngo }"],
		[
			"one that is handed on",
			`${STEP}; ($($t:tt)*) => { mk!(@a $($t)*); }`,
			"mk!(/* x */ go);",
		],
		[
			"one that holds the name",
			"($(#[$m:meta])* $n:ident) => { $(#[$m])* struct $n; }",
			"mk!(/** go */ W);",
		],
	])("changes nothing: %s", async (_n, rules, call) => {
		expect(await beside(rules, call)).toEqual([FROM_GLOB]);
	});

	it.each([
		["in front", "/** x */ $i:ident", "go", "/** x */ go"],
		["between", "$a:ident /** x */ $i:ident", "x go", "x /** x */ go"],
		["behind", "$i:ident /** x */", "go", "go /** x */"],
		["in brackets", "[/** x */] $i:ident", "[] go", "[/** x */] go"],
	])("is nothing in a rule: %s", async (_n, matcher, fitting, other) => {
		const rules = `(${matcher}) => { fn $i() {} }; ${REST}`;
		expect(await beside(rules, `mk!(${fitting});`)).toEqual(["::go"]);
		expect(await beside(rules, `mk!(${other});`)).toEqual([FROM_GLOB]);
	});
});

describe("what a macro takes as one token", () => {
	/** The outcome of `go()` when the macro defines `go` behind `count` tokens and nothing otherwise. */
	const behind = (count: number, tokens: string): Promise<string[]> => {
		const taken = rep(count, (i) => `$t${i}:tt `);
		const rules = `(${taken} $i:ident) => { fn $i() {} }; ($($t:tt)*) => {}`;
		return besideGlob(`macro_rules! mk { ${rules} } mk!(${tokens} go);`);
	};

	it.each([
		["a.0.1", 3],
		["a.0.1.2", 5],
		["a.0 .1", 5],
		["a.0.b", 5],
		["a..0.1", 3],
		['"a"b', 1],
		["'a'b", 1],
		["'a 'b", 2],
		["a>>=b", 3],
		["a> >b", 4],
		["a::b", 3],
		["(a b)", 1],
	])("counts %s as rustc does", async (tokens, count) => {
		expect(await behind(count, tokens)).toEqual(["::go"]);
		expect(await behind(count + 1, tokens)).toEqual(["src/lib.rs::m.go"]);
	});
});

describe("a rule for one kind of argument", () => {
	const DEFINES = "{ fn go() {} }";
	const REST = "($($t:tt)*) =>";
	const FROM_GLOB = "src/lib.rs::m.go";
	/** The outcome of `go()` where only the rule for `kind` defines it, and where only the rule for the rest does. */
	const byRule = async (kind: string, given: string): Promise<string[][]> => {
		const of = (rules: string): Promise<string[]> =>
			besideGlob(`macro_rules! mk { ${rules} } mk!(${given});`);
		return [
			await of(`($a:${kind}) => ${DEFINES}; ${REST} {}`),
			await of(`($a:${kind}) => {}; ${REST} ${DEFINES}`),
		];
	};

	it.each([
		["path", "a::b::<u8>"],
		["path", "crate::a"],
		["meta", "a(b, c)"],
		["literal", "-1"],
		["literal", "-true"],
		["expr", "a::b"],
		["expr", "<a>::b"],
		["expr", "self.a"],
		["expr_2021", "a + 1"],
		["ty", "a::B"],
		["ty", "<A as B>::C"],
		["ty", "_"],
		["pat", "_"],
	])("takes, as $%s, %s", async (kind, given) => {
		expect(await byRule(kind, given)).toEqual([["::go"], [FROM_GLOB]]);
	});

	it.each([
		["path", "<a>::b"],
		["path", "<A as B>::C"],
		["meta", "<a>::b"],
		["literal", "a"],
		["expr", "macro"],
		["expr", "final a"],
		["expr", "typeof(a)"],
		["expr", "fn"],
		["expr_2021", "virtual"],
		["expr_2021", "_"],
		["ty", "macro"],
		["ty", "box"],
		["ty", "do"],
		["ty", "yield"],
		["ty", "struct"],
		["block", "a"],
	])("leaves to the next rule, as $%s, %s", async (kind, given) => {
		expect(await byRule(kind, given)).toEqual([[FROM_GLOB], ["::go"]]);
	});

	// The edition of the macro decides.
	it.each([
		["expr", "_"],
		["expr", "const { 1 }"],
		["ty", "async"],
		["ty", "try"],
		["ty", "gen"],
	])("may take, as $%s, %s", async (kind, given) => {
		expect(await byRule(kind, given)).toEqual([["::go"], ["::go"]]);
	});
});

describe("an import of a name with a half that a macro may define", () => {
	const RULES = `macro_rules! func { ($n:ident) => { pub fn $n() {} } }
macro_rules! typed { ($n:ident) => { pub struct $n { a: u8 } } }
mod o { pub fn go() {} pub struct V; impl V { pub fn go() {} } }`;
	const ROWS = table(`
		a function beside a module | pub mod go {} func!(go); | go(); | ::go
		a function beside a module, of another crate | pub mod go {} dep::func!(go); | go(); | ::go
		a function beside a module, of a macro that is not read | pub mod go {} dep::func!(); | go(); | ::go
		a type beside a function | pub fn V() {} typed!(V); | V::go(); | ::go
		no function beside a module | pub mod go {} func!(x); | go(); | src/lib.rs::o.go
		no macro beside a module | pub mod go {} | go(); | src/lib.rs::o.go
		no type beside a function | pub fn V() {} func!(x); | V::go(); | src/lib.rs::o.V.go`);

	it.each(ROWS)(
		"is in doubt beside a glob: %s",
		async (_n, items, call, want) => {
			const name = call.split(/\W/u)[0];
			const uses = `use m::${name}; use o::*;`;
			const module = `${RULES} mod m { ${items} }`;
			const outside = `${module} ${uses} fn t() { ${call} }`;
			expect(await goIn(outside, DEP)).toEqual([want]);
			const inside = `${module} fn t() { ${uses} ${call} }`;
			expect(await goIn(inside, DEP)).toEqual([want]);
		},
	);

	const BESIDE = table(`
		of every configuration | dep::pin!(go); | #[allow(unused)]
		of a macro with other words | dep::pin!(x); | #[allow(unused)]
		of one configuration | dep::pin!(go); | #[cfg(x)]`);

	it.each(BESIDE)(
		"keeps a function beside the module of its name: %s",
		async (_n, macro, cfg) => {
			const source = `mod io { ${cfg} mod go { ${macro} pub fn go() {} pub struct Go; }
${cfg} pub use self::go::{go, Go};
${cfg} pub mod user { use super::go; pub fn t() { go(); } } }`;
			const files = { ...DEP, "src/lib.rs": source };
			const caller = "src/lib.rs::io.user.t";
			expect(await callsOf(files, caller, "go")).toEqual([
				"src/lib.rs::io.go.go",
			]);
		},
	);

	it("leaves a name of the prelude to std unless a macro holds it", async () => {
		const source = (macro: string): string => `mod m { ${macro} }
pub mod e { ${macro} pub enum Err { A } } pub use e::Err;
mod user { use crate::Err; pub fn t() { Err(1); Err::A; } }`;
		const errIn = (macro: string): Promise<string[]> =>
			callsOf(
				{ ...DEP, "src/lib.rs": source(macro) },
				"src/lib.rs::user.t",
				"Err",
			);
		expect(await errIn("dep::mk!(x);")).toEqual(["none"]);
		expect(await errIn("dep::mk!(Err);")).toEqual(["::Err"]);
	});
});

describe("a macro with many names", () => {
	const many = rep(200, (i) => `fn f${i}() {} `);

	it("defines those and no other", async () => {
		const rules = `() => { ${many} }`;
		expect(await inBody(rules, "mk!();")).toEqual([OWN]);
		const withIt = rules.replace("f150", "go");
		expect(await inBody(withIt, "mk!();")).toEqual(["::go"]);
	});

	/** `length` macros that each define a function and call the next one. */
	const chain = (length: number): string =>
		rep(length, (i) => {
			const body = `fn g${i}() {} c${i + 1}!($e);`;
			return `macro_rules! c${i} { ($e:expr) => { ${body} } }\n`;
		});

	it("defines those and no other when it is called by others", async () => {
		// What `if` says is not read, so all that the macros behind it define counts.
		const source = (last: string): string => `${T}\n${chain(80)}
macro_rules! c80 { ($e:expr) => { ${last} } }
fn t() { c0!(if a { b } else { c }); go(); }`;
		expect(await goIn(source(many))).toEqual([OWN]);
		expect(await goIn(source(`${many} fn go() {}`))).toEqual(["::go"]);
	});

	it("may define any when the macros of the repo hand on too many, in every order of the files", async () => {
		const files = Object.entries({
			"src/lib.rs": `#[macro_use] mod a; #[macro_use] mod b; ${T}
fn t() { alone!(if a { b } else { c }); go(); }`,
			"src/a.rs": `${chain(1500)} macro_rules! c1500 { ($e:expr) => {} }`,
			"src/b.rs": "macro_rules! alone { ($e:expr) => { fn x() {} } }",
		});
		for (const list of [files, [...files].reverse()])
			expect(
				await callsOf(Object.fromEntries(list), "src/lib.rs::t", "go"),
			).toEqual(["::go"]);
	}, 60_000);
});
