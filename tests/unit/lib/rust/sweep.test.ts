import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Language, type Node, Parser } from "web-tree-sitter";
import { beforeAll, describe, expect, it } from "vitest";
import type { RepoAnalysis } from "../../../../src/lib/lang-adapter.js";
import type { Range } from "../../../../src/lib/models.js";
import { callTokens, lexRust } from "../../../../src/lib/rust/lexer.js";
import { listedMacrosMade } from "../../../../src/lib/rust/macro-calls.js";
import { maskRust, parseRust } from "../../../../src/lib/rust/source.js";
import { cpuTimer } from "../../../helpers/cpu-time.js";
import { analyze, targets } from "../../../helpers/rust-analyze.js";

const FIXTURE = fileURLToPath(
	new URL("../../../fixtures/rust-workspace/", import.meta.url),
);
const M = "crates/core/src/macros.rs";
const WALK = "crates/core/src/walk.rs";
const LIB = "src/lib.rs";

let files: Record<string, string> = {};
let a: RepoAnalysis;
let parser: Parser;

beforeAll(async () => {
	await Parser.init();
	const names = await readdir(FIXTURE, { recursive: true });
	const wanted = names.filter((n) =>
		/(\.rs|Cargo\.toml|Cargo\.lock)$/u.test(n),
	);
	files = Object.fromEntries(
		await Promise.all(
			wanted.map(async (n) => [
				n.split(path.sep).join("/"),
				await readFile(path.join(FIXTURE, n), "utf8"),
			]),
		),
	);
	a = await analyze(files);
	const require = createRequire(import.meta.url);
	parser = new Parser();
	parser.setLanguage(
		await Language.load(
			require.resolve("tree-sitter-rust/tree-sitter-rust.wasm"),
		),
	);
});

/** The rows of `calls` and `module_calls` as `[to, kind, column, endColumn]`. */
const rows = (all: { to: string; kind: string; site?: Range }[]) =>
	all.map((c) => [c.to, c.kind, c.site?.column, c.site?.endColumn]);

/** `from` and `to` of every unproved call of `lib.rs`, `null` for module scope. */
async function unproved(source: string): Promise<[string | null, string][]> {
	const b = await analyze({ [LIB]: source });
	const plain = (key: string) => key.replace(`${LIB}::`, "");
	return [
		...b.calls.map((c): [string | null, string] => [plain(c.from), c.to]),
		...(b.moduleCalls ?? []).map((c): [string | null, string] => [null, c.to]),
	].filter(([, to]) => to.startsWith("::"));
}

it("links calls in each listed macro", () => {
	// known() uses 13 of the names, known_more() the other 10
	expect(targets(a, `${M}::known`, "code")).toEqual(
		Array(14).fill(`${M}::code`),
	);
	expect(targets(a, `${M}::known_more`, "code")).toEqual(
		Array(13).fill(`${M}::code`),
	);
});

it("reads only the first argument of matches as code", () =>
	expect(targets(a, `${M}::known`, "check")).toEqual([
		`${M}::check`,
		`${M}::check`,
		"::check",
	]));

it("treats a repo macro with a listed name as unknown", async () => {
	const b = await analyze({
		[LIB]:
			"macro_rules! ensure { ($e:expr) => { $e }; }\nfn parse() {}\nfn f() { ensure!(parse()); }",
	});
	expect(targets(b, `${LIB}::f`, "parse")).toEqual(["::parse"]);
});

it("scans unknown macros", async () => {
	const src =
		"fn parse() {}\nstruct S; impl S { fn save(&self) {} }\nfn f(s: S) { custom!(parse(1), s.save::<u8>(), other()); }";
	const b = await analyze({ [LIB]: src });
	expect(rows(b.calls)).toEqual([
		["::parse", "call", 22, 29],
		["::save", "method", 34, 45],
	]);
	expect(
		b.refs!.filter((r) => r.kind === "call").map((r) => [r.name, r.to]),
	).toEqual([
		["parse", undefined],
		["save", undefined],
	]);
});

it("gives the spec rows for custom!(parse())", async () => {
	const b = await analyze({ [LIB]: "fn parse() {}\ncustom!(parse());" });
	expect(b.moduleCalls).toMatchObject([
		{ file: LIB, to: "::parse", kind: "call" },
	]);
	expect(b.refs!.filter((r) => r.name === "parse")).toMatchObject([
		{ kind: "call", to: undefined },
	]);
	expect(b.calls).toEqual([]);
});

