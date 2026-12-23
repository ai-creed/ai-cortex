import { describe, expect, it } from "vitest";
import { callsOf } from "../../../helpers/rust-analyze.js";

const callsIn = (source: string, name: string): Promise<string[]> =>
	callsOf({ "src/lib.rs": source }, "src/lib.rs::t", name);

const ITEMS = `
macro_rules! bind { ($i:ident) => { $i } }
macro_rules! lit { ($($t:tt)*) => { 1 } }
pub struct A; pub struct B;
impl A { pub fn hit(&self) {} }
impl B { pub fn hit(&self) {} }
pub struct S { pub a: B, pub b: B }
pub struct P(pub B, pub B);
pub fn run() {}
pub const MAX: u8 = 1;
`;

// `run` is a function of the module and `x` an `A`, until the pattern binds a `B` or a closure.
const PATTERNS: [string, string][] = [
	["let", "let bind!(NAME) = VALUE; USE"],
	["let behind a parameter", "let bind!(NAME): B = VALUE; USE"],
	["let without a macro of the repo", "let dep::bind!(NAME) = VALUE; USE"],
	["let with more words", "let dep::bind!(mut NAME @ _) = VALUE; USE"],
	["let else", "let bind!(NAME) = VALUE else { return }; USE"],
	["if let", "if let bind!(NAME) = VALUE { USE }"],
	["if let in a chain", "if true && let bind!(NAME) = VALUE { USE }"],
	["while let", "while let bind!(NAME) = VALUE { USE }"],
	["for", "for bind!(NAME) in [VALUE] { USE }"],
	["an arm", "match VALUE { bind!(NAME) => { USE } }"],
	["the guard of an arm", "match VALUE { bind!(NAME) if { USE true } => {} }"],
	["a parameter of a closure", "(|bind!(NAME)| { USE })(VALUE);"],
	["a typed parameter of a closure", "(|bind!(NAME): B| { USE })(VALUE);"],
	["a tuple", "let (_, bind!(NAME)) = (1, VALUE); USE"],
	["a list", "let [bind!(NAME), ..] = [VALUE]; USE"],
	["a field", "let S { a: bind!(NAME), .. } = s; USE"],
	["a field without a name", "let P(bind!(NAME), ..) = p; USE"],
	["a reference", "let &bind!(NAME) = &VALUE; USE"],
	["ref", "let ref bind!(NAME) = VALUE; USE"],
	["a name for the whole", "let all @ bind!(NAME) = VALUE; USE"],
	[
		"each part of an or",
		"match VALUE { bind!(NAME) | bind!(NAME) => { USE } }",
	],
	[
		"an or in a tuple",
		"match (1, VALUE) { (1, bind!(NAME)) | (_, bind!(NAME)) => { USE } }",
	],
	["deref!", "let std::ops::deref!(NAME) = VALUE; USE"],
	["a macro in a macro", "let bind!(bind!(NAME)) = VALUE; USE"],
];

