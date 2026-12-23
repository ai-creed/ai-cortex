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
