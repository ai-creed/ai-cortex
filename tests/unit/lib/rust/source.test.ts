import { createRequire } from "node:module";
import type { Node, Parser } from "web-tree-sitter";
import { beforeAll, describe, expect, it } from "vitest";
import { cpuTimer } from "../../../helpers/cpu-time.js";
import { callTokens, lexRust } from "../../../../src/lib/rust/lexer.js";
import { listedMacrosMade } from "../../../../src/lib/rust/macro-calls.js";
import {
	LISTED_MACROS,
	maskRust,
	parseRust,
} from "../../../../src/lib/rust/source.js";

let parser: Parser;

beforeAll(async () => {
	const { Parser: TreeSitter, Language } = await import("web-tree-sitter");
	await TreeSitter.init();
	const wasm = createRequire(import.meta.url).resolve(
		"tree-sitter-rust/tree-sitter-rust.wasm",
	);
	const rust = await Language.load(wasm);
	parser = new TreeSitter();
	parser.setLanguage(rust);
});

function masked(source: string) {
	const tokens = lexRust(source);
	return maskRust(source, tokens, macrosOf(source, tokens));
}

const macrosOf = (source: string, tokens = lexRust(source)) =>
	listedMacrosMade([{ file: "src/lib.rs", source, tokens }]);

const mask = (source: string): string => masked(source).text;
const parse = (source: string) => parser.parse(source)!;

function calleeName(node: Node): Node {
	if (node.type === "field_expression") return node.childForFieldName("field")!;
	if (node.type === "scoped_identifier") return node.childForFieldName("name")!;
	if (node.type === "generic_function")
		return calleeName(node.childForFieldName("function")!);
	return node;
}

function callsIn(source: string): string[] {
	return parse(mask(source))
		.rootNode.descendantsOfType("call_expression")
		.map((call) => {
			const name = calleeName(call!.childForFieldName("function")!);
			return `${source.slice(name.startIndex, name.endIndex)}@${name.startIndex}`;
		});
}

function expectClean(source: string): void {
	const text = mask(source);
	expect(text.length).toBe(source.length);
	expect([...text.matchAll(/\r|\n/g)].map((m) => m.index)).toEqual(
		[...source.matchAll(/\r|\n/g)].map((m) => m.index),
	);
	expect(parse(text).rootNode.hasError, text).toBe(false);
}

const texts = (source: string): string[] => lexRust(source).map((t) => t.text);

const LISTED =
	"assert assert_eq assert_ne debug_assert debug_assert_eq debug_assert_ne format print println eprint eprintln write writeln panic todo unimplemented unreachable dbg vec anyhow bail ensure matches".split(
		" ",
	);