it("records module scope calls only in module_calls", async () => {
	expect(
		a.moduleCalls!.filter((c) => c.file === WALK).map((c) => c.to),
	).toEqual([`${WALK}::sized`]);
	expect(a.calls.filter((c) => c.to.endsWith("sized"))).toEqual([]);
	const b = await analyze({
		[LIB]: "const _: () = assert!(std::mem::size_of::<u8>() == 1);",
	});
	expect(b.calls).toEqual([]);
	expect(b.moduleCalls).toEqual([]);
});

it("names the macro as caller inside macro_rules!", () =>
	expect(
		a.calls.filter((c) => c.from === `${M}::calls_inside`).map((c) => c.to),
	).toEqual(["::code"]));

it("keeps calls in unparsed code", async () => {
	expect(
		await unproved("fn parse() {}\nfn f() { let x = = parse(); }"),
	).toEqual([["f", "::parse"]]);
});

it("skips built-in attributes and scans the others", async () => {
	const source = `
fn any() {}
fn all() {}
fn test() {}
fn arg() {}
fn allow() {}
fn limit() -> u8 { 0 }
#![cfg_attr(all(), allow(any()))]
#[cfg(any())]
struct A;
#[cfg_attr(any(all()), derive(any()), deny(any()))]
struct B;
#[tokio::test(flavor = "x")]
fn t() { cfg!(any(all())); }
struct C {
	#[arg(default_value_t = limit())]
	x: u8,
	#[cfg_attr(test, arg(default_value_t = limit()))]
	y: u8,
}
`;
	expect(await unproved(source)).toEqual([
		["C", "::limit"],
		["C", "::limit"],
	]);
});

it("does not take a declaration or a string for a call", async () => {
	const source = `
fn parse() {}
fn Load() {}
fn r#match() {}
fn g() { match (1, 2) { _ => custom!(r#match()) } }
struct parse(u8);
enum E { #[allow(unused)] Load(u8), parse(u8), N = { custom!(parse()); 1 } }
fn f() {
	enum Local<T> { A(T), parse(T) }
	custom!("parse()", "{parse}");
}
/// \`\`\`
/// parse();
/// \`\`\`
macro_rules! m { () => { struct Load(u8); } }
`;
	// Only the calls to \`r#match\` and in the value of \`N\` are calls.
	expect(await unproved(source)).toEqual([
		["g", "::match"],
		["E.N", "::parse"],
	]);
});

it("names the original of a renaming use in the same file", async () => {
	const source = `
mod m { pub fn parse() {} pub fn read() {} }
use crate::m::parse as p;
use crate::m::parse as other;
fn read() {}
fn other() {}
fn f(s: S) {
	use crate::m::{read as q};
	use crate::m::read as read;
	custom!(p(), q(), s.p(), read());
}
custom!(p(), other());
`;
	const b = await analyze({ [LIB]: source });
	expect(rows(b.calls).map(([to]) => to)).toEqual([
		"::parse",
		"::read",
		"::read",
	]);
	expect(b.moduleCalls!.map((c) => c.to)).toEqual([
		"::parse",
		"::other",
		"::parse",
	]);
	expect(b.refs!.filter((r) => r.kind === "call").map((r) => r.name)).toEqual([
		"p",
		"q",
		"read",
		"p",
		"other",
	]);
});

it("gives a swept call the innermost symbol that is no namespace", async () => {
	const source = `
fn parse() {}
mod m {
	custom!(parse());
	pub struct S { f: [u8; custom!(parse())] }
	impl S {
		const K: u8 = custom!(parse());
		fn go(&self) { let c = || custom!(parse()); fn inner() { custom!(parse()); } }
	}
}
`;
	expect((await unproved(source)).map(([from]) => from)).toEqual([
		"m.S.f",
		"m.S.K",
		"m.S.go",
		"m.S.go",
		null,
	]);
});

it("keeps every call to a repo function of a file that the tracker cannot walk", async () => {
	const deep = `${"wrap(".repeat(5000)}parse()${")".repeat(5000)}`;
	const b = await analyze({
		[LIB]: `fn parse() {}\nfn wrap(x: ()) {}\nfn f() { ${deep}; other(); }`,
	});
	expect(b.calls).toHaveLength(5001);
	expect(new Set(b.calls.map((c) => c.to))).toEqual(
		new Set(["::parse", "::wrap"]),
	);
});

