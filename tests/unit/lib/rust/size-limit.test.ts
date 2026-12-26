import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeTempRoot } from "../../../helpers/git-repos.js";
import { indexFiles } from "../../../helpers/index-fixture.js";

let root: string;
let count = 0;

beforeAll(() => {
	root = makeTempRoot("sl-");
});
afterAll(() => {
	if (root) fs.rmSync(root, { recursive: true, force: true });
});

const LIB = "src/lib.rs";

const many = (part: string, separator = ","): string =>
	Array<string>(300).fill(part).join(separator);

/** A type with more parts than are read, and a value of it. */
const BIG = `(${many("u8")})`;
const VALUE = `(${many("0u8")})`;

type Answer = { rows: string[]; blast: string[] };

/**
 * All rows of the calls to `name` in `call`, and what both blast queries say of each definition of the name: how many
 * proved callers and unproved sites it has, and the confidence.
 */
async function answersFor(
	files: Record<string, string> | string,
	name = "hit",
): Promise<Answer> {
	const { cache, blast, inMemory } = await indexFiles(
		path.join(root, String(count++)),
		{
			"Cargo.toml":
				'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
			...(typeof files === "string" ? { [LIB]: files } : files),
		},
	);
	const isAsked = (key: string): boolean => key.split(/::|\./u).at(-1) === name;
	const rows = cache.calls
		.filter((c) => c.from.endsWith("::call") && isAsked(c.to))
		.map((c) => c.to.replace(`${LIB}::`, ""));
	const definitions = cache.functions.filter(
		(f) => f.file === LIB && isAsked(f.qualifiedName),
	);
	return {
		rows,
		blast: definitions.flatMap(({ qualifiedName }) =>
			[blast, inMemory].map((query) => {
				const { totalAffected, unprovedCallers, confidence } =
					query(qualifiedName);
				return `${qualifiedName}: ${totalAffected} proved, ${unprovedCallers?.total} unproved, ${confidence}`;
			}),
		),
	};
}

const twice = (list: string[]): string[] => list.flatMap((t) => [t, t]);

/** The answer for one call that may reach each of `definitions`. */
const unproved = (name: string, ...definitions: string[]): Answer => ({
	rows: [`::${name}`],
	blast: twice(definitions.map((d) => `${d}: 0 proved, 1 unproved, partial`)),
});

/** The answer for one call of `target`, and none of `others`. */
const proved = (target: string, ...others: string[]): Answer => ({
	rows: [target],
	blast: twice([
		...others.map((d) => `${d}: 0 proved, 0 unproved, full`),
		`${target}: 1 proved, 0 unproved, full`,
	]),
});

const A = "pub trait A { fn hit(self) where Self: Sized; }\n";
const W = "pub struct W<X>(pub X);\n";
const P = "pub trait P {}\n";
const BLANKET =
	"pub trait B { fn hit(&self); }\nimpl<T> B for T { fn hit(&self) {} }";

