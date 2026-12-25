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

	it("counts beside one of the source", async () => {
		const source = `mod a { macro_rules! bail { ($($e:tt)*) => {} } pub(crate) use bail; } use a::bail;
macro_rules! mk { () => { macro_rules! bail { ($e:expr) => { $e } } } }
fn helper() {} fn run() { bail!(helper()); }`;
		expect(await helpers(source)).toEqual(UNPROVED);
	});
});