describe("maskRust", () => {
	it.each(LISTED)("masks each listed macro: %s", (name) => {
		const src =
			name === "vec"
				? "fn f() { vec![parse(), 1]; }"
				: `fn f() { ${name}!(parse(), 1); }`;
		expect(callsIn(src)).toContain(`parse@${src.indexOf("parse")}`);
		expect(mask(src).length).toBe(src.length);
		expectClean(src);
	});

	it("lists exactly the macros of the spec", () =>
		expect([...LISTED_MACROS].sort()).toEqual([...LISTED].sort()));

	it("masks nested uses and keeps lines", () => {
		const src =
			'fn f() {\n\tassert!(matches!(a(), Some(x) if x), "{}",\n\t\tformat!("{}", b()));\n}';
		expect(callsIn(src)).toEqual(
			expect.arrayContaining([
				`a@${src.indexOf("a()")}`,
				`b@${src.indexOf("b()")}`,
			]),
		);
		expect(mask(src).split("\n").length).toBe(4);
		expectClean(src);
	});

	it("leaves a macro alone when the repo defines that name", () => {
		const src =
			"macro_rules! ensure { () => {}; }\nfn f() { ensure!(parse()); }";
		expect(callsIn(src)).toEqual([]);
		expect(mask(src)).toBe(src);
	});

	it("parses a variable named raw behind &", () => {
		const src = "fn f(raw: u8) { g(&raw); h(&raw const raw); }";
		expect(parse(mask(src)).rootNode.hasError).toBe(false);
	});

	it("keeps raw borrows and every other use of raw", () => {
		const borrows = "fn f() { let p = &raw const x; let q = &raw mut y; }";
		expect(mask(borrows)).toBe(borrows);
		expectClean(borrows);
		expectClean(
			"fn f(raw: S) { g(&&raw); g(&mut raw); g(&raw.a); g(&raw[0]); dbg!(&raw); }",
		);
		const lifetime = "struct S<'raw> { a: &'raw str }";
		expect(mask(lifetime)).toBe(lifetime);
	});

	it("masks all three delimiters", () => {
		const src =
			'fn f() { println!["{}", a()]; println!{"{}", b()}; let v = vec!(c()); let w = vec!{d()}; }';
		expect(callsIn(src)).toEqual(
			expect.arrayContaining(
				["a", "b", "c", "d"].map((n) => `${n}@${src.indexOf(`${n}()`)}`),
			),
		);
		expectClean(src);
	});

	it("reads a call inside a braced macro that stands as a statement", () => {
		const src = 'fn f() {\n\tprintln! { "{}", a() }\n\tb();\n}';
		expect(callsIn(src)).toContain(`a@${src.indexOf("a()")}`);
		expectClean(src);
		for (const other of [
			"fn f() { vec! { a() } b(); }",
			"fn f() { matches! { a(), 1 } b(); }",
			"fn f() { #[cfg(x)] println!{a()} b(); }",
			"fn f() { println!{a()} println!{b()} *p = 1; }",
			"fn f() { vec!{a()}\r\n\t(b)(); }",
		]) {
			expect(callsIn(other)).toContain(`a@${other.indexOf("a()")}`);
			expectClean(other);
		}
	});

	it("still finds the statement after a braced macro where it was", () => {
		for (const src of [
			'fn f() {\n\tprintln! { "{}", a() }\n\tb();\n}',
			'fn f() { println!{"{}", a()} b(); }',
			'fn f() {\n\tprintln!{"{}", a()} // note\n\tb();\n}',
			'fn f() {\n\tprintln!{"{}", a()}\n// note\n\tb();\n}',
		]) {
			expect(callsIn(src)).toEqual(
				expect.arrayContaining([
					`a@${src.indexOf("a()")}`,
					`b@${src.indexOf("b()")}`,
				]),
			);
			expectClean(src);
		}
		expect(mask('fn f() {\n\tprintln! { "{}", a() }\n\tb();\n}')).toContain(
			")\n;b();",
		);
	});

	it("puts no semicolon into an expression that goes on", () => {
		for (const src of [
			'fn f() { format!{"{}", a()} .len(); }',
			'fn f() { format!{"{}", a()} ?; }',
			'fn f() { let s = format!{"{}", a()} + "x"; }',
			"fn f() { let s = vec!{a()} as Box<[u8]>; }",
			"fn f() { let Some(x) = vec!{a()} .pop() else { return }; }",
			'fn f() { let s = format!{"{}", a()} == "x"; }',
		]) {
			expect(callsIn(src)).toContain(`a@${src.indexOf("a()")}`);
			expect(mask(src).split(";").length).toBe(src.split(";").length);
			expectClean(src);
		}
	});

	it.each([
		"fn f() { if matches!{a(), true} { b(); } }",
		"fn f() { if x && matches!{a(), true} { b(); } else if dbg!{a()} {} }",
		"fn f() { while matches!{a(), true} {} }",
		"fn f() { while matches!{a(), true}{} }",
		"fn f() { match matches!{a(), true} { _ => {} } }",
		"fn f() { if let 1 = dbg!{a()} {} }",
		"fn f() { for _ in vec!{a()} {} }",
		"fn f() { match x { _ if matches!{a(), true} => b(), _ => {} } }",
	])("reads a braced macro in a condition: %s", (src) => {
		expect(callsIn(src)).toContain(`a@${src.indexOf("a()")}`);
		expectClean(src);
	});

	it("keeps the value of a braced macro that ends its block", () => {
		const src = 'fn f() -> String { let x = 1; format!{"{}", a()} }';
		expect(mask(src)).toBe(
			'fn f() -> String { let x = 1; format\u01C3("{}", a()) }',
		);
		expectClean(src);
	});

	it("separates a braced macro that is a whole match arm with a comma", () => {
		const src = "fn f() { match x { 1 => panic!{a()} _ => b(), } }";
		expect(mask(src)).toContain("a()),_ => b()");
		expectClean(src);
	});

	it("leaves a braced macro with no room for the semicolon", () => {
		for (const src of [
			'fn f() {\nprintln!{"{}", a()}\nb();\n}',
			'fn f() { println!{"{}", a()}b(); }',
			'fn f() {\nprintln!{"{}", a()}/* c*/b();\n}',
		]) {
			expect(mask(src)).toBe(src);
			expectClean(src);
		}
	});

	it("leaves strings untouched", () => {
		const src =
			'fn f() { format!("{} vec![x()] &raw", x); let s = r#"assert!(y())"#; }';
		expect(mask(src)).toContain('"{} vec![x()] &raw", x)');
		expect(mask(src)).toContain('r#"assert!(y())"#');
		expectClean(src);
	});

	it("reads only the first argument of matches as code", () => {
		const src =
			"fn f() { let a = matches!(x.kind::<Map<K, V>, u8>(), Kind::A(y) if check(y)); }";
		expect(callsIn(src)).toEqual([`kind@${src.indexOf("kind")}`]);
		expectClean(src);
		expectClean(
			"fn f() { matches!(<Pair<A, B>>::get(), 1); matches!(); matches!(x); }",
		);
	});

	const PATH = "<X as Tr<u8, u8>>";
	it.each([
		`&${PATH}::a()`,
		`&&${PATH}::a()`,
		`*${PATH}::a()`,
		`!${PATH}::a()`,
		`-${PATH}::a()`,
		`a() == ${PATH}::a()`,
		`a && ${PATH}::a()`,
		`a < ${PATH}::a()`,
		`a > ${PATH}::a()`,
		`a >= ${PATH}::a()`,
		`a >> ${PATH}::a()`,
		`a << ${PATH}::a()`,
		`a..${PATH}::a()`,
		`f::<${PATH}::A>()`,
		`<${PATH}::A as Tr<u8, u8>>::a()`,
		`x as ${PATH}::A`,
		"x as HashMap<u8, u8>",
		"x as *const HashMap<u8, u8>",
		"x as *mut std::HashMap<u8, Vec<u8>>",
		"x as ::std::HashMap<u8, u8>",
		"x as &'a HashMap<u8, u8>",
		"x as fn(u8) -> Result<u8, u8>",
		"a < b",
		"(a) < b",
		"a[0] < b",
		"a.0 < b",
		"a? < b",
		"a.await < b",
		"self < b",
		"r#type < b",
		"1 < b",
		'"a" < b',
		"'a' < b",
		'a == "a" /* < */ < b',
		"a << b",
		"a << 1 << b",
		"a <= b",
		"a < b && c > d",
		"f::<u8>() < b",
		"f::<u8> < b",
		"x as u8 & y < z",
		"(x as u8) < z",
		"|a: u8, b| a()",
		"move |a, b| a()",
		"async move |a, b| a()",
		"|a, b| -> Map<u8, u8> { c }",
		`|a, b| ${PATH}::a()`,
		"|a, b| a < b",
		"|a, b| a | b",
		"|a: Map<u8, u8>, (b, c)| a",
		"|a, b| |c, d| a",
		"|| |c, d| a",
		"a = |b, c| b",
		"a || (|b, c| b)(1, 2)",
		"|x| x || y",
		"a | b",
		"a || b",
		"a | b | c",
		"a || b || c",
		'"a" | b',
		"'a' | b",
		"1 | b",
		"a? | b",
		"a[0] | b",
		"a.await | b",
		"x as u8 | b",
		"f::<u8>() | b",
		"f::<u8> | b",
		"self | b",
	])("ends the first argument of matches at its comma: %s", (first) => {
		const src = `fn f() { matches!(${first}, K::A(y)); }`;
		const from = src.indexOf(", K::A");
		expect(masked(src).patterns).toEqual([{ from, to: from + 9 }]);
	});

	it("ends it at the first comma where an angle is never closed", () => {
		const src = "fn f() { matches!(&<X, K::A(y)); }";
		expect(callsIn(src)).toEqual([]);
	});

	it("never writes back into the blanked rest of matches", () => {
		const src =
			'fn f() {\r\n\tmatches!(a(), Some(x) if assert!(x, "\u{1F600}") && vec![&raw].is_empty()\r\n\t);\r\n}';
		expect(callsIn(src)).toEqual([`a@${src.indexOf("a()")}`]);
		expect([...masked(src).macros.values()]).toEqual(["matches"]);
		expectClean(src);
	});

	it("masks macros written with a path", () => {
		const src =
			'fn f() { std::format!("{}", a()); ::std::vec![b()]; core::matches!(c(), 1); tracing::info!("{}", d()); }';
		expect(callsIn(src)).toEqual(
			expect.arrayContaining(
				["a", "b", "c"].map((n) => `${n}@${src.indexOf(`${n}()`)}`),
			),
		);
		expect(mask(src)).toContain('tracing::info!("{}", d())');
		expectClean(src);
		expectClean("fn f() -> Vec<u8> { return ::std::vec![a()]; }");
		expectClean("macro_rules! m { ($x:expr) => { $crate::vec![$x] }; }");
	});

	it("parses argument forms that are normal code", () => {
		expectClean(
			"fn f() { let v = vec![x(); 3]; let e: Vec<u8> = vec![]; println!(); panic!(); }",
		);
		expectClean(
			'fn f() { println!("{a}", a = b()); bail!(Error::Bad { code: 1, name }); }',
		);
		expectClean('fn f() { assert!(v.iter().all(|(a, b)| a == b), "{v:?}",); }');
		expectClean(
			"const _: () = assert!(size() == 8);\nfn f() -> bool { if matches!(x, 1) {} vec![1].is_empty() }",
		);
	});

	it("records where the arguments of each macro start", () => {
		const src = "fn f() { let v = vec![vec!(1)]; let a = [1]; dbg !{a}; }";
		expect([...masked(src).macros]).toEqual([
			[src.indexOf("["), "vec"],
			[src.indexOf("(1"), "vec"],
			[src.indexOf("{a"), "dbg"],
		]);
		expect(mask(src)).toContain("[    [1]]");
	});

	it("reads a macro whose `!` stands apart", () => {
		const src =
			"fn f() { assert !(a()); std :: vec\r\n\t! // [\n [b()]; print/**/!{ c() } }";
		expect(callsIn(src).filter((name) => /^[abc]@/u.test(name))).toEqual(
			["a", "b", "c"].map((name) => `${name}@${src.indexOf(`${name}()`)}`),
		);
		expectClean(src);
	});

	it("leaves an unclosed macro and an operator as they are", () => {
		for (const src of [
			"fn f() { assert!(a(); ",
			"fn f() { if vec != (1) {} }",
		]) {
			expect(mask(src)).toBe(src);
		}
	});
});