it.each(["gen", "async", "await"])(
	"keeps calls to a function and a method named %s",
	async (name) => {
		const source = `
fn ${name}() {}
struct S;
impl S { fn ${name}(&self) {} }
macro_rules! g { () => { ${name}() }; }
fn f(s: S) { custom!(${name}(), s.${name}::<u8>()); }
`;
		expect(await unproved(source)).toEqual([
			["g", `::${name}`],
			["f", `::${name}`],
			["f", `::${name}`],
		]);
	},
);

it("reads the body of an enum only where the enum has one", async () => {
	const source = `
fn parse(_: u8) {}
fn size() -> usize { 0 }
macro_rules! k { (enum $n:ident) => { parse(1) }; }
custom!(enum, { parse(1) });
enum E<const N: usize = { custom!(size()) }> where [(); N]: Sized { parse(u8) }
`;
	expect(await unproved(source)).toEqual([
		["k", "::parse"],
		["E", "::size"],
		[null, "::parse"],
	]);
});

it("reads many enum words in one macro in a short time", async () => {
	const words = "enum ".repeat(100_000);
	const spent = cpuTimer();
	await analyze({ [LIB]: `fn parse() {}\ncustom!(${words});` });
	// A scan from each word to the end of the macro takes 15 s, and one scan takes 0.2 s.
	expect(spent()).toBeLessThan(5_000);
}, 60_000);

it("applies a rename after `::` only behind self, super or crate", async () => {
	const source = `
pub fn build() {}
pub struct S;
impl S { pub fn new() -> S { S } }
use crate::build as new;
fn f() { custom!(S::new(), crate::new(), self::new(), super::new(), new()); }
`;
	expect((await unproved(source)).map(([, to]) => to)).toEqual([
		"::new",
		"::build",
		"::build",
		"::build",
		"::build",
	]);
});

it("takes the rename of the module or block that holds the call", async () => {
	const source = `
mod m { pub fn parse() {} pub fn read() {} pub fn load() {} }
fn p() {}
mod a { use crate::m::parse as p; fn f() { custom!(p()) } }
mod b {
	use crate::m::read as p;
	fn f() { custom!(p()) }
	fn g() { use crate::m::load as p; custom!(p()) }
}
mod c { use super::*; fn f() { custom!(p()) } }
`;
	expect(await unproved(source)).toEqual([
		["a.f", "::parse"],
		["b.f", "::read"],
		["b.g", "::load"],
		["c.f", "::p"],
	]);
});

it("keeps a call that a broken region reads as a pattern", async () => {
	const source = `
fn parse() {}
struct Foo(u8);
fn Load() {}
enum K { Load(u8) }
fn f(o: Option<Foo>, k: K) {
	let = parse();
	let Some(Foo(x)) = o else { return };
	let K::Load(z) = k;
	let y = = 1;
}
`;
	expect(await unproved(source)).toEqual([["f", "::parse"]]);
});

it("ends the range of a call that is never closed at its last token", async () => {
	const b = await analyze({ [LIB]: "fn parse() {}\ncustom!(parse(1\n" });
	expect(b.moduleCalls!.map((c) => c.site)).toEqual([
		{ line: 2, column: 9, endLine: 2, endColumn: 15 },
	]);
});

/** The name offsets and the offsets after `)` of the calls that the grammar reads in a file, listed macros apart. */
function parsedCalls(source: string, repoMacros: ReadonlySet<string>) {
	const tree = parseRust(
		parser,
		maskRust(source, lexRust(source), repoMacros).text,
	)!;
	const calls = tree.rootNode.descendantsOfType("call_expression");
	const found = calls.flatMap((node: Node | null) => {
		let callee = node!.childForFieldName("function");
		if (callee?.type === "generic_function")
			callee = callee.childForFieldName("function");
		const name =
			callee?.type === "identifier"
				? callee
				: callee?.type === "scoped_identifier"
					? callee.childForFieldName("name")
					: callee?.type === "field_expression"
						? callee.childForFieldName("field")
						: null;
		if (
			!name ||
			name.type === "integer_literal" ||
			source.slice(name.startIndex, name.endIndex).endsWith("!")
		)
			return [];
		return [{ start: name.startIndex, end: node!.endIndex }];
	});
	tree.delete();
	return found;
}

const positionOf = (source: string, offset: number): string => {
	const lines = source.slice(0, offset).split("\n");
	return `${lines.length}:${lines.at(-1)!.length}`;
};

