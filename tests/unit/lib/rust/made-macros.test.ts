import { describe, expect, it } from "vitest";
import { callsOf } from "../../../helpers/rust-analyze.js";

/** The outcomes of the calls to `helper` in the function `run` of a crate. */
const helpers = (source: string, caller = "run"): Promise<string[]> =>
	callsOf({ "src/lib.rs": source }, `src/lib.rs::${caller}`, "helper");

const LINKED = ["src/lib.rs::helper"];
const UNPROVED = ["::helper"];

const DROP =
	"mod q { macro_rules! drop_it { ($($e:tt)*) => {} } pub(crate) use drop_it; }";

describe("a macro that stands in the rules of another one", () => {
	const RUN = 'fn helper() -> u8 { 1 } fn run() { println!("{}", helper()); }';
	const DEFINES =
		"macro_rules! mk { (no) => {}; () => { macro_rules! println { ($a:expr, $e:expr) => {} } } }";
	const RENAMES = `${DROP} macro_rules! mk { (no) => {}; () => { use q::drop_it as println; } }`;

	it("is not there where nothing calls that one", async () => {
		const source =
			'macro_rules! mk { () => { macro_rules! println { ($e:expr) => {} } } } fn helper()->u8{1} fn run(){println!("{}",helper());}';
		expect(await helpers(source)).toEqual(LINKED);
	});

	it.each([
		["defines it", DEFINES],
		["renames another one to it", RENAMES],
		["defines it, by a call of another rule", `${DEFINES} mk!(no);`],
		["renames another one to it, by another rule", `${RENAMES} mk!(no);`],
		[
			"defines it, for a second macro that nothing calls",
			`${DEFINES} macro_rules! two { () => { mk!(); } }`,
		],
		[
			"renames another one to it, for a second macro that nothing calls",
			`${RENAMES} macro_rules! two { () => { mk!(); } }`,
		],
		[
			"defines it, beside a call of another crate",
			`${DEFINES} dep::run!(other words);`,
		],
		[
			"renames another one to it, beside a call of another crate",
			`${RENAMES} dep::run!(other words);`,
		],
		[
			"writes another one that does so and that nothing calls",
			"macro_rules! mk { () => { macro_rules! two { () => { macro_rules! println { ($a:expr, $e:expr) => {} } } } } } mk!();",
		],
		[
			"writes another one that renames one to it and that nothing calls",
			`${DROP} macro_rules! mk { () => { macro_rules! two { () => { use q::drop_it as println; } } } } mk!();`,
		],
		[
			"only matches such words",
			"macro_rules! mk { (macro_rules! println { }) => {}; (use a as println;) => {} } mk!(use a as println;);",
		],
	])("is not there where that one %s", async (_n, macros) => {
		expect(await helpers(`${macros} ${RUN}`)).toEqual(LINKED);
	});

	const MANY = "a ".repeat(70_000);
	it.each([
		["a call", "mk!();"],
		["a call by a path", "pub(crate) use mk; crate::mk!();"],
		["a call by another name", "pub(crate) use mk as other; other!();"],
		["a second macro", "macro_rules! two { () => { mk!(); } } two!();"],
		[
			"a second macro that is given it",
			"macro_rules! two { ($m:ident) => { $m!(); } } two!(mk);",
		],
		["a macro of another crate", "dep::run!(mk);"],
		[
			"a macro of another crate that is given a second one",
			"macro_rules! two { () => { mk!(); } } dep::run!(two);",
		],
		[
			"a call that may take each of two rules",
			"macro_rules! two { ($($e:expr)? ; a) => {}; ($($t:tt)*) => { mk!(); } } two!(1 ; b);",
		],
		[
			"a call that is too long to be read",
			`macro_rules! two { ($($t:tt)*) => { mk!(); } } two!(${MANY});`,
		],
		["a call in a function", "fn other() { mk!(); }"],
	])("is there by %s", async (_n, call) => {
		for (const macros of [DEFINES, RENAMES]) {
			const source = `${macros} #[macro_use] mod made { ${call} } ${RUN}`;
			expect(await helpers(source)).toEqual(UNPROVED);
		}
	});

	it.each([
		["defines", DEFINES],
		["renames", RENAMES],
	])(
		"is there by a call in a file with an error where it %s one",
		async (_n, macros) => {
			const files = {
				"src/lib.rs": `${macros} #[macro_use] mod made; ${RUN}`,
				"src/made.rs": "mk!(); fn broken( {",
			};
			expect(await callsOf(files, "src/lib.rs::run", "helper")).toEqual(
				UNPROVED,
			);
		},
	);

	it("leaves the one of the source as it is", async () => {
		const source = `mod a { macro_rules! bail { ($($e:tt)*) => {} } pub(crate) use bail; } use a::bail;
macro_rules! mk { () => { macro_rules! bail { ($e:expr) => { $e } } } }
fn helper() {} fn run() { bail!(helper()); }`;
		expect(await helpers(source)).toEqual(UNPROVED);
	});
});