describe("lexRust", () => {
	it("ignores strings, raw strings, nested comments, lifetimes and chars", () => {
		expect(
			lexRust("r#\"a(\"# /* b( /* c( */ */ 'x' '(' 'life // d(\n e(").map(
				(t) => t.text,
			),
		).toEqual(["life", "e", "("]);
	});

	it("skips every kind of string and char literal", () => {
		const source = [
			'r##"a"# b"##',
			'b"c\\""',
			'br#"d""#',
			'c"e"',
			'cr#"f\\"#',
			"b'x'",
			"b'\\''",
			"'\\''",
			"'\\\\'",
			"'\\u{1F600}'",
			"'\u{1F600}'",
			'"g \\" h \\\\"',
			"/// doc(\n",
			"//! doc(\n",
			"/** i( */",
			"end",
		].join(" ");
		expect(texts(source)).toEqual(["end"]);
	});

	it("survives unterminated input", () => {
		for (const source of [
			'a "b(',
			'a r#"b" ',
			"a /* b /* c */",
			"a // b",
			'a "b\\',
		]) {
			expect(texts(source)).toEqual(["a"]);
		}
		expect(texts("a '")).toEqual(["a"]);
	});

	it("reads lifetimes, labels and raw identifiers", () => {
		expect(texts("<'a, 'static> 'outer: r#type br b r")).toEqual([
			"<",
			"a",
			",",
			"static",
			">",
			"outer",
			":",
			"r#type",
			"br",
			"b",
			"r",
		]);
	});

	it("splits numbers, ranges and tuple fields", () => {
		expect(
			texts("1..2 1.0f32 1e-5 2.5E+3 t.0.1 1.max(2) 0x1F_u8 ..=3 1."),
		).toEqual([
			"1",
			"..",
			"2",
			"1.0f32",
			"1e-5",
			"2.5E+3",
			"t",
			".",
			"0",
			".",
			"1",
			"1",
			".",
			"max",
			"(",
			"2",
			")",
			"0x1F_u8",
			"..=",
			"3",
			"1.",
		]);
	});

	it("gives offsets as string indices", () => {
		const source = '"\u{1F600}" \u00e9t\u00e9::x';
		for (const token of lexRust(source))
			expect(source.slice(token.start, token.end)).toBe(token.text);
		expect(texts(source)).toEqual(["\u00e9t\u00e9", "::", "x"]);
	});

	it.each([
		["white space beyond ASCII", "a\u00a0b\u2003c\u2028d\ufeffe", "a b c d e"],
		[
			"names beyond ASCII",
			"\u00df1 \u540d.\u{1d4b3}x",
			"\u00df1 \u540d . \u{1d4b3}x",
		],
		[
			"what starts nothing",
			"\u{1f600}\u007f\u0000\u00b7a",
			"\u{1f600} \u007f \u0000 \u00b7 a",
		],
		["a mark in front of a name", "$a @b #c", "$ a @ b # c"],
		["words that end where a string may start", "b'x'c rb bbb'c'", "c rb bbb"],
	])("reads %s", (_, source, tokens) => {
		expect(texts(source)).toEqual(tokens.split(" "));
	});

	const sizeOf = (source: string): number => {
		const size = { tokens: 0, most: Infinity };
		lexRust(source, [], size);
		return size.tokens;
	};
	const leavesOf = (node: Node): number =>
		node.childCount === 0
			? 1
			: node.children.reduce((sum, child) => sum + leavesOf(child!), 0);

	it("counts one for each token and char literal, and nothing for blanks", () => {
		expect(sizeOf("fn  f(\n)\t{ 'a' '\\n' }\n\n")).toBe(8);
	});

	it.each([
		["numbers", "static T: [u8; 3] = [0,7,4];"],
		["strings", 'static T: [&str; 3] = ["","a",r#"b"#,b"c"];'],
		["escapes", 'static T: &str = "\\n\\na\\u{41}b\\\\\\"\\x41";'],
		["char literals", "static T: [char; 3] = ['a','\\'','\\u{41}'];"],
		["line comments", "//\n// a\n//// b\nfn f() {}"],
		["doc comments", "///\n/// a\n//! b\nfn f() {}"],
		["block comments", "/**//* a *//** b *//*! c *//* /* d */ */fn f() {}"],
		["strings in a macro", 'm! { "a" "\\n\\n" \'a\' /**/ /// b\n }'],
		["lifetimes", "fn f<'a,'b>(x: &'a u8, y: &'b u8) {}"],
		["a string that never closes", 'fn f() {} " 0,7,4,1,0,7,4,1'],
		["one that never closes behind another", 'f("a, "0,7,4,1", "0,7,4,1");'],
		["a raw string that never closes", 'fn f() {} r#" 0,7,4,1,0,7,4,1"'],
		["a comment that never closes", "fn f() {} /* 0,7,4,1,0,7,4,1"],
		["one behind an error", "fn f( { let = = /* /* 0,7,4,1,0,7,4,1 */"],
	])("counts at least what the parser makes of %s", (_, source) => {
		const leaves = leavesOf(parse(source).rootNode);
		expect(leaves).toBeGreaterThan(3);
		expect(sizeOf(source)).toBeGreaterThanOrEqual(leaves);
	});

	it.each([
		["a call", "m!{0,'a',(1)} f()", 2 + 9 * 2 + 3],
		["a call in a call", "a!(b![0], 1) f()", 2 + 9 * 2 + 3],
		["a definition", "macro_rules! m { () => {} } f()", 3 + 7 * 2 + 3],
		["an attribute", "#[m(0,'a',(1))] f()", 1 + 12 * 2 + 3],
		["an inner attribute", "#![m(0,'a',(1))] f()", 2 + 12 * 2 + 3],
	])(
		"counts twice what stands in a macro, which takes the parser twice the memory: %s",
		(_, source, tokens) => {
			expect(sizeOf(source)).toBe(tokens);
		},
	);

	it("stops above the most that is wanted, over several sources", () => {
		const size = { tokens: 0, most: 10 };
		expect(lexRust("a b c d e f", [], size)).toHaveLength(6);
		expect(lexRust("a ".repeat(1000), [], size)).toHaveLength(5);
		expect(size.tokens).toBe(11);
		expect(lexRust("a ".repeat(1000), [], size)).toEqual([]);
	});
});