describe("over all fixture files", () => {
	it("gives every call exactly one outcome", () => {
		const sources = Object.entries(files).filter(([f]) => f.endsWith(".rs"));
		const repoMacros = new Set(
			listedMacrosMade(
				sources.map(([file, source]) => ({
					file,
					source,
					tokens: lexRust(source),
				})),
			),
		);
		const repoNames = new Set(
			a.symbols
				.filter((s) => s.kind === "function" || s.kind === "method")
				.map((s) => s.name),
		);
		const wrong: string[] = [];
		let parsed = 0;
		for (const [file, source] of sources) {
			const calls = new Map(
				parsedCalls(source, repoMacros).map((c) => [c.start, c.end]),
			);
			parsed += calls.size;
			for (const token of callTokens(lexRust(source))) {
				if (repoNames.has(token.name)) calls.set(token.start, token.close + 1);
			}
			const refs = a.refs!.filter(
				(r) => r.file === file && ["call", "new"].includes(r.kind),
			);
			const sites = [
				...a.calls.filter((c) => c.from.startsWith(`${file}::`)),
				...a.moduleCalls!.filter((c) => c.file === file),
			];
			for (const [start, end] of calls) {
				const [line, column] = positionOf(source, start).split(":").map(Number);
				const named = refs.filter(
					(r) => r.range.line === line && r.range.column === column + 1,
				);
				const ended = sites.filter(
					(c) =>
						`${c.site!.endLine}:${c.site!.endColumn}` ===
						positionOf(source, end),
				);
				if (named.length !== 1 || ended.length > 1)
					wrong.push(
						`${file}:${line}:${column + 1} refs ${named.length} rows ${ended.length}`,
					);
			}
		}
		expect(wrong).toEqual([]);
		expect(parsed).toBeGreaterThan(60);
	});
});

it("takes a renamed function that is called through its module", async () => {
	const source = `
mod m { pub fn parse() {} }
mod a { pub use crate::m::parse as p; }
macro_rules! k { () => { $crate::a::p() }; }
fn f() { custom!(a::p()); }
`;
	expect(await unproved(source)).toEqual([
		["k", "::parse"],
		["f", "::parse"],
	]);
});

it("takes a rename that another file writes", async () => {
	const b = await analyze({
		[LIB]: "mod a;\npub fn parse() {}\nfn f() { custom!(a::p()); }\n",
		"src/a.rs": "pub use crate::parse as p;\n",
	});
	expect(b.calls.map((c) => c.to)).toEqual(["::parse"]);
});

it("reads crate, super and self as the module that they name", async () => {
	const source = `
use m::parse as p;
mod m { pub fn parse() {} pub fn read() {} }
fn g() { use crate::m::read as p; custom!(self::p()) }
mod b {
	use crate::m::read as p;
	fn f() { custom!(crate::p(), super::p()) }
}
`;
	expect(await unproved(source)).toEqual([
		["g", "::parse"],
		["b.f", "::parse"],
		["b.f", "::parse"],
	]);
});

it("keeps the written name where no rename holds", async () => {
	const source = `
mod m { pub fn fake() {} }
fn parse() {}
fn f() { custom!(parse()); }
mod tests { use crate::m::fake as parse; }
`;
	expect(await unproved(source)).toEqual([["f", "::parse"]]);
});

it("keeps the written name, or takes the nearer one, where a module or use inside may give it", async () => {
	const inMacro = `
mod m { pub fn a1() {} pub fn b1() {} }
use m::a1 as p;
fn f() { custom!({ use m::b1 as p; p() }); }
fn g() { custom!({ use m::{b1 as q}; q() }); }
fn h() { custom!({ use other::p; p() }); }
`;
	expect(await unproved(inMacro)).toEqual([
		["f", "::b1"],
		["g", "::b1"],
	]);
	const inBody = `
mod m { pub fn p() {} pub fn b1() {} }
fn f() { use m::b1 as p; mod q { pub fn p() {} fn t() { custom!(p()) } } }
`;
	expect(await unproved(inBody)).toEqual([["f", "::p"]]);
});

it("reads the whole path of a use line inside a macro", async () => {
	const aliasElsewhere = `
mod m { pub fn a1() {} }
pub use m::a1 as decode;
mod t { fn f() { custom!({ use crate::decode; decode() }); } }
`;
	expect(await unproved(aliasElsewhere)).toEqual([["t.f", "::a1"]]);
	const grouped = `
mod m { pub mod n { pub fn a1() {} } }
pub use m::n::a1 as decode;
fn f() { custom!({ use crate::{m::{self}, decode as other}; other() }); }
macro_rules! g { () => {{ use $crate::decode; decode() }}; }
`;
	expect(await unproved(grouped)).toEqual([
		["f", "::a1"],
		["g", "::a1"],
	]);
});

