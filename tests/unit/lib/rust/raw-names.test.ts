import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { RepoAnalysis } from "../../../../src/lib/lang-adapter.js";
import type { Range } from "../../../../src/lib/models.js";
import { isIdentifier, lexRust } from "../../../../src/lib/rust/lexer.js";
import { analyze, callsOf } from "../../../helpers/rust-analyze.js";

type Files = Record<string, string>;

const FIXTURE = path.resolve("tests/fixtures/rust-workspace");

const fixture = (): Files =>
	Object.fromEntries(
		fs
			.readdirSync(FIXTURE, { recursive: true, encoding: "utf8" })
			.filter((file) => /\.rs$|Cargo\.(?:toml|lock)$/u.test(file))
			.map((file) => [file, fs.readFileSync(path.join(FIXTURE, file), "utf8")]),
	);

// With `r#` these are other names, or none.
const WORDS = new Set(
	"_ as async await box break const continue crate default do dyn else enum extern false fn for gen if impl in let loop macro macro_rules match mod move mut pub raw ref return safe self Self static struct super trait true try type union unsafe use where while yield".split(
		" ",
	),
);

/** The source with an `r#` in front of each name that may have one. */
function withRawNames(source: string): string {
	const names = lexRust(source).filter(
		(token) => isIdentifier(token) && !WORDS.has(token.text),
	);
	let done = 0;
	const parts = names.map(({ start }) => {
		const part = source.slice(done, start);
		done = start;
		return `${part}r#`;
	});
	return parts.join("") + source.slice(done);
}

/** The rows with the lines of their places, since a raw name moves what is behind it. */
function linesOf(analysis: RepoAnalysis): unknown {
	const lines = (range?: Range): unknown =>
		range && [range.line, range.endLine];
	return {
		...analysis,
		symbols: analysis.symbols.map((s) => ({
			...s,
			range: lines(s.range),
			nameRange: lines(s.nameRange),
		})),
		calls: analysis.calls.map((c) => ({ ...c, site: lines(c.site) })),
		moduleCalls: analysis.moduleCalls.map((c) => ({
			...c,
			site: lines(c.site),
		})),
		refs: analysis.refs.map((r) => ({ ...r, range: lines(r.range) })),
	};
}

