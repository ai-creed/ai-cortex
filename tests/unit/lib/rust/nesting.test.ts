import { describe, expect, it } from "vitest";
import { MAX_NESTING } from "../../../../src/lib/rust/source.js";
import { growth } from "../../../helpers/cpu-time.js";
import { analyze, targets } from "../../../helpers/rust-analyze.js";

const nest = (n: number, open: string, inner: string, close = "}"): string =>
	open.repeat(n) + inner + close.repeat(n);

const lib = (source: string) => analyze({ "src/lib.rs": source });

const T = "src/lib.rs::t";
const GO = "src/lib.rs::go";

const rowsTo = (
	{ calls, moduleCalls = [] }: Awaited<ReturnType<typeof analyze>>,
	name: string,
): string[] =>
	[...calls, ...moduleCalls]
		.map((c) => c.to)
		.filter((to) => new RegExp(`\\b${name}$`, "u").test(to));

describe("code in more blocks than the index follows", () => {
	// The body of `t` is a block as well.
	const inBody = (n: number) =>
		lib(`fn go() {} fn t() { ${nest(n - 1, "{", " go(); ")} go(); }`);

	it("links a call at the limit", async () => {
		expect(targets(await inBody(MAX_NESTING), T, "go")).toEqual([GO, GO]);
	});

	it("lists a call below the limit as unproved, and the others as before", async () => {
		expect(targets(await inBody(MAX_NESTING + 1), T, "go")).toEqual([
			"::go",
			GO,
		]);
		expect(targets(await inBody(20 * MAX_NESTING), T, "go")).toEqual([
			"::go",
			GO,
		]);
	});

	it.each(["'a: {", "'a : /* { */ {", "unsafe {", "loop {", "'a: loop {"])(
		"lists the call in a block that opens with `%s` below the limit",
		async (open) => {
			const body = `${nest(MAX_NESTING - 1, "{", `${open} go(); }`)} go();`;
			const a = await lib(`fn go() {} fn t() { ${body} } fn after() { go(); }`);
			expect(targets(a, T, "go")).toEqual(["::go", GO]);
			expect(targets(a, "src/lib.rs::after", "go")).toEqual([GO]);
			expect(rowsTo(a, "go")).toHaveLength(3);
		},
	);

	it.each([
		["mod m {", "}"],
		["fn a() { struct S; impl S {", "}}"],
		["fn a() { trait S {", "}}"],
		["fn a() { if b {", "}}"],
		["fn a() { x(|| {", "})}"],
		["fn a() { match b { _ => {", "}}}"],
		["fn a() { let x: [u8; {", "}] = y; }"],
		["fn a() { let x: V<{", "}> = y; }"],
	])("reads what follows on many levels of `%s`", async (open, close) => {
		const a = await lib(
			`fn go() {} ${nest(MAX_NESTING, open, "fn b() { go(); }", close)} fn t() { go(); }`,
		);
		expect(targets(a, T, "go")).toEqual([GO]);
		expect(rowsTo(a, "go")).toHaveLength(2);
	});

	it("does not know what a module below the limit holds", async () => {
		const path = nest(MAX_NESTING + 1, "m::", "", "");
		const a = await lib(
			`mod other { pub fn go() {} } use other::*;
			${nest(MAX_NESTING + 1, "pub mod m {", "pub fn go() {}")}
			fn t() { ${path}go(); }`,
		);
		expect(targets(a, T, "go")).toEqual(["::go"]);
	});

	it("does not know what a module below the limit imports", async () => {
		const deep = "m::".repeat(MAX_NESTING + 1);
		const a = await lib(
			`mod low { pub fn go() {} } mod other { pub fn go() {} } use other::*;
			macro_rules! u { () => {} }
			${nest(MAX_NESTING + 1, "pub mod m {", "use crate::low::*;")}
			fn t() { ${deep}go(); }`,
		);
		expect(targets(a, T, "go")).toEqual(["::go"]);
	});

	it("does not know what a name below the limit means", async () => {
		const a = await lib(
			`fn go() {} mod other { pub fn go() {} }
			${nest(MAX_NESTING, "mod m {", "mod n { use crate::other::*; fn u() { go(); } }")}`,
		);
		expect(rowsTo(a, "go")).toEqual(["::go"]);
	});

	it.each([
		["a method", "{", "impl Foo { fn hit(&self) {} }"],
		["a trait", "{", "impl B for Foo { fn hit(&self) {} }"],
		["a method", "mod m {", "impl crate::Foo { pub fn hit(&self) {} }"],
		["a trait", "mod m {", "impl crate::B for crate::Foo { fn hit(&self) {} }"],
	])(
		"does not pick a method of a type that may get %s below the limit of `%s`",
		async (_n, open, impl) => {
			const deep = nest(MAX_NESTING + 1, open, impl);
			const a = await lib(
				`struct Foo; trait A { fn hit(&self); } impl A for Foo { fn hit(&self) {} }
				trait B { fn hit(&self); }
				${open === "{" ? `fn u() ${deep}` : deep}
				fn t(f: Foo) { f.hit(); }`,
			);
			expect(targets(a, T, "hit")).toEqual(["::hit"]);
		},
	);

	it("keeps no variable whose value may be set below the limit", async () => {
		const a = await lib(
			`struct Foo; impl Foo { fn hit(&self) {} } struct Bar; impl Bar { fn hit(&self) {} }
			fn t() { let x; ${nest(MAX_NESTING, "{", " x = Foo; ")} x.hit(); }`,
		);
		expect(targets(a, T, "hit")).toEqual(["::hit"]);
	});

	it("counts type arguments as well", async () => {
		const inTypes = (n: number) =>
			lib(`fn go() {} fn t() { go::<${nest(n, "V<", "u8", ">")}>(); go(); }
				fn u(a: ${nest(n, "V<", "[u8; go()]", ">")}) {}`);
		// The body of the function and the arguments of the call itself are two more.
		for (const n of [MAX_NESTING - 2, 20 * MAX_NESTING]) {
			const a = await inTypes(n);
			expect(targets(a, T, "go")).toEqual([GO, GO]);
			expect(rowsTo(a, "go")).toHaveLength(3);
		}
	});

	it("finds the limit where the parser could not read a `::` at first", async () => {
		const deep = nest(MAX_NESTING + 5, "{ let a: Vec::<u8> = b; ", " go(); ");
		const a = await lib(`fn go() {} fn t() { ${deep} go(); }`);
		expect(targets(a, T, "go")).toEqual(["::go", GO]);
	});

	it("moves no row", async () => {
		const deep = nest(MAX_NESTING + 5, "{\n", 'go("é😀");\r\n');
		const a = await lib(`fn go() {}\nfn t() {\n${deep}\ngo(); }`);
		const lines = a.refs
			.filter((r) => r.name === "go")
			.map((r) => r.range.line);
		expect(new Set(lines)).toEqual(
			new Set([MAX_NESTING + 8, MAX_NESTING + 10]),
		);
	});
});

it.each([
	[
		"blocks with imports",
		(n: number) => `fn t() { ${nest(n, "{ use std::fmt; ", "")} }`,
	],
	[
		"modules with imports",
		(n: number) => nest(n, "mod m { use super::*; ", ""),
	],
])(
	"takes time in line with the size for nested %s",
	async (_, source) => {
		const times = await growth((n) => lib(source(n)), MAX_NESTING);
		expect(times).toBeLessThan(8);
	},
	120_000,
);