describe("a macro in a pattern", () => {
	it.each(PATTERNS)(
		"may bind a name of its arguments: %s",
		async (_n, text) => {
			const body = (name: string, value: string, use: string): string =>
				`${ITEMS} fn t(x: A, s: S, p: P) { ${text
					.replaceAll("NAME", name)
					.replaceAll("VALUE", value)
					.replaceAll("USE", use)} }`;
			expect(await callsIn(body("run", "|| ()", "run();"), "run")).toEqual([
				"::run",
			]);
			expect(await callsIn(body("x", "B", "x.hit();"), "hit")).toEqual([
				"::hit",
			]);
		},
	);

	it.each([
		["a parameter of a function", "bind!(run): fn()"],
		["a parameter in a tuple", "(bind!(run), _): (fn(), u8)"],
		["a parameter under cfg", "#[cfg(a)] bind!(run): fn()"],
	])("may bind %s", async (_n, parameter) => {
		const source = `${ITEMS} fn t(${parameter}) { run(); }`;
		expect(await callsIn(source, "run")).toEqual(["::run"]);
	});

	it.each([
		["no name", "match 1 { lit!() => run(), _ => {} }"],
		["another name", "match 1 { bind!(y) => run(), _ => {} }"],
		["a constant", "match 1 { bind!(MAX) => run(), _ => {} }"],
		["a name in another arm", "match 1 { bind!(run) => {} _ => run() }"],
		// rustc wants the same names on both sides.
		[
			"a name that the other part of an or lacks",
			"match 1 { 1 | lit!(run) => run(), _ => {} }",
		],
		["a name in a block before", "{ let bind!(run) = 1; } run();"],
		["a name that is bound later", "run(); let bind!(run) = 1;"],
		["a string", 'match 1 { lit!("run") => run(), _ => {} }'],
		["a comment", "match 1 { lit!(/* run */) => run(), _ => {} }"],
	])("leaves a function alone that it is not given: %s", async (_n, body) => {
		expect(await callsIn(`${ITEMS} fn t() { ${body} }`, "run")).toEqual([
			"src/lib.rs::run",
		]);
	});

	it("leaves a constant what it is", async () => {
		const items = `${ITEMS} pub const TOP: A = A;`;
		const body = "match 1 { bind!(TOP) => TOP.hit(), _ => {} }";
		expect(await callsIn(`${items} fn t() { ${body} }`, "hit")).toEqual([
			"src/lib.rs::A.hit",
		]);
	});

	it("does not hide what a certain part of a pattern binds", async () => {
		const body = "let (bind!(y), x) = (1, B); x.hit();";
		expect(await callsIn(`${ITEMS} fn t(x: A) { ${body} }`, "hit")).toEqual([
			"src/lib.rs::B.hit",
		]);
	});

	it("leaves the variable of a part of an or that binds it for certain", async () => {
		const body = "match || () { run | bind!(run) => run() }";
		expect(await callsIn(`${ITEMS} fn t() { ${body} }`, "run")).toEqual([
			"none",
		]);
	});
});

describe("code in the path of a pattern", () => {
	const TYPES = `
pub const fn n() -> usize { 1 }
pub struct K<const N: usize>(pub u8);
pub struct U<const N: usize>;
impl<const N: usize> K<N> { pub const TOP: u8 = 9; }
pub enum E<const N: usize> { V, W(u8), X { a: u8 } }
`;

	it.each([
		["let", "let K::<{ n() }>(x) = k;"],
		["let else", "let E::<{ n() }>::W(x) = e else { return };"],
		["if let", "if let E::<{ n() }>::W(x) = e {}"],
		["for", "for K::<{ n() }>(x) in [k] {}"],
		["an arm", "match k { K::<{ n() }>(x) => {} }"],
		["a parameter of a closure", "let c = |K::<{ n() }>(x)| x;"],
		["a unit struct", "match u { U::<{ n() }> => {} }"],
		["a variant", "match e { E::<{ n() }>::V => {} _ => {} }"],
		[
			"a variant with fields",
			"match e { E::<{ n() }>::X { a } => {} _ => {} }",
		],
		["the end of a range", "match 1 { 0..=K::<{ n() }>::TOP => {} _ => {} }"],
		["a tuple", "let (K::<{ n() }>(x), _) = (k, 1);"],
		["an or", "match e { E::<{ n() }>::V | E::V => {} _ => {} }"],
		["the type of a type", "match e { <E<{ n() }>>::V => {} _ => {} }"],
		["a const block", "match 1 { const { n() } => {} _ => {} }"],
	])("is code: %s", async (_n, body) => {
		const params = "k: K<1>, u: U<1>, e: E<1>";
		expect(await callsIn(`${TYPES} fn t(${params}) { ${body} }`, "n")).toEqual([
			"src/lib.rs::n",
		]);
	});

	it("is read once in a parameter", async () => {
		const source = `${TYPES} fn t(K::<{ n() }>(x): K<{ n() }>) {}`;
		expect(await callsIn(source, "n")).toEqual([
			"src/lib.rs::n",
			"src/lib.rs::n",
		]);
	});

	it("sees no variable", async () => {
		const source = `${TYPES} fn t(k: K<1>) { let n = || 1; let K::<{ n() }>(x) = k; }`;
		expect(await callsIn(source, "n")).toEqual(["src/lib.rs::n"]);
	});
});