describe("callTokens", () => {
	const names = (source: string): string[] =>
		callTokens(lexRust(source)).map((c) => c.name);

	it("finds plain and turbofish calls", () => {
		expect(
			names(
				"a(); b::<A<B>>(); c::<fn() -> u8>(); d::<{ 1 > 0 }>(); Vec::<u8>::new();",
			),
		).toEqual(["a", "b", "c", "d", "new"]);
	});

	it.each([
		["a::<[u8; 3]>()", ["a"]],
		["a::<b; c>()", []],
		["{ a::<b } c>()", []],
		["(a::<b, c::<d>>())", ["a"]],
		["a::<b::<c>()", ["b"]],
		["a > b::<c>()", ["b"]],
		["a::<{ b < c }>()", ["a"]],
		["a::<{ b > c }, d::<e>>()", ["a"]],
		["a::<b ) c>()", []],
		["a::<b { c>()", ["a"]],
	])("finds the end of type arguments in %s", (source, expected) => {
		expect(names(source)).toEqual(expected);
	});

	it.each(["constructor", "valueOf", "__proto__"])(
		"reads %s as a name like any other",
		(name) => {
			const source = `a([${name}, b::<${name}>()]); ${name}::<u8>()`;
			const calls = callTokens(lexRust(source));
			expect(calls.map((c) => [c.name, c.close])).toEqual([
				["a", source.indexOf(");")],
				["b", source.indexOf(")]")],
				[name, source.length - 1],
			]);
		},
	);

	it("pairs brackets past closers that close nothing", () => {
		const source = "a(b} ], c(d} [e)f)";
		expect(callTokens(lexRust(source)).map((c) => [c.name, c.close])).toEqual([
			["a", source.length - 1],
			["c", source.length - 3],
		]);
	});

	it("skips definitions, fragments, macros and lifetimes", () => {
		expect(names("fn a() {} $b() c!() x: &'d (u8, u8) e::<u8>::F")).toEqual([]);
	});

	it("marks a method call but not the end of a range", () => {
		const calls = callTokens(lexRust("x.a(); y..b(); z..=c(); 1.d();"));
		expect(calls.map((c) => [c.name, c.afterDot])).toEqual([
			["a", true],
			["b", false],
			["c", false],
			["d", true],
		]);
	});

	it("gives the range from the name to the closing parenthesis", () => {
		const source = 'r#type(f(1), ")")';
		expect(callTokens(lexRust(source))).toEqual([
			{
				name: "type",
				start: 0,
				nameEnd: 6,
				close: source.length - 1,
				afterDot: false,
			},
			{ name: "f", start: 7, nameEnd: 8, close: 10, afterDot: false },
		]);
		expect(callTokens(lexRust("g(1, 2"))).toEqual([
			{ name: "g", start: 0, nameEnd: 1, close: 6, afterDot: false },
		]);
	});
});