it("takes the nearer of two renames where neither is of the module", async () => {
	const source = `
mod m { pub fn a1() {} pub fn b1() {} }
mod a { use crate::m::a1 as p; }
use m::b1 as p;
mod t { use super::*; item!{} fn f() { custom!(p()); } }
`;
	expect(await unproved(source)).toEqual([["t.f", "::b1"]]);
});

it("reads a path whose head a use line inside a macro brings", async () => {
	const source = `
mod m { pub mod inner { pub fn parse() {} pub use self::parse as q; } }
mod inner { pub fn go() {} pub use self::go as q; }
fn f() { custom!({ use m::inner; inner::q(); }) }
`;
	expect(await unproved(source)).toEqual([["f", "::parse"]]);
});

it.each<[string, string, [string | null, string][]]>([
	[
		"in a macro",
		"fn f() { custom!({ use a::parse::{self as p}; p(); p::x() }); }",
		[["f", "::x"]],
	],
	[
		"in a macro, without another name",
		"fn f() { custom!({ use a::parse::{self}; parse::x() }); }",
		[["f", "::x"]],
	],
	[
		"in front of a call in a macro",
		"use a::parse::{self as p}; fn f() { custom!(p()); }",
		[],
	],
	[
		"in front of a call",
		"use a::parse::{self as p}; fn f() { p(); }",
		[["f", "::p"]],
	],
	[
		"beside a function of the other name",
		"use a::parse::{self as p}; use gone::*; fn p() {} fn f() { custom!(p()); }",
		[["f", "::p"]],
	],
	[
		"never, but the function itself",
		"use a::{parse as p}; fn f() { custom!(p()); }",
		[["f", "::parse"]],
	],
])(
	"does not take self in the braces of a use line for a function: %s",
	async (_, source, expected) => {
		const items = "mod a { pub mod parse { pub fn x() {} } pub fn parse() {} }";
		expect(await unproved(`${items} ${source}`)).toEqual(expected);
	},
);

it.each([
	["a glob of super", "use super::*;"],
	[
		"a glob of super in a module further in",
		"mod s { use super::*; } use super::*;",
	],
])(
	"keeps a call behind a use line around a module in a macro: %s",
	async (_, line) => {
		const source = `
mod imp { pub fn open() {} }
cfg_if! { if #[cfg(unix)] { use imp::open as raw; mod t { ${line} fn f() { raw(); } } } }
`;
		expect(await unproved(source)).toEqual([[null, "::open"]]);
	},
);

it.each([
	[
		"two modules deep",
		"mod t { mod u { use super::super::*; fn f() { raw(); } } }",
	],
	[
		"three modules deep",
		"mod t { mod u { mod v { use super::super::super::*; fn f() { raw(); } } } }",
	],
])("keeps a call behind a line that reaches out %s", async (_, modules) => {
	const source = `
mod imp { pub fn open() {} }
cfg_if! { if #[cfg(unix)] { use imp::open as raw; ${modules} } }
`;
	expect(await unproved(source)).toEqual([[null, "::open"]]);
});

