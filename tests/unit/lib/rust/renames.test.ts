import { describe, expect, it } from "vitest";
import { analyze } from "../../../helpers/rust-analyze.js";

const MANIFEST =
	'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\ndep = "1"\n';

const MODULES = `mod a { pub fn go() {} pub struct P(); }
mod b { pub fn stay() {} pub struct Q(); }
macro_rules! one { ($i:item) => { $i } }
macro_rules! same { ($e:expr) => { $e } }`;

const C = "mod c { mod sub { pub fn stay() {} } pub use sub::stay as go; }";

/** What the calls in `t` may reach, by its rows. */
async function reached(
	source: string,
	more: Record<string, string> = {},
): Promise<string[]> {
	const { calls } = await analyze({
		"Cargo.toml": MANIFEST,
		"src/lib.rs": `${MODULES}\n${source}`,
		...more,
	});
	const found = calls.filter((c) => c.from === "src/lib.rs::t");
	return [
		...new Set(found.map((c) => c.to.replace("src/lib.rs::", ""))),
	].sort();
}

const BOTH =
	"dep::cfg_if! { if #[cfg(x)] { use a::go as run; } else { use b::stay as run; } }";
const PUBLIC =
	"dep::cfg_if! { if #[cfg(x)] { pub use crate::a::go as run; } else { pub use crate::b::stay as run; } }";

describe("another name that a `use` line in a macro gives a function", () => {
	const GO = ["::go"];
	const GO_OR_STAY = ["::go", "::stay"];

	it.each([
		["a macro of the repo", "one! { use a::go as run; }", "run()", GO],
		["a macro of a dependency", BOTH, "run()", GO_OR_STAY],
		[
			"a macro, beside an import outside of it",
			"#[cfg(x)] use a::go as run; one! { #[cfg(not(x))] use b::stay as run; }",
			"run()",
			GO_OR_STAY,
		],
		[
			"a list in braces",
			"one! { use crate::{a::{self, go as run}, b}; }",
			"run()",
			GO,
		],
		[
			"a macro in another module, through a glob",
			`mod imp { ${PUBLIC} } use imp::*;`,
			"run()",
			GO_OR_STAY,
		],
		[
			"a macro in another module, by its path",
			`mod imp { ${PUBLIC} }`,
			"imp::run()",
			GO_OR_STAY,
		],
		[
			"a macro in another module, by an import",
			`mod imp { ${PUBLIC} } use imp::run as walk;`,
			"walk()",
			GO_OR_STAY,
		],
		[
			"the rules of a macro",
			"macro_rules! bring { () => { use a::go as run; } } bring!();",
			"run()",
			GO,
		],
	])("is that of the function: %s", async (_n, items, call, want) => {
		for (const body of [`${call};`, `same!(${call});`, `same!({ ${call}; });`])
			expect(await reached(`${items} fn t() { ${body} }`)).toEqual(want);
	});

	it("holds in a body", async () => {
		expect(await reached(`fn t() { ${BOTH} run(); }`)).toEqual(GO_OR_STAY);
		expect(await reached(`fn t() { ${BOTH} same!(run()); }`)).toEqual(
			GO_OR_STAY,
		);
	});

	it.each([
		["at once", (i: number) => `one! { use crate::f${i} as f0; }`],
		["in turn", (i: number) => `one! { use crate::f${i} as f${i - 1}; }`],
	])("is not listed when there are too many: %s", async (_n, line) => {
		const given = (n: number): Promise<string[]> => {
			const mods = Array.from(
				{ length: n },
				(_, i) => `fn f${i + 1}() {} mod m${i} { ${line(i + 1)} }`,
			);
			return reached(`${mods.join(" ")} fn t() { m0::f0(); }`);
		};
		expect(await given(60)).toHaveLength(60);
		expect(await given(70)).toEqual(["::f0"]);
	});

	it.each(["R();", "R {};"])("is that of a struct: %s", async (body) => {
		const source = `one! { use a::P as R; } fn t() { ${body} }`;
		expect(await reached(source)).toEqual(["::P"]);
	});

	it.each([
		["", "f(run);", GO_OR_STAY],
		[" in a macro", "same!(f(run));", GO_OR_STAY],
		[" but not for a variable", "let run = 1; f(run);", []],
	])("counts for a function that is passed on%s", async (_n, body, want) => {
		const { refs } = await analyze({
			"Cargo.toml": MANIFEST,
			"src/lib.rs": `${MODULES} ${BOTH} fn t(f: fn(fn())) { ${body} }`,
		});
		const values = refs!.filter((r) => r.kind === "value" && r.name === "run");
		expect(values.map((r) => `::${r.original}`).sort()).toEqual(want);
	});
});

