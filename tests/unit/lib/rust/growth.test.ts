import { expect, it } from "vitest";
import { growth, leastTime } from "../../../helpers/cpu-time.js";
import { analyze } from "../../../helpers/rust-analyze.js";

const rep = (n: number, text: string) => text.repeat(n);
const numbered = (n: number, text: (i: number) => string) =>
	Array.from({ length: n }, (_, i) => text(i)).join("\n");

it.each<[string, number, (n: number) => string | Record<string, string>]>([
	["attributes on one item", 400, (n) => `${rep(n, "#[a]\n")}fn f() {}`],
	[
		"calls that nothing closes",
		4000,
		(n) => `fn g(x: u8) {} fn f() { ${rep(n, "g(")}`,
	],
	[
		"brackets that close nothing",
		2000,
		(n) => `fn f() {} ${rep(n, "(")}${rep(n, "]")}`,
	],
	[
		"type arguments in type arguments",
		1000,
		(n) => `fn g() {} fn f() { m!(${rep(n, "g::<")}u8${rep(n, ">()")}); }`,
	],
	[
		"paths behind type arguments",
		1000,
		(n) => `fn g() {} fn f() { m!(${rep(n, "a::<")}u8${rep(n, ">::g()")}); }`,
	],
	[
		"calls of a macro in its own arguments",
		1000,
		(n) =>
			`macro_rules! a { ($i:ident) => { ${rep(n, "a!(")}$i${rep(n, ")")} } }
			macro_rules! b { ($i:ident) => {} } use crate::b as a; fn f(s: u8) { a!(s); }`,
	],
	[
		"calls of a macro in its arguments in a body",
		1000,
		(n) =>
			`macro_rules! a { ($i:item) => { $i } } fn f() { ${rep(n, "a!(")}fn g() {}${rep(n, ")")}; }`,
	],
	[
		"lists in the lists of a macro",
		2000,
		(n) =>
			`macro_rules! a { ($i:ident) => { ${rep(n, "$($i ")}${rep(n, ")*")} } } fn f(s: u8) { a!(s); }`,
	],
	[
		"macros that call one another",
		250,
		// Each call in `f` writes out rules up to a limit, which takes the same time for each size.
		(n) =>
			Array.from(
				{ length: n },
				(_, i) =>
					`macro_rules! m${i} { ($i:ident) => { fn f${i}() {} m${(i + 1) % n}!($i); } }\n`,
			).join("") + `fn f(s: u8) { ${numbered(n / 25, (i) => `m${i}!(s);`)} }`,
	],
	[
		"the arguments of a macro that takes a list",
		2000,
		(n) =>
			`macro_rules! a { ($($i:ident = $e:expr),* $(,)?) => { $(static $i: u8 = $e;)* } }
			fn f() { a!(${rep(n, "X = g(1) + 2, ")}); f(); }`,
	],
	[
		"the arguments of a macro that takes one by one",
		2000,
		(n) =>
			`macro_rules! a { () => {}; ($i:ident $($t:tt)*) => { fn $i() {} a!($($t)*); } }
			fn f() { a!(${rep(n, "x ")}); f(); }`,
	],
	[
		"the arguments of a macro with lists in lists",
		2000,
		(n) =>
			`macro_rules! a { ($($($($i:ident)* ;)* |)*) => { $($($(fn $i() {})*)*)* } }
			fn f() { a!(${rep(n, "x y ; z ; | ")}); f(); }`,
	],
	[
		"calls of a macro with many names",
		500,
		(n) =>
			`macro_rules! a { ($e:expr) => { ${numbered(n, (i) => `fn g${i}() {}`)} } }
			${numbered(n, (i) => `fn f${i}() { a!(if x { y } else { z }); f${i}(); }`)}`,
	],
	[
		"macros in macros",
		300,
		(n) =>
			`${numbered(n, (i) => `macro_rules! a${i} { () => { fn g${i}() {} `)}${rep(n, "} }")} a0!(); fn f() {}`,
	],
	[
		"traits that macros write",
		300,
		(n) =>
			`macro_rules! a { ($i:ident) => { trait $i { fn g(&self) {} } } }
			${numbered(n, (i) => `struct X${i}; a!(T${i}); impl T${i} for X${i} {} fn f${i}() { X${i}.g(); X${i}::g(&X${i}); }`)}`,
	],
	[
		"words `trait` in the call of a macro",
		2000,
		(n) => `macro_rules! a { ($($t:tt)*) => {} } a!(${rep(n, "trait T, ")});`,
	],
	[
		"macros defined in the call of a macro",
		500,
		(n) =>
			`macro_rules! a { ($($t:tt)*) => { $($t)* } } a! { ${numbered(n, (i) => `macro_rules! b${i} { () => { fn g${i}() {} } }`)} }`,
	],
	["shifts of blocks", 2000, (n) => `fn f() { ${rep(n, "{} << ")}1; }`],
	[
		"ranges that end in a type",
		1000,
		(n) =>
			`struct X; impl X { fn c() {} } fn f() { ${rep(n, "0..<X>::c(); ")} }`,
	],
	[
		"imports that lead to one another",
		400,
		(n) =>
			Array.from(
				{ length: n },
				(_, i) => `pub mod m${i} { pub use crate::m${i + 1}::f; }\n`,
			).join("") + `pub mod m${n} { pub fn f() {} }`,
	],
	[
		"features that turn one another on",
		500,
		(n) => ({
			"Cargo.toml": `[package]\nname = "app"\n[features]\n${numbered(n, (i) => `f${i} = ["f${(i + 1) % n}"]`)}`,
			"src/lib.rs": `struct X; ${numbered(n, (i) => `#[cfg(feature = "f${i}")] impl X { fn m${i}(&self) {} } #[cfg(feature = "f${i}")] fn c${i}(x: X) { x.m${i}(); }`)}`,
		}),
	],
	[
		"impls of one type",
		1000,
		(n) =>
			`struct X; ${numbered(n, (i) => `impl X { fn m${i}(&self) {} } fn c${i}(x: X) { x.m${i}(); X::m${i}(&x); }`)}`,
	],
	[
		"impls of one trait for types from outside",
		500,
		(n) =>
			`trait T { fn go(&self); } ${numbered(n, (i) => `impl T for dep::X${i} { fn go(&self) {} } fn c${i}(x: dep::X${i}) { x.go(); }`)}`,
	],
	[
		"impls of one trait for types that a macro names",
		500,
		(n) =>
			`macro_rules! a { ($i:ident) => { $i } } trait T { fn go(&self); }
			${numbered(n, (i) => `struct X${i}; impl T for a!(X${i}) { fn go(&self) {} } fn c${i}(x: X${i}) { x.go(); }`)}`,
	],
])(
	"takes time in line with the size for %s",
	async (_, size, source) => {
		const times = await growth((n) => {
			const files = source(n);
			return analyze(
				typeof files === "string" ? { "src/lib.rs": files } : files,
			);
		}, size);
		expect(times).toBeLessThan(8);
	},
	120_000,
);

it("takes little longer for many conditions than for one", async () => {
	const items = (cfg: (i: number) => string) =>
		numbered(
			800,
			(i) =>
				`mod m${i} { pub fn go() {} } #[cfg(${cfg(i)})] use m${i}::go; #[cfg(${cfg(i)})] fn f${i}() { go() }`,
		);
	const read = (source: string) => () => analyze({ "src/lib.rs": source });
	const one = await leastTime(read(items(() => "a")));
	const many = await leastTime(read(items((i) => `a${i}`)));
	expect(many / one).toBeLessThan(8);
}, 120_000);