it.each([
	[
		"a cfg pair of renames",
		"use a::parse as p; #[cfg(not(x))] use a::other as p;\nfn f() { p() }",
		[
			["f", "::parse"],
			["f", "::other"],
		],
	],
	[
		"a cfg pair of renames in the body",
		"fn f() { #[cfg(x)] use a::parse as p; #[cfg(not(x))] use a::other as p; p() }",
		[
			["f", "::parse"],
			["f", "::other"],
		],
	],
	[
		"a cfg pair of renames, in a macro",
		"#[cfg(x)] use a::parse as p; #[cfg(not(x))] use a::other as p; fn f() { custom!(p()) }",
		[
			["f", "::parse"],
			["f", "::other"],
		],
	],
	[
		"a cfg pair of renames, outside any symbol",
		"#[cfg(x)] use a::parse as p; #[cfg(not(x))] use a::other as p; custom!(p());",
		[
			[null, "::parse"],
			[null, "::other"],
		],
	],
	[
		"a cfg pair of renames, all of it in a macro",
		"cfg_if! { if #[cfg(x)] { use a::parse as p; } } custom!({ #[cfg(x)] use a::parse as p; #[cfg(not(x))] use a::other as p; p() });",
		[
			[null, "::parse"],
			[null, "::other"],
		],
	],
	[
		"a cfg pair of renames, by a path",
		"mod r { #[cfg(x)] pub use crate::a::parse as p; #[cfg(not(x))] pub use crate::a::other as p; } fn f() { r::p(); custom!(r::p()); }",
		[
			["f", "::parse"],
			["f", "::other"],
			["f", "::parse"],
			["f", "::other"],
		],
	],
	[
		"three renames, two of one name",
		"mod b { pub fn parse() {} } #[cfg(x)] use a::parse as p; #[cfg(y)] use b::parse as p; #[cfg(z)] use a::other as p; fn f() { p() }",
		[
			["f", "::parse"],
			["f", "::other"],
		],
	],
	[
		"a rename beside a function of the new name",
		"#[cfg(x)] use a::parse as p; #[cfg(not(x))] fn p() {} fn f() { p(); custom!(p()); }",
		[
			["f", "::p"],
			["f", "::parse"],
			["f", "::p"],
			["f", "::parse"],
		],
	],
	[
		"a rename that a glob brings, in a macro",
		"mod r { pub use crate::a::parse as p; } fn f() { custom!({ use r::*; p() }); }",
		[["f", "::parse"]],
	],
	[
		"a rename in a macro whose module only a macro has",
		"macro_rules! mods { () => { mod sys; } } mods!(); custom!({ #[cfg(x)] use a::parse as p; #[cfg(not(x))] use sys::other as p; p() });",
		[
			[null, "::parse"],
			[null, "::other"],
		],
	],
	[
		"a path from self in the body of a function, in a macro",
		"fn f() { custom!({ use crate::a::parse as raw; self::raw() }); }",
		[],
	],
	[
		"a rename whose module is not found",
		"macro_rules! mods { () => { mod sys; } } mods!(); #[cfg(x)] use a::parse as p; #[cfg(not(x))] use sys::other as p; fn f() { p(); custom!(p()); }",
		[
			["f", "::parse"],
			["f", "::other"],
			["f", "::parse"],
			["f", "::other"],
		],
	],
	[
		"a rename in the body over one of the module",
		"mods!(); use a::parse as p; fn f() { use sys::other as p; p(); }",
		[["f", "::other"]],
	],
	[
		"a cfg pair of structs",
		"mod s { pub struct A { pub x: u8 } pub struct B { pub x: u8 } } #[cfg(x)] use s::A as P; #[cfg(not(x))] use s::B as P; fn f() { P { x: 1 }; }",
		[
			["f", "::A"],
			["f", "::B"],
		],
	],
	[
		"a rename in code that does not parse",
		"use a::parse as p; fn f() { p(); let x = ; }",
		[["f", "::parse"]],
	],
	[
		"a cfg pair of renames in code that does not parse",
		"#[cfg(x)] use a::parse as p; #[cfg(not(x))] use a::other as p; fn f() { p(); let x = ; }",
		[
			["f", "::parse"],
			["f", "::other"],
		],
	],
	[
		"a rename behind a macro that may bind it",
		"use a::parse as p; fn f() { pin!(p); p(); }",
		[["f", "::parse"]],
	],
	[
		"super of a module in the same macro",
		"wrap! { use crate::a::parse as raw; mod child { fn go() { super::raw(); } } }",
		[[null, "::parse"]],
	],
	[
		"super twice, of modules in the same macro",
		"wrap! { use crate::a::parse as raw; mod c { mod d { fn go() { super::super::raw(); } } } }",
		[[null, "::parse"]],
	],
	[
		"super of a module in the same macro, over a line of its own",
		"wrap! { use crate::a::parse as raw; mod child { use crate::a::other as raw; fn go() { super::raw(); raw(); } } }",
		[
			[null, "::parse"],
			[null, "::other"],
		],
	],
	[
		"a module that super reaches in the same macro",
		"mod m { pub mod n { pub use crate::a::parse as raw; } } wrap! { use crate::m::n; mod child { fn go() { super::n::raw(); } } }",
		[[null, "::parse"]],
	],
	[
		"self of a module in the same macro",
		"wrap! { mod child { use crate::a::parse as raw; fn go() { self::raw(); } } }",
		[[null, "::parse"]],
	],
	[
		"self beside a line of the same macro",
		"wrap! { use crate::a::parse as raw; fn go() { self::raw(); } }",
		[[null, "::parse"]],
	],
	[
		"a cfg pair that super reaches in the same macro",
		"wrap! { #[cfg(x)] use crate::a::parse as raw; #[cfg(not(x))] use crate::a::other as raw; mod child { fn go() { super::raw(); } } }",
		[
			[null, "::parse"],
			[null, "::other"],
		],
	],
	[
		"a path on an unresolved type, whose last name is an alias elsewhere",
		"use a::parse as load; cfg_if! { if #[cfg(unix)] { mod unix; use unix::Config; } } fn f() { Config::load(); }",
		[["f", "::load"]],
	],
])("names what is called: %s", async (_, snippet, expected) => {
	const source = `
mod a { pub fn parse() {} pub fn other() {} }
mod k { pub struct Other; impl Other { pub fn load() {} } }
${snippet}
`;
	expect(await unproved(source)).toEqual(expected);
});