describe("a macro in the rules of one that code may run which is not read", () => {
	const DROPS = "macro_rules! drop_it { ($e:expr) => {} }";
	const DEFINES =
		"macro_rules! mk { () => { macro_rules! bail { ($e:expr) => {} } } }";
	const RENAMES = `mod q { ${DROPS} pub(crate) use drop_it; } macro_rules! mk { () => { use q::drop_it as bail; } }`;
	const HELPER = "pub fn helper() -> bool { true }";
	const RUN = "pub fn run() { bail!(helper()); }";

	const helpersIn = (files: Record<string, string>): Promise<string[]> =>
		callsOf(files, "src/lib.rs::run", "helper");

	it.each([
		["an included file", 'include!("t.in");', "src/t.in"],
		["one of Rust", 'include!("t2.rs");', "src/t2.rs"],
		[
			"one that the build writes",
			'include!(concat!(env!("OUT_DIR"), "/made.rs"));',
			"src/other.txt",
		],
		[
			"one by another name of the macro",
			'use std::include as inc; inc!("t.in");',
			"src/t.in",
		],
		[
			"one that a macro includes",
			'macro_rules! inc { ($f:literal) => { include!($f); } } inc!("t.in");',
			"src/t.in",
		],
		[
			"one that a given macro includes",
			'macro_rules! on { ($m:ident) => { $m!("t.in"); } } on!(include);',
			"src/t.in",
		],
		[
			"the file of a module without .rs",
			'#[macro_use] #[path = "t.in"] mod t;',
			"src/t.in",
		],
		["the missing file of a module", "#[macro_use] mod t;", "src/other.txt"],
		["an attribute of another crate", "#[dep::run(mk)] mod t {}", "src/t.in"],
		[
			"an attribute inside of another one",
			"#[cfg_attr(x, dep::run(mk))] mod t {}",
			"src/t.in",
		],
	])("may be there by %s", async (_n, items, file) => {
		for (const macros of [DEFINES, RENAMES]) {
			const source = `${HELPER} ${macros} ${items} ${RUN}`;
			const files = { "src/lib.rs": source, [file]: "mk!();" };
			expect(await helpersIn(files)).toEqual(UNPROVED);
		}
	});

	it("may have a name that the rules of a second one give it", async () => {
		const macros = `macro_rules! def { ($n:ident) => { macro_rules! $n { ($e:expr) => {} } } }
macro_rules! mk { () => { def!(bail); } }`;
		const source = `${HELPER} ${macros} include!("t.in"); ${RUN}`;
		const files = { "src/lib.rs": source, "src/t.in": "mk!();" };
		expect(await helpersIn(files)).toEqual(UNPROVED);
	});

	it.each([
		["a module", "mod t;", "src/t.rs"],
		["a module in a folder", "mod t;", "src/t/mod.rs"],
		["an included file of Rust", 'include!("in/t.rs");', "src/in/t.rs"],
		["an attribute that does not name it", "#[dep::run(two)] mod t {}", "a"],
	])("is not there beside %s", async (_n, items, file) => {
		const source = `${HELPER} ${DEFINES} ${items} ${RUN}`;
		const files = { "src/lib.rs": source, [file]: "pub fn other() {}" };
		expect(await helpersIn(files)).toEqual(LINKED);
	});

	it("is not there beside the module of a module", async () => {
		const files = {
			"src/lib.rs": `${HELPER} ${DEFINES} mod a; ${RUN}`,
			"src/a.rs": "mod b;",
			"src/a/b.rs": "mod c;",
			"src/a/b/c/mod.rs": "mod d;",
			"src/a/b/c/d.rs": "",
		};
		expect(await helpersIn(files)).toEqual(LINKED);
	});
});