describe("unsafe extern blocks", () => {
	it("blanks the words that the grammar does not know", () => {
		const source =
			'unsafe extern "C" {\n\tpub safe fn a();\n\tsafe static B: u8;\n\tpub unsafe fn c();\n}';
		expect(mask(source)).toBe(
			'       extern "C" {\n\tpub      fn a();\n\t     static B: u8;\n\tpub unsafe fn c();\n}',
		);
		expect(parse(mask(source)).rootNode.hasError).toBe(false);
	});

	it("blanks `unsafe` in front of a static", () => {
		const source =
			'unsafe extern "C" {\n\tpub unsafe static A: u8;\n\tunsafe static mut B: u8;\n\tpub unsafe fn c();\n}';
		expect(mask(source)).toBe(
			'       extern "C" {\n\tpub        static A: u8;\n\t       static mut B: u8;\n\tpub unsafe fn c();\n}',
		);
		expect(parse(mask(source)).rootNode.hasError).toBe(false);
	});

	it.each([
		['extern r"C" { fn a(); }', 'extern  "C" { fn a(); }'],
		['extern r#"C"# { fn a(); }', 'extern   "C"  { fn a(); }'],
		['unsafe extern /* r" */ r"C" {}', '       extern /* r" */  "C" {}'],
		['pub extern r"C" fn a() {}', 'pub extern  "C" fn a() {}'],
		['type A = extern r"C" fn(u8);', 'type A = extern  "C" fn(u8);'],
		['extern crate a; static B: &str = r"C";', undefined],
		['extern fn a() { b(r"C") }', undefined],
	])("writes a raw ABI as a plain one: %s", (source, text) => {
		expect(mask(source)).toBe(text ?? source);
		expect(parse(mask(source)).rootNode.hasError).toBe(false);
	});

	it.each([
		'unsafe extern "C" fn x() {}',
		'extern "C" fn a() { unsafe { b() } }',
		"fn safe() {} struct safe; static safe: u8 = 0;",
		'unsafe extern "C" { fn safe(); static safe: u8; }',
		'extern "C" { fn a(); } fn f() { let safe = 1; unsafe { safe }; }',
	])("keeps %s", (source) => {
		expect(mask(source).replace(/^ {6}/u, "unsafe")).toBe(source);
	});
});