const PAIR =
	"#[cfg(windows)] use winapi::create as p; #[cfg(unix)] use a::parse as p;";

it.each([
	["a plain call", `${PAIR} fn f() { p() }`, ["f", "::parse"]],
	["lines in the body", `fn f() { ${PAIR} p() }`, ["f", "::parse"]],
	[
		"a call in a module below, through a glob",
		`${PAIR} mod t { use super::*; fn f() { p() } }`,
		["t.f", "::parse"],
	],
	[
		"a call by a path",
		`${PAIR} mod t { fn f() { crate::p() } }`,
		["t.f", "::parse"],
	],
	["a call in a macro", `${PAIR} fn f() { custom!(p()) }`, ["f", "::parse"]],
	[
		"lines in a macro",
		`cfg_if! { if #[cfg(x)] { ${PAIR} fn f() { p() } } }`,
		[null, "::parse"],
	],
	[
		"an original that is not found, by its name",
		"macro_rules! mods { () => { mod sys; } } mods!(); #[cfg(windows)] use winapi::create as p; #[cfg(unix)] use sys::parse as p; fn f() { p() }",
		["f", "::parse"],
	],
])(
	"names the repo function of a cfg pair whose first original is outside: %s",
	async (_, snippet, row) => {
		const source = `mod a { pub fn parse() {} }\n${snippet}\n`;
		expect(await unproved(source)).toEqual([row]);
	},
);

it.each([
	["a plain call", `${PAIR} fn f() { p() }`, ["f", "::parse"]],
	["a call in a macro", `${PAIR} fn f() { custom!(p()) }`, ["f", "::parse"]],
	[
		"lines in a macro",
		`cfg_if! { if #[cfg(x)] { ${PAIR} fn f() { p() } } }`,
		[null, "::parse"],
	],
	[
		"a plain call, where only the outside one is renamed",
		"#[cfg(windows)] use winapi::create as parse; #[cfg(unix)] use a::parse; fn f() { parse() }",
		["f", "::parse"],
	],
	[
		"a call in a macro, where only the outside one is renamed",
		"#[cfg(windows)] use winapi::create as parse; #[cfg(unix)] use a::parse; fn f() { custom!(parse()) }",
		["f", "::parse"],
	],
	[
		"a plain call, where the macro may declare the module of the other one",
		"mods!(); #[cfg(windows)] use std::fs::create as p; #[cfg(unix)] use sys::parse as p; fn f() { p() }",
		["f", "::parse"],
	],
	[
		"a struct literal, where both are outside",
		"#[cfg(windows)] use std::fs::open as p; #[cfg(unix)] use std::fs::create as p; fn f() { p {} }",
		["f", "::open"],
	],
	[
		"a struct literal, next to a function of that name",
		"fn p() {} fn f() { #[cfg(windows)] use std::fs::open as p; #[cfg(unix)] use std::fs::create as p; p {} }",
		["f", "::open"],
	],
])(
	"does not take a repo function for the outside one of its name: %s",
	async (_, snippet, row) => {
		const source = `mod a { pub fn parse() {} }\nmod b { pub fn create() {} }\n${snippet}\n`;
		expect(await unproved(source)).toEqual([row]);
	},
);

it.each([
	[
		"of two crates",
		"#[cfg(windows)] use winapi::create as p; #[cfg(unix)] use libc::open as p; fn f() { p() }",
	],
	[
		"of std",
		"#[cfg(windows)] use std::fs::open as p; #[cfg(unix)] use std::fs::create as p; fn f() { p() }",
	],
	[
		"by a repo name",
		"mod other { pub fn open() {} } #[cfg(windows)] use std::mem::drop as open; #[cfg(unix)] use std::mem::forget as open; fn f() { open(1u8) }",
	],
])(
	"knows that a cfg pair of outside functions leaves the repo: %s",
	async (_, snippet) => {
		const source = `mod a { pub fn parse() {} }\nmod b { pub fn create() {} }\n${snippet}\n`;
		expect(await unproved(source)).toEqual([]);
	},
);