const MANIFEST = (name: string, dependency = ""): string =>
	`[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\n${dependency}`;

/** `helpers` for a crate `app` that uses the crate `made` beside it. */
const helpersOfTwo = (
	app: string,
	made: string,
	more: Record<string, string> = {},
): Promise<string[]> =>
	callsOf(
		{
			"Cargo.toml": '[workspace]\nmembers = ["app", "made"]\n',
			"app/Cargo.toml": MANIFEST("app", 'made = { path = "../made" }\n'),
			"app/src/lib.rs": app,
			"made/Cargo.toml": MANIFEST("made"),
			"made/src/lib.rs": made,
			...more,
		},
		"app/src/lib.rs::run",
		"helper",
	);

describe("a macro that gets a name of core from another one", () => {
	const DEF =
		"macro_rules! def { ($n:ident) => { macro_rules! $n { ($a:expr, $e:expr) => {} } } }";
	const CALL = "assert_eq!(1, helper());";
	const HELPER = "fn helper() -> u8 { 1 }";
	const RENAMES = `mod r { macro_rules! drop_it { ($a:expr, $e:expr) => {} } pub(crate) use drop_it; }
mod q { macro_rules! ren { ($n:ident) => { pub(crate) use crate::r::drop_it as $n; } } dep::run!(ren, assert_eq); }`;
	const NOT_READ = [
		[
			"a definition",
			`mod q { ${DEF} dep::run!(def, assert_eq); pub(crate) use assert_eq; }`,
		],
		["a use line", RENAMES],
	];
	const READ = `mod q { ${DEF} def!(assert_eq); pub(crate) use assert_eq; }`;

	// rustc: E0659, the name is ambiguous.
	it("is not the one that a call by the name alone runs", async () => {
		const source =
			"macro_rules! def { ($n:ident) => { macro_rules! $n { ($e:expr) => {} } } } fn helper()->bool{true} dep::run!(def, assert); fn run(){ assert!(helper()); }";
		expect(await helpers(source)).toEqual(LINKED);
	});

	describe.each([...NOT_READ, ["a definition that a call shows", READ]])(
		"by %s",
		(_n, macros) => {
			it.each([
				["an import", `use q::assert_eq; fn run() { ${CALL} }`],
				["an import of more", `use q::{x::y, assert_eq}; fn run() { ${CALL} }`],
				["an import behind it", `fn run() { ${CALL} } use q::assert_eq;`],
				["an import in the body", `fn run() { use q::assert_eq; ${CALL} }`],
				["an import around it", `fn run() { use q::assert_eq; { ${CALL} } }`],
				[
					"an import under a cfg",
					`#[cfg(x)] use q::assert_eq; fn run() { ${CALL} }`,
				],
				["a path", `fn run() { q::${CALL} }`],
				["a path from the crate", `fn run() { crate::q::${CALL} }`],
				[
					"another name",
					"use q::assert_eq as same; fn run() { same!(1, helper()); }",
				],
				[
					"another name of core",
					"use q::assert_eq as assert_ne; fn run() { assert_ne!(1, helper()); }",
				],
			])(
				"may drop its arguments where it is reached by %s",
				async (_m, code) => {
					expect(await helpers(`${macros} ${HELPER} ${code}`)).toEqual(
						UNPROVED,
					);
				},
			);
		},
	);

	describe.each(NOT_READ)("by %s of another crate", (_n, macros) => {
		it.each([
			["no import", `fn run() { ${CALL} }`],
			[
				"an import in another function",
				`fn other() { use q::assert_eq; } fn run() { ${CALL} }`,
			],
			[
				"an import in another block",
				`fn run() { { use q::assert_eq; } ${CALL} }`,
			],
			[
				"an import in another module",
				`mod o { use super::q::assert_eq; } fn run() { ${CALL} }`,
			],
			[
				"an import of the one of std",
				`use std::assert_eq; fn run() { ${CALL} }`,
			],
			["a path to std", `fn run() { std::${CALL} }`],
			["a path to core", `fn run() { ::core::${CALL} }`],
			[
				"an import, for another name",
				"use q::assert_eq; fn run() { assert_ne!(2, helper()); }",
			],
			[
				"no import, inside of another one",
				"fn run() { assert_eq!(1, { assert!(helper() == 1); 1 }); }",
			],
			["no import, behind it", "fn run() { assert_eq!(1, 1); helper(); }"],
		])("is not the one of a call with %s", async (_m, code) => {
			expect(await helpers(`${macros} ${HELPER} ${code}`)).toEqual(LINKED);
		});
	});

	it("is not there in a module inside of the one that imports it", async () => {
		const source = `${RENAMES} ${HELPER} use q::assert_eq; mod o { use super::helper; fn run() { ${CALL} } }`;
		expect(await helpers(source, "o.run")).toEqual(LINKED);
	});

	const MADE = `${DEF.replace("macro_rules! $n", "#[macro_export] macro_rules! $n")} dep::run!(def, assert_eq);`;
	it.each([
		["an import", `use made::assert_eq; fn run() { ${CALL} }`],
		["a path", `fn run() { made::${CALL} }`],
		["macro_use", `#[macro_use] extern crate made; fn run() { ${CALL} }`],
		[
			"macro_use with its name",
			`#[macro_use(assert_eq)] #[allow(unused)] pub extern crate made as m; fn run() { ${CALL} }`,
		],
	])("reaches another crate of the repo by %s", async (_n, code) => {
		expect(await helpersOfTwo(`${HELPER} ${code}`, MADE)).toEqual(UNPROVED);
	});

	it.each([
		["nothing", `fn run() { ${CALL} }`],
		[
			"extern crate alone",
			`extern crate made; #[macro_use] mod o {} fn run() { ${CALL} }`,
		],
	])("does not reach another crate of the repo by %s", async (_n, code) => {
		const rows = await helpersOfTwo(`${HELPER} ${code}`, MADE);
		expect(rows).toEqual(["app/src/lib.rs::helper"]);
	});

	const BRINGS = "{ pub(crate) use made::assert_eq; }";
	const OWN_STD = `mod o { pub mod std ${BRINGS} }`;
	it.each([
		["a module", "core", `mod core ${BRINGS}`],
		["a raw name of a module", "core", `mod r#core ${BRINGS}`],
		["another name of the crate", "core", "use made as core;"],
		["another name of extern crate", "alloc", "extern crate made as alloc;"],
		["an import", "std", `${OWN_STD} use o::std;`],
		["an import in a list", "std", `${OWN_STD} use o::{std};`],
		[
			"a macro that is given the name of a module",
			"core",
			`macro_rules! m { ($n:ident) => { mod $n ${BRINGS} } } m!(core);`,
		],
		[
			"a macro that is given a name for the crate",
			"core",
			"macro_rules! m { ($n:ident) => { use made as $n; } } m!(core);",
		],
		["a macro of another crate", "core", "dep::name!(made, core);"],
		["a file that is not read", "core", 'include!("t.in");'],
	])("is reached by a name of std that is %s", async (_n, name, items) => {
		const more = { "app/src/t.in": `mod core ${BRINGS}` };
		for (const code of [
			`fn run() { ${name}::${CALL} }`,
			`use ${name}::assert_eq; fn run() { ${CALL} }`,
		]) {
			const app = `${HELPER} ${items} ${code}`;
			expect(await helpersOfTwo(app, MADE, more)).toEqual(UNPROVED);
		}
	});

	it("is reached by a name of std that Cargo.toml gives to its crate", async () => {
		const line = 'core = { path = "../made", package = "made" }\n';
		const app = `${HELPER} fn run() { core::${CALL} }`;
		const more = { "app/Cargo.toml": MANIFEST("app", line) };
		expect(await helpersOfTwo(app, MADE, more)).toEqual(UNPROVED);
	});

	it.each([
		["core", "use core::fmt; use ::core::{mem, ops::Add};"],
		["alloc", "extern crate alloc; use alloc::vec::Vec;"],
		["std", "extern crate alloc as heap; mod core {}"],
	])("is not the one of %s where that is the real one", async (name, items) => {
		const app = `${HELPER} ${items} use ${name}::assert_eq; fn run() { ${CALL} }`;
		const rows = await helpersOfTwo(app, MADE);
		expect(rows).toEqual(["app/src/lib.rs::helper"]);
	});
});