describe("listedMacrosMade", () => {
	it("lists the names of std that are defined with macro_rules", () => {
		const source =
			"#[macro_export]\nmacro_rules! dbg { () => {} }\nmacro_rules!vec(() => {});\nmacro_rules! other { () => {} }\n// macro_rules! bail\ndbg!();";
		expect([...macrosOf(source).everywhere]).toEqual(["dbg", "vec"]);
	});
});

it.each([
	"fn p(x: Vec::<S>, y: u8) {}",
	"fn p(x: std::vec::Vec::<S>) {}",
	"fn p() -> Vec::<S> { a() }",
	"fn p() -> std::vec::Vec::<S> { a() }",
	"struct T { a: Vec::<S>, b: &'a std::vec::Vec::<S> }",
	"fn p() { let x: Vec::<S> = y; let z: std::vec::Vec::<S> = todo!(); }",
	"type A = std::vec::Vec::<S>;",
	"fn p(x: Option<std::vec::Vec::<S>>) {}",
	"impl T for Vec::<S> {}",
])("parses `::` before the arguments of a written type: %s", (source) => {
	const tree = parseRust(parser, source)!;
	expect(tree.rootNode.hasError, tree.rootNode.toString()).toBe(false);
	expect(tree.rootNode.endIndex).toBe(source.length);
});

