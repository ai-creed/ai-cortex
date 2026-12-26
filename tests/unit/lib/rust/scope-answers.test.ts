import { describe, expect, it } from "vitest";
import { analyze } from "../../../helpers/rust-analyze.js";

type Files = Record<string, string>;

const manifest = (name: string): string =>
	`[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n[features]\nx = []\n[dependencies]\ndep = "1"\nother = "1"\n`;

const one = (lib: string, more: Files = {}): Files => ({
	"Cargo.toml": manifest("app"),
	"src/lib.rs": lib,
	...more,
});

const two = (p: string, q: string, more: Files = {}): Files => ({
	"Cargo.toml": '[workspace]\nmembers = ["p", "q"]\n',
	"p/Cargo.toml": manifest("p"),
	"p/src/lib.rs": p,
	"q/Cargo.toml": manifest("q"),
	"q/src/lib.rs": q,
	...more,
});

/** Who calls `name`, with what the call leads to, sorted. */
async function callers(files: Files, name: string): Promise<string[]> {
	const { calls } = await analyze(files);
	return calls
		.filter(({ to }) => to.split(/::|\./u).at(-1) === name)
		.map(({ from, to }) => `${from.split(/::|\./u).at(-1)} ${to}`)
		.sort();
}

// A trait of a dependency whose `go` takes `self` would come before the one of the repo that takes `&self`.
const ITEMS =
	"pub trait T { fn go(&self); } pub struct S; impl T for S { fn go(&self) {} }";
const GO = "(s: S) { s.go(); }";
const LINKED = "src/lib.rs::S.go";

describe("what the imports of a scope may bring", () => {
	it.each<[string, Files, string[]]>([
		[
			"a body with the import, then one without",
			one(`${ITEMS} pub fn a(s: S) { use dep::Ext; s.go(); } pub fn b${GO}`),
			["a ::go", `b ${LINKED}`],
		],
		[
			"a body without the import, then one with it",
			one(`${ITEMS} pub fn b${GO} pub fn a(s: S) { use dep::Ext; s.go(); }`),
			["a ::go", `b ${LINKED}`],
		],
		[
			"a block with the import and the code behind it",
			one(`${ITEMS} pub fn a(s: S) { { use dep::Ext; s.go(); } s.go(); }`),
			["a ::go", `a ${LINKED}`],
		],
		[
			"functions under opposite conditions",
			one(
				`#[cfg(feature = "x")] use dep::Ext; ${ITEMS} #[cfg(not(feature = "x"))] pub fn b${GO} #[cfg(feature = "x")] pub fn a${GO} pub fn c${GO}`,
			),
			["a ::go", `b ${LINKED}`, "c ::go"],
		],
		[
			"modules of one file",
			one(
				`${ITEMS} mod a { use super::{S, T}; use dep::Ext; pub fn a${GO} } mod b { use super::{S, T}; pub fn b${GO} }`,
			),
			["a ::go", `b ${LINKED}`],
		],
		[
			"two crates with the same code",
			two(`use dep::Ext; ${ITEMS} pub fn a${GO}`, `${ITEMS} pub fn b${GO}`),
			["a ::go", `b q/${LINKED}`],
		],
	])("is told apart for %s", async (_name, files, want) => {
		expect(await callers(files, "go")).toEqual(want);
	});

	it.each<[string, string, string]>([
		["in one of its modules", "pub use dep::Ext as E;", "::go"],
		["in none of them", "pub struct E;", "src/m.rs::S.go"],
	])("counts for a file that is two modules %s", async (_name, item, to) => {
		const found = await callers(
			one(
				`mod a { ${item} #[path = "../m.rs"] pub mod m; } mod b { pub struct E; #[path = "../m.rs"] pub mod m; }`,
				{ "src/m.rs": `use super::E; ${ITEMS} pub fn a${GO}` },
			),
			"go",
		);
		expect(found).toEqual([`a ${to}`]);
	});

	it("counts for a file of two crates in one of them", async () => {
		const files = two(
			'pub use dep::Ext as E; #[path = "../../m.rs"] pub mod m;',
			'pub struct E; #[path = "../../m.rs"] pub mod m;',
			{ "m.rs": `use super::E; ${ITEMS} pub fn a${GO}` },
		);
		expect(await callers(files, "go")).toEqual(["a ::go"]);
	});
});

describe("an import from outside that may be a trait", () => {
	it.each<[string, Files, string]>([
		["is written nowhere", one(""), "::go"],
		["is written as a type", one("pub fn of(_: Ext) {}"), LINKED],
		[
			"is written as a type under another name",
			one("mod m { use dep::Ext as Other; pub fn of(_: Other) {} }"),
			LINKED,
		],
		[
			"is written as a type under a name of another file",
			one("mod m; mod n;", {
				"src/m.rs": "pub use dep::Ext as Other;",
				"src/n.rs": "pub fn of(_: crate::m::Other) {}",
			}),
			LINKED,
		],
		[
			"is written as a type with its path",
			one("pub fn of(_: dep::Ext) {}"),
			LINKED,
		],
		[
			"has the name of a type of another crate",
			one("mod m { use other::Ext; pub fn of(_: Ext) {} }"),
			"::go",
		],
		["has the name of a parameter", one("pub fn of<Ext>(_: Ext) {}"), "::go"],
		["is written behind dyn", one("pub fn of(_: &dyn Ext) {}"), "::go"],
	])("counts unless it is a type: it %s", async (_name, files, to) => {
		const lib = `use dep::Ext; ${ITEMS} ${files["src/lib.rs"]} pub fn a${GO}`;
		expect(await callers({ ...files, "src/lib.rs": lib }, "go")).toEqual([
			`a ${to}`,
		]);
	});
});

it.each([
	["the trait of an impl", "dep::Make", ["a ::make"]],
	["a trait of its last name", "other::Make", ["a ::make"]],
	["a type that no impl names", "dep::Made", []],
])("leaves a path call open for %s", async (_name, owner, want) => {
	const lib = `pub struct S; impl dep::Make for S { fn make() {} } pub fn a() { ${owner}::make(); }`;
	expect(await callers(one(lib), "make")).toEqual(want);
});