describe("a macro of another crate that is given the name of one", () => {
	const DEF =
		"macro_rules! def { ($n:ident) => { macro_rules! $n { ($e:expr) => {} } } }";
	const HELPER = "fn helper()->bool{true}";
	const FUNC =
		"macro_rules! func { ($n:ident) => { fn $n() -> bool { false } } }";

	it.each([
		["a path", "dep::info!(def, bail);"],
		["a path, without a comma", "dep::log!(def bail);"],
		["an import", "use dep::info; info!(def, bail);"],
		["an import of another name", "use dep::run as info; info!(def, bail);"],
		["macro_use", "#[macro_use] extern crate dep; info!(def, bail);"],
		["a glob", "use dep::*; info!(def, bail);"],
		["another name", "dep::note!(def, bail);"],
	])("may define it, also under a name for logging: %s", async (_n, call) => {
		const source = `${DEF} ${HELPER} ${call} fn run() { bail!(helper()); }`;
		expect(await helpers(source)).toEqual(UNPROVED);
	});

	it.each([
		["a path", "", "dep::info!(func, helper);"],
		["an import", "use dep::info;", "info!(func, helper);"],
		["macro_use", "#[macro_use] extern crate dep;", "info!(func, helper);"],
	])("may define a function in a body: %s", async (_n, items, call) => {
		const source = `${items} ${FUNC} ${HELPER} fn run() { ${call} helper(); }`;
		expect(await helpers(source)).toEqual(UNPROVED);
	});

	it("defines nothing without the name of a macro", async () => {
		const source = `${DEF} ${HELPER} dep::info!(bail); fn run() { bail!(helper()); }`;
		expect(await helpers(source)).toEqual(LINKED);
	});
});

