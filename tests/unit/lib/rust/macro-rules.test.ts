import { describe, expect, it } from "vitest";
import { lexRust } from "../../../../src/lib/rust/lexer.js";
import { listedMacrosMade } from "../../../../src/lib/rust/macro-calls.js";
import { cpuTimer, growth } from "../../../helpers/cpu-time.js";
import { analyze, targets } from "../../../helpers/rust-analyze.js";

const ITEMS = `
pub struct A;
impl A { pub fn new() -> A { A } pub fn hit(&self) {} }
pub struct B;
impl B { pub fn new() -> B { B } pub fn hit(&self) {} }
pub const K: A = A;
pub fn helper() {}
pub fn other() {}
pub mod util { pub fn go() {} }
pub mod more { pub fn helper() {} pub trait Zap { fn zap(self); } }
pub struct Z;
impl Z { pub fn zap(&self) {} }
impl more::Zap for Z { fn zap(self) {} }
`;

/** The outcomes of the calls to `name` in `fn t() { body }`, beside `ITEMS` and `macros`. */
async function probe(
	macros: string,
	body: string,
	name: string,
): Promise<string[]> {
	const a = await analyze({
		"src/lib.rs": `${macros}\n${ITEMS}\npub fn t(z: Z) { ${body} }`,
	});
	return targets(a, "src/lib.rs::t", name);
}

const at = (key: string): string => `src/lib.rs::${key}`;

const DEFINES = `
macro_rules! func { ($n:ident) => { fn $n() {} } }
macro_rules! constant { ($n:ident) => { const $n: B = B; } }
macro_rules! fixed { ($n:ident) => { static $n: B = B; } }
macro_rules! module { ($n:ident) => { mod $n { pub fn go() {} } } }
macro_rules! unit { ($n:ident) => { struct $n; impl $n { fn new() -> B { B } } } }
macro_rules! alias { ($n:ident) => { type $n = B; } }
macro_rules! import { ($n:ident) => { use crate::B as $n; } }
macro_rules! items { ($($i:item)*) => { $($i)* } }
macro_rules! tokens { ($($t:tt)*) => { $($t)* } }
macro_rules! word { ($k:tt, $n:ident) => { $k $n() {} } }
macro_rules! bind { ($k:tt, $n:ident) => { $k $n = B; } }
macro_rules! takes { ($n:ident, $m:ident) => { $m!($n); } }
macro_rules! inner { ({ $($t:tt)* }) => { $($t)* } }
`;

describe("an item that a macro defines under a name of its arguments", () => {
	it.each([
		["a constant", "constant!(K); K.hit();", "hit"],
		["a static", "fixed!(K); K.hit();", "hit"],
		["a module", "module!(util); util::go();", "go"],
		["a struct", "unit!(A); A::new();", "new"],
		["an alias of a type", "alias!(A); A::new();", "new"],
		["a use line", "import!(A); A::new();", "new"],
		["an item that it is given", "items! { struct A; } A::new();", "new"],
		["a function in tokens", "tokens! { fn helper() {} } helper();", "helper"],
		["a type in tokens", "tokens! { type A = B; } A::new();", "new"],
		["a function behind a word", "word!(fn, helper); helper();", "helper"],
		["another macro", "takes!(helper, func); helper();", "helper"],
		["a macro in tokens", "tokens! { func!(helper); } helper();", "helper"],
		["brackets", "inner!({ fn helper() {} }); helper();", "helper"],
		["a call before it", "helper(); func!(helper);", "helper"],
		["a path before it", "util::go(); module!(util);", "go"],
		["a type before it", "A::new(); alias!(A);", "new"],
		["a block inside", "func!(helper); { helper(); }", "helper"],
		["a closure inside", "func!(helper); let f = || helper();", "helper"],
		["a function inside", "func!(A); fn g() { A::new(); }", "new"],
	])("leaves a call unproved for %s", async (_n, body, name) => {
		expect(await probe(DEFINES, body, name)).toEqual([`::${name}`]);
	});

	it.each([
		["another name", "func!(free); helper();", "helper", "helper"],
		["the block behind it", "{ func!(helper); } helper();", "helper", "helper"],
		["a variable", "let a = A; func!(a); a.hit();", "hit", "A.hit"],
		["an expression", "let _x = func!(helper); helper();", "helper", "helper"],
	])("keeps the link beside %s", async (_n, body, name, want) => {
		expect(await probe(DEFINES, body, name)).toEqual([at(want)]);
	});

	it("binds a variable through a word that may be let", async () => {
		const body = "let x = A; bind!(let, x); x.hit();";
		expect(await probe(DEFINES, body, "hit")).toEqual(["::hit"]);
	});
});

describe("an item that a macro defines under a name of its own", () => {
	it.each([
		["a function", "() => { fn helper() {} }", "helper"],
		["a constant", "() => { const K: B = B; }", "hit"],
		["a struct", "() => { struct A; }", "new"],
		["an enum", "() => { enum A {} }", "new"],
		["a union", "() => { union A { a: u8 } }", "new"],
		["a trait", "() => { trait A {} }", "new"],
		["an alias", "() => { type A = B; }", "new"],
		["a module", "() => { mod util { pub fn go() {} } }", "go"],
		["a use line", "() => { use crate::more::helper; }", "helper"],
		["a renaming use line", "() => { use crate::other as helper; }", "helper"],
		["a list", "() => { use crate::{more::{helper, Zap}, A as X}; }", "helper"],
		["a glob", "() => { use crate::more::*; }", "helper"],
		["a list of self", "() => { use crate::more::{self as util}; }", "go"],
		["a crate", "() => { extern crate alloc as util; }", "go"],
		["a list that repeats", "($($x:tt)*) => { $(fn helper() {})* }", "helper"],
		["its second rule", "(1) => {}; () => { fn helper() {} }", "helper"],
		["a modifier", "() => { pub const unsafe fn helper() {} }", "helper"],
		["another macro", "() => { func!(helper); }", "helper"],
		["one that is handed on", "() => { call!(plain); }", "helper"],
		["a word that is given", "($k:ident) => { $k helper() {} }", "helper"],
		[
			"a word in front of a list",
			"($k:ident) => { $k crate::more::{Zap, helper}; }",
			"helper",
		],
		["a name that is put together", "() => { fn [<hel per>]() {} }", "helper"],
	])("leaves a call unproved for %s", async (_n, rules, name) => {
		const macros = `
macro_rules! own { ${rules} }
macro_rules! func { ($n:ident) => { fn $n() {} } }
macro_rules! plain { () => { fn helper() {} } }
macro_rules! call { ($m:ident) => { $m!(); } }`;
		const call = { hit: "K.hit()", new: "A::new()", go: "util::go()" }[name];
		const body = `own!(); ${call ?? "helper()"};`;
		expect(await probe(macros, body, name)).toEqual([`::${name}`]);
	});

	it.each([
		["an alias", "use own as mine;", "mine!();"],
		["a path", "", "crate::own!();"],
		["a macro of a macro", "macro_rules! mk { () => { own!(); } }", "mk!();"],
		[
			"a macro that another one writes",
			"macro_rules! mk { () => { macro_rules! made { () => { fn helper() {} } } } }",
			"mk!(); made!();",
		],
		[
			"a macro that is named by another one",
			"macro_rules! mk { ($m:ident) => { macro_rules! $m { () => { fn helper() {} } } } }",
			"mk!(made); made!();",
		],
		[
			"a name that goes through a macro that is written",
			"macro_rules! mk { ($n:ident) => { macro_rules! made { () => { fn $n() {} } } } }",
			"mk!(helper); made!();",
		],
	])("reaches it through %s", async (_n, items, call) => {
		const macros = `macro_rules! own { () => { fn helper() {} } }\n${items}`;
		expect(await probe(macros, `${call} helper();`, "helper")).toEqual([
			"::helper",
		]);
	});

	it.each([
		["a block", "() => {{ fn helper() {} helper() }}"],
		["a function body", "() => { fn free() { fn helper() {} } }"],
		["a method", "() => { impl B { fn helper() {} } }"],
		["a use line of another name", "() => { use crate::more::helper as x; }"],
		["a variant", "() => { enum E { helper } }"],
		["a function pointer", "() => { let _x: fn(helper: u8); }"],
		["let _", "($($k:tt)?) => { $($k)? _ = helper; }"],
	])("keeps the link beside %s", async (_n, rules) => {
		const macros = `macro_rules! own { ${rules} }`;
		expect(await probe(macros, "own!(); helper();", "helper")).toEqual([
			at("helper"),
		]);
	});

	it("does not rule out a trait that a macro may import", async () => {
		const macros = "macro_rules! own { () => { use crate::more::Zap; } }";
		expect(await probe(macros, "z.zap();", "zap")).toEqual([at("Z.zap#1")]);
		const rows = await probe(macros, "own!(); z.zap();", "zap");
		expect(rows).toEqual(["::zap"]);
	});

	it("knows that a function of std is no trait", async () => {
		const macros = "macro_rules! own { () => { use std::mem::size_of; } }";
		const rows = await probe(macros, "own!(); z.zap();", "zap");
		expect(rows).toEqual([at("Z.zap#1")]);
	});
});

