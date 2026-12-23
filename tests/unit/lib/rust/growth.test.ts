import { expect, it } from "vitest";
import { growth } from "../../../helpers/cpu-time.js";
import { analyze } from "../../../helpers/rust-analyze.js";

const rep = (n: number, text: string) => text.repeat(n);

it.each<[string, number, (n: number) => string]>([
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
		500,
		(n) =>
			Array.from(
				{ length: n },
				(_, i) =>
					`macro_rules! m${i} { ($i:ident) => { fn f${i}() {} m${(i + 1) % n}!($i); } }\n`,
			).join("") +
			`fn f(s: u8) { ${Array.from({ length: n }, (_, i) => `m${i}!(s);`).join(" ")} }`,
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
])(
	"takes time in line with the size for %s",
	async (_, size, source) => {
		const times = await growth(
			(n) => analyze({ "src/lib.rs": source(n) }),
			size,
		);
		expect(times).toBeLessThan(8);
	},
	120_000,
);