describe("a use line in the arguments of another crate", () => {
	const HELPER = "fn helper()->bool{true}";
	const RUN = "fn run() { bail!(helper()); }";

	it("may rename a macro where nothing stands behind the word", async () => {
		const source = `macro_rules! def { ($n:ident) => { macro_rules! $n { ($e:expr) => {} } } } ${HELPER} fn run(){ dep::run!(use ; bail); bail!(helper()); }`;
		expect(await helpers(source)).toEqual(UNPROVED);
	});

	it.each([
		["words behind it", "use ; q drop_it bail"],
		["another sign", "use = q drop_it bail;"],
		["words without a sign", "use q drop_it bail;"],
		["brackets", "use (q drop_it) as bail;"],
		["a field", "use q.drop_it = bail;"],
		["no end", "use q drop_it bail"],
		["commas", "use q, drop_it, bail;"],
		["stars", "use q * drop_it * bail;"],
		["words in braces", "use {q} drop_it {bail};"],
		["a word behind a list", "use q::{drop_it} bail;"],
		["a comma behind a path", "use q::drop_it, bail;"],
		["a path behind a star", "use q::*::drop_it::bail;"],
		["a path behind a list", "use {q}::drop_it::bail;"],
		["a list behind a name", "use q::drop_it {bail};"],
		["two commas in a list", "use {q,, drop_it, bail};"],
		["no new name", "use q::drop_it::bail as;"],
		["no end of a list", "use q::{drop_it::};use {q::bail;};"],
		["two signs", "use q::::drop_it::bail;"],
		["two names", "use q as drop_it as bail;"],
		["a star with a name", "use q::* as bail;"],
		["a keyword", "use q::fn::bail;"],
		["a crate behind a name", "use q $crate::bail;"],
		["nothing", "use ; use q, bail;"],
	])("may rename one where it is no import: %s", async (_n, given) => {
		const source = `${DROP} dep::us!(${given}); ${HELPER} ${RUN}`;
		expect(await helpers(source)).toEqual(UNPROVED);
	});

	it.each([
		["one name", "use crate::o::bail;"],
		["a list", "use crate::o::{self, bail};"],
		["a list with a last comma", "use crate::{o::{bail,}, p::{},};"],
		["a list alone", "use {crate::o::bail, ::a::*};"],
		["all of the crates", "use ::{o::bail, p}; use ::*;"],
		["the module around", "use super::super::o::{bail as r#other};"],
		["more of them", "use a::*; use ::b as c; use {d, e::f as _}; use r#g;"],
		["one of the crate of a macro", "use $crate::o::bail;"],
	])("stays one as it stands: %s", async (_n, given) => {
		const source = `${DROP} dep::none!(${given}); ${HELPER} ${RUN}`;
		expect(await helpers(source)).toEqual(LINKED);
	});
});