describe("an impl whose header is too large to read", () => {
	const shapes: [string, string, string, string][] = [
		["an array", `[${BIG}; 1]`, `[${VALUE}]`, "array"],
		["a tuple", `(${BIG}, u8)`, `(${VALUE}, 1u8)`, "tuple"],
		["a slice", `&[${BIG}]`, `&[${VALUE}][..]`, "slice"],
		["a raw pointer", `*const ${BIG}`, `(&${VALUE} as *const _)`, "pointer"],
		["a repo type", `W<${BIG}>`, `W(${VALUE})`, "W"],
	];

	const calls = shapes.flatMap(([name, type, value, owner]) =>
		[
			["a method call", `${value}.hit()`],
			["a call by the trait", `A::hit(${value})`],
		].flatMap(([how, call]) =>
			[
				["", ""],
				[" beside a blanket impl", "use crate::z::B; "],
			].map(([beside, use]) => [
				`${name}: ${how}${beside}`,
				type,
				`${use}${call}`,
				owner,
			]),
		),
	);

	it.each(calls)(
		"is not proved to be the one called for %s",
		async (_name, type, call, owner) => {
			const source = `mod z;\n${W}${A}impl A for ${type} { fn hit(self) {} }
pub fn call() { ${call} }\n`;
			expect(await answersFor({ [LIB]: source, "src/z.rs": BLANKET })).toEqual(
				unproved("hit", "A.hit", `${owner}.hit`),
			);
		},
	);

	it("is not proved for a smaller type of the same shape", async () => {
		const source = `${A}impl A for [${BIG}; 1] { fn hit(self) {} }
pub fn call() { [1u8].hit() }`;
		expect(await answersFor(source)).toEqual(
			unproved("hit", "A.hit", "array.hit"),
		);
	});

	it.each([
		["a method", "hit", `W(${VALUE}).hit()`],
		["a method by the type", "hit", `W::hit(&W(${VALUE}))`],
		["a function", "make", "W::make()"],
	])("is not proved for an inherent impl: %s", async (_name, name, call) => {
		const source = `${W}impl W<${BIG}> { pub fn hit(&self) {} pub fn make() {} }
pub fn call() { ${call}; }`;
		expect(await answersFor(source, name)).toEqual(unproved(name, `W.${name}`));
	});

	it("is not proved to give the default method of its trait", async () => {
		const source = `pub trait A { fn hit(&self) {} }
impl A for [${BIG}; 1] {}
pub fn call() { [${VALUE}].hit() }`;
		expect(await answersFor(source)).toEqual(unproved("hit", "A.hit"));
	});

	it.each([
		["its own type", "impl<X: P> A for X", `[${VALUE}]`],
		["a smaller type", "impl<X: P> A for X", "[1u8]"],
		["a type beside it", `impl<X> A for X where [${BIG}; 1]: P`, "1u8"],
	])(
		"is not proved to give a trait that a blanket impl asks for: %s",
		async (_name, impl, value) => {
			const source = `${P}impl P for [${BIG}; 1] {}\npub trait A { fn hit(&self); }
${impl} { fn hit(&self) {} }\npub fn call() { ${value}.hit() }`;
			expect(await answersFor(source)).toEqual(
				unproved("hit", "A.hit", "X.hit"),
			);
		},
	);

	const objectCall = (type: string, receiver: string): string =>
		`pub trait A { fn hit(&self); }
impl A for Box<dyn ${type}> { fn hit(&self) {} }
pub fn call(b: Box<dyn ${receiver}>) { b.hit() }`;
	const objects = [
		["arguments", `Fn(${many("u8")})`, "Fn(u8)"],
		["parts of an argument", `Fn(${BIG})`, "Fn(u8)"],
		["parts of what it returns", `Fn(u8) -> ${BIG}`, "Fn(u8) -> u8"],
		["parts of a type argument", `PartialEq<${BIG}>`, "PartialEq<u8>"],
	];

	it.each(
		objects.flatMap(([name, type, small]) => [
			[`${name}: itself`, type, type],
			[`${name}: a smaller one`, type, small],
		]),
	)(
		"is not proved for a trait object with too many %s",
		async (_name, type, receiver) => {
			expect(await answersFor(objectCall(type, receiver))).toEqual(
				unproved("hit", "A.hit", "Box.hit"),
			);
		},
	);

	it.each(objects)(
		"is proved for a trait object with few %s",
		async (_name, _type, small) => {
			expect(await answersFor(objectCall(small, small))).toEqual(
				proved("Box.hit", "A.hit"),
			);
		},
	);

	// The length of an array is not kept, so that no impl for one certainly fits.
	it.each([
		["certainly", "(u8, u8)", "(1u8, 1u8)", `(${BIG}, u8)`, "tuple.hit"],
		["perhaps", "[u8; 1]", "[1u8]", `[${BIG}; 1]`, "::hit"],
	])(
		"beside another one of the same name that %s fits",
		async (_name, type, value, large, want) => {
			const source = `${A}impl A for ${large} { fn hit(self) {} }
impl A for ${type} { fn hit(self) {} }
pub fn call() { ${value}.hit() }`;
			expect((await answersFor(source)).rows).toEqual([want]);
		},
	);
});