it("keeps `::` where an expression needs it, also beside a type that does not", () => {
	const source =
		"fn p(x: Vec::<S>) { Vec::<u8>::new(); parse::<u8>(); W { m: PhantomData::<S>, f: parse::<u8> }; }";
	const tree = parseRust(parser, source)!;
	expect(tree.rootNode.hasError, tree.rootNode.toString()).toBe(false);
	expect(
		tree.rootNode.descendantsOfType("generic_function").map((n) => n!.text),
	).toEqual(["parse::<u8>", "PhantomData::<S>", "parse::<u8>"]);
});

it.each([
	"fn p(x: Vec::<Vec::<S>>) { g(); }",
	"fn p() { let x: Vec::<Vec::<Vec::<S>>> = y; g(); }",
])("parses `::` before type arguments at every depth: %s", (source) => {
	const tree = parseRust(parser, source)!;
	expect(tree.rootNode.hasError, tree.rootNode.toString()).toBe(false);
});

it.each([
	"fn f(S::<u8> { a }: S) { g(); }",
	"fn f(S::<u8> { .. }: S) { g(); }",
])("keeps the first tree when blanking makes it worse: %s", (source) => {
	const calls = parseRust(parser, source)!
		.rootNode.descendantsOfType("call_expression")
		.map((node) => node!.text);
	expect(calls).toEqual(["g()"]);
});

