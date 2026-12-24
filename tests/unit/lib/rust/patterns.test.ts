import { describe, expect, it } from "vitest";
import { analyze, callsOf } from "../../../helpers/rust-analyze.js";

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

// The grammar knows no type arguments in front of the braces of a pattern.
describe("a struct pattern with type arguments", () => {
	const TYPES = `
pub const fn go() -> usize { 1 }
pub fn w<T>() -> T { loop {} }
pub struct A; impl A { pub fn hit(&self) {} }
pub struct B; impl B { pub fn hit(&self) {} }
pub struct K<T = A> { a: T, b: u8 }
pub struct N<const L: usize> { c: u8 }
pub struct P<T>(T);
pub enum E<T, U = T> { V { a: T, b: u8 }, W(U) }
pub mod m { pub struct M<T> { pub a: T } }
`;
	const body = (text: string): string =>
		`${TYPES} fn t(k: K<B>, n: N<1>, p: P<K<B>>, q: m::M<u8>) { ${text} }`;

	it.each([
		["let", "let K::<B> { a, b } = k; go();"],
		["let with the rest", "let K::<B> { .. } = k; go();"],
		["let without a name", "let K::<B> { a: _, b: _ } = k; go();"],
		["let with a path", "let m::M::<u8> { a } = q; go();"],
		["let with a number", "let N::<1> { c } = n; go();"],
		["let else", "let K::<B> { a, b } = k else { return }; go();"],
		["let in several lines", "let K::<\n\tB,\n>\n{ a, .. } = k;\ngo();"],
		["let with a comment", "let K::<B> /* { */ { a, .. } = k; go();"],
		["a call in front of let", "go(); let K::<B> { a, b } = k;"],
		["the block of if let", "if let K::<B> { a, b } = k { go(); }"],
		["behind if let", "if let K::<B> { a, b } = k {} go();"],
		["a chain", "if true && let K::<B> { a, b } = k { go(); }"],
		["while let", "while let K::<B> { a, b } = k { go(); }"],
		["for", "for K::<B> { a, b } in [k] { go(); }"],
		["an arm", "match k { K::<B> { a, b } => go() };"],
		["the block of an arm", "match k { K::<B> { a, b } => { go(); } }"],
		["a guard", "match k { K::<B> { .. } if go() == 1 => {} _ => {} }"],
		["behind a match", "match k { K::<B> { a, b } => {} } go();"],
		["an or", "match k { K::<B> { b: 1, .. } | K::<B> { .. } => { go(); } }"],
		["a tuple", "let (K::<B> { a, b }, _) = (k, 1); go();"],
		["a tuple struct", "let P(K::<B> { a, b }) = p; go();"],
		["a reference", "let &K::<B> { ref a, .. } = &k; go();"],
		["a name for the whole", "let x @ K::<B> { .. } = k; go();"],
		["a parameter of a closure", "let f = |K::<B> { a, b }: K<B>| go();"],
		["one in another", "let P::<K<B>>(K::<B> { a, b }) = p; go();"],
		[
			"arguments in arguments",
			"let K::<K<u8>> { a: K::<u8> { a, .. }, .. } = w(); go();",
		],
		[
			"a written type with the separator",
			"let x: K::<B> = k; let K::<B> { a, b } = x; go();",
		],
		["an expression", "let x = K::<u8> { a: 1, b: go() as u8 };"],
	])("leaves the code around it readable: %s", async (_n, text) => {
		expect(await callsIn(body(text), "go")).toEqual(["src/lib.rs::go"]);
	});

	it.each([
		"K::<B>",
		"K::<u8>",
		"K::<String>",
		"K::<Vec<B>>",
		"K::<Vec::<B>>",
		"K::<m::M<u8>>",
		"K::<(B, B)>",
		"K::<[B; 2]>",
		"K::<&B>",
		"K::<fn(B) -> B>",
		"K::<Box<dyn Fn(B)>>",
		"K::<_>",
		"K::<'_>",
		"K::<B, B>",
		"K::<Vec<B>, u8>",
		"N::<1>",
		"N::<{ 1 }>",
		"m::M::<u8>",
		"E::V::<u8>",
		"E::V::<Vec<B>, u8>",
		"E::<u8>::V",
	])("leaves the arms around it readable with %s", async (path) => {
		for (const text of [
			`match k { ${path} { b, .. } => { go(); } }`,
			`match k { ${path} { b, .. } => go(), _ => 1 };`,
			`match k { ${path} { b, .. } => { go(); } _ => {} }`,
			`match k { A => {} ${path} { b, .. } => { go(); } _ => {} }`,
			`match k { ${path} { b, .. } if b > 1 => { go(); } _ => {} }`,
			`match k { ${path} { b, .. } if go() == 1 => {} _ => {} }`,
			`match k { ${path} { b: 1, .. } | ${path} { b: 2, .. } => { go(); } _ => {} }`,
			`match k { &${path} { b, .. } => { go(); } _ => {} }`,
			`match k { (${path} { b, .. }, 1) => { go(); } _ => {} }`,
			`match k { all @ ${path} { b, .. } => { go(); } _ => {} }`,
			`if let ${path} { b, .. } = k { go(); } else { w(); }`,
			`while let ${path} { b, .. } = k { go(); }`,
			`if matches!(k, ${path} { b: 1, .. }) { go(); }`,
		])
			expect(await callsIn(body(text), "go"), text).toEqual(["src/lib.rs::go"]);
	});

	it("leaves the code around it readable in a parameter", async () => {
		const source = `${TYPES} fn t(K::<B> { a, b }: K<B>) { go(); a.hit(); }`;
		expect(await callsIn(source, "go")).toEqual(["src/lib.rs::go"]);
		expect(await callsIn(source, "hit")).toEqual(["src/lib.rs::B.hit"]);
	});

	it.each([
		["let", "let N::<{ go() }> { c } = n; go();"],
		["if let", "if let N::<{ go() }> { c } = n { go(); }"],
		["an arm", "match n { N::<{ go() }> { c } => go() };"],
		["a tuple", "let (N::<{ go() }> { c }, _) = (n, 1); go();"],
	])("keeps a call in its arguments unproved: %s", async (_n, text) => {
		expect(await callsIn(body(text), "go")).toEqual(["::go", "src/lib.rs::go"]);
	});

	it.each([
		[
			"beside it",
			"let x = N::<{ go() }> { c: 1 }; let N::<1> { c } = n; go();",
		],
		[
			"in its arm",
			"match n { N::<1> { c } => N::<{ go() }> { c: go() as u8 } };",
		],
	])("keeps a call in the arguments of an expression %s", async (_n, text) => {
		expect(await callsIn(body(text), "go")).toEqual([
			"src/lib.rs::go",
			"src/lib.rs::go",
		]);
	});

	const VALUES = `
pub const fn go() -> usize { 1 }
pub const fn apply(_: fn() -> usize) -> usize { 1 }
pub mod m { pub struct go; }
pub trait Tr { type O; }
macro_rules! ty { ($($t:tt)*) => { u8 } }
macro_rules! len { ($($t:tt)*) => { 1 } }
pub struct N<const L: usize>;
pub struct K<T: ?Sized> { a: Box<T>, b: u8 }
`;
	/** The targets of the rows of `go` as a value in `t`. */
	const valuesIn = async (source: string): Promise<(string | undefined)[]> => {
		const { refs } = await analyze({ "src/lib.rs": `${VALUES}${source}` });
		return (refs ?? [])
			.filter((r) => r.kind === "value" && r.name === "go")
			.filter((r) => r.from === "src/lib.rs::t")
			.map((r) => r.to);
	};

	it.each([
		["{ apply(go) }", 1],
		["[u8; apply(go)]", 1],
		["[u8; { apply(go) }]", 1],
		["[u8; [apply(go), 2][0]]", 1],
		["([u8; apply(go)], u8)", 1],
		["&'static [u8; apply(go)]", 1],
		["*const [u8; apply(go)]", 1],
		["fn([u8; apply(go)]) -> u8", 1],
		["fn() -> [u8; apply(go)]", 1],
		["Vec<[u8; apply(go)]>", 1],
		["[[u8; apply(go)]; 2]", 1],
		["[[u8; 2]; apply(go)]", 1],
		["[[u8; apply(go)]; apply(go)]", 2],
		["[N<{ apply(go) }>; apply(go)]", 2],
		["dyn Tr<O = [u8; apply(go)]>", 1],
		["<[u8; apply(go)] as Tr>::O", 1],
		["[u8; len!(go)]", 1],
		["ty!(apply(go))", 1],
		["ty![apply(go); 1]", 1],
		["m::go", 0],
		["[m::go; 2]", 0],
		["[[m::go; 2]; 2]", 0],
		["fn(m::go) -> m::go", 0],
	])("lists the functions named as values in %s", async (type, count) => {
		const want = Array(count).fill("src/lib.rs::go");
		for (const source of [
			`fn t(k: K<u8>) { let K::<${type}> { b, .. } = k; }`,
			`fn t(K::<${type}> { b, .. }: K<u8>) {}`,
			`fn t() { let x = K::<${type}> { a: w(), b: 1 }; }`,
		])
			expect(await valuesIn(source)).toEqual(want);
	});

	it.each([
		["let K::<B> { a, .. } = k; a.hit();", ["src/lib.rs::B.hit"]],
		["let a = A; let K::<B> { a, .. } = w(); a.hit();", ["::hit"]],
		[
			"let a = A; { let K::<B> { a, .. } = k; } a.hit();",
			["src/lib.rs::A.hit"],
		],
	])("binds its names: %s", async (text, want) => {
		expect(await callsIn(body(text), "hit")).toEqual(want);
	});
});