describe("a word in the rules of a macro that another crate may run", () => {
	const DEF =
		"macro_rules! def { ($n:ident) => { macro_rules! $n { ($e:expr) => {} } } }";
	const HELPER = "fn helper()->bool{true}";
	const RUN = "fn run(){bail!(helper());}";

	it("may be the name of a macro where that is given one to run", async () => {
		const source = `${DEF} ${HELPER} macro_rules! mk { ($d:ident)=>{$d!(bail);} } dep::run!(mk,def); ${RUN}`;
		expect(await helpers(source)).toEqual(UNPROVED);
	});

	const ON =
		"macro_rules! on { ($d:ident [$n:ident]) => { $d!($n); } } macro_rules! two { ($d:ident) => { mk!($d); } }";
	it.each([
		["in a use line", "($m:ident) => { use q::$m as bail; }", "mk, drop_it"],
		["in a list", "($m:ident) => { use q::{$m as bail}; }", "mk, drop_it"],
		[
			"for a given module",
			"($a:ident) => { use $a::drop_it as bail; }",
			"mk, q",
		],
		["through a second macro", "($d:ident) => { $d!(bail); }", "two, def"],
		[
			"in a use line, through a second macro",
			"($m:ident) => { use q::$m as bail; }",
			"two, drop_it",
		],
		["given to a second macro", "($d:ident) => { on!($d [bail]); }", "mk, def"],
		["in braces", "($d:ident) => { $d!{bail} }", "mk, def"],
		["in a repetition", "($($d:ident)*) => { $($d!(bail);)* }", "mk def"],
		["behind a given call", "($($t:tt)*) => { $($t)* (bail); }", "mk def !"],
		[
			"behind a given macro_rules",
			"($($t:tt)*) => { $($t)* bail { ($e:expr) => {} } }",
			"mk macro_rules !",
		],
		[
			"behind a given line",
			"($($t:tt)*) => { $($t)* as bail; }",
			"mk use q::drop_it",
		],
	])("may be that: %s", async (_n, rule, given) => {
		const macros = `${DROP} ${DEF} ${ON} macro_rules! mk { ${rule} }`;
		const source = `${macros} dep::run!(${given}); ${HELPER} ${RUN}`;
		expect(await helpers(source)).toEqual(UNPROVED);
	});

	it("reaches the crates that use the one of the macro", async () => {
		const made =
			"macro_rules! def { ($n:ident) => { #[macro_export] macro_rules! $n { ($e:expr) => {} } } } macro_rules! mk { ($d:ident) => { $d!(bail); } } dep::run!(mk, def);";
		const app = `${HELPER} fn run() { made::bail!(helper()); }`;
		expect(await helpersOfTwo(app, made)).toEqual(UNPROVED);
	});

	it.each([
		["the call does not name the macro", "dep::run!(other, def);"],
		["the call names no macro that makes one", "dep::run!(mk, other);"],
		["nothing runs it", ""],
	])("is none where %s", async (_n, call) => {
		const macros = `${DEF} macro_rules! mk { ($d:ident) => { $d!(bail); } }`;
		const source = `${macros} ${call} ${HELPER} ${RUN}`;
		expect(await helpers(source)).toEqual(LINKED);
	});
});