it.each([
	["the first text is the best", "fn f(S::<u8> { a }: S) { g(); }"],
	["a later one is", "fn p() { let x: Vec::<Vec::<Vec::<S>>> = y; g(); }"],
])("holds one tree at a time when %s", (_, source) => {
	let held = 0;
	const heldBefore: number[] = [];
	const counting = {
		parse(text: string) {
			heldBefore.push(held++);
			const tree = parser.parse(text)!;
			const free = tree.delete.bind(tree);
			tree.delete = () => {
				held--;
				free();
			};
			return tree;
		},
	} as unknown as Parser;
	const tree = parseRust(counting, source)!;
	expect(tree.rootNode.endIndex).toBe(source.length);
	expect(heldBefore.length).toBeGreaterThan(1);
	expect(heldBefore).toEqual(heldBefore.map(() => 0));
	expect(held).toBe(1);
});

it("does not take quadratic time over many separators", () => {
	const source = `fn p() { ${"let x: std::vec::Vec::<u8> = y;\n".repeat(30_000)}}`;
	const spent = cpuTimer();
	expect(parseRust(parser, source)!.rootNode.hasError).toBe(false);
	expect(spent()).toBeLessThan(4000);
});

it("does not take quadratic time over many struct patterns", () => {
	const source = `fn p() { ${"let K::<u8> { a, .. } = k;\n".repeat(5_000)}}`;
	const spent = cpuTimer();
	expect(parseRust(parser, source)!.rootNode.hasError).toBe(false);
	expect(spent()).toBeLessThan(3000);
});

it("blanks no type arguments that are in no pattern", () => {
	const source =
		"fn f() { let K::<u8> { a } = k; let x = K::<u16> { a }; } fn g() { x::<u32> { } }";
	const text = parseRust(parser, source)!.rootNode;
	const args = text.descendantsOfType("type_arguments").map((n) => n!.text);
	expect(args).toEqual(["<u16>", "<u32>"]);
});

it.each([
	"let x = K::<u16> { a };",
	"let x = K::<u16> { a }.b;",
	"let x = K::<u16> { a: K::<u16> { a: 1 } };",
	"let x = m::K::<u16, [u8; 2]> { a, ..b };",
	"let x = (K::<u16> { a }, K::<u16> { a });",
	"let x = [K::<u16> { a }; 2];",
	"let x = |a| K::<u16> { a };",
	"let x = |a, b| K::<u16> { a };",
	"let x = a | K::<u16> { a };",
	"let x = a || b == K::<u16> { a };",
	"let x = if a { K::<u16> { a } } else { K::<u16> { b } };",
	"K::<u16> { a } = k;",
	"(K::<u16> { a }, b) = k;",
	"return K::<u16> { a };",
	"x(&K::<u16> { a }, K::<u16> { a });",
	"match (K::<u16> { a }) { _ => {} }",
	"match a { _ => K::<u16> { a }, }",
	"match a { x if x == (K::<u16> { a }) => K::<u16> { a }, A => b, }",
	"match a { A | B => K::<u16> { a }, C { a } => K::<u16> { a } }",
	"if a::<u16>() { b(); }",
	"if a == b::<u16>() { b(); } else { c::<u16>() }",
	"if a < b { c(); } if a > b { c(); }",
	"if a < N::<u16>::B { b(); }",
	"if a << 1 > b >> 2 { c::<u16>(); }",
	"while a < b::<u16>() { c(); }",
	"for x in y::<u16>() { z(); }",
	"for x in y::<u16> { z(); }",
	"if a::<u16> { b(); }",
	"while a::<u16> { b(); }",
	"match a::<u16> { _ => b(), }",
	"unsafe { K::<u16> { a } };",
	"mac!(K::<u32> { a } => K::<u32> { b });",
])("blanks nothing beside a struct pattern in: %s", (text) => {
	const argsIn = (source: string): string[] =>
		parseRust(parser, source)!
			.rootNode.descendantsOfType("type_arguments")
			.map((n) => n!.text);
	const alone = argsIn(`fn f() { ${text} }`);
	expect(alone.filter((args) => args.startsWith("<u16"))).toHaveLength(
		text.split("<u16").length - 1,
	);
	const pattern = "match k { K::<Vec<u8>> { a, .. } => a, _ => b };";
	expect(argsIn(`fn f() { ${pattern} ${text} }`)).toEqual(alone);
	expect(argsIn(`fn f() { ${text} } fn g() { ${pattern} }`)).toEqual(alone);
	const arm = `match k { K::<Vec<u8>> { a, .. } => { ${text} } _ => {} }`;
	expect(argsIn(`fn f() { ${arm} }`)).toEqual(alone);
});
