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