describe("a macro that another one defines under a name it is given", () => {
	const writes = (item: string): string =>
		`macro_rules! mk { ($m:ident) => { macro_rules! $m { () => { ${item} } } } }`;
	const MAKES = writes("fn helper() { println!(); }");
	const MADE = "mod unrelated { macro_rules! made { () => {} } }";

	it.each([
		["one that no other has", MAKES, "mk!(made); made!();"],
		["one of the repo", `${MAKES} ${MADE}`, "mk!(made); made!();"],
		["one of std", MAKES, "mk!(println); println!();"],
		["one of std that defines", MAKES, "mk!(thread_local); thread_local!();"],
		["one that logs", MAKES, "mk!(info); info!();"],
		["one that asserts", MAKES, "mk!(assert); assert!();"],
		["one given in a module", `${MAKES} ${MADE} mk!(made);`, "made!();"],
		[
			"one given in another file scope",
			`${MAKES} mod m { mk!(made); pub(crate) use made; } ${MADE}`,
			"m::made!();",
		],
		[
			"one that a second macro hands on",
			`${MAKES} ${MADE} macro_rules! second { ($m:ident) => { mk!($m); } }`,
			"second!(made); made!();",
		],
		[
			"one that a third macro hands on",
			`${MAKES} ${MADE} macro_rules! second { ($m:ident) => { mk!($m); } } macro_rules! third { ($m:ident) => { second!($m); } }`,
			"third!(made); made!();",
		],
		[
			"one in the rules of a second macro",
			`${MAKES} ${MADE} macro_rules! second { () => { mk!(made); } }`,
			"second!(); made!();",
		],
		[
			"one for a macro that is handed on",
			`${MAKES} ${MADE} macro_rules! each { ($c:ident) => { $c!(made); } }`,
			"each!(mk); made!();",
		],
		[
			"one that is handed on with the macro",
			`${MAKES} ${MADE} macro_rules! each { ($c:ident, $m:ident) => { $c!($m); } }`,
			"each!(mk, made); made!();",
		],
		[
			"one in the arguments of another macro",
			`${MAKES} ${MADE} macro_rules! tokens { ($($t:tt)*) => { $($t)* } }`,
			"tokens! { mk!(made); } made!();",
		],
		[
			"one in the arguments of an outside macro",
			`${MAKES} ${MADE} dep::items! { mk!(made); }`,
			"made!();",
		],
		[
			"one for a renamed macro",
			`${MAKES} ${MADE} use mk as make;`,
			"make!(made); made!();",
		],
		[
			"one that a macro runs",
			`${MAKES} ${MADE} macro_rules! run { ($m:ident) => { $m!(); } }`,
			"mk!(made); run!(made);",
		],
		[
			"one that no other has and a macro runs",
			`${MAKES} macro_rules! run { ($m:ident) => { $m!(); } }`,
			"mk!(made); run!(made);",
		],
		[
			"one of a macro that another one defines",
			`macro_rules! top { ($t:ident) => { macro_rules! $t { ($m:ident) => { macro_rules! $m { () => { fn helper() {} } } } } } } ${MADE}`,
			"top!(mk); mk!(made); made!();",
		],
		[
			"one that is renamed",
			`${MAKES} ${MADE} mk!(made); use made as other;`,
			"other!();",
		],
	])("may define an item of a body: %s", async (_n, macros, body) => {
		expect(await probe(macros, `${body} helper();`, "helper")).toEqual([
			"::helper",
		]);
	});

	it.each([
		["one of std that it is not given", MAKES, "mk!(made); println!();"],
		[
			"one of the repo that it is not given",
			`${MAKES} macro_rules! free { () => {} }`,
			"mk!(made); free!();",
		],
		["one that writes nothing", writes(""), "mk!(println); println!();"],
		[
			"one that writes another item",
			writes("fn g() {}"),
			"mk!(info); info!();",
		],
		[
			"one beside such a name in other arguments",
			`${MAKES} macro_rules! show { ($m:ident) => {} }`,
			"mk!(made); show!(info); info!();",
		],
	])("defines nothing: %s", async (_n, macros, body) => {
		expect(await probe(macros, `${body} helper();`, "helper")).toEqual([
			at("helper"),
		]);
	});

	const DROPS = "macro_rules! $n { ($x:expr) => {} }";
	const DEF = `macro_rules! def { ($n:ident) => { ${DROPS} } }`;
	const WITH_BODY =
		"macro_rules! def { ($n:ident, $b:block) => { macro_rules! $n { () => { $b } } } }";
	const WITH_NAME = `macro_rules! def { ($n:ident, $f:ident) => { fn $f() {} ${DROPS} } }`;
	const TOP =
		"macro_rules! top { ($t:ident $d:tt) => { macro_rules! $t { ($d n:ident, $d b:block) => { macro_rules! $d n { ($d x:expr) => {} } } } } }";

	it.each([
		["alone", `${DEF} def!(ensure);`],
		[
			"behind a block",
			`macro_rules! def { ($b:block $n:ident) => { ${DROPS} } } def!({ let a = 1; } ensure);`,
		],
		[
			"in a list",
			"macro_rules! def { ($d:tt $($n:ident = $v:expr),*) => { $(macro_rules! $n { ($d x:expr) => { $v } })* } } def!($ show = 1, ensure = 2);",
		],
		[
			"as a token",
			`macro_rules! def { ($n:tt $($r:tt)*) => { ${DROPS} } } def!(ensure a b);`,
		],
		[
			"in front of a `!`",
			`macro_rules! def { ($n:ident ! $b:tt) => { ${DROPS} } } def!(ensure ! ());`,
		],
		[
			"by a rule that calls itself",
			`macro_rules! def { () => {}; ($n:ident $($r:tt)*) => { ${DROPS} def!($($r)*); } } def!(show ensure);`,
		],
		[
			"by one of two macros of the name",
			`mod a { macro_rules! def { ($n:ident) => {} } } ${DEF} def!(ensure);`,
		],
		[
			"with code that calls one of the name",
			`${WITH_BODY} def!(ensure, { ensure!(1); });`,
		],
		[
			"in tokens through a second macro",
			`${DEF} macro_rules! two { ($($t:tt)*) => { def!($($t)*); } } two!(ensure);`,
		],
		[
			"in front of a `!` through a second macro",
			`${DEF} macro_rules! two { ($n:ident ! ()) => { def!($n); } } two!(ensure!());`,
		],
		[
			"beside a macro that is handed on",
			`${DEF} macro_rules! each { ($c:ident, $m:ident) => { $c!($m); } } each!(def, ensure);`,
		],
		[
			"in the rules of a macro where a variable picks the rule",
			`macro_rules! def { ($a:tt $n:ident) => { ${DROPS} }; ($a:tt $b:tt $n:ident) => {} } macro_rules! two { ($b:tt) => { def!($b ensure); } } two!(a);`,
		],
		["by a made macro", `${TOP} top!(mk $); mk!(ensure, { 1 });`],
		[
			"by a made macro of the name of another",
			`mod a { macro_rules! mk { ($n:ident, $b:block) => {} } } ${TOP} top!(mk $); mk!(ensure, { 1 });`,
		],
	])(
		"may drop the arguments of one that it is given %s",
		async (_n, macros) => {
			expect(await probe(macros, "ensure!(helper());", "helper")).toEqual([
				"::helper",
			]);
		},
	);

	it.each([
		["a macro in a block", `${WITH_BODY} def!(show, { println!("x"); });`],
		[
			"a macro in tokens",
			'macro_rules! def { ($n:ident, $($b:tt)*) => { macro_rules! $n { () => { $($b)* } } } } def!(show, println!("x"););',
		],
		["a variable in a block", `${WITH_BODY} def!(show, { let println = 1; });`],
		["another name", `${WITH_NAME} def!(show, println);`],
		[
			"another name in front of a second macro",
			`${DEF} macro_rules! two { ($n:ident, $f:ident) => { fn $f() {} def!($n); } } two!(show, println);`,
		],
		[
			"a macro in a block through a second macro",
			`${WITH_BODY} macro_rules! two { ($n:ident, $b:block) => { def!($n, $b); } } two!(show, { println!("x"); });`,
		],
		[
			"a macro in the rules of a second one",
			`${WITH_BODY} macro_rules! two { ($n:ident) => { def!($n, { println!("x"); }); } } two!(show);`,
		],
		[
			"a macro in the rules of one that is given it",
			`${DEF} macro_rules! each { ($c:ident, $m:ident) => { fn v() { println!("x"); } $c!($m); } } each!(def, show);`,
		],
		[
			"a name for a rule that defines none",
			`macro_rules! def { (none $n:ident) => {}; ($n:ident) => { ${DROPS} } } def!(none println); def!(show);`,
		],
		[
			"a macro in a block of a made macro",
			`${TOP} top!(mk $); mk!(show, { println!("x"); });`,
		],
	])("leaves the macros of std that it is given as %s", async (_n, macros) => {
		const rows = await probe(macros, 'println!("{}", helper());', "helper");
		expect(rows).toEqual([at("helper")]);
	});

	const MANY = 1500;
	const each = (text: (i: number) => string): string =>
		Array.from({ length: MANY }, (_, i) => text(i)).join("");
	it.each([
		[
			"macros that hand a name on",
			`${MAKES} macro_rules! m0 { ($m:ident) => { mk!($m); } } ${each((i) => `macro_rules! m${i + 1} { ($m:ident) => { m${i}!($m); } }\n`)} m${MANY}!(made);`,
		],
		[
			"calls in one another",
			`${MAKES} dep::items! { ${"mk! { made ".repeat(MANY)} ${"}".repeat(MANY)} }`,
		],
		[
			"macros in one another",
			`${each((i) => `macro_rules! m${i} { ($m:ident) => { `)} macro_rules! $m { () => { fn helper() {} } } ${"} }".repeat(MANY)} m${MANY - 1}!(made);`,
		],
		[
			"calls in one another that take it with more",
			`macro_rules! mk { ($m:ident $($t:tt)*) => { macro_rules! $m { () => { $($t)* } } } } dep::items! { ${"mk! { made ".repeat(MANY)} ${"}".repeat(MANY)} }`,
		],
	])("finds the names in many %s", (_n, source) => {
		const tokens = lexRust(source);
		const spent = cpuTimer();
		listedMacrosMade([{ file: "src/lib.rs", source, tokens }]);
		expect(spent()).toBeLessThan(1000);
	});

	// This case takes half a second here and went past a limit of one second on CI, whose machines are several
	// times slower, so its growth is measured. The cases above are too short for that: their ratios are noise.
	it("finds the names in many macros of one name", async () => {
		const files = (many: number) => {
			const list = (text: (i: number) => string): string =>
				Array.from({ length: many }, (_, i) => text(i)).join("");
			const source = `${list(() => "mod a { macro_rules! mk { ($m:ident $($t:tt)*) => { macro_rules! $m { () => {} } } } }\n")} ${list((i) => `mk!(made${i} a b c d);\n`)}`;
			return [{ file: "src/lib.rs", source, tokens: lexRust(source) }];
		};
		const sized = new Map([MANY / 4, MANY].map((many) => [many, files(many)]));
		const times = await growth(
			(many) => listedMacrosMade(sized.get(many)!),
			MANY / 4,
		);
		expect(times).toBeLessThan(8);
	}, 120_000);
});

describe("a macro of the repo that a use line renames", () => {
	const DROPS =
		"mod q { macro_rules! drop_it { ($($e:tt)*) => {} } pub(crate) use drop_it; }";
	const MAKES =
		"mod q { macro_rules! mk { ($n:ident) => { macro_rules! $n { ($x:expr) => {} } pub(crate) use $n; } } pub(crate) use mk; mk!(made); }";
	const called = (macros: string, name: string): Promise<string[]> =>
		probe(macros, `${name}!(helper());`, "helper");

	it.each([
		["a use line", `${DROPS} use q::drop_it as println;`, "println"],
		["one with a group", `${DROPS} use q::{drop_it as dbg};`, "dbg"],
		["one over lines", `${DROPS} use q::drop_it\n\tas // no\n\tvec;`, "vec"],
		["one with a raw name", `${DROPS} use q::drop_it as r#assert;`, "assert"],
		[
			"two of them",
			`${DROPS} mod r { pub(crate) use crate::q::drop_it as x; } use r::x as print;`,
			"print",
		],
		[
			"one in a macro",
			`${DROPS} macro_rules! ren { () => { use q::drop_it as ensure; } } ren!();`,
			"ensure",
		],
		["one for a made macro", `${MAKES} use q::made as ensure;`, "ensure"],
		[
			"one for the macro that makes it",
			`${MAKES} use q::mk as make; make!(ensure);`,
			"ensure",
		],
		[
			"one that the macro which makes it writes",
			"macro_rules! mk { ($n:ident, $o:ident) => { mod q { macro_rules! $n { ($x:expr) => {} } pub(crate) use $n; } use q::$n as $o; } } mk!(made, ensure);",
			"ensure",
		],
		[
			"two of them for the macro that makes it",
			`${MAKES} mod r { pub(crate) use crate::q::mk as x; } use r::x as make; make!(ensure);`,
			"ensure",
		],
	])("may drop its arguments under a name of %s", async (_n, macros, name) => {
		expect(await called(macros, name)).toEqual(["::helper"]);
	});

	it("may drop its arguments under a name of its body", async () => {
		const body = "use q::drop_it as println; println!(helper());";
		expect(await probe(DROPS, body, "helper")).toEqual(["::helper"]);
	});

	it.each([
		["a function", "mod q { pub fn x() {} } use q::x as println;"],
		["another macro of std", "use std::eprintln as println;"],
		["the macro, under a name of its own", `${DROPS} use q::drop_it as x;`],
		["the macro, under another name of std", `${DROPS} use q::drop_it as dbg;`],
		["a value", "fn u(drop_it: u8) { let x = drop_it as u16; }"],
	])("is not there where one renames %s", async (_n, macros) => {
		expect(await called(macros, "println")).toEqual([at("helper")]);
	});
});

describe("a macro that gets its name or its text from a call", () => {
	const DROP =
		"mod q { macro_rules! drop_it { ($x:expr) => {} } pub(crate) use drop_it; }";
	const REN = "macro_rules! ren { ($a:ident) => { use q::drop_it as $a; } }";
	const RUN = "macro_rules! run { ($m:ident $($a:tt)*) => { $m!($($a)*); } }";
	const DEF3 =
		"macro_rules! def { ($n:tt $b:tt $c:tt) => { macro_rules! $n { ($e:expr) => {} } } }";
	const DEF =
		"macro_rules! def { ($n:ident) => { macro_rules! $n { ($e:expr) => {} } } }";

	it.each([
		["a macro that it is given with it", `${DEF3} ${RUN} run!(def bail!());`],
		[
			"two macros in turn",
			`${DEF3} ${RUN} macro_rules! two { ($($a:tt)*) => { run!($($a)*); } } two!(def bail!());`,
		],
		["a macro of another crate", `${DEF3} dep::run!(def bail!());`],
		[
			"a macro of another crate that is given one which names it",
			`${DEF} macro_rules! mine { () => { def!(bail); } } dep::run!(mine);`,
		],
		[
			"a macro whose arguments do not tell the rule",
			"macro_rules! def { ($($e:expr)? ; $n:tt $b:tt $c:tt) => { macro_rules! $n { ($x:expr) => {} } }; } macro_rules! run { ($($t:tt)*) => { def!($($t)*); } } run!(a ? ; bail ! ());",
		],
		[
			"a macro that takes the name behind a comment",
			"macro_rules! def { ($n:ident) => { macro_rules! /* name */ $n { ($e:expr) => {} } } } def!(bail);",
		],
		[
			"a macro with comments between all tokens",
			"macro_rules /* a */ ! /* b */ def /* c */ { ( $ /* d */ n /* e */ : /* f */ ident ) /* g */ => /* h */ { macro_rules /* i */ ! // j\n $ /* k */ n /* l */ { ($e:expr) => {} } } } def /* m */ ! /* n */ ( /* o */ bail /* p */ );",
		],
		[
			"a macro that is given the word macro_rules",
			"macro_rules! def { ($m:ident $n:ident) => { $m! $n { ($e:expr) => {} } } } def!(macro_rules bail);",
		],
		[
			"a macro that is given the mark",
			"macro_rules! def { ($e:tt $n:ident) => { macro_rules $e $n { ($x:expr) => {} } } } def!(! bail);",
		],
		[
			"a macro that is given the whole definition",
			"macro_rules! def { ($($t:tt)*) => { $($t)* } } def! { macro_rules! bail { ($x:expr) => {} } }",
		],
		["a use line", `${DROP} ${REN} ren!(bail);`],
		[
			"a use line of names that are given",
			`${DROP} macro_rules! ren { ($n:ident $o:ident) => { use q::$n as $o; } } ren!(drop_it bail);`,
		],
		[
			"a use line of a path that is given",
			`${DROP} macro_rules! ren { ($($p:tt)*) => { use $($p)* as bail; } } ren!(q::drop_it);`,
		],
		[
			"a use line that is given",
			`${DROP} macro_rules! ren { ($($p:tt)*) => { use $($p)*; } } ren!(q::{drop_it as bail});`,
		],
		[
			"a use line whose first word is given",
			`${DROP} macro_rules! ren { ($u:ident $a:ident) => { $u q::drop_it as $a; } } ren!(use bail);`,
		],
		[
			"a use line of a second macro",
			`${DROP} ${REN} macro_rules! two { ($b:ident) => { ren!($b); } } two!(bail);`,
		],
		[
			"a use line of a macro that is given it",
			`${DROP} ${REN} ${RUN} run!(ren bail);`,
		],
		[
			"a use line of a macro that another crate is given",
			`${DROP} ${REN} dep::run!(ren bail);`,
		],
		[
			"a use line with comments",
			`${DROP} macro_rules! ren { ($a:ident) => { use /* a */ q /* b */ :: drop_it /* c */ as /* d */ $ /* e */ a; } } ren!(bail);`,
		],
		[
			"a use line of a macro that has its name from one",
			`${DROP} ${REN} mod r { macro_rules! mk { ($a:ident) => { use crate::q::drop_it as $a; } } pub(crate) use mk; } macro_rules! nam { ($a:ident) => { use r::mk as $a; } } nam!(make); make!(bail);`,
		],
	])("may drop its arguments behind %s", async (_n, macros) => {
		expect(await probe(macros, "bail!(helper());", "helper")).toEqual([
			"::helper",
		]);
	});

	it.each([
		[
			"in a block of the macro that makes it",
			'macro_rules! def { ($n:ident, $b:block) => { macro_rules! $n { () => { $b } } } } def!(show, { println!("x"); });',
		],
		[
			"in a call that a second macro hands on",
			`macro_rules! def { ($n:ident, $($b:tt)*) => { macro_rules! $n { () => { $($b)* } } } } ${RUN} run!(def show, println!("x"););`,
		],
		[
			"beside another name for a use line",
			`${DROP} macro_rules! ren { ($a:ident, $b:block) => { use q::drop_it as $a; fn v() $b } } ren!(show, { println!("x"); });`,
		],
		[
			"in the arguments of a macro that casts",
			'macro_rules! cast { ($v:expr, $t:ident) => { fn v() { $v as $t; } } } cast!({ println!("x"); 1u8 }, u16);',
		],
		[
			"in the rules of a macro that makes another",
			`${DEF} macro_rules! mine { () => { fn v() { println!("x"); } def!(show); } } mine!();`,
		],
		[
			"in the arguments of another crate beside such a call",
			`${DEF} dep::items! { def!(show); fn v() { println!("x"); } }`,
		],
	])("leaves the macros of std that stand %s", async (_n, macros) => {
		const rows = await probe(macros, 'println!("{}", helper());', "helper");
		expect(rows).toEqual([at("helper")]);
	});

	it.each([
		["a name of std", "($x:ident) => { use core::fmt::$x; }", "Debug"],
		[
			"two names of std",
			"($x:ident) => { use ::std::fmt::{self, $x}; }",
			"Debug",
		],
		[
			"another name for one of std",
			"($x:ident $y:ident) => { use std::fmt::$x as $y; }",
			"Debug D",
		],
		[
			"a list of names",
			"($($x:ident),*) => { use crate::pac::{$($x),*}; }",
			"Gpio, Rcc",
		],
		[
			"names with commas",
			"($($x:ident)*) => { use crate::pac::{$($x,)* Dma}; }",
			"Gpio Rcc",
		],
		["what a module has", "($x:ident) => { use $x::Gpio; }", "pac"],
		["a path", "($x:path) => { use $x; }", "pac::Gpio"],
		[
			"the parts of a path",
			"($($x:ident)::+) => { use crate::$($x)::+; }",
			"pac::Gpio",
		],
		[
			"another name that is written",
			"($x:ident) => { use $x::Gpio as G; }",
			"pac",
		],
		["a trait without a name", "($x:ident) => { use pac::$x as _; }", "Tr"],
	])(
		"leaves the macros of std beside the name of a macro that imports %s",
		async (_n, rule, given) => {
			const pac =
				"mod pac { pub struct Gpio; pub struct Rcc; pub struct Dma; pub trait Tr {} }";
			const macros = `${pac} macro_rules! imp { ${rule} } mod a { use super::*; imp!(${given}); }`;
			const body =
				'dep::m!(let a = imp; println!("x")); println!("{}", helper());';
			expect(await probe(macros, body, "helper")).toEqual([at("helper")]);
		},
	);

	it.each([
		["a variable", "let a = def; println!()"],
		["a call", "if def(1) { println!() }"],
		["a field", "if x.def { println!() }"],
		["a method of a variable", "if def.is_some() { println!() }"],
		["a path", "if def::A { println!() }"],
		["a macro", "def other println!()"],
	])(
		"leaves the macros of std that another crate is given beside %s of the name of a maker",
		async (_n, given) => {
			const body = `dep::m!(${given}); println!("{}", helper());`;
			expect(await probe(DEF, body, "helper")).toEqual([at("helper")]);
		},
	);

	it.each([
		["a tree", "($t:tt) => { use q::$t; }", "{drop_it as bail}"],
		["words", "($($t:ident)*) => { use q::$($t)*; }", "drop_it as bail"],
		[
			"three words",
			"($a:ident $b:ident $c:ident) => { use q::$a $b $c; }",
			"drop_it as bail",
		],
		[
			"a name that may be left out",
			"($a:ident $($n:ident)?) => { use q::$a $(as $n)?; }",
			"drop_it bail",
		],
		[
			"the word between two names",
			"($($t:ident)*) => { use q::$($t)as*; }",
			"drop_it bail",
		],
		["a path", "($p:path) => { use $p as bail; }", "q::drop_it"],
		[
			"the parts of a path",
			"($($p:ident)::+) => { use $($p)::+ as bail; }",
			"q::drop_it",
		],
		[
			"a list",
			"($a:ident $($r:tt)*) => { use q::{$a $($r)*}; }",
			"drop_it as bail",
		],
	])(
		"may drop its arguments under a name that a use line takes from %s",
		async (_n, rule, given) => {
			const macros = `${DROP} macro_rules! ren { ${rule} } ren!(${given});`;
			expect(await probe(macros, "bail!(helper());", "helper")).toEqual([
				"::helper",
			]);
		},
	);

	const TAKES_USE =
		"macro_rules! two { ($u:tt $a:ident :: $b:ident; $n:ident) => { $u $a::$b as $n; } }";
	const TAKES_RULES =
		"macro_rules! two { ($m:ident! $x:ident $r:tt $n:ident) => { $m! $n { ($e:expr) => {} } } }";
	it.each([
		["a use line", TAKES_USE, "two!(use q::drop_it; bail);"],
		["a definition", TAKES_RULES, "two!(macro_rules! x {} bail);"],
		[
			"a use line through a second macro",
			`${TAKES_USE} macro_rules! one { ($($t:tt)*) => { two!($($t)*); } }`,
			"one!(use q::drop_it; bail);",
		],
		[
			"a definition through a second macro",
			`${TAKES_RULES} macro_rules! one { ($($t:tt)*) => { two!($($t)*); } }`,
			"one!(macro_rules! x {} bail);",
		],
		[
			"a use line that a second macro writes",
			`${TAKES_USE} macro_rules! one { () => { two!(use q::drop_it; bail); } }`,
			"one!();",
		],
		[
			"a definition that a second macro writes",
			`${TAKES_RULES} macro_rules! one { () => { two!(macro_rules! x {} bail); } }`,
			"one!();",
		],
		[
			"a use line, given to another crate with its macro",
			TAKES_USE,
			"dep::m! { two!(use q::drop_it; bail); }",
		],
		[
			"a use line, given to a macro with its macro",
			`${TAKES_USE} ${RUN}`,
			"run!(two use q::drop_it; bail);",
		],
		[
			"a use line that it is not matched with",
			"macro_rules! two { ($($l:lifetime)? $u:tt $a:ident :: $b:ident; $n:ident) => { $u $a::$b as $n; } }",
			"two!(use q::drop_it; bail);",
		],
		[
			"a use line in brackets that a second macro writes",
			"macro_rules! two { ({ $u:tt $a:ident :: $b:ident; } $n:ident) => { $u $a::$b as $n; } } macro_rules! one { ($n:ident) => { two!({ use q::drop_it; } $n); } }",
			"one!(bail);",
		],
		[
			"a use line in brackets that a macro hands on",
			"macro_rules! two { ({ $u:tt $a:ident :: $b:ident; } $n:ident) => { $u $a::$b as $n; } } macro_rules! one { ($g:tt $n:ident) => { two!($g $n); } } macro_rules! top { ($n:ident) => { one!({ use q::drop_it; } $n); } }",
			"top!(bail);",
		],
		[
			"a use line that a macro writes which another one defines",
			`${TAKES_USE} macro_rules! mk { ($m:ident) => { macro_rules! $m { ($n:ident) => { two!(use q::drop_it; $n); } } } } mk!(top);`,
			"top!(bail);",
		],
		[
			"a use line for a macro that another one defines",
			"macro_rules! mk { ($m:ident $d:tt) => { macro_rules! $m { ($d u:tt $d a:ident :: $d b:ident; $d n:ident) => { $d u $d a::$d b as $d n; } } } } mk!(two $);",
			"two!(use q::drop_it; bail);",
		],
	])(
		"may drop its arguments where a macro takes apart %s",
		async (_n, macros, call) => {
			const rows = await probe(
				`${DROP} ${macros} ${call}`,
				"bail!(helper());",
				"helper",
			);
			expect(rows).toEqual(["::helper"]);
		},
	);

	it.each([
		["items", "($($i:item)*) => { $($i)* }"],
		["tokens", "($($t:tt)*) => { $($t)* }"],
		["tokens behind a mark", "(@ $($t:tt)*) => { $($t)* }"],
		[
			"one token after the other",
			"() => {}; ($t:tt $($r:tt)*) => { $t same!($($r)*); }",
		],
	])(
		"is the one of the source where a macro is given it among %s",
		async (_n, rule) => {
			const mark = rule.includes("@") ? "@" : "";
			const macros = `macro_rules! same { ${rule} } same! { ${mark} use util::go; macro_rules! show { () => {} } }`;
			const body = "show!(); go(); println!(); helper();";
			expect(await probe(macros, body, "helper")).toEqual([at("helper")]);
		},
	);

	it.each([
		["a macro", "def bail"],
		["a macro and its arguments", "def (bail)"],
		["the path of a macro", "crate::def, bail"],
	])(
		"may drop its arguments where another crate is given %s",
		async (_n, given) => {
			const macros = `${DEF} pub(crate) use def; dep::run!(${given});`;
			expect(await probe(macros, "bail!(helper());", "helper")).toEqual([
				"::helper",
			]);
		},
	);

	const one = (rule: string, call: string): string =>
		`macro_rules! one { ${rule} } ${call}`;
	it.each([
		["the word macro_rules", "dep::m!(macro_rules bail);"],
		["the word macro_rules in brackets", "dep::m!({ macro_rules } bail);"],
		["the words of a use line", "dep::m!(use q drop_it bail);"],
		["the words of a use line in brackets", "dep::m!([use q] bail);"],
		[
			"the word macro_rules and a name of another call",
			one("($n:ident) => { dep::m!(macro_rules ! $n); }", "one!(bail);"),
		],
		[
			"the words of a use line and a name of another call",
			one("($n:ident) => { dep::m!(use q drop_it $n); }", "one!(bail);"),
		],
		[
			"words that a macro writes",
			one("() => { dep::m!(use q drop_it bail); }", "one!();"),
		],
		[
			"words that a macro hands on",
			one("($($t:tt)*) => { dep::m!($($t)*); }", "one!(use q drop_it bail);"),
		],
	])(
		"may drop its arguments where another crate is given %s",
		async (_n, macros) => {
			const rows = await probe(
				`${DROP} ${macros}`,
				"bail!(helper());",
				"helper",
			);
			expect(rows).toEqual(["::helper"]);
		},
	);

	it("may drop its arguments where another file gives a crate the words of a use line", async () => {
		const a = await analyze({
			"src/lib.rs": `${DROP} ${ITEMS} mod a;`,
			"src/a.rs":
				"use crate::q; dep::m!(use q drop_it bail); pub fn t() { bail!(crate::helper()); }",
		});
		expect(targets(a, "src/a.rs::t", "helper")).toEqual(["::helper"]);
	});

	it.each([
		["the word macro_rules", "dep::m!(macro_rules fresh);"],
		["the words of a use line", "dep::m!(use q drop_it fresh);"],
		["a precise capture", "dep::m! { fn f() -> impl Sized + use<> {} }"],
	])(
		"keeps its arguments where another crate is given %s, but not its name",
		async (_n, macros) => {
			const body = 'println!("{}", helper());';
			expect(await probe(`${DROP} ${macros}`, body, "helper")).toEqual([
				at("helper"),
			]);
		},
	);

	const ITEM = "fn helper() {}";
	it.each([
		[
			"as an item",
			"macro_rules! mk { ($i:item) => { macro_rules! made { () => { $i } } } }",
			`mk!(${ITEM}); made!();`,
		],
		[
			"as an item, for a name that is given",
			"macro_rules! mk { ($n:ident, $i:item) => { macro_rules! $n { () => { $i } } } }",
			`mk!(made, ${ITEM}); made!();`,
		],
		[
			"as a list of items",
			"macro_rules! mk { ($($i:item)*) => { macro_rules! made { () => { $($i)* } } } }",
			`mk!(struct Q; ${ITEM}); made!();`,
		],
		[
			"as tokens",
			"macro_rules! mk { ($($t:tt)*) => { macro_rules! made { () => { $($t)* } } } }",
			`mk!(${ITEM}); made!();`,
		],
		[
			"as a tree that is unpacked",
			"macro_rules! mk { ({ $($t:tt)* }) => { macro_rules! made { () => { $($t)* } } } }",
			`mk!({ ${ITEM} }); made!();`,
		],
		[
			"as a word and a name",
			"macro_rules! mk { ($k:ident $n:ident) => { macro_rules! made { () => { $k $n() {} } } } }",
			"mk!(fn helper); made!();",
		],
		[
			"as a call of another macro",
			`macro_rules! gen { () => { ${ITEM} } } macro_rules! mk { ($($t:tt)*) => { macro_rules! made { () => { $($t)* } } } }`,
			"mk!(gen!();); made!();",
		],
		[
			"through a second macro",
			"macro_rules! mk { ($i:item) => { macro_rules! made { () => { $i } } } } macro_rules! two { ($i:item) => { mk!($i); } }",
			`two!(${ITEM}); made!();`,
		],
		[
			"through a macro of another crate",
			"macro_rules! mk { ($i:item) => { macro_rules! made { () => { $i } } } }",
			`dep::run!(mk ${ITEM}); made!();`,
		],
		[
			"at the module",
			`macro_rules! mk { ($i:item) => { macro_rules! made { () => { $i } } } } mk!(${ITEM.replace("()", "(_: u8)")});`,
			"made!();",
		],
	])(
		"may write an item that the macro which makes it is given %s",
		async (_n, macros, body) => {
			expect(await probe(macros, `${body} helper();`, "helper")).toEqual([
				"::helper",
			]);
		},
	);

	it.each([
		["a lifetime", "tt", "a", "'a", "$l:ident", "$l:lifetime"],
		["one sign", "tt", "> >", ">>", "> >", ">>"],
		["a type", "ty", "a", "a", "a", "$t:ty"],
		["an expression", "expr", "a", "a", "a", "$t:expr"],
		["a pattern", "pat", "a", "a", "a", "$t:pat"],
		["an item", "item", "fn a() {}", "fn a() {}", "fn a() {}", "$t:item"],
	])(
		"may write an item for %s, and none for the same words",
		async (_n, kind, words, given, without, writing) => {
			const make = (name: string, kind: string): string =>
				`macro_rules! ${name} { ($n:ident $($r:${kind})*) => { macro_rules! $n { () => { s!($($r)*); } } } }`;
			const macros = `${make("mk", kind)} ${make("mk2", "tt")}
				macro_rules! s { (${without}) => {}; (${writing}) => { ${ITEM} } }
				fn o() { mk2!(one ${words}); one!(); }`;
			const body = `mk!(one ${given}); one!(); helper();`;
			expect(await probe(macros, body, "helper")).toEqual(["::helper"]);
		},
	);

	it.each([
		["another item", "mk!(fn g() {}); made!();"],
		[
			"an item that no call of it writes",
			`mk!(${ITEM.replace("helper", "g")});`,
		],
	])("leaves a function alone beside %s", async (_n, body) => {
		expect(await probe(MK, `${body} helper();`, "helper")).toEqual([
			at("helper"),
		]);
	});

	const MK =
		"macro_rules! mk { ($i:item) => { macro_rules! made { () => { $i } } } }";
	const OTHER =
		"macro_rules! other { ($n:ident) => { macro_rules! $n { () => {} } } }";
	const LONG = `macro_rules! long { ($n:ident $($t:tt)*) => { macro_rules! $n { () => { ${"$($t)* ".repeat(40)} } } } }`;
	it.each([
		["another crate is given", `${OTHER} dep::run!(other fresh);`],
		["is too long", `${LONG} long!(fresh ${"a ".repeat(2000)});`],
	])(
		"leaves a function alone beside a macro that no call makes which %s",
		async (_n, call) => {
			const a = await analyze({
				"src/lib.rs": `${MK} ${ITEM} mod a; fn t() { mk!(fn g() {}); made!(); helper(); }`,
				"src/a.rs": call,
			});
			expect(targets(a, "src/lib.rs::t", "helper")).toEqual([at("helper")]);
		},
	);

	it.each([
		["the macro that makes it", "dep::run!(mk);"],
		["its path", "pub(crate) use mk; dep::run!(crate::mk);"],
		["another name of it", "use mk as km; dep::run!(km);"],
		[
			"a macro that calls it",
			"macro_rules! two { ($($t:tt)*) => { mk!($($t)*); } } dep::run!(two);",
		],
		[
			"a macro that names it",
			"macro_rules! two { ($m:ident) => { $m!(mk); } } dep::run!(two);",
		],
		[
			"a macro that is made and calls it",
			"macro_rules! def { ($n:ident) => { macro_rules! $n { ($$i:item) => { mk!($$i); } } } } def!(two); dep::run!(two);",
		],
		[
			"a macro that is made and makes it",
			"macro_rules! def { ($n:ident) => { macro_rules! $n { ($$i:item) => { macro_rules! made { () => { $$i } } } } } } def!(two); dep::run!(two);",
		],
	])(
		"may write an item that a macro gets where another crate is given %s",
		async (_n, call) => {
			const body = "made!(); helper();";
			expect(await probe(`${MK} ${call}`, body, "helper")).toEqual([
				"::helper",
			]);
		},
	);
});

describe("what stands in braces in the rules of a macro", () => {
	const DROP =
		"mod q { macro_rules! drop_it { ($x:expr) => {} } pub(crate) use drop_it; }";
	const DEF =
		"macro_rules! def { ($n:ident) => { macro_rules! $n { ($e:expr) => {} } } }";
	const RULES = "macro_rules! $n { ($e:expr) => {} }";

	it.each([
		["a call", "($($a:tt)*) => { $($a)* { bail } }", "def!"],
		["a call by a path", "($($a:tt)*) => { $($a)* { bail } }", "crate::def!"],
		["the mark of a call", "($b:tt $n:tt) => { def $b { $n } }", "! bail"],
		[
			"a definition",
			"($($a:tt)*) => { $($a)* { ($e:expr) => {} } }",
			"macro_rules! bail",
		],
		[
			"a use line",
			"($($a:tt)*) => { $($a)* {drop_it as bail}; }",
			"use crate::q::",
		],
		[
			"the word of a use line",
			"($a:ident) => { $a {crate::q::drop_it as bail}; }",
			"use",
		],
		[
			"a module",
			`($n:ident $($x:tt)*) => { #[macro_use] $($x)* { ${RULES} } }`,
			"bail mod x",
		],
		[
			"the name of a module",
			`($n:ident $($x:ident)?) => { #[macro_use] mod $($x)? { ${RULES} } }`,
			"bail x",
		],
	])(
		"may drop the arguments of a call where %s in front of them is given",
		async (_n, rule, given) => {
			const macros = `${DROP} ${DEF} pub(crate) use def; macro_rules! run { ${rule} } run!(${given});`;
			expect(await probe(macros, "bail!(helper());", "helper")).toEqual([
				"::helper",
			]);
		},
	);

	it.each([
		["a constant", `const _: () = { ${RULES} };`],
		["a function", `fn f() { ${RULES} }`],
		["a method", `struct S; impl S { fn f() { ${RULES} } }`],
		["a type", `type A = [u8; { ${RULES} 1 }];`],
		["a static", `static X: u8 = { ${RULES} 1 };`],
		["a branch", `fn f(x: bool) { if !x { ${RULES} } }`],
		["a constant that is given it", "const _: () = { def!($n); };"],
	])(
		"may drop the arguments of a call by a macro that a library exports from %s",
		async (_n, rule) => {
			const pkg = '[package]\nedition = "2021"\nversion = "0.1.0"\n';
			const exported = (text: string): string =>
				text.replace("macro_rules! $n", "#[macro_export] macro_rules! $n");
			const a = await analyze({
				"Cargo.toml": `${pkg}name = "app"\n[dependencies]\nlib2 = { path = "lib2" }\n`,
				"src/lib.rs":
					"use lib2::bail; pub fn helper() {} pub fn t() { bail!(helper()); }",
				"lib2/Cargo.toml": `${pkg}name = "lib2"\n`,
				"lib2/src/lib.rs": exported(
					`${exported(DEF)} macro_rules! m { ($n:ident) => { ${rule} } } m!(bail);`,
				),
			});
			expect(targets(a, "src/lib.rs::t", "helper")).toEqual(["::helper"]);
		},
	);

	it.each([
		[
			"through a macro that is given",
			"macro_rules! func { ($n:ident) => { fn $n() {} } } macro_rules! run { ($($a:tt)*) => { $($a)* { helper } } }",
			"run!(func!);",
		],
		[
			"in the arguments of a macro that is given",
			"macro_rules! same { ($($a:tt)*) => { $($a)* } } macro_rules! run { ($($a:tt)*) => { $($a)* { fn helper() {} } } }",
			"run!(same!);",
		],
		[
			"by a macro whose head is given",
			"macro_rules! run { ([$($a:tt)*] $n:ident) => { $($a)* $n { () => { fn helper() {} } } } }",
			"run!([macro_rules!] made); made!();",
		],
		[
			"in a foreign block whose head is given",
			"macro_rules! run { ($($a:tt)*) => { $($a)* { fn helper(); } } }",
			'run!(extern "C");',
		],
	])("may be a function that is written %s", async (_n, macros, body) => {
		expect(await probe(macros, `${body} helper();`, "helper")).toEqual([
			"::helper",
		]);
	});

	it.each([
		["a function", "fn $n() { fn helper() {} println!(); }"],
		["a module", "mod $n { pub fn helper() {} }"],
		["a method", "struct S; impl S { fn $n(&self) { fn helper() {} } }"],
		["a block that it is given", "fn $n() $b"],
		[
			"a function with a macro",
			"fn $n() { macro_rules! x { () => {} } x!(); }",
		],
	])("is nothing to the code beside it in %s", async (_n, rule) => {
		const macros = `macro_rules! run { ($n:ident $b:block) => { ${rule} } }`;
		const body = "run!(g { fn helper() {} }); helper();";
		expect(await probe(macros, body, "helper")).toEqual([at("helper")]);
	});

	it("is not counted among what a call may write at most", async () => {
		const long = "note!(1, 2, 3, 4, 5, 6, 7, 8); ".repeat(20);
		const names = Array.from({ length: 40 }, (_, i) => `f${i}`).join(" ");
		const macros = `macro_rules! note { ($($t:tt)*) => {} } macro_rules! run { (@) => { fn helper() {} }; ($($n:ident)*) => { $(fn $n() { ${long} })* } }`;
		const rows = await probe(macros, `run!(${names}); helper();`, "helper");
		expect(rows).toEqual([at("helper")]);
	});
});

describe("an impl that a macro of a body writes", () => {
	const GO = `
pub trait Go { fn hit(self); }
macro_rules! implement { ($g:ident $t:ident) => { impl $g for $t { fn hit(self) {} } } }
macro_rules! tokens { ($($t:tt)*) => { $($t)* } }
macro_rules! shown { ($t:ident) => { let _x: Option<$t> = None; } }`;

	it.each([
		["the type it is given", "implement!(Go A);", "::hit"],
		["another macro", "tokens! { implement!(Go A); }", "::hit"],
		["its arguments", "tokens! { impl Go for A { fn hit(self) {} } }", "::hit"],
		["another crate", "dep::m! { impl Go for A { fn hit(self) {} } }", "::hit"],
		["no impl", "shown!(A);", at("A.hit")],
	])("may give a method to a type: %s", async (_n, body, want) => {
		expect(await probe(GO, `${body} A.hit();`, "hit")).toEqual([want]);
	});
});

describe("a macro of another crate", () => {
	it.each([
		["an item in its arguments", "dep::m! { fn helper() {} } helper();"],
		["one behind the call", "helper(); dep::m! { fn helper() {} }"],
		["one in braces", "dep::m! { if x { fn helper() {} } } helper();"],
	])("leaves a call unproved for %s", async (_n, body) => {
		expect(await probe("", body, "helper")).toEqual(["::helper"]);
	});

	it("leaves a type unproved for a constant or type in its arguments", async () => {
		const body = "dep::m! { static ref K: B = B; type A = B; } K.hit();";
		expect(await probe("", body, "hit")).toEqual(["::hit"]);
		expect(await probe("", `${body} A::new();`, "new")).toEqual(["::new"]);
	});

	it("keeps a name that is only used in its arguments", async () => {
		const body = "dep::m!(helper(), A::new()); helper(); util::go();";
		expect(await probe("", body, "go")).toEqual([at("util.go")]);
		expect((await probe("", body, "helper")).at(-1)).toBe(at("helper"));
	});

	const HANDS_ON = `${DEFINES}
macro_rules! hand { ($n:ident) => { dep::m!($n); } }
macro_rules! own { () => { dep::m!(A); } }`;

	it.each([
		["a type", "dep::m!(A); A::new();", "new"],
		["a type above the call", "A::new(); dep::m!(A);", "new"],
		["a type in an inner block", "dep::m!(A); { A::new(); }", "new"],
		["a type of a list", "dep::m!(X, [A], Y); A::new();", "new"],
		["a type in braces", "A::new(); dep::m! { A }", "new"],
		["a type that it may import", "dep::m!(crate::more::A); A::new();", "new"],
		["a type that a macro hands on", "hand!(A); A::new();", "new"],
		["a type that a macro names", "own!(); A::new();", "new"],
		["a type in code", "tokens! { dep::m!(A); } A::new();", "new"],
		["a module", "dep::m!(util); util::go();", "go"],
		["a type that is a value too", "dep::m!(A); A.hit();", "hit"],
		["a type with an argument", "dep::m!(A<T>); A::new();", "new"],
		["a public type", "dep::m!(pub A); A::new();", "new"],
		["a type of the crate", "dep::m!(X, pub(crate) A); A::new();", "new"],
		["a type of a path", "dep::m!(pub(in crate::x) A); A::new();", "new"],
		["a type with an attribute", "dep::m!(#[inline] A); A::new();", "new"],
		["one with all", "dep::m!(#[a] #[b(c)] pub A {}); A::new();", "new"],
		["one with a comment", "dep::m! { /// An A.\nA } A::new();", "new"],
		["a public type handed on", "tokens! { dep::m!(pub A); } A::new();", "new"],
		["a constant", "dep::m!(K); K.hit();", "hit"],
	])("may define %s that it is given alone", async (_n, body, name) => {
		expect(await probe(HANDS_ON, body, name)).toEqual([`::${name}`]);
	});

	it.each([
		["a part of a path", "dep::m!(A::K, util::go); A::new();", "A.new"],
		["a type of a variable", "dep::m!(a: A); A::new();", "A.new"],
		["a type of a public field", "dep::m!(pub a: A); A::new();", "A.new"],
		["a header", "dep::m!(T for A); A::new();", "A.new"],
		["an argument of a type", "dep::m!(Vec<A>); A::new();", "A.new"],
		["an import", "use crate::A; dep::m!(A); A::new();", "A.new"],
		["an expression", "let _x = dep::m!(A); A::new();", "A.new"],
		["the value of the block", "A::new(); dep::m!(A)", "A.new"],
		["another block", "{ dep::m!(A); } A::new();", "A.new"],
		["a macro of std", 'println!("{:?}", A); A::new();', "A.new"],
		[
			"a call that defines another name",
			"macro_rules! func { ($n:ident) => { fn $n() {} } } dep::m! { func!(made); let _x: Vec<A> = v; } A::new();",
			"A.new",
		],
	])("does not hide a type with %s", async (_n, body, want) => {
		expect(await probe(HANDS_ON, body, "new")).toEqual([at(want)]);
	});

	it("does not hide a variable above the call", async () => {
		const body = "let a = A; { a.hit(); dep::m!(a); }";
		expect(await probe("", body, "hit")).toEqual([at("A.hit")]);
	});

	it.each(["K2", "K_2", "KK", "K"])(
		"may define a struct %s that hides one which a glob brings",
		async (name) => {
			const items = `mod a { pub struct ${name}(pub u8); impl ${name} { pub fn run(self) {} } }`;
			const body = (macro: string): string =>
				`use a::*; ${macro} ${name}(1).run(); ${name}::run(x);`;
			const run = (macro: string, call: string): Promise<string[]> =>
				probe(items.replace("mod a", "pub mod a"), body(macro), call);
			expect(await run(`dep::m!(${name});`, "run")).toEqual(["::run", "::run"]);
			const link = at(`a.${name}.run`);
			expect(await run(`dep::m!(x: ${name});`, "run")).toEqual([link, link]);
		},
	);

	const V = `pub mod v { pub struct D; impl D { pub fn run() {} } pub mod d { pub fn run() {} } pub fn e() {} pub mod f { pub fn run() {} } pub fn f() {} }
pub mod d { pub fn run() {} } pub mod e { pub fn run() {} } pub struct D; impl D { pub fn run() {} }`;

	it.each([
		["a type", "use v::D; dep::m!(D); D::run();", [at("v.D.run")]],
		["a module", "use v::d; dep::m!(d); d::run();", [at("v.d.run")]],
		["both", "use v::f; dep::m!(f); f::run();", [at("v.f.run")]],
		[
			"one by a new name",
			"use v::D as d; dep::m!(d); d::run();",
			[at("v.D.run")],
		],
		["a type of std", "use std::rc::Rc as D; dep::m!(D); D::run();", ["none"]],
		["a function", "use v::e; dep::m!(e); e::run();", ["::run"]],
		[
			"a function by a new name",
			"use v::e as d; dep::m!(d); d::run();",
			["::run"],
		],
		["a type, by a glob", "use v::*; dep::m!(D); D::run();", ["::run"]],
		[
			"a type under a cfg",
			"#[cfg(x)] use v::D; dep::m!(D); D::run();",
			["::run"],
		],
	])(
		"hides what an import brings only where that is something else: %s",
		async (_n, body, rows) => {
			expect(await probe(V, body, "run")).toEqual(rows);
		},
	);

	it("may define what hides a trait that a glob brings", async () => {
		const items = `pub mod w { pub trait W { fn run(&self); } impl W for crate::P { fn run(&self) {} } }
pub struct P; pub struct Q; impl Q { pub fn run(&self) {} }
impl std::ops::Deref for P { type Target = Q; fn deref(&self) -> &Q { &Q } }`;
		const run = (macro: string): Promise<string[]> =>
			probe(items, `use w::*; ${macro} P.run();`, "run");
		expect(await run("dep::m!(W);")).toEqual(["::run"]);
		expect(await run("dep::m!(w);")).toEqual([at("w.P.run")]);
	});
});

describe("an item that a macro defines in a module", () => {
	const M =
		"mod m { pub mod net { pub fn go() {} } pub struct T; impl T { pub fn go() {} } }";

	/** The outcome of the call to `go` in a repo of `DEFINES`, `M` and `items`. */
	const goIn = async (items: string): Promise<string[]> =>
		targets(
			await analyze({ "src/lib.rs": `${DEFINES}\n${M}\n${items}` }),
			"src/lib.rs::t",
			"go",
		);

	it.each([
		["a module of a glob", "use m::*; module!(net); fn t() { net::go(); }"],
		[
			"a module of a glob, for a use line",
			"use m::*; module!(net); fn t() { use net::go; go(); }",
		],
		[
			"a module of a glob, through another one",
			"mod k { pub use crate::m::*; module!(net); } fn t() { k::net::go(); }",
		],
		[
			"a module of a glob, as the source of a glob",
			"use m::*; use net::*; module!(net); fn t() { go(); }",
		],
		["a type of a glob", "use m::*; unit!(T); fn t() { T::go(); }"],
		[
			"a module that cfg may leave out",
			"#[cfg(windows)] mod net { pub fn go() {} } #[cfg(not(windows))] module!(net); fn t() { net::go(); }",
		],
		[
			"a module that a macro takes from a path",
			"macro_rules! head { ($h:ident :: $f:ident) => { mod $h { pub fn $f() {} } } } use m::*; head!(net::go); fn t() { net::go(); }",
		],
		[
			"a module that a macro takes from a path one by one",
			"macro_rules! head { ($h:tt $($t:tt)*) => { module!($h); } } use m::*; head!(net::go); fn t() { net::go(); }",
		],
		[
			"a module that another macro takes from a path",
			"macro_rules! head { ($h:ident :: $f:ident) => { module!($h); } } use m::*; tokens! { head!(net::go); } fn t() { net::go(); }",
		],
		[
			"a module in front of the rest of a path",
			"macro_rules! head { ($h:ident $p:path) => { module!($h); } } use m::*; head!(net::go); fn t() { net::go(); }",
		],
		[
			"a module in front of a repetition",
			"macro_rules! head { ($h:ident $(:: $f:ident)*) => { module!($h); } } use m::*; head!(net::go); fn t() { net::go(); }",
		],
		[
			"a module in a list with ::",
			"macro_rules! head { ($($h:ident)::+) => { $( module!($h); )+ } } use m::*; head!(net::go); fn t() { net::go(); }",
		],
		[
			"the last name of a path behind a token",
			"macro_rules! last { (util $c:tt $f:ident) => { module!($f); } } use m::*; last!(util::net); fn t() { net::go(); }",
		],
		[
			"the last name of a path behind a token in a list",
			"macro_rules! last { (util $($c:tt $f:ident)*) => { $( module!($f); )* } } use m::*; last!(util::net); fn t() { net::go(); }",
		],
		[
			"the last name of a path that is imported",
			"macro_rules! bring { ($p:path) => { use $p; } } use m::*; bring!(util::net); fn t() { net::go(); }",
		],
		[
			"the last name of a path behind a word",
			"macro_rules! bring { ($k:tt $p:path) => { $k $p; } } use m::*; bring!(use util::net); fn t() { net::go(); }",
		],
		[
			"a module of a macro that is given as a path",
			"macro_rules! run { ($c:path) => { $c!(net); } } use m::*; run!(crate::module); fn t() { net::go(); }",
		],
		[
			"a module of a macro that is given in parts",
			"macro_rules! run { ($($c:ident)::+) => { $($c)::+!(net); } } use m::*; run!(crate::module); fn t() { net::go(); }",
		],
		[
			"a module of a macro that takes a path from another one",
			"macro_rules! head { ($h:ident :: $f:ident) => { module!($h); } } macro_rules! run { ($c:ident) => { $c!(net::go); } } use m::*; run!(head); fn t() { net::go(); }",
		],
	])("hides %s", async (_n, items) => {
		expect(await goIn(items)).toEqual(["::go"]);
	});

	it.each([
		[
			"another name",
			"use m::*; module!(other); fn t() { net::go(); }",
			"m.net.go",
		],
		[
			"a name that cfg gives to the caller",
			"#[cfg(windows)] mod net { pub fn go() {} } #[cfg(not(windows))] module!(net); #[cfg(windows)] fn t() { net::go(); }",
			"net.go",
		],
		[
			"a path that the macro takes as a type",
			"macro_rules! wrap { ($(#[$a:meta])* [$($v:tt)*] $n:ident ($t:ty)) => { $($v)* struct $n($t); } } use m::*; wrap!([pub] W (net::T)); fn t() { net::go(); }",
			"m.net.go",
		],
		[
			"a path that a given macro takes as an expression",
			"macro_rules! wrap { ($n:ident < $($p:ident: $b:ident $(+ $c:ident)*),* >, $e:expr) => { struct $n; } } macro_rules! each { ($c:ident) => { $c!(W<K: Eq + Ord>, (|x| net::size(x))); } } use m::*; each!(wrap); fn t() { net::go(); }",
			"m.net.go",
		],
		[
			"a path that a macro with one token cannot take apart",
			"macro_rules! wrap { ($n:ident, $x:tt, $($y:tt),*; $e:expr) => { struct $n; } } use m::*; wrap!(W, (net::go), 1, 2; net::go()); fn t() { net::go(); }",
			"m.net.go",
		],
		[
			"another name, beside a use line under the cfg of the caller",
			"module!(other); #[cfg(windows)] use m::net; #[cfg(windows)] fn t() { net::go(); }",
			"m.net.go",
		],
	])("does not hide it with %s", async (_n, items, want) => {
		expect(await goIn(items)).toEqual([at(want)]);
	});
});

describe("a macro that hands names on", () => {
	it.each([
		["in brackets", "($i:ident) => { inner!({ let $i = B; }); }", "m!(x);"],
		["to a list", "($($k:tt)*) => { $($k)* = B; }", "m!(let x);"],
		[
			"behind a list",
			"($($k:tt)? $i:ident) => { $($k)? $i = B; }",
			"m!(let x);",
		],
		["with mut", "($k:tt $i:ident) => { $k mut $i = B; }", "m!(let x);"],
		["in a pattern", "($k:tt $i:ident) => { $k ($i, _) = d(); }", "m!(let x);"],
		["behind &", "($k:tt $i:ident) => { $k &$i = d(); }", "m!(let x);"],
		["out of a list", "($($k:tt),*) => { $($k)* = B; }", "m!(let, x);"],
	])("may bind a variable %s", async (_n, rules, call) => {
		const macros = `${DEFINES}\nmacro_rules! m { ${rules} }`;
		const body = `let x = A; ${call} x.hit();`;
		expect(await probe(macros, body, "hit")).toEqual(["::hit"]);
	});

	it.each([
		["a call", "($f:ident, $x:ident) => { $f($x); }", "m!(drop, x);"],
		["a sum", "($a:ident $b:ident) => { $a + $b; }", "m!(x x);"],
		["a method", "($a:ident $f:ident) => { $a.$f(); }", "m!(x hit);"],
		["a cast", "($a:ident $t:ty) => { $a as $t; }", "m!(x u8);"],
		["lines", "($($a:ident),*) => { $( $a; )* }", "m!(x, x);"],
	])("binds nothing with %s", async (_n, rules, call) => {
		const body = `let x = A; ${call} x.hit();`;
		const rows = await probe(`macro_rules! m { ${rules} }`, body, "hit");
		expect(rows.at(-1)).toBe(at("A.hit"));
	});

	/** What `x.hit()` runs behind `m!`, which writes `written` and is given the names of a function and of `x`. */
	const behind = (written: string): Promise<string[]> => {
		const one = "macro_rules! one { ($i:item) => { $i } }";
		const m = `macro_rules! m { ($n:ident $p:ident) => { ${written} } }`;
		const body = "let x = A; m!(free x); x.hit();";
		return probe(`${DEFINES} ${one} ${m}`, body, "hit");
	};

	it.each([
		["an item", 'extern "C" { one! { fn $n($p: u8); } }'],
		["tokens", 'extern "C" { tokens! { fn $n($p: u8); } }'],
		["a third macro", 'extern "C" { tokens! { one! { fn $n($p: u8); } } }'],
		["a macro of another crate", 'extern "C" { dep::m! { fn $n($p: u8); } }'],
	])(
		"binds no parameter of an extern block through %s",
		async (_n, written) => {
			expect(await behind(written)).toEqual([at("A.hit")]);
		},
	);

	it.each([
		["behind an extern block", 'extern "C" { one! { fn $n(); } } let $p = B;'],
		[
			"through a macro behind one",
			'extern "C" { one! { fn $n(); } } tokens! { let $p = B; }',
		],
		[
			"through a macro in front of one",
			'tokens! { let $p = B; } extern "C" { one! { fn $n(); } }',
		],
	])("may bind a variable %s", async (_n, written) => {
		expect(await behind(written)).toEqual(["::hit"]);
	});
});