describe("a type that is not known, for what it is made of", () => {
	const SEL =
		"pub trait Sel { type Out; type G<Y>; }\nimpl<X> Sel for X { type Out = u8; type G<Y> = u8; }\n";
	const TR = "pub trait Tr<X> { type O; }\n";
	/** `#` stands for the type that is large or small. */
	const shapes: [string, string, string?][] = [
		["unsafe fn", "unsafe fn(#)"],
		["extern fn", 'extern "C" fn(#)'],
		["unsafe extern fn", 'unsafe extern "C" fn(#)'],
		["variadic fn", 'unsafe extern "C" fn(#, ...)'],
		["unsafe fn with a lifetime of its own", "for<'a> unsafe fn(&'a #)"],
		["unsafe fn with a named parameter", "unsafe fn(a: #)"],
		["result of an unsafe fn", "unsafe fn() -> #"],
		["fn with a parameter under cfg", "fn(#[cfg(a)] #, u8)"],
		["pointer to an unsafe fn", "*const unsafe fn(#)"],
		["default", "D", "pub struct D<X = unsafe fn(#)>(X);"],
		[
			"default behind a parameter under cfg",
			"D",
			"pub struct D<#[cfg(a)] X = u8, Y = #>(#[cfg(a)] X, Y);",
		],
		[
			"default behind a parameter under cfg that may have the argument",
			"D<u32>",
			"pub struct D<#[cfg(a)] X = u8, Y = #>(#[cfg(a)] X, Y);",
		],
		[
			"default under a cfg behind another one",
			"D",
			"pub struct D<#[cfg(a)] X = u8, #[cfg(not(a))] Y = #>(#[cfg(a)] X, #[cfg(not(a))] Y);",
		],
		[
			"default of an enum behind a parameter under cfg",
			"D",
			"pub enum D<#[cfg(not(a))] X = u8, Y = #> { #[cfg(not(a))] A(X), B(Y) }",
		],
		[
			"default of an alias behind a parameter under cfg",
			"Q",
			"type Q<#[cfg(a)] X = u8, Y = #> = (Y, u8);",
		],
		["projection of a type", "<# as Sel>::Out", SEL],
		["projection by an argument", "<u8 as Tr<#>>::O", TR],
		["argument of an associated type", "<u8 as Sel>::G<#>", SEL],
		["projection in an unsafe fn", "unsafe fn(<# as Sel>::Out)", SEL],
		["macro as a type", "ty!(#)", "macro_rules! ty { ($t:ty) => { $t } }"],
		["type of std that is not listed", "std::iter::Empty<#>"],
		["type that nothing declares", "Missing<#>"],
		[
			"type with a definition for each cfg",
			"D<#>",
			"#[cfg(a)] pub struct D<X>(X);\n#[cfg(not(a))] pub struct D<X>(X, u8);",
		],
		[
			"alias with a definition for each cfg",
			"Q",
			"#[cfg(a)] type Q = #;\n#[cfg(not(a))] type Q = u8;",
		],
		["alias in a bound", "Box<dyn Fn(Q)>", "type Q = #;"],
		["bound behind one that is not known", "Box<dyn Missing + Tr<#>>", TR],
	];
	const source = (type: string, items: string, part: string): string =>
		`${items}\ntrait A{fn hit(self);} impl A for [${type};1]{fn hit(self){}} fn call(x:[${type};1]){x.hit();}`.replaceAll(
			/#(?!\[)/gu,
			part,
		);

	it.each(shapes)(
		"is not proved where that is too large: %s",
		async (_name, type, items = "") => {
			expect(await answersFor(source(type, items, BIG))).toEqual(
				unproved("hit", "A.hit", "array.hit"),
			);
		},
	);

	it.each(shapes)(
		"is proved where it is not: %s",
		async (_name, type, items = "") => {
			expect(await answersFor(source(type, items, "(u8, u16)"))).toEqual(
				proved("array.hit", "A.hit"),
			);
		},
	);

	/** More than half of the parts that are read. */
	const HALF = `(${"u8,".repeat(150)})`;
	const PROVED = proved("array.hit", "A.hit");
	const UNPROVED = unproved("hit", "A.hit", "array.hit");

	it.each([
		["once", "unsafe fn(X)", PROVED],
		["twice", "unsafe fn(X, X)", UNPROVED],
	])(
		"counts an argument as often as an alias has it: %s",
		async (_name, type, want) => {
			expect(
				await answersFor(source(`F<${HALF}>`, `type F<X> = ${type};`, "")),
			).toEqual(want);
		},
	);

	it.each([
		["the default once", "D", `X = u8, Y = ${HALF}`, PROVED],
		["one that has it twice", "D", `X = u8, Y = ${HALF}, Z = (Y, Y)`, UNPROVED],
		["the argument once", `D<${HALF}>`, "X = u8, Y = u8", PROVED],
		["the argument beside it", `D<${HALF}>`, `X = u8, Y = ${HALF}`, UNPROVED],
		[
			"no default where all is given",
			"D<u8, u8>",
			`X = u8, Y = ${BIG}`,
			PROVED,
		],
	])(
		"counts, where the first of the parameters is under a cfg, %s",
		async (_name, type, parameters, want) => {
			const fields = parameters.includes("Z") ? "Y, Z" : "Y";
			const items = `pub struct D<#[cfg(a)] ${parameters}>(#[cfg(a)] X, ${fields});`;
			expect(await answersFor(source(type, items, ""))).toEqual(want);
		},
	);

	it.each([
		["always there", ""],
		["under a cfg", "#[cfg(x)] "],
	])(
		"is not proved for an own method by a large default behind a parameter that is %s",
		async (_name, cfg) => {
			const sourceOf = (type: string): string =>
				`struct W<${cfg}T=u8, U=${type}>(${cfg}T,U); impl W {fn go(&self){}} fn call(w:W){w.go()}`;
			expect(await answersFor(sourceOf(BIG), "go")).toEqual(
				unproved("go", "W.go"),
			);
			expect(await answersFor(sourceOf("(u8, u16)"), "go")).toEqual(
				proved("W.go"),
			);
		},
	);

	const parts: [string, string, string?][] = [
		["unsafe fn", "unsafe fn(X)"],
		["result of an extern fn", 'extern "C" fn() -> X'],
		["alias of an unsafe fn", "G<X>", "type G<X> = unsafe fn(X);"],
		["projection", "<X as Sel>::Out", SEL],
		["type of std that is not listed", "std::iter::Empty<X>"],
		["type that nothing declares", "Missing<X>"],
		["trait object with arguments", "Box<dyn Fn(X)>"],
		["trait object with a type of its own", "Box<dyn Tr<X, O = u8>>", TR],
		["trait object that is not known", "Box<dyn Missing + Tr<X>>", TR],
		[
			"type with a definition for each cfg",
			"D<X>",
			"#[cfg(a)] pub struct D<X>(X);\n#[cfg(not(a))] pub struct D<X>(X, u8);",
		],
	];
	it.each(parts)(
		"counts it in each part of a type that is not known: %s",
		async (_name, part, items = "") => {
			const sourceOf = (type: string): string =>
				source(`F<${HALF}>`, `${items}\ntype F<X> = ${type};`, "");
			expect(await answersFor(sourceOf(`(${part}, u8)`))).toEqual(PROVED);
			expect(await answersFor(sourceOf(`(${part}, ${part})`))).toEqual(
				UNPROVED,
			);
		},
	);

	it.each([
		["a macro", `F<ty!(${HALF})>`, "macro_rules! ty { ($t:ty) => { $t } }"],
		[
			"an alias with a definition for each cfg",
			"F<Q>",
			"#[cfg(a)] type Q = #;\n#[cfg(not(a))] type Q = u8;",
		],
	])("counts what is given twice: %s", async (_name, type, items) => {
		const sourceOf = (body: string): string =>
			source(type, `${items}\ntype F<X> = ${body};`, HALF);
		expect(await answersFor(sourceOf("(X, u8)"))).toEqual(PROVED);
		expect(await answersFor(sourceOf("(X, X)"))).toEqual(UNPROVED);
	});

	const Q = (...conditions: string[]): string =>
		conditions.map((c) => `#[cfg(${c})] type Q = ${HALF};`).join("\n");
	it.each<[string, string, string, Answer]>([
		["two that exclude each other", "Q", Q("a", "not(a)"), PROVED],
		[
			"three that exclude each other",
			"Q",
			Q("a", "all(b, not(a))", "not(any(a, b))"),
			PROVED,
		],
		["two for a system each", "Q", Q("unix", "windows"), PROVED],
		[
			"two behind two others",
			"R",
			`${Q("a", "not(a)")}\n#[cfg(b)] type R = (Q, u8);\n#[cfg(not(b))] type R = (Q, u16);`,
			PROVED,
		],
		[
			"two types with parameters",
			`D<${HALF}>`,
			"#[cfg(a)] pub struct D<X>(X);\n#[cfg(not(a))] pub struct D<X>(X, u8);",
			PROVED,
		],
		[
			"two parameters",
			`D<${HALF}>`,
			"pub struct D<#[cfg(a)] X, #[cfg(not(a))] Y>(#[cfg(a)] X, #[cfg(not(a))] Y);",
			PROVED,
		],
		["two that may both be there", "Q", Q("a", "b"), UNPROVED],
		[
			"three of which two may both be there",
			"Q",
			Q("a", "not(a)", "b"),
			UNPROVED,
		],
		[
			"a large one behind a small one",
			"Q",
			`#[cfg(a)] type Q = u8;\n#[cfg(not(a))] type Q = (${HALF}, ${HALF});`,
			UNPROVED,
		],
	])(
		"counts the largest of its definitions for a cfg: %s",
		async (_name, type, items, want) => {
			expect(await answersFor(source(type, items, ""))).toEqual(want);
		},
	);

	it("is read in time where each definition for a cfg has two others", async () => {
		const items = Array.from(
			{ length: 15 },
			(_, i) =>
				`#[cfg(a)] type Q${i} = (Q${i + 1}, u8);\n#[cfg(not(a))] type Q${i} = (Q${i + 1}, u16);`,
		).join("\n");
		expect(
			await answersFor(source("Q0", `${items}\ntype Q15 = u8;`, "")),
		).toEqual(UNPROVED);
	});
});