describe("a raw name", () => {
	const USES: Files = {
		"Cargo.toml":
			'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nlog = "0.4"\ntracing = "0.1"\n',
		"src/lib.rs": `#[macro_use] extern crate log as l;
use std::{collections::HashMap, rc::Rc, sync::Arc}; use tracing::warn;
mod files { include!("in.rs"); #[path = "other.rs"] pub mod named; }
#[derive(Debug, Clone)] pub struct Z; impl Z { pub fn go(&self) -> u8 { 1 } }
pub trait D { fn hit(&self) {} } impl D for Z {} impl<T: D + ?Sized> D for Box<T> {}
macro_rules! make { ($n:ident, $t:ty) => { pub fn $n(x: $t) { x.go(); } } } make!(made, Z);
macro_rules! step { (go $e:expr) => { $e }; (hit $e:expr) => { () }; }
pub fn logs(z: Z) { info!("{:?}", z); l::debug!("{}", 1); warn!("{:?}", z); z.go(); }
pub fn std(z: Z) -> u8 { println!("{}", z.go()); let v = vec![z.clone()]; assert!(matches!(v.first(), Some(_))); v[0].go() }
pub fn held(a: Rc<Z>, b: Arc<Z>, c: Box<dyn D>, m: HashMap<u8, Z>) { a.go(); b.go(); c.hit(); m[&1].go(); Box::new(Z).go(); Some(Z).map(|z| z.go()); }
pub fn words(s: &str, n: u8) -> usize { step!(go Z.go()); let f: fn(Z) = logs; f(Z); u8::max(n, 1); s.len() }
#[cfg(unix)] pub fn on() { Z.go(); } #[cfg(not(unix))] pub fn on() {} #[test] fn check() { on(); }`,
		"src/in.rs": "pub fn read() { crate::logs(crate::Z); }",
		"src/other.rs": "pub fn run() { super::read(); }",
	};

	it.each<[string, () => Files]>([
		["the fixture", fixture],
		["code with macros, std and logs", () => USES],
	])("is the same name as the plain one in %s", async (_n, read) => {
		const files = read();
		const raw = Object.entries(files).map(([file, text]) => [
			file,
			file.endsWith(".rs") ? withRawNames(text) : text,
		]);
		const plain = linesOf(await analyze(files));
		expect(linesOf(await analyze(Object.fromEntries(raw)))).toEqual(plain);
	});

	it("is `Box` in the type that a macro is given", async () => {
		const source =
			"trait D{} trait U {fn go(&self);} impl U for dyn D {fn go(&self){}} fn run(x:&'static dyn D){x.go()} trait Mark {fn go(&self);} macro_rules! mk { ($t:ty) => { impl Mark for $t {fn go(&self){}} } } mk!(r#Box<dyn D>);";
		expect(
			await callsOf({ "src/lib.rs": source }, "src/lib.rs::run", "go"),
		).toEqual(["src/lib.rs::D.go"]);
	});

	it.each([
		["match", "fn use_it(k: K) { match k { _ => {} } }"],
		["impl", "impl Mark for K {}"],
	])("of a method is not the keyword in a macro: %s", async (word, item) => {
		const source = `pub struct K; pub trait Mark {} impl K { pub fn r#${word}(&self) {} } macro_rules! mk { () => { ${item} } } mk!(); fn run(k: K) { k.r#${word}(); }`;
		expect(
			await callsOf({ "src/lib.rs": source }, "src/lib.rs::run", word),
		).toEqual([`src/lib.rs::K.${word}`]);
	});

	it("starts with its `r#`", async () => {
		const source =
			"pub enum E { r#A }\npub fn r#go(x: u8) {}\npub fn run() { r#go(1); take(r#go); }";
		const { symbols, calls, refs } = await analyze({ "src/lib.rs": source });
		const lines = source.split("\n");
		const textAt = (range?: Range): string =>
			lines[range!.line - 1].slice(range!.column - 1, range!.endColumn);
		expect(
			symbols.map((s) => [s.name, textAt(s.nameRange), textAt(s.range)]),
		).toEqual([
			["E", "E", lines[0]],
			["A", "r#A", "r#A"],
			["go", "r#go", lines[1]],
			["run", "run", lines[2]],
		]);
		expect(calls.map((c) => textAt(c.site))).toEqual(["r#go(1)", "take(r#go)"]);
		expect(
			refs.filter((r) => r.name === "go").map((r) => textAt(r.range)),
		).toEqual(["r#go", "r#go"]);
	});
});

describe("a word that is no name", () => {
	/** What `bail!`, which `items` may define so that it drops its argument, runs of `helper()`. */
	const helpersBeside = (items: string): Promise<string[]> =>
		callsOf(
			{
				"src/lib.rs": `fn helper() {} ${items} fn run(){bail!(helper());}`,
			},
			"src/lib.rs::run",
			"helper",
		);
	const DROPS = "macro_rules! bail { ($e:expr) => {} }";

	it.each([
		["go", "go", "::helper"],
		["r#go", "r#go", "::helper"],
		["r#go", "go", "src/lib.rs::helper"],
		["go", "r#go", "src/lib.rs::helper"],
	])(
		"is matched by a macro as it is written: %s for %s",
		async (given, asked, row) => {
			const rules = `(${asked}) => { ${DROPS} }; ($n:ident) => {};`;
			expect(
				await helpersBeside(`macro_rules! mk { ${rules} } mk!(${given});`),
			).toEqual([row]);
		},
	);

	it("defines no macro with an `r#` in front of it", async () => {
		const given = (rule: string, word: string): string =>
			`macro_rules! w { ($m:ident $n:ident $($t:tt)*) => { ${rule} } } w!(${word} bail { ($e:expr) => {} });`;
		expect(await helpersBeside(given("fn $m() {}", "r#macro_rules"))).toEqual([
			"src/lib.rs::helper",
		]);
		expect(await helpersBeside(given("$m! $n $($t)*", "macro_rules"))).toEqual([
			"::helper",
		]);
	});

	it("is the name of a type and no trait object with an `r#` in front of it", async () => {
		const source = (word: string): string =>
			`trait D{} trait U {fn go(&self);} impl U for dyn D {fn go(&self){}} fn run(x:&'static dyn D){x.go()} struct r#dyn; macro_rules! mk { ($($t:tt)*) => { impl $($t)* {fn go(&self){}} } } mk!(${word});`;
		for (const [word, row] of [
			["r#dyn", "src/lib.rs::D.go"],
			["dyn D", "::go"],
		])
			expect(
				await callsOf({ "src/lib.rs": source(word) }, "src/lib.rs::run", "go"),
			).toEqual([row]);
	});
});