describe("a call in rules whose brackets are given", () => {
	const DEF =
		"macro_rules! def { ($n:ident) => { #[macro_export] macro_rules! $n { ($e:expr) => {} } } }";
	const HELPER = "fn helper() -> bool { true }";

	it("may define a macro in a function", async () => {
		const source = `${DEF} fn helper()->bool{true} macro_rules! mk { ($b:tt) => { fn test(){ def!$b; } } } mk!((bail)); fn run(){crate::bail!(helper());}`;
		expect(await helpers(source)).toEqual(UNPROVED);
	});

	it.each([
		["one token", "($t:tt) => { #[macro_use] mod x { def!$t; } }", "(bail)"],
		["square ones", "($t:tt) => { #[macro_use] mod x { def!$t; } }", "[bail]"],
		["braces", "($t:tt) => { #[macro_use] mod x { def!$t } }", "{bail}"],
		[
			"each of some",
			"($($t:tt)*) => { #[macro_use] mod x { $(def!$t;)* } }",
			"(ensure) (bail)",
		],
		[
			"a repetition",
			"($($t:tt)*) => { #[macro_use] mod x { def!$($t)*; } }",
			"(bail)",
		],
		[
			"the macro too",
			"($m:ident $t:tt) => { #[macro_use] mod x { $m!$t; } }",
			"def (bail)",
		],
		[
			"the path of the macro too",
			"($($p:ident)::+ => $t:tt) => { #[macro_use] mod x { $($p)::+!$t; } }",
			"def => (bail)",
		],
	])("may define a macro: %s", async (_n, rule, given) => {
		const macros = `${DEF} macro_rules! mk { ${rule} } mk!(${given});`;
		const source = `${macros} ${HELPER} fn run() { bail!(helper()); }`;
		expect(await helpers(source)).toEqual(UNPROVED);
	});

	it("defines none of another name", async () => {
		const macros = `${DEF} macro_rules! mk { ($t:tt) => { #[macro_use] mod x { def!$t; } } } mk!((other));`;
		const source = `${macros} ${HELPER} fn run() { bail!(helper()); }`;
		expect(await helpers(source)).toEqual(LINKED);
	});

	it("is none where the mark is a negation", async () => {
		const source = `macro_rules! not { ($a:expr, $e:expr) => { if $a && !$e { return !$e; } } }
${HELPER} fn run() -> bool { not!(true, false); bail!(helper()); helper() }`;
		expect(await helpers(source)).toEqual([...LINKED, ...LINKED]);
	});

	const FIXED =
		"macro_rules! func { ($n:ident) => { fn helper() -> bool { false } } }";
	it.each([
		["the macro that writes it", "($t:tt) => { func!$t; }", "mk (other)"],
		["it and its macro", "($m:ident $t:tt) => { $m!$t; }", "mk func (other)"],
	])(
		"may define a function where another crate is given %s",
		async (_n, rule, given) => {
			const source = `${FIXED} macro_rules! mk { ${rule} } ${HELPER} fn run() { dep::run!(${given}); helper(); }`;
			expect(await helpers(source)).toEqual(UNPROVED);
		},
	);

	it.each([
		[
			"a type",
			"macro_rules! imp { ($n:ident) => { impl $n { fn go(&self) {} } } }",
			"(K)",
			"K.go();",
		],
		[
			"an object",
			"macro_rules! imp { ($($t:tt)*) => { impl $($t)* { fn go(&self) {} } } }",
			"(dyn D)",
			"let x: &'static dyn D = &1u8; x.go();",
		],
	])("may give a method to %s", async (_n, imp, given, body) => {
		const types = `trait D {} impl D for u8 {} trait U { fn go(&self); } impl U for dyn D { fn go(&self) {} }
struct K; struct I; impl I { fn go(&self) {} } impl std::ops::Deref for K { type Target = I; fn deref(&self) -> &I { &I } }`;
		const macros = `${imp} macro_rules! mk { ($t:tt) => { imp!$t; } } mk!(${given});`;
		const files = { "src/lib.rs": `${types} ${macros} fn run() { ${body} }` };
		expect(await callsOf(files, "src/lib.rs::run", "go")).toEqual(["::go"]);
	});
});
