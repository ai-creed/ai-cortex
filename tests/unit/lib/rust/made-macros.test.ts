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

const MANIFEST = (name: string, dependency = ""): string =>
	`[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\n${dependency}`;

/** `helpers` for a crate `app` that uses the crate `made` beside it. */
const helpersOfTwo = (app: string, made: string): Promise<string[]> =>
	callsOf(
		{
			"Cargo.toml": '[workspace]\nmembers = ["app", "made"]\n',
			"app/Cargo.toml": MANIFEST("app", 'made = { path = "../made" }\n'),
			"app/src/lib.rs": app,
			"made/Cargo.toml": MANIFEST("made"),
			"made/src/lib.rs": made,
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
});
