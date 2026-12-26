import { describe, expect, it } from "vitest";
import { analyze, targets } from "../../../helpers/rust-analyze.js";

const ITEMS = `pub struct X;
	pub struct Y;
	pub trait One { const C: usize; fn o() -> usize; }
	impl One for X { const C: usize = 1; fn o() -> usize { 1 } }
	impl One for Y { const C: usize = 1; fn o() -> usize { 1 } }
	pub trait Tr<A, B> { fn a() -> usize; }
	impl Tr<u8, u8> for X { fn a() -> usize { 1 } }
	pub trait Has { type B; }
	impl Has for X { type B = Y; }
	pub struct A;
	pub struct B;
	impl A { pub fn hit(&self) {} }
	impl B { pub fn hit(&self) {} }
	pub fn go() -> usize { 1 }
	`;

const fileWith = (body: string) => ({
	"src/lib.rs": `${ITEMS}\npub fn run(c: bool, n: usize, s: &[A]) {\n${body}\n}`,
});

const RUN = "src/lib.rs::run";

const callsIn = async (body: string, name: string) =>
	targets(await analyze(fileWith(body)), RUN, name);

describe("a call on a type in brackets", () => {
	it.each([
		"for i in 0..<X as One>::o() {}",
		"for i in n..<X as One>::o() { go(); }",
		"let r = ..<X as One>::o();",
		"let r = (..<X as One>::o());",
		"let r = &s[..<X as One>::o()];",
		"let r = &s[1..<X as One>::o()];",
		"let r = n as usize..<X as One>::o();",
		"let r = 0..<X as One>::o() + 1;",
		"let r = 0.. <X as One>::o();",
		"let r = 0../* to */<X as One>::o();",
		"let r = matches!(0..<X as One>::o(), _);",
		"assert!((0..<X as One>::o()).contains(&n));",
		"let r = loop { break <X as One>::o() };",
		"let r = loop { break<X as One>::o() };",
		"let r = loop { break\n<X as One>::o() };",
		"let r = 'a: loop { break 'a <X as One>::o() };",
		"let r = loop { if c {} break <X as One>::o() };",
		"thread_local! {} <X as One>::o();",
		"thread_local! {}\n\t<X as One>::o();",
		"thread_local! {} // Then.\n\t<X as One>::o();",
		"thread_local! {}\n\t<X as One>::o()",
	])("links it in %s", async (body) => {
		expect(await callsIn(body, "o")).toEqual(["src/lib.rs::X.o"]);
	});

	it.each([
		"for i in 0..<<X as Has>::B as One>::o() {}",
		"return <<X as Has>::B as One>::o();",
		"if c {} <<X as Has>::B as One>::o();",
		"if c {} else {} <<X as Has>::B as One>::o();",
		"for i in s {} <<X as Has>::B as One>::o();",
		"while c {}\n\t<<X as Has>::B as One>::o();",
		"loop {} <<X as Has>::B as One>::o();",
		"match c { _ => {} } <<X as Has>::B as One>::o();",
		"{} <<X as Has>::B as One>::o()",
		"unsafe {} <<X as Has>::B as One>::o();",
		"thread_local! {} <<X as Has>::B as One>::o();",
	])("knows its trait in %s", async (body) => {
		expect(await callsIn(body, "o")).toEqual(["src/lib.rs::One.o+trait"]);
	});

	it.each([
		"let r = matches!(0..<X as Tr<u8, u8>>::a(), _);",
		"let r = matches!(..<X as Tr<u8, u8>>::a(), _);",
		"let r = (0..<X as Tr<u8, u8>>::a(), go());",
		"let r = [0..<X as Tr<u8, u8>>::a(), 0..<X as Tr<u8, u8>>::a()];",
	])("reads all type arguments in %s", async (body) => {
		const calls = await callsIn(body, "a");
		expect(calls.length).toBe(body.split("::a()").length - 1);
		expect(new Set(calls)).toEqual(new Set(["src/lib.rs::X.a"]));
	});

	// No character is free for what would end the macro.
	it.each([
		"thread_local! {}<X as One>::o();",
		"thread_local! {}\n<X as One>::o();",
		"{}\n<<X as Has>::B as One>::o();",
	])("does not lose it in %j", async (body) => {
		expect(await callsIn(body, "o")).toEqual(["::o"]);
	});

	it("does not take it for a function of the crate root", async () => {
		const cargo = '[package]\nname = "a"\nversion = "0.1.0"\n';
		const files = {
			"Cargo.toml": cargo,
			"src/lib.rs": `pub struct X; trait One { fn o(); } impl One for X { fn o() {} } fn o() {}
				fn run() { m! {}\n<X as One>::o(); }`,
		};
		expect(targets(await analyze(files), RUN, "o")).toEqual(["::o"]);
	});

	it("gives the place of the call", async () => {
		const line = "\tlet r = matches!(0..<X as Tr<u8, u8>>::a(), _);";
		const { calls } = await analyze(fileWith(line));
		const [{ site }] = calls.filter((call) => call.to.endsWith("X.a"));
		const from = line.indexOf("<X as") + 1;
		expect([site!.column, site!.endColumn]).toEqual([
			from,
			line.indexOf(", _)"),
		]);
	});
});

describe("what stands around a type in brackets", () => {
	it.each([
		"for i in 0..<X as One>::C { go(); }",
		"for i in 0..<X as One>::C { s[i].hit(); go(); }",
		"let r = (0..<X as Tr<u8, u8>>::C, go());",
		"if (0..<X as One>::C).contains(&n) { go(); }",
		"match n { 0..<X as One>::C => {} ..<X as One>::C => go(), _ => {} }",
		"let r = S { a: go(), ..<S as Default>::default() };",
		"let r = S { ..<S as Default>::default() }; go();",
		"let r = if c { 1 } else { 2 } << 3; go();",
		"let r = m! {} < go();",
		"if let ..<X as One>::C = go() {}",
	])("keeps the calls in %s", async (body) => {
		expect(await callsIn(body, "go")).toEqual(["src/lib.rs::go"]);
	});

	it.each([
		"for i in n..<X as One>::C { s[i].hit(); }",
		"for i in 0..<X as One>::o() { s[i].hit(); }",
		"s[0..<X as One>::o()][0].hit();",
		"s[..<X as One>::o()][0].hit();",
		"let a = match c { true => A, _ => return <<X as Has>::B as One>::o() }; a.hit();",
		"let a = loop { let a = if c { A } else { break <X as One>::o() }; a.hit(); };",
	])("knows the types in %s", async (body) => {
		expect(await callsIn(body, "hit")).toEqual(["src/lib.rs::A.hit"]);
	});

	it.each([
		["n..<X as One>::C", "Range"],
		["n < <X as One>::C", "bool"],
	])("tells a range from a bool: %s", async (value, name) => {
		const files = {
			"src/lib.rs": `${ITEMS} trait Zap { fn zap(&self); }
				impl Zap for std::ops::Range<usize> { fn zap(&self) {} }
				impl Zap for bool { fn zap(&self) {} }
				pub fn run(n: usize) { (${value}).zap(); }`,
		};
		const calls = targets(await analyze(files), RUN, "zap");
		expect(calls).toEqual([`src/lib.rs::${name}.zap`]);
	});
});