describe("a receiver that is too large to read", () => {
	it.each([
		["Self", `impl W<${BIG}> { pub fn call(v: Vec<Self>) { v.hit(); } }`],
		[
			"an alias in the body",
			`pub fn call() { type Big = ${BIG}; let v: Vec<Big> = q(); v.hit(); }`,
		],
		[
			"an alias in the body, by the trait",
			`pub fn call() { type Big = ${BIG}; let v: Vec<Big> = q(); <Vec<Big> as H>::hit(&v); }`,
		],
		[
			"an alias in the body with a parameter",
			`pub fn call() { type Big<X> = (X, ${BIG}); let v: Vec<Big<u8>> = q(); v.hit(); }`,
		],
		[
			"an argument of a type in the body",
			`pub fn call() { struct D<X>(X); let v: Vec<D<${BIG}>> = q(); v.hit(); }`,
		],
		[
			"an unsafe fn that takes Self",
			`impl W<${BIG}> { pub fn call(v: Vec<unsafe fn(Self)>) { v.hit(); } }`,
		],
	])("is not proved to have the only impl: %s", async (_name, items) => {
		const source = `${W}pub trait H { fn hit(&self); }
impl H for Vec<u8> { fn hit(&self) {} }
${items}`;
		const { cache, blast, inMemory } = await indexFiles(
			path.join(root, String(count++)),
			{ [LIB]: source },
		);
		expect(cache.calls.map((c) => c.to)).toContain("::hit");
		for (const query of [blast, inMemory]) {
			const { totalAffected, unprovedCallers, confidence } = query("Vec.hit");
			expect([totalAffected, unprovedCallers?.total, confidence]).toEqual([
				0,
				1,
				"partial",
			]);
		}
	});

	it.each([
		["large", BIG, unproved("hit", "H.hit", "Vec.hit")],
		["small", "(u8, u16)", proved("Vec.hit", "H.hit")],
	])("in one of two aliases for a cfg: %s", async (_name, type, want) => {
		const source = `pub trait H { fn hit(&self); }
impl H for Vec<u8> { fn hit(&self) {} }
pub fn call() { #[cfg(a)] type Q = ${type}; #[cfg(not(a))] type Q = u8; let v: Vec<Q> = q(); v.hit(); }`;
		expect(await answersFor(source)).toEqual(want);
	});

	it.each([
		["large", 150, unproved("hit", "H.hit", "Vec.hit")],
		["small", 40, proved("Vec.hit", "H.hit")],
	])(
		"with an argument that an alias in the body has twice: %s",
		async (_name, parts, want) => {
			const source = `pub trait H { fn hit(&self); }
impl H for Vec<u8> { fn hit(&self) {} }
pub fn call() { type F<X> = (unsafe fn(X), X); let v: Vec<F<(${"u8,".repeat(parts)})>> = q(); v.hit(); }`;
			expect(await answersFor(source)).toEqual(want);
		},
	);

	it("is not proved to have a method that another argument has", async () => {
		const source = `${W}impl W<u8> { pub fn hit(&self) {} }
pub fn call(w: W<u8>) { type Big = ${BIG}; let v: W<Big> = q(); v.hit(); }`;
		expect(await answersFor(source)).toEqual(unproved("hit", "W.hit"));
	});

	it("has what a blanket impl without a bound gives to all", async () => {
		const source = `pub trait A { fn hit(&self); }
impl<X> A for X { fn hit(&self) {} }
pub fn call() { [${VALUE}].hit() }`;
		expect(await answersFor(source)).toEqual(proved("X.hit", "A.hit"));
	});
});

describe("an impl that is read", () => {
	it.each([
		[
			"of an array whose length is not compared",
			`${A}impl A for [u8; 1] { fn hit(self) {} }`,
			"[1u8]",
			"array.hit",
		],
		[
			"with more bounds than a type has parts",
			`pub trait A { fn hit(&self); }
impl<X: ${many("Send", "+")}> A for X { fn hit(&self) {} }`,
			"1u8",
			"X.hit",
		],
	])("stays linked: %s", async (_name, items, value, target) => {
		const source = `${items}\npub fn call() { ${value}.hit() }`;
		expect(await answersFor(source)).toEqual(proved(target, "A.hit"));
	});
});