const TYPE_PAIR =
	"#[cfg(windows)] use winapi::T as P; #[cfg(unix)] use a::S as P;";

it.each([
	[
		"a repo function that a macro brings, renamed only outside",
		"#[cfg(windows)] use winapi::create as parse; cfg_if! { if #[cfg(windows)] {} else { use a::parse; } } fn f() { parse() }",
		["f", "::parse"],
	],
	["a tuple struct constructor", `${TYPE_PAIR} fn f() { P(1); }`, ["f", "::S"]],
	["a struct literal", `${TYPE_PAIR} fn f() { P { x: 1 }; }`, ["f", "::S"]],
	[
		"a variant",
		"#[cfg(windows)] use winapi::T as P; #[cfg(unix)] use a::E::V as P; fn f() { P(1); }",
		["f", "::V"],
	],
	[
		"a tuple struct behind a renaming `pub use`",
		"mod r { pub use crate::a::S as R; } #[cfg(windows)] use winapi::T as P; #[cfg(unix)] use crate::r::R as P; fn f() { P(1); }",
		["f", "::S"],
	],
	[
		"a struct literal behind a type alias",
		"pub type Al = crate::a::S; #[cfg(windows)] use winapi::T as P; #[cfg(unix)] use crate::Al as P; fn f() { P { x: 1 }; }",
		["f", "::S"],
	],
	[
		"a variant behind a renaming `pub use`",
		"mod r { pub use crate::a::E::V as R; } #[cfg(windows)] use winapi::T as P; #[cfg(unix)] use crate::r::R as P; fn f() { P(1); }",
		["f", "::V"],
	],
	[
		"a repo function of the written name that a glob may bring",
		"mod other { pub fn open() {} } #[cfg(windows)] use std::mem::drop as open; #[cfg(unix)] use other::*; fn f() { open(1u8) }",
		["f", "::open"],
	],
])(
	"names the repo item of a cfg pair or of a written name: %s",
	async (_, snippet, row) => {
		const source = `mod a { pub fn parse() {} pub struct S(pub u8); pub enum E { V(u8) } }\n${snippet}\n`;
		expect(await unproved(source)).toEqual([row]);
	},
);

it.each([
	[
		"a bare function named like a trait",
		"fn default<T: Default>() -> T { T::default() }\nfn f() { let x = default::<u8>(); }",
		["f", "::default"],
	],
	[
		"a function named like a primitive type",
		"fn u8<T>() {}\nfn f() { u8::<u8>(); }",
		["f", "::u8"],
	],
	["a damaged path from the root", "fn new() { ::new( }", ["new", "::new"]],
	[
		"a comment before the arguments",
		"fn default<T: Default>() -> T { T::default() }\nfn f() { let x = default::<u8> /* of T */ (); }",
		["f", "::default"],
	],
	[
		"a `>` in braces among the generic arguments",
		"fn default<T: Default>() -> T { T::default() }\nfn f() { let x = default::<[u8; { 3 > 2 } as usize]>(); }",
		["f", "::default"],
	],
])("keeps a call that reads as something else: %s", async (_, source, row) => {
	expect(await unproved(source)).toContainEqual(row);
});

it("spends no more time on comparisons than on other operators", async () => {
	const time = async (operator: string): Promise<number> => {
		const lines = Array.from(
			{ length: 12_000 },
			(_, i) => `fn f${i}(x: u8, y: u8) { if x ${operator} y { go(); } }\n`,
		);
		const spent = cpuTimer();
		await analyze({ [LIB]: `fn go() {}\n${lines.join("")}` });
		return spent();
	};
	await time("!=");
	// A scan from each `<` to the end of the file takes about 8 times as long.
	expect(await time("<")).toBeLessThan(4 * (await time("!=")));
}, 60_000);

it.each([
	[
		"a tuple struct of another module",
		"mod a { pub struct P(pub u8); } #[cfg(windows)] use winapi::T as P; #[cfg(unix)] use a::P; fn f() { P(1); }",
	],
	[
		"a tuple struct of its own module",
		"#[cfg(unix)] pub struct P(pub u8); #[cfg(windows)] use winapi::T as P; fn f() { P(1); }",
	],
	[
		"a variant",
		"mod a { pub enum E { P(u8) } } #[cfg(windows)] use winapi::T as P; #[cfg(unix)] use a::E::P; fn f() { P(1); }",
	],
])("keeps the constructor beside an outside rename: %s", async (_, source) => {
	expect(await unproved(source)).toEqual([["f", "::P"]]);
});
