import { describe, expect, it } from "vitest";
import { callsOf } from "../../../helpers/rust-analyze.js";

type Files = Record<string, string>;

/** The outcomes of the calls to `helper` in `run`, which `bail!` drops where the rules of `mk` were run. */
const helpersIn = (items: string, more: Files = {}): Promise<string[]> => {
	const source = `macro_rules! mk { () => { macro_rules! bail { ($e:expr) => {} } } } fn helper() {} ${items} fn run(){bail!(helper());}`;
	return callsOf(
		{ "src/lib.rs": source, ...more },
		"src/lib.rs::run",
		"helper",
	);
};

const LINKED = ["src/lib.rs::helper"];
const UNPROVED = ["::helper"];

const T_IN = '#[macro_use] #[path="t.in"] mod t;';
const NAMED = "macro_rules! mods { ($n:ident) => { #[macro_use] mod $n; } }";
const GIVEN = "macro_rules! code { ($($i:item)*) => { $($i)* } }";
const INCLUDES = "macro_rules! inc { ($f:literal) => { include!($f); } }";

describe("code that is not read", () => {
	it.each<[string, string, Files]>([
		["a file without .rs", T_IN, { "src/t.in": "mk!();" }],
		[
			"a file without .rs beside another one of the name of the module",
			T_IN,
			{ "src/t.in": "mk!();", "src/t.rs": "" },
		],
		[
			"a file without .rs that a cfg_attr names",
			'#[macro_use] #[cfg_attr(unix, path = "t.in")] mod t;',
			{ "src/t.in": "mk!();", "src/t.rs": "" },
		],
		[
			"a missing file beside one of the name in the folder around it",
			"#[macro_use] mod a;",
			{ "src/a.rs": "#[macro_use] mod gen;", "src/gen.rs": "" },
		],
		[
			"a missing file of an inline module",
			"#[macro_use] mod outer { #[macro_use] mod gen; }",
			{ "src/gen.rs": "" },
		],
		[
			"a missing file of an inline module with a path",
			'#[path = "x"] #[macro_use] mod outer { #[macro_use] mod gen; }',
			{ "src/outer/gen.rs": "" },
		],
		["a missing file that a macro names", `${NAMED} mods!(gen);`, {}],
		[
			"a missing file of an inline module in a macro",
			`${GIVEN} code! { #[macro_use] mod outer { #[macro_use] mod gen; } }`,
			{ "src/gen.rs": "" },
		],
		[
			"a file without .rs in a macro",
			`${GIVEN} code! { ${T_IN} }`,
			{ "src/t.in": "mk!();", "src/t.rs": "" },
		],
		[
			"a file without .rs in a macro of another crate",
			`dep::code! { ${T_IN} }`,
			{ "src/t.in": "mk!();", "src/t.rs": "" },
		],
		[
			"a missing file behind one that a macro names",
			`${NAMED} mods!(a);`,
			{ "src/a.rs": "#[macro_use] mod gen;", "src/gen.rs": "" },
		],
		[
			"a macro of another crate that is given one with a file",
			`${NAMED} dep::run!(mods, gen);`,
			{ "src/gen.rs": "" },
		],
		[
			"a file that a macro of another crate includes by the name it is given",
			'dep::run!(include, "t.in");',
			{ "src/t.in": "mk!();" },
		],
		[
			"a file that a macro includes by the raw name it is given",
			'macro_rules! wrapper { ($m:ident) => { $m!("t.in"); } } wrapper!(r#include);',
			{ "src/t.in": "mk!();" },
		],
		[
			"a file in the folder of the call and not in that of the macro",
			"#[macro_use] mod inc; #[macro_use] mod a;",
			{
				"src/inc.rs": 'macro_rules! inc { () => { include!("x.rs"); } }',
				"src/x.rs": "",
				"src/a/mod.rs": "inc!();",
			},
		],
		[
			"a file that is included in a body",
			'fn other() { let _ = include!("t.in"); }',
			{ "src/t.in": "{ mk!(); }" },
		],
		[
			"a file that is included in an argument",
			'fn other() { println!("{}", include!("t.in")); }',
			{ "src/t.in": "{ mk!(); 1 }" },
		],
		[
			"an included file beside code with an error",
			"#[macro_use] mod a;",
			{ "src/a.rs": 'include!("t.in"); fn broken( {', "src/t.in": "mk!();" },
		],
	])("is there by %s", async (_n, items, more) => {
		expect(await helpersIn(items, more)).toEqual(UNPROVED);
	});

	const GEN = '#[macro_use] #[path = "t.in"] mod gen';
	it.each<[string, string]>([
		["a call of a macro of another crate", `dep::cat!(${GEN});`],
		["an attribute of another crate", `#[pm::put(${GEN})] struct Q;`],
		["a call with more behind it", `dep::cat!(${GEN}, 1);`],
		["a call with a type behind it", `dep::cat!(${GEN}: u8);`],
		["a call with `pub`", `dep::cat!(${GEN.replace("mod", "pub mod")});`],
		[
			"a call with a cfg_attr",
			'dep::cat!(#[macro_use] #[cfg_attr(all(), path = "t.in")] mod gen);',
		],
		["a call in a call", `dep::cat!(dep::cat!(${GEN}));`],
		["a call in a body", `fn other() { dep::cat!(${GEN}); }`],
		[
			"a call in an inline module",
			`#[macro_use] mod a { dep::cat!(${GEN.replace("t.in", "../t.in")}); }`,
		],
		[
			"a call in the rules of a macro",
			`macro_rules! w { () => { dep::cat!(${GEN}); } } w!();`,
		],
		[
			"a call in the rules of a macro that is given the name",
			`macro_rules! w { ($n:ident) => { dep::cat!(${GEN.replace("gen", "$n")}); } } w!(gen);`,
		],
		[
			"a call in the rules of a macro that is given the attributes",
			`macro_rules! w { ($(#[$m:meta])* $n:ident) => { dep::cat!($(#[$m])* mod $n); } } w!(${GEN.replace("mod gen", "gen")});`,
		],
		[
			"a call in the rules of a macro that is given the line",
			`macro_rules! w { ($($t:tt)*) => { dep::cat!($($t)*); } } w!(${GEN});`,
		],
	])("is there by a `mod` without a `;` in %s", async (_n, items) => {
		const files = { "src/t.in": "mk!();" };
		expect(await helpersIn(items, files)).toEqual(UNPROVED);
	});

	it.each<[string, string]>([
		[
			"the path of a file of Rust",
			`dep::cat!(${GEN.replace("t.in", "t.rs")});`,
		],
		["no path", "dep::cat!(#[macro_use] mod t);"],
		["a body", 'dep::cat!(#[path = "t.in"] mod t { fn f() {} });'],
		["a path in another attribute", 'dep::cat!(#[doc = "t.in"] mod t);'],
		[
			"a path in the matcher of a macro",
			'macro_rules! w { ($(#[$m:meta])* mod $n:ident) => { mod $n { fn f() {} } } } w!(#[doc = "a"] mod t);',
		],
	])("is not there by a `mod` without a `;` and with %s", async (_n, items) => {
		const files = { "src/t.in": "mk!();", "src/t.rs": "" };
		expect(await helpersIn(items, files)).toEqual(LINKED);
	});

	const WITH_ITEMS =
		'macro_rules! inc { ($($t:tt)*) => { $($t)* include!("t.in"); } }';
	const WRITES = "macro_rules! w { ($($t:tt)*) => { $($t)* } }";
	it.each<[string, string, Files]>([
		["runs a macro", "#[macro_rules_attribute::apply(inc)] struct Q;", {}],
		["is given the call", '#[pm::put(include!("t.in"))] struct Q;', {}],
		["a cfg_attr holds", "#[cfg_attr(all(), pm::apply(inc))] struct Q;", {}],
		["an import names", "use pm::apply; #[apply(inc)] struct Q;", {}],
		[
			"is given a path to the macro",
			"pub(crate) use inc; #[pm::apply(crate::inc)] struct Q;",
			{},
		],
		[
			"is given another name of the macro",
			"use inc as other; #[pm::apply(other)] struct Q;",
			{},
		],
		["belongs to a derive", "#[derive(pm::Put)] #[put_in(inc)] struct Q;", {}],
		[
			"stands in the rules of a macro",
			"macro_rules! w { () => { #[pm::apply(inc)] struct Q; } } w!();",
			{},
		],
		[
			"stands in the rules of a macro that is given the name",
			"macro_rules! w { ($n:ident) => { #[pm::apply($n)] struct Q; } } w!(inc);",
			{},
		],
		["a macro is given", `${WRITES} w! { #[pm::apply(inc)] struct Q; }`, {}],
		[
			"runs a macro that calls the one that includes",
			"macro_rules! w { ($($t:tt)*) => { inc! { $($t)* } } } #[pm::apply(w)] struct Q;",
			{},
		],
		[
			"stands in another file",
			"#[macro_use] mod a;",
			{ "src/a.rs": "#[pm::apply(inc)] struct Q;" },
		],
		["stands in a body", "fn other() { #[pm::apply(inc)] struct Q; }", {}],
		["is given `include`", "#[pm::put(include)] struct Q;", {}],
		["opens the file", "#![pm::apply(inc)] struct Q;", {}],
	])(
		"is there by an attribute of another crate that %s",
		async (_n, items, more) => {
			const files = { "src/t.in": "mk!();", ...more };
			expect(await helpersIn(`${WITH_ITEMS} ${items}`, files)).toEqual(
				UNPROVED,
			);
		},
	);

	it("is there by an attribute that runs a macro with a module", async () => {
		const items =
			'macro_rules! inc { ($($t:tt)*) => { $($t)* #[macro_use] #[path = "t.in"] mod t; } } #[macro_rules_attribute::apply(inc)] struct Q;';
		const files = { "src/t.in": "mk!();", "src/t.rs": "" };
		expect(await helpersIn(items, files)).toEqual(UNPROVED);
	});

	it.each<[string, string]>([
		["a call without the !", "inc(x)"],
		["a name with a type", "inc: x"],
		["a name with a value", "inc = x"],
		["a name with a parameter", "inc<x>"],
		["the end of a path", "a::inc x"],
		["a call of `include` without the !", 'include("t.in")'],
		["`include` with a value", 'include = "t.in"'],
	])(
		"is there by a macro or an attribute of another crate that is given %s",
		async (_n, given) => {
			const files = { "src/t.in": "mk!();" };
			for (const items of [
				`dep::mcall!(${given});`,
				`#[pm::apply(${given})] struct Q;`,
			])
				expect(await helpersIn(`${WITH_ITEMS} ${items}`, files)).toEqual(
					UNPROVED,
				);
		},
	);

	it.each<[string, string]>([
		["a macro that brings nothing", `${WRITES} #[pm::apply(w)] struct Q;`],
		["another name", "#[pm::same(x)] struct Q;"],
		["the start of a path", "#[pm::same(include::x)] struct Q;"],
		["nothing, and is called `include`", "#[pm::include] struct Q;"],
		["include_str!", '#[pm::put(include_str!("t.in"))] struct Q;'],
	])("is not there by an attribute that is given %s", async (_n, items) => {
		const files = { "src/t.in": "mk!();" };
		expect(await helpersIn(`${WITH_ITEMS} ${items}`, files)).toEqual(LINKED);
	});

	it.each<[string, string]>([
		["a doc from a file", '#[doc = include_str!("t.in")] struct Q;'],
		["a text", '#[deprecated(note = "include")] struct Q;'],
		["a lint", "#[allow(unused)] struct Q;"],
		["a derive of std", "#[derive(Clone)] struct Q;"],
		["an attribute of a tool", "#[rustfmt::skip] struct Q;"],
		["a macro to import", "#[macro_use(inc)] extern crate dep as other;"],
	])("is not there by an attribute of rustc with %s", async (_n, items) => {
		const files = { "src/t.in": "mk!();" };
		expect(await helpersIn(`${WITH_ITEMS} ${items}`, files)).toEqual(LINKED);
	});

	it.each<[string, string, Files]>([
		["a function `include`", "fn include(){}", {}],
		[
			"a path to an empty file",
			'#[path="other.rs"] mod t;',
			{ "src/other.rs": "" },
		],
		["a field", "pub struct Config { pub include: Vec<String> }", {}],
		[
			"a method",
			"pub struct B; impl B { pub fn include(&self) {} } pub fn b() { B.include(); }",
			{},
		],
		[
			"an attribute",
			'#[cfg_attr(any(), include = "*.hbs")] pub struct Assets;',
			{},
		],
		[
			"a segment of a path",
			"mod include { pub fn f() {} } pub fn b() { include::f(); }",
			{},
		],
		[
			"a field in a macro",
			"pub struct C { include: u8 } pub fn b() -> Vec<C> { vec![C { include: 1 }] }",
			{},
		],
		[
			"include_str!",
			'pub const T: &str = include_str!("t.in");',
			{ "src/t.in": "mk!();" },
		],
		[
			"include_bytes!",
			'pub const T: &[u8] = include_bytes!("t.in");',
			{ "src/t.in": "mk!();" },
		],
		[
			"a macro that includes and that nothing calls",
			INCLUDES,
			{ "src/t.in": "mk!();" },
		],
		[
			"a macro that includes a file of Rust",
			`${INCLUDES} inc!("in/t.rs");`,
			{ "src/in/t.rs": "" },
		],
		[
			"a module in an inline one",
			"pub mod outer { pub mod sub; }",
			{ "src/outer/sub.rs": "" },
		],
		[
			"a module in an inline one with a path",
			'#[path = "x"] pub mod outer { pub mod sub; }',
			{ "src/x/sub.rs": "" },
		],
		[
			"a module of a file that a path names",
			'#[path = "x/y.rs"] pub mod outer;',
			{ "src/x/y.rs": "pub mod sub;", "src/x/sub.rs": "" },
		],
		[
			"a path for each platform",
			'#[cfg_attr(unix, path = "a.rs")] #[cfg_attr(not(unix), path = "b.rs")] mod imp;',
			{ "src/a.rs": "", "src/b.rs": "" },
		],
		[
			"a module that a macro names",
			`${NAMED} mods!(gen);`,
			{ "src/gen.rs": "" },
		],
		[
			"a module with a path in a macro",
			`${GIVEN} code! { #[path = "other.rs"] mod t; pub mod outer { pub mod sub; } }`,
			{ "src/other.rs": "", "src/outer/sub.rs": "" },
		],
		[
			"a module with a path in a macro of another crate",
			'dep::cfg_if! { if #[cfg(unix)] { #[path = "other.rs"] mod t; } else { mod t; } }',
			{ "src/other.rs": "", "src/t.rs": "" },
		],
		[
			"a module of one that a macro names",
			`${NAMED} mods!(a);`,
			{ "src/a.rs": "mod b;", "src/a/b.rs": "" },
		],
		[
			"a module of an included file",
			'include!("in/t.rs");',
			{ "src/in/t.rs": "mod b;", "src/in/b.rs": "" },
		],
		[
			"a module of a file that nothing names",
			"",
			{ "ui/t.rs": "mod b;", "ui/b.rs": "mod c;", "ui/b/c.rs": "" },
		],
		[
			"a module in the folder of a file that nothing names",
			"",
			{ "src/io.rs": "mod sys { mod vfs; }", "src/io/sys/vfs.rs": "" },
		],
	])("is not there by %s", async (_n, items, more) => {
		expect(await helpersIn(items, more)).toEqual(LINKED);
	});

	// `K` derives `Debug` in real code, which adds nothing to it here.
	const LOGS =
		'pub struct K; impl K { pub fn save(&self) {} } pub fn run() { let k = &K; info!("saving {:?}", k); k.save(); }';
	const MANIFEST =
		'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nlog = "0.4"\n';
	it.each<[string, string, Files]>([
		["a field `include`", "pub struct Config { pub include: Vec<String> }", {}],
		[
			"a module with a path",
			'#[path = "unix.rs"] pub mod imp;',
			{ "src/unix.rs": "" },
		],
		[
			"a module in an inline one",
			"pub mod outer { pub mod sub; }",
			{ "src/outer/sub.rs": "" },
		],
		[
			"a method `include`",
			"pub struct B; impl B { pub fn include(&self) {} } pub fn b() { B.include(); }",
			{},
		],
	])("leaves a logging macro what it is beside %s", async (_n, items, more) => {
		const files = {
			"Cargo.toml": MANIFEST,
			"src/lib.rs": `#[macro_use] extern crate log; ${items} ${LOGS}`,
			...more,
		};
		expect(await callsOf(files, "src/lib.rs::run", "save")).toEqual([
			"src/lib.rs::K.save",
		]);
	});

	it.each<[string, string, Files]>([
		["a field `include`", "pub struct Config { pub include: Vec<String> }", {}],
		[
			"a module with a path",
			'#[path = "unix.rs"] pub mod imp;',
			{ "src/unix.rs": "" },
		],
	])(
		"leaves a macro that another one names what it is beside %s",
		async (_n, items, more) => {
			const source = `macro_rules! def { ($n:ident, $e:expr) => { macro_rules! $n { () => { vec![$e] } } } } def!(ones, 1u8); ${items} fn helper() -> u8 { 1 } fn run() { let _ = ones!(); let _ = vec![helper()]; }`;
			const files = { "src/lib.rs": source, ...more };
			expect(await callsOf(files, "src/lib.rs::run", "helper")).toEqual(LINKED);
		},
	);
});
