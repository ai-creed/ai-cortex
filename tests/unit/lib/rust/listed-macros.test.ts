import { describe, expect, it } from "vitest";
import { callsOf } from "../../../helpers/rust-analyze.js";

const MANIFEST = `[package]
name = "fixture"
version = "0.1.0"
edition = "2021"
`;

const ITEMS = `pub fn go() -> u8 { 1 }
pub struct X; impl X { pub fn hit(&self) -> bool { true } } pub fn make() -> X { X }
pub trait Tr<A, B> { fn a() -> u8; } impl Tr<u8, u8> for X { fn a() -> u8 { 1 } }`;

const callsIn = (body: string, name: string): Promise<string[]> =>
	callsOf(
		{
			"Cargo.toml": MANIFEST,
			"src/lib.rs": `${ITEMS}\npub fn t(x: u8, y: u8) { ${body} }`,
		},
		"src/lib.rs::t",
		name,
	);

const GO = ["src/lib.rs::go"];
const HIT = ["src/lib.rs::X.hit"];

describe("the value that `matches!` looks at", () => {
	it.each([
		"|_: u8, _: u8| go()",
		"|a, b| go()",
		"move |a, b| go()",
		"|(a, b), [c, d], e| go()",
		"|a: std::collections::HashMap<u8, u8>, b: u8| go()",
		"|a, b| -> Result<u8, u8> { Ok(go()) }",
		"|a| move |b, c| go()",
		"|| |a, b| go()",
		"(|a, b| go())(1, 2)",
		"f(|a, b| a, go())",
		"x == 1 || (|a, b| go())(1, 2)",
		"x | go()",
		"x || go()",
		"x | y | go()",
		"x as u8 | go()",
		"[1][0] | go()",
		"return |a, b| go()",
	])("is read as a whole: %s", async (value) => {
		expect(await callsIn(`matches!(${value}, _);`, "go")).toEqual(GO);
	});

	it.each(["1 | 2", "|1 | 2", "1 | 2 if x || y", "_ if (|a, b| a)(x, y)"])(
		"ends in front of the pattern: %s",
		async (pattern) => {
			expect(await callsIn(`matches!(go(), ${pattern});`, "go")).toEqual(GO);
			expect(
				await callsIn(`if matches!(x, ${pattern}) { go(); }`, "go"),
			).toEqual(GO);
		},
	);
});

describe("a listed macro whose `!` stands apart", () => {
	const GAPS: [string, string][] = [
		["a blank", " "],
		["a line", "\n"],
		["a comment", " /* a! */ "],
		["a comment right behind the name", "/* , */"],
		["a comment with a line", " // vec![\n"],
	];
	const FORMS: [string, string][] = [
		["vec", "vecGAP!GAP[go()];"],
		["format", 'formatGAP!GAP("{}", go());'],
		["matches", "matchesGAP!GAP(go(), 1);"],
		["matches with closures", "matchesGAP!GAP(|a, b| go(), _);"],
		["a path", "stdGAP::GAPvecGAP!GAP[go()];"],
		["a path from the root", "return ::GAPstdGAP::GAPvecGAP!GAP[go()];"],
		["a statement in braces", 'printlnGAP!GAP{"{}", go()} go();'],
		["a condition", "ifGAPmatchesGAP!GAP{go(), 1} { }"],
	];
	it.each(
		GAPS.flatMap(([gap, text]) => FORMS.map(([f, b]) => [f, gap, b, text])),
	)("is read as code: %s, %s", async (_f, _g, body, gap) => {
		const calls = body.match(/go\(\)/gu)!.map(() => GO[0]);
		const written = body.replaceAll("GAP", gap);
		expect(await callsIn(written, "go")).toEqual(calls);
	});

	it.each(GAPS)("has the type that it has without %s", async (_n, gap) => {
		const macro = (name: string): string => `${name}${gap}!${gap}`;
		const bodies = [
			`${macro("vec")}[make()][0].hit();`,
			`for v in ${macro("vec")}(make()) { v.hit(); }`,
			`${macro("dbg")}(make()).hit();`,
			`let v = if x == 1 { ${macro("panic")}() } else { make() }; v.hit();`,
			`let v = match x { 1 => make(), _ => ${macro("std::unreachable")}{} }; v.hit();`,
		];
		for (const body of bodies)
			expect(await callsIn(body, "hit"), body).toEqual(HIT);
	});

	it("is no macro where an array follows a comment that names one", async () => {
		const body = "let v = // like vec!\n[make()]; v[0].hit(); v.map(go);";
		expect(await callsIn(body, "hit")).toEqual(HIT);
		expect(await callsIn(body, "map")).toEqual(["none"]);
	});

	it("leaves an operator behind a variable of the name", async () => {
		const body = "let vec = 1; if vec != (go()) {} if vec\n!= (go()) {}";
		expect(await callsIn(body, "go")).toEqual([GO[0], GO[0]]);
	});

	it("leaves a function of the name", async () => {
		const body = "fn write(a: u8) -> X { X } write (go()).hit();";
		expect(await callsIn(body, "go")).toEqual(GO);
		expect(await callsIn(body, "hit")).toEqual(HIT);
	});
});