describe("a module that a macro brings", () => {
	it.each([
		["a name for it", "one! { use c as m; }", "m::go()"],
		["a name for it, from `self`", "one! { use c as m; }", "self::m::go()"],
		[
			"a name for it, beside one outside",
			"#[cfg(x)] use a as m; one! { #[cfg(not(x))] use c as m; }",
			"m::go()",
		],
		[
			"a name for it, behind an import",
			"one! { use c as m; } use m::go;",
			"go()",
		],
		["a name for it, behind a glob", "one! { use c as m; } use m::*;", "go()"],
		[
			"its own name",
			"mod z { pub mod d { pub use crate::b::stay as go; } } one! { use z::d; }",
			"d::go()",
		],
		[
			"the module itself",
			"one! { mod m { pub use crate::b::stay as go; } }",
			"m::go()",
		],
		["a glob", "one! { use c::*; }", "go()"],
	])("may have the function by another name: %s", async (_n, items, call) => {
		for (const body of [`${call};`, `same!(${call});`]) {
			const found = await reached(`${C} ${items} fn t() { ${body} }`);
			expect(found).toEqual(["::go", "::stay"]);
		}
	});

	it("may be a file with another name for the function", async () => {
		const more = { "src/m.rs": "pub use crate::b::stay as run;" };
		const source = "dep::cfg_rt! { mod m; } fn t() { m::run(); }";
		expect(await reached(source, more)).toEqual(["::stay"]);
	});
});

describe("what a name in a macro cannot give", () => {
	const RUN = "mod z { pub use crate::b::stay as go; }";

	it.each([
		[
			"a function through `self` in braces",
			"mod d { pub mod go { pub fn x() {} } pub fn go() {} } one! { use d::{go::{self as run}}; }",
			"run();",
			"::go",
		],
		[
			"a path of the module, by a line in a body",
			"",
			"one! { use a::go as run; } self::run();",
			"::go",
		],
		[
			"another name for a function of a type",
			`${RUN} dep::cfg_if! { if #[cfg(x)] { mod k; use k::Config; } }`,
			"Config::go();",
			"::stay",
		],
	])("%s", async (_n, items, body, other) => {
		for (const text of [body, `same!({ ${body} });`])
			expect(await reached(`${items} fn t() { ${text} }`)).not.toContain(other);
	});

	it("but a module may be written like a type", async () => {
		const items =
			"mod Config { pub use crate::b::stay as go; } one! { use Config as C; }";
		expect(await reached(`${items} fn t() { C::go(); }`)).toEqual([
			"::go",
			"::stay",
		]);
	});
});

describe("a name that a macro gives elsewhere", () => {
	it.each([
		["an import that is certain", "use a::go as run;", "run();", ["a.go"]],
		["a function of the module", "fn run() {}", "run();", ["run"]],
		["a function of the body", "", "fn run() {} run();", []],
		["a variable", "", "let run = 1; run();", []],
		["an import from outside", "use dep::run;", "run();", []],
		["a path that leaves the repo", "", "std::mem::run();", []],
		["a crate that no manifest lists", "", "gone::run();", []],
	])("does not count for %s", async (_n, items, body, want) => {
		const other = "mod z { one! { use crate::b::stay as run; } }";
		expect(await reached(`${other} ${items} fn t() { ${body} }`)).toEqual(want);
	});
});
