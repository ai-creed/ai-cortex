import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { Language, Parser } from "web-tree-sitter";
import { beforeAll, expect, it } from "vitest";
import { readCrates } from "../../../../src/lib/rust/cargo.js";
import {
	collectDeclarations,
	type FileDecls,
} from "../../../../src/lib/rust/declarations.js";
import {
	buildMethodIndex,
	hasTrait,
	lookupMethod,
	parameterType,
} from "../../../../src/lib/rust/methods.js";
import { substitute } from "../../../../src/lib/rust/methods/traits.js";
import { buildModules } from "../../../../src/lib/rust/modules.js";
import { parseRust } from "../../../../src/lib/rust/source.js";
import type { Ty } from "../../../../src/lib/rust/types.js";
import { cpuTimer } from "../../../helpers/cpu-time.js";
import { analyze, targets } from "../../../helpers/rust-analyze.js";

type Files = Record<string, string>;

const LIB = "src/lib.rs";

const manifest = (...dependencies: string[]): string =>
	'[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\n' +
	dependencies.map((name) => `${name} = "1"\n`).join("");

/** The outcomes of the calls to `name` in `caller` of src/lib.rs, without the file of a key of src/lib.rs. */
async function calls(
	files: Files | string,
	name: string,
	caller = "call",
): Promise<string[]> {
	const all = typeof files === "string" ? { [LIB]: files } : files;
	return targets(await analyze(all), `${LIB}::${caller}`, name).map((t) =>
		t.replace(`${LIB}::`, ""),
	);
}

const PORT = `
pub trait Port { fn send(&self); fn make() {} }
pub struct Wire;
impl Port for Wire { fn send(&self) {} }
`;

it.each([
	["dyn", "p: &dyn Port"],
	["dyn with a marker", "p: Box<dyn Port + Send>"],
	["impl", "p: impl Port"],
	["bound", "p: P"],
	["where", "p: Q"],
])("links trait receivers: %s", async (_name, parameter) => {
	const source = `${PORT}pub fn call<P: Port, Q>(${parameter}) where Q: Port { p.send(); }`;
	expect(await calls(source, "send")).toEqual(["Port.send+trait"]);
});

it("leaves a method that two bounds have unproved", async () => {
	const source = `
pub trait A { fn go(&self); }
pub trait B { fn go(&self); }
pub fn call<T: A + B>(t: T) { t.go(); }
`;
	expect(await calls(source, "go")).toEqual(["::go"]);
});

it.each([
	["Trait::method with a known type", "Port::send(&w);", "send", "Wire.send"],
	[
		"Trait::method with an unknown type",
		"Port::send(mystery());",
		"send",
		"Port.send+trait",
	],
	["qualified path", "<Wire as Port>::send(&w);", "send", "Wire.send"],
	["T::m", "P::make();", "make", "Port.make+trait"],
])("resolves a path through a trait: %s", async (_name, body, name, want) => {
	const source = `${PORT}pub fn call<P: Port>(w: Wire) { ${body} }`;
	expect(await calls(source, name)).toEqual([want]);
});

it("resolves self in a default body through the trait", async () => {
	const source =
		"pub trait Port { fn send(&self); fn a(&self) { self.send() } }";
	expect(await calls(source, "send", "Port.a")).toEqual(["Port.send+trait"]);
});

it.each([
	["imported", "use crate::ext::Loud;", "src/ext.rs::str.loud"],
	["imported as _", "use crate::ext::Loud as _;", "src/ext.rs::str.loud"],
	["repo glob", "use crate::ext::*;", "src/ext.rs::str.loud"],
	["not imported", "", "::loud"],
	["an import that does not resolve", "use crate::nope::Loud;", "::loud"],
	["only a glob from another crate", "use dep::prelude::*;", "::loud"],
])(
	"links an extension method only with the trait in scope: %s",
	async (_name, use, want) => {
		const files = {
			"Cargo.toml": manifest("dep"),
			[LIB]: `mod ext;\n${use}\npub fn call() { "x".loud(); }`,
			"src/ext.rs":
				"pub trait Loud { fn loud(&self); }\nimpl Loud for str { fn loud(&self) {} }",
		};
		expect(await calls(files, "loud")).toEqual([want]);
	},
);

it("links a blanket impl method on an outside type", async () => {
	const source = `
pub trait Shout { fn shout(&self); }
impl<T> Shout for T { fn shout(&self) {} }
pub fn call() { "x".shout(); }
`;
	expect(await calls(source, "shout")).toEqual(["T.shout"]);
});

it("does not link when the outside type may have the method", async () => {
	const source = `
pub trait Loud { fn trim(&self); }
impl Loud for str { fn trim(&self) {} }
pub fn call() { "x".trim(); }
`;
	expect(await calls(source, "trim")).toEqual(["::trim"]);
});

it("links through the std type an outside type dereferences to", async () => {
	const source = `
pub trait Loud { fn loud(&self); }
impl Loud for str { fn loud(&self) {} }
pub fn call() { String::new().loud(); }
`;
	expect(await calls(source, "loud")).toEqual(["str.loud"]);
});

const DISPLAY =
	"impl Display for Store { fn fmt(&self, _: &mut std::fmt::Formatter) -> std::fmt::Result { Ok(()) } }";
const ITERATOR =
	"impl Iterator for Store { type Item = u8; fn next(&mut self) -> Option<u8> { None } }";

it.each([
	["Display", DISPLAY, "Box", "fmt", "none"],
	["Iterator", ITERATOR, "Box", "next", "none"],
	[
		"a provided method",
		`${ITERATOR}\nimpl Store { pub fn map(&self) {} }`,
		"Box",
		"map",
		"none",
	],
	[
		"a derive",
		"impl Store { pub fn clone_from(&mut self, _s: &Store) {} }",
		"Box",
		"clone_from",
		"none",
	],
	[
		"no such trait on the pointee",
		"impl Store { pub fn map(&self) {} }",
		"Box",
		"map",
		"Store.map",
	],
	["a guard does not forward it", ITERATOR, "MutexGuard", "next", "Store.next"],
])(
	"uses a forwarded trait only when the pointee has it: %s",
	async (name, impls, pointer, method, want) => {
		const derive = name === "a derive" ? "#[derive(Clone)]\n" : "";
		const source = `
use std::{fmt::Display, sync::MutexGuard};
${derive}pub struct Store;
${impls}
pub fn call(mut p: ${pointer}<Store>) { p.${method}(); }
`;
		expect(await calls(source, method)).toEqual([want]);
	},
);

const BAR = {
	mut: "&mut self",
	ref: "&self",
	value: "self",
};

/** a.rs: Foo and its inherent methods; b.rs: the trait Bar and its impls; the caller is in lib.rs. */
const split = (
	inherent: string,
	other: string,
	parameters: string,
	body: string,
	use = "use b::Bar;",
	generics = "",
): Files => ({
	[LIB]: `mod a;\nmod b;\nuse a::Foo;\n${use}\npub fn call${generics}(${parameters}) { ${body} }`,
	"src/a.rs": `${inherent}`,
	"src/b.rs": `use crate::a::Foo;\n${other}`,
});

const foo = (methods: string, derive = ""): string =>
	`${derive}pub struct Foo;\nimpl Foo { ${methods} }`;

const barImpl = (receiver: string): string =>
	`pub trait Bar { fn bar(${receiver}); }\nimpl Bar for Foo { fn bar(${receiver}) {} }`;

const bar = (receiver: string): string => foo(`pub fn bar(${receiver}) {}`);

const BLANKET_BAR =
	"pub trait Bar { fn bar(&self); }\nimpl<T> Bar for T { fn bar(&self) {} }";

const UNKNOWN_REFERENCES = "for f in list.into_iter() { f.bar(); }";

const ITERATOR_FOO =
	"impl Iterator for Foo { type Item = u8; fn next(&mut self) -> Option<u8> { None } }";

it.each([
	[
		"&mut self and trait &self, value",
		split(bar(BAR.mut), barImpl(BAR.ref), "mut f: Foo", "f.bar();"),
		"bar",
		"src/b.rs::Foo.bar",
	],
	[
		"the same behind &mut",
		split(bar(BAR.mut), barImpl(BAR.ref), "f: &mut Foo", "f.bar();"),
		"bar",
		"src/a.rs::Foo.bar",
	],
	[
		"the same, references not known",
		split(bar(BAR.mut), barImpl(BAR.ref), "list: Vec<Foo>", UNKNOWN_REFERENCES),
		"bar",
		"::bar",
	],
	[
		"&self and trait self, value",
		split(bar(BAR.ref), barImpl(BAR.value), "f: Foo", "f.bar();"),
		"bar",
		"src/b.rs::Foo.bar",
	],
	[
		"the same behind &",
		split(bar(BAR.ref), barImpl(BAR.value), "f: &Foo", "f.bar();"),
		"bar",
		"src/a.rs::Foo.bar",
	],
	[
		"same form",
		split(bar(BAR.ref), barImpl(BAR.ref), "f: Foo", "f.bar();"),
		"bar",
		"src/a.rs::Foo.bar",
	],
	[
		"trait not in scope",
		split(bar(BAR.mut), barImpl(BAR.ref), "mut f: Foo", "f.bar();", ""),
		"bar",
		"src/a.rs::Foo.bar",
	],
	[
		"path call",
		split(bar(BAR.mut), barImpl(BAR.ref), "mut f: Foo", "Foo::bar(&mut f);"),
		"bar",
		"src/a.rs::Foo.bar",
	],
	[
		"derived std trait",
		split(
			foo("pub fn clone(&mut self) {}", "#[derive(Clone)]\n"),
			"",
			"f: Foo",
			"f.clone();",
			"",
		),
		"clone",
		"none",
	],
	[
		"provided method of a std trait",
		split(foo("pub fn map(&self) {}"), ITERATOR_FOO, "f: Foo", "f.map(g);", ""),
		"map",
		"none",
	],
	[
		"std blanket, different form",
		split(foo("pub fn into(&self) {}"), "", "f: Foo", "f.into();", ""),
		"into",
		"none",
	],
	[
		"std blanket, same form",
		split(
			foo("pub fn to_owned(&self) {}", "#[derive(Clone)]\n"),
			"",
			"f: Foo",
			"f.to_owned();",
			"",
		),
		"to_owned",
		"src/a.rs::Foo.to_owned",
	],
	[
		"repo blanket impl",
		split(bar(BAR.mut), BLANKET_BAR, "mut f: Foo", "f.bar();"),
		"bar",
		"src/b.rs::T.bar",
	],
	[
		"repo blanket impl behind &mut",
		split(bar(BAR.mut), BLANKET_BAR, "f: &mut Foo", "f.bar();"),
		"bar",
		"src/a.rs::Foo.bar",
	],
])("applies Rust's receiver order: %s", async (_name, files, method, want) => {
	expect(await calls(files, method)).toEqual([want]);
});

it.each([
	["private", "", "src/lib.rs", "src/lib.rs::m.Foo.bar"],
	["pub(super)", "pub(super)", "src/lib.rs", "src/lib.rs::b.Foo.bar"],
	["private, called in b", "", "mod b", "src/lib.rs::b.Foo.bar"],
	["pub", "pub", "src/lib.rs", "src/lib.rs::b.Foo.bar"],
])(
	"passes over a method that the call cannot see: %s",
	async (_name, visibility, where, want) => {
		const call = "pub fn call(f: Foo) { f.bar(); }";
		const inside = where === "mod b";
		const source = `
pub struct Foo;
use m::Bar;
mod m {
	pub trait Bar { fn bar(&self); }
	impl Bar for super::Foo { fn bar(&self) {} }
}
mod b {
	use super::{Foo, m::Bar};
	impl Foo { ${visibility} fn bar(&self) {} }
	${inside ? call : ""}
}
${inside ? "" : call}
`;
		const found = targets(
			await analyze({ [LIB]: source }),
			`${LIB}::${inside ? "b." : ""}call`,
			"bar",
		);
		expect(found).toEqual([want]);
	},
);

const FUTURE = `
impl std::future::Future for Foo {
	type Output = ();
	fn poll(self: std::pin::Pin<&mut Self>, _: &mut std::task::Context<'_>) -> std::task::Poll<()> { std::task::Poll::Ready(()) }
}`;

it.each([
	[
		"Iterator gives IntoIterator",
		ITERATOR_FOO,
		"into_iter(&self)",
		"x: Foo",
		"into_iter",
		"none",
	],
	[
		"not behind &",
		ITERATOR_FOO,
		"into_iter(&self)",
		"x: &Foo",
		"into_iter",
		"Foo.into_iter",
	],
	[
		"Future gives IntoFuture",
		`use std::future::IntoFuture;${FUTURE}`,
		"into_future(&self)",
		"x: Foo",
		"into_future",
		"none",
	],
	[
		"Clone gives ToOwned",
		"#[derive(Clone)]",
		"to_owned(&mut self)",
		"x: Foo",
		"to_owned",
		"none",
	],
	[
		"Error gives Display and ToString",
		`impl std::error::Error for Foo {}
impl std::fmt::Display for Foo { fn fmt(&self, _: &mut std::fmt::Formatter) -> std::fmt::Result { Ok(()) } }
impl std::fmt::Debug for Foo { fn fmt(&self, _: &mut std::fmt::Formatter) -> std::fmt::Result { Ok(()) } }`,
		"to_string(&mut self)",
		"x: Foo",
		"to_string",
		"none",
	],
	[
		"Copy gives Clone",
		"#[derive(Copy, Clone)]",
		"clone(&mut self)",
		"x: Foo",
		"clone",
		"none",
	],
	[
		"no premise, no trait",
		"",
		"into_iter(&self)",
		"x: Foo",
		"into_iter",
		"Foo.into_iter",
	],
])(
	"knows implied std traits: %s",
	async (_name, impls, inherent, parameter, method, want) => {
		const isDerive = impls.startsWith("#[");
		const source = `
${isDerive ? impls : ""}
pub struct Foo;
${isDerive ? "" : impls}
impl Foo { pub fn ${inherent} {} }
pub fn call(mut ${parameter}) { x.${method}(); }
`;
		expect(await calls(source, method)).toEqual([want]);
	},
);

const DEP_IMPL = "impl dep::Bar for Foo { fn bar(&self) {} }";

it.each([
	[
		"different forms",
		"&mut self",
		"use dep::Bar;",
		"mut f: Foo",
		"src/b.rs::Foo.bar",
	],
	["same form", "&self", "use dep::Bar;", "mut f: Foo", "src/a.rs::Foo.bar"],
	["the only method", "", "use dep::Bar;", "mut f: Foo", "src/b.rs::Foo.bar"],
	["not imported", "&mut self", "", "mut f: Foo", "src/a.rs::Foo.bar"],
	[
		"imported by another path",
		"&mut self",
		"use dep::prelude::Bar;",
		"mut f: Foo",
		"::bar",
	],
	[
		"references not known",
		"&mut self",
		"use dep::Bar;",
		"list: Vec<Foo>",
		"::bar",
	],
	[
		"a type that only an unseen impl can cover",
		"",
		"use dep::Bar;",
		"f: &&Foo",
		"::bar",
	],
])(
	"considers a repo impl of a dependency's trait: %s",
	async (_name, inherent, use, parameter, want) => {
		const body = parameter.startsWith("list") ? UNKNOWN_REFERENCES : "f.bar();";
		const files = {
			"Cargo.toml": manifest("dep"),
			...split(
				inherent ? bar(inherent) : "pub struct Foo;",
				DEP_IMPL,
				parameter,
				body,
				use,
			),
		};
		expect(await calls(files, "bar")).toEqual([want]);
	},
);

const lock = (...versions: string[]): string =>
	versions
		.map((v) => `[[package]]\nname = "anyhow"\nversion = "${v}"\n`)
		.join("");

type Unseen = {
	use?: string;
	derive?: string;
	parameter?: string;
	method?: string;
	lock?: string[];
	trait?: boolean; // baz comes only from `impl Port for Foo`
	inA?: string;
	inB?: string;
};

const CONTEXT = "use anyhow::Context;";

it.each<[string, Unseen, string]>([
	[
		"a dependency import that may be a trait",
		{ use: "use dep::Other;" },
		"::baz",
	],
	["a glob from a dependency", { use: "use dep::prelude::*;" }, "::baz"],
	[
		"the first step decides",
		{ use: "use dep::Other;", parameter: "f: &Foo" },
		"src/a.rs::Foo.baz",
	],
	[
		"a method that the repo impl of the trait does not write",
		{ use: "use dep::Bar;", inB: DEP_IMPL },
		"::baz",
	],
	["an import that does not resolve", { use: "use crate::nope::X;" }, "::baz"],
	[
		"used as a type, so not a trait",
		{ use: "use dep::Other;\nfn g(o: Other) {}" },
		"src/a.rs::Foo.baz",
	],
	[
		"a crate in the table",
		{ use: CONTEXT, lock: ["1.0.105"] },
		"src/a.rs::Foo.baz",
	],
	[
		"older and compatible",
		{ use: CONTEXT, lock: ["1.0.90"] },
		"src/a.rs::Foo.baz",
	],
	["newer than the table", { use: CONTEXT, lock: ["1.0.106"] }, "::baz"],
	["not compatible", { use: CONTEXT, lock: ["0.9.9"] }, "::baz"],
	[
		"two versions, one not compatible",
		{ use: CONTEXT, lock: ["1.0.105", "0.9.9"] },
		"::baz",
	],
	["no lock file", { use: CONTEXT }, "::baz"],
	[
		"a method of a trait in the table",
		{ use: CONTEXT, lock: ["1.0.105"], method: "context" },
		"::context",
	],
	[
		"open type, inherent method",
		{ derive: "#[derive(dep::Magic)]\n" },
		"src/a.rs::Foo.baz",
	],
	[
		"open type, trait method",
		{ derive: "#[derive(dep::Magic)]\n", trait: true },
		"::baz",
	],
	["named in a macro", { inA: "magic!(Foo);", trait: true }, "::baz"],
])(
	"an unseen candidate keeps the call unproved: %s",
	async (_name, given, want) => {
		const method = given.method ?? "baz";
		const receiver = method === "context" ? "&self" : "&self";
		const inherent = given.trait
			? ""
			: `impl Foo { pub fn ${method}(${receiver}) {} }`;
		const port = given.trait ? "use crate::a::Port;\n" : "";
		const a = `${given.derive ?? ""}pub struct Foo;\n${inherent}\n${given.inA ?? ""}\n${
			given.trait
				? "pub trait Port { fn baz(&self); }\nimpl Port for Foo { fn baz(&self) {} }"
				: ""
		}`;
		const files: Files = {
			"Cargo.toml": manifest("dep", "anyhow"),
			...split(
				a,
				given.inB ?? "",
				given.parameter ?? "f: Foo",
				`f.${method}();`,
				`${port ? "use a::Port;" : ""}\n${given.use ?? ""}`,
			),
		};
		if (given.lock) files["Cargo.lock"] = lock(...given.lock);
		expect(await calls(files, method)).toEqual([want]);
	},
);

const CLONE_FOO = `
pub struct Foo;
impl Clone for Foo { fn clone(&self) -> Foo { Foo } }
`;

it.each([
	["x: Foo", "x.clone();", "src/lib.rs::Foo.clone"],
	["x: &Foo", "x.clone();", "src/lib.rs::Foo.clone"],
	["x: &&Foo", "x.clone();", "none"],
	["x: &mut Foo", "x.clone();", "src/lib.rs::Foo.clone"],
	["list: &[&Foo]", "for x in list { x.clone(); }", "none"],
	["list: Vec<&Foo>", "for x in list { x.clone(); }", "src/lib.rs::Foo.clone"],
	["list: Vec<Foo>", "for x in list.iter() { x.clone(); }", "::clone"],
	["g: &std::sync::MutexGuard<Foo>", "g.clone();", "none"],
])("follows references: %s", async (parameter, body, want) => {
	const source = `${CLONE_FOO}pub fn call(${parameter}) { ${body} }`;
	const found = targets(
		await analyze({ [LIB]: source }),
		`${LIB}::call`,
		"clone",
	);
	expect(found).toEqual([want]);
});

const bare = (target: string): string =>
	`impl Bar for ${target} { fn bar(&self) {} }`;

const bounded = (target: string): string =>
	`impl<T: Mk> Bar for ${target} { fn bar(&self) {} }`;

it.each([
	[
		"known, impl for three references",
		"known",
		bare("&&&Foo"),
		"src/b.rs::Foo.bar",
	],
	["impl for three references", "open", bare("&&&Foo"), "::bar"],
	["impl for seven references", "open", bare("&&&&&&&Foo"), "::bar"],
	[
		"impl for references around a parameter",
		"open",
		"impl<T> Bar for &&&T { fn bar(&self) {} }",
		"::bar",
	],
	[
		"bound that holds behind four references",
		"open",
		`${bounded("T")}\nimpl Mk for &&&&Foo {}`,
		"::bar",
	],
	[
		"bound that holds at every third depth",
		"open",
		`${bounded("T")}\nimpl<T: Mk> Mk for &&&T {}\nimpl Mk for &&&Foo {}`,
		"::bar",
	],
	[
		"bound that never holds",
		"open",
		`${bounded("T")}\npub struct Other;\nimpl Mk for Other {}`,
		"src/a.rs::Foo.bar",
	],
	[
		"impl for another type",
		"open",
		`pub struct Other;\n${bare("&&&Other")}`,
		"src/a.rs::Foo.bar",
	],
	["no other candidate", "open", bare("&&&Foo"), "src/a.rs::Foo.bar"],
	[
		"the same target at every depth",
		"open",
		"impl<T> Bar for T { fn bar(&self) {} }",
		"src/b.rs::T.bar",
	],
	[
		"two bounds that ask for each other",
		"open",
		`${bounded("T")}\npub trait Mk2 {}\nimpl<T: Mk2> Mk for T {}\nimpl<T: Mk> Mk2 for T {}`,
		"src/a.rs::Foo.bar",
	],
])(
	"answers for any number of references: %s",
	async (name, how, impls, want) => {
		const inherent =
			name === "the same target at every depth"
				? "pub struct Foo;"
				: bar("&self");
		const body =
			how === "known"
				? "for x in list { x.bar(); }"
				: "for x in list.into_iter() { x.bar(); }";
		const files = split(
			inherent,
			`pub trait Bar { fn bar(&self); }\npub trait Mk {}\n${impls}`,
			"list: Vec<&&&Foo>",
			body,
			name === "no other candidate" ? "" : "use b::Bar;",
		);
		expect(await calls(files, "bar")).toEqual([want]);
	},
);

let parser: Parser;
beforeAll(async () => {
	await Parser.init();
	const require = createRequire(import.meta.url);
	parser = new Parser();
	parser.setLanguage(
		await Language.load(
			require.resolve("tree-sitter-rust/tree-sitter-rust.wasm"),
		),
	);
});

/** The method index of a crate of one file. */
function indexOf(source: string) {
	const contents = new Map([
		["Cargo.toml", manifest("dep")],
		[LIB, source],
	]);
	const decls = collectDeclarations(LIB, source, parseRust(parser, source)!);
	const files = new Map<string, FileDecls>([[LIB, decls]]);
	const graph = buildModules(
		readCrates(contents, new Set(contents.keys())),
		files,
	);
	return {
		index: buildMethodIndex(graph.files, graph),
		find: (name: string) => decls.decls.find((d) => d.name === name)!,
		scope: { file: LIB, modPath: [], locals: [] },
	};
}

it("takes unknown references in an argument as an unknown type", () => {
	const source = "pub struct Foo;\nimpl Foo { pub fn bar(&self) {} }";
	const { index, find, scope } = indexOf(source);
	const type: Ty = {
		k: "repo",
		decl: find("Foo"),
		args: [],
	};
	const receiver: Ty = {
		k: "std",
		name: "Rc",
		args: [{ k: "maybeRef", to: type }],
	};
	expect(lookupMethod(index, receiver, "bar", scope)).toEqual({
		kind: "unproved",
		names: ["bar"],
	});
	expect(lookupMethod(index, receiver, "clone", scope)).toEqual({
		kind: "outside",
	});
});

it("does not know a type when what its parameters stand for is too much", () => {
	const std = (name: string, args: Ty[]): Ty => ({ k: "std", name, args });
	const tuple = (n: number, part: Ty): Ty => std("tuple", Array(n).fill(part));
	const stands = (n: number) => new Map([["T", tuple(n, std("u8", []))]]);
	const pattern = tuple(20, parameterType("T"));
	expect(substitute(pattern, stands(5))).toEqual(
		tuple(20, tuple(5, std("u8", []))),
	);
	expect(substitute(pattern, stands(20))).toEqual({ k: "unknown" });
});

const blanket = (bound: string, receiver: string): string =>
	`impl<T: ${bound}> Bar for T { fn bar(${receiver}) {} }`;

/** b.rs: trait Bar with `receiver`, and what the case adds. */
const barTrait = (receiver: string, rest: string): string =>
	`pub trait Bar { fn bar(${receiver})${receiver === "self" ? " where Self: Sized" : ""}; }\n${rest}`;

it.each<[string, Files, string]>([
	[
		"auto trait",
		split(
			bar("&mut self"),
			barTrait("&self", blanket("Send", "&self")),
			"f: Foo",
			"f.bar();",
		),
		"::bar",
	],
	[
		"trait without methods",
		split(
			foo("pub fn bar(&self) {}", "#[derive(Default)]\n"),
			barTrait("&self", blanket("Default", "&self")),
			"f: Box<Foo>",
			"f.bar();",
		),
		"::bar",
	],
	[
		"Copy on a reference",
		split(
			bar("&self"),
			barTrait("self", blanket("Copy", "self")),
			"f: &&Foo",
			"f.bar();",
		),
		"::bar",
	],
	[
		"Copy without a derive",
		split(
			bar("&self"),
			barTrait("self", blanket("Copy", "self")),
			"f: Foo",
			"f.bar();",
		),
		"src/a.rs::Foo.bar",
	],
	[
		"dependency's trait",
		split(
			bar("&self"),
			barTrait("self", blanket("dep::Tr", "self")),
			"f: Foo",
			"f.bar();",
		),
		"::bar",
	],
	[
		"std supertrait of a repo trait",
		split(
			"pub struct Foo;",
			`use std::fmt::Display;\npub trait Port: Display { fn bar(&self); }\n${barTrait("self", blanket("Display", "self"))}`,
			"f: P",
			"f.bar();",
			"use b::{Bar, Port};",
			"<P: Port>",
		),
		"src/b.rs::T.bar",
	],
	[
		"open trait",
		split(
			bar("&self"),
			barTrait(
				"self",
				"macro_rules! each { ($t:ty) => { impl Bar for $t { fn bar(self) {} } } }\neach!(Foo);",
			),
			"f: Foo",
			"f.bar();",
		),
		"::bar",
	],
	[
		"macro in an impl block",
		split(
			"pub struct Foo;\nimpl Foo { delegate! { to self.0 { fn bar(self); } } }",
			barTrait("&self", "impl Bar for Foo { fn bar(&self) {} }"),
			"f: Foo",
			"f.bar();",
		),
		"::bar",
	],
	[
		"impl under cfg",
		split(
			bar("&self"),
			barTrait("self", "#[cfg(windows)]\nimpl Bar for Foo { fn bar(self) {} }"),
			"f: Foo",
			"f.bar();",
		),
		"::bar",
	],
	[
		"the only method, under cfg",
		split(
			"pub struct Foo;",
			barTrait("self", "#[cfg(windows)]\nimpl Bar for Foo { fn bar(self) {} }"),
			"f: Foo",
			"f.bar();",
		),
		"src/b.rs::Foo.bar",
	],
	[
		"bounded inherent impl",
		split(
			"pub struct Foo;\npub struct W<T>(T);\nimpl<T: Copy> W<T> { pub fn bar(self) {} }",
			`use crate::a::W;\n${barTrait("&self", "impl<T> Bar for W<T> { fn bar(&self) {} }")}`,
			"f: W<Foo>",
			"f.bar();",
			"use a::W;\nuse b::Bar;",
		),
		"src/b.rs::W.bar",
	],
	[
		"derive on a generic type",
		split(
			"pub struct Foo;\n#[derive(Clone)]\npub struct W<T>(T);\nimpl<T> W<T> { pub fn bar(&self) {} }",
			barTrait("self", blanket("Clone", "self")),
			"f: W<Foo>",
			"f.bar();",
			"use a::W;\nuse b::Bar;",
		),
		"src/a.rs::W.bar",
	],
])("rules a trait out only with a proof: %s", async (_name, files, want) => {
	const all = { "Cargo.toml": manifest("dep"), ...files };
	expect(await calls(all, "bar")).toEqual([want]);
});

const FMT = "&mut std::fmt::Formatter<'_>";

it.each<[string, string, string, string]>([
	[
		"impl of a generic std trait beside another",
		`pub struct Foo;\npub struct A;\npub struct B;
impl Into<A> for Foo { fn into(self) -> A { A } }
impl From<Foo> for B { fn from(_: Foo) -> B { B } }
pub fn call(f: Foo) { let b: B = f.into(); }`,
		"into",
		"::into",
	],
	[
		"methods of a dyn type",
		`pub trait Port {}
impl dyn Port { pub fn bar(&self) {} }
pub trait Bar { fn bar(&self); }
impl<T: ?Sized> Bar for T { fn bar(&self) {} }
pub fn call(p: &(dyn Port + 'static)) { p.bar(); }`,
		"bar",
		"Port.bar",
	],
	[
		"std methods of a dyn type",
		`use std::any::Any;
pub trait Two { fn downcast_ref(&self); }
impl<T: ?Sized> Two for T { fn downcast_ref(&self) {} }
pub fn call(e: &(dyn Any + 'static)) { e.downcast_ref(); }`,
		"downcast_ref",
		"::downcast_ref",
	],
	[
		"parameter with Deref",
		`use std::ops::Deref;
pub struct Foo;
impl Foo { pub fn hit(&self) {} }
pub fn call<P: Deref<Target = Foo>>(p: P) { p.hit(); }`,
		"hit",
		"Foo.hit",
	],
	[
		"parameter with Deref, target not written",
		`use std::ops::Deref;
pub struct Foo;
impl Foo { pub fn hit(&self) {} }
pub fn call<P: Deref>(p: P) { p.hit(); }`,
		"hit",
		"::hit",
	],
	[
		"bound from a dependency",
		`pub struct Foo;
impl Foo { pub fn hit(&self) {} }
pub fn call<P: dep::Tr>(p: P) { p.hit(); }`,
		"hit",
		"::hit",
	],
	[
		"std type, a repo method has the name",
		`pub struct Foo;
impl Foo { pub fn len(&self) {} }
pub fn call(v: Vec<Foo>) { v.len(); }`,
		"len",
		"none",
	],
])("finds every candidate: %s", async (_name, source, method, want) => {
	const files = { "Cargo.toml": manifest("dep"), [LIB]: source };
	expect(await calls(files, method)).toEqual([want]);
});

type Certain = {
	a?: string;
	b?: string;
	c?: string; // in place of the trait Two
	lib: string; // the caller and what it imports
};

const TWO = "pub trait Two { fn bar(&self); }";
const two = (receiver: string): string =>
	`pub trait Two { fn bar(${receiver}); }\nimpl<T: ?Sized> Two for T { fn bar(${receiver}) {} }`;

const FOO_REF = bar("&self");
const BAR_VALUE = "pub trait Bar { fn bar(self) where Self: Sized; }";
const BAR_REF = "pub trait Bar { fn bar(&self); }";

const caller = (
	parameters: string,
	body: string,
	use = "use b::Bar;\nuse c::Two;",
): string => `use a::Foo;\n${use}\npub fn call(${parameters}) { ${body} }`;

it.each<[string, Certain, string, string]>([
	[
		"bound with arguments",
		{
			a: FOO_REF,
			b: `${BAR_VALUE}\nimpl<T: Into<String>> Bar for T { fn bar(self) {} }`,
			lib: caller("f: Foo", "f.bar();"),
		},
		"bar",
		"::bar",
	],
	[
		"std type named like a trait",
		{
			a: `${foo("pub fn source(&mut self) {}")}
impl std::fmt::Display for Foo { fn fmt(&self, _: ${FMT}) -> std::fmt::Result { Ok(()) } }
impl std::fmt::Debug for Foo { fn fmt(&self, _: ${FMT}) -> std::fmt::Result { Ok(()) } }
impl std::error::Error for Foo { fn source(&self) -> Option<&(dyn std::error::Error + 'static)> { None } }`,
			lib: caller("mut f: Foo", "f.source();", "use std::io::Error;"),
		},
		"source",
		"src/a.rs::Foo.source#1",
	],
	[
		"unknown type argument",
		{
			a: "pub struct Foo;",
			b: "pub trait Join { fn join(&self); }\nimpl Join for Vec<crate::a::Foo> { fn join(&self) {} }",
			lib: caller("", "let v: Vec<_> = mystery(); v.join();", "use b::Join;"),
		},
		"join",
		"::join",
	],
	[
		"array length",
		{
			b: `${BAR_VALUE}\nimpl Bar for [u8; 4] { fn bar(self) {} }`,
			c: two("&self"),
			lib: caller("a: [u8; 8]", "a.bar();"),
		},
		"bar",
		"::bar",
	],
	[
		"dyn with another bound",
		{
			a: "pub trait Port {}\nimpl dyn Port { pub fn bar(&self) {} }",
			c: two("&self"),
			lib: "use c::Two;\nuse a::Port;\npub fn call(x: &(dyn Port + Send + 'static)) { x.bar(); }",
		},
		"bar",
		"src/c.rs::T.bar",
	],
	[
		"unsized parameter",
		{
			b: "pub trait Port { fn bar(&mut self); }",
			c: "pub trait Two { fn bar(&self); }\nimpl<T: crate::b::Port> Two for T { fn bar(&self) {} }",
			lib: "use b::Port;\nuse c::Two;\npub fn call<P: Port + ?Sized>(mut x: Box<P>) { x.bar(); }",
		},
		"bar",
		"src/b.rs::Port.bar+trait",
	],
	[
		"unsized struct",
		{
			a: "pub struct Name(str);\nimpl Name { pub fn bar(&mut self) {} }",
			b: "pub trait Port {}\nimpl Port for crate::a::Name {}",
			c: "pub trait Two { fn bar(&self); }\nimpl<T: crate::b::Port> Two for T { fn bar(&self) {} }",
			lib: "use a::Name;\nuse c::Two;\npub fn call(mut x: Box<Name>) { x.bar(); }",
		},
		"bar",
		"src/a.rs::Name.bar",
	],
	[
		"impl under cfg as a reason",
		{
			a: `${FOO_REF}\n#[cfg(windows)]\nimpl Clone for Foo { fn clone(&self) -> Foo { Foo } }`,
			b: `${BAR_VALUE}\nimpl<T: Clone> Bar for T { fn bar(self) {} }`,
			lib: caller("f: Foo", "f.bar();"),
		},
		"bar",
		"::bar",
	],
	[
		"Deref under cfg",
		{
			a: `pub struct Foo;\npub struct A;\nimpl A { pub fn bar(&self) {} }
#[cfg(windows)]
impl std::ops::Deref for Foo { type Target = A; fn deref(&self) -> &A { &A } }`,
			lib: caller("f: Foo", "f.bar();", ""),
		},
		"bar",
		"::bar",
	],
	[
		"condition on the Deref target",
		{
			b: "pub trait Port { fn to_string(&self); }",
			lib: "use std::ops::Deref;\nuse b::Port;\npub fn call<P: Deref>(p: P) where P::Target: Port { p.to_string(); }",
		},
		"to_string",
		"::to_string",
	],
	[
		"std impl for a dyn type",
		{
			b: `${BAR_REF}\nimpl<T: std::fmt::Debug + ?Sized> Bar for T { fn bar(&self) {} }`,
			c: two("&mut self"),
			lib: "use b::Bar;\nuse c::Two;\npub fn call(x: &(dyn std::any::Any + 'static)) { x.bar(); }",
		},
		"bar",
		"::bar",
	],
	[
		"const argument",
		{
			a: "pub struct Buf<const N: usize>;\nimpl<const N: usize> Buf<N> { pub fn bar(&self) {} }",
			b: `${BAR_VALUE}\nimpl Bar for crate::a::Buf<8> { fn bar(self) {} }`,
			lib: "use a::Buf;\nuse b::Bar;\npub fn call(x: Buf<4>) { x.bar(); }",
		},
		"bar",
		"::bar",
	],
	[
		"Deref for one type argument",
		{
			a: `pub struct Foo;\npub struct Name;\npub struct A;\npub struct B;\npub struct G<T>(T);
impl Foo { pub fn hit(&self) {} }
impl Name { pub fn hit(&self) {} }
impl std::ops::Deref for G<A> { type Target = Foo; fn deref(&self) -> &Foo { &Foo } }
impl std::ops::Deref for G<B> { type Target = Name; fn deref(&self) -> &Name { &Name } }`,
			lib: "use a::{B, G};\npub fn call(g: G<B>) { g.hit(); }",
		},
		"hit",
		"src/a.rs::Name.hit",
	],
	[
		"Deref with an unknown type argument",
		{
			a: `pub struct Foo;\npub struct Name;\npub struct A;\npub struct B;\npub struct G<T>(T);
impl Foo { pub fn hit(&self) {} }
impl Name { pub fn hit(&self) {} }
impl std::ops::Deref for G<A> { type Target = Foo; fn deref(&self) -> &Foo { &Foo } }
impl std::ops::Deref for G<B> { type Target = Name; fn deref(&self) -> &Name { &Name } }`,
			lib: "use a::G;\npub fn call() { let g: G<_> = mystery(); g.hit(); }",
		},
		"hit",
		"::hit",
	],
	[
		"bound on an unknown type",
		{
			a: FOO_REF,
			b: `${BAR_VALUE}
pub trait Port { type Out; }
pub trait Show {}
impl Port for crate::a::Foo { type Out = crate::nope::Thing; }
impl<T: Port> Bar for T where T::Out: Show { fn bar(self) {} }`,
			lib: caller("f: Foo", "f.bar();", "use b::Bar;"),
		},
		"bar",
		"::bar",
	],
	[
		"number without a suffix",
		{
			b: "pub trait Show { fn show(&self); }\nimpl Show for i32 { fn show(&self) {} }\nimpl Show for u64 { fn show(&self) {} }",
			lib: "use b::Show;\nfn takes_u64(_: u64) {}\npub fn call() { let x = 5; takes_u64(x); x.show(); }",
		},
		"show",
		"::show",
	],
	[
		"condition on a reference",
		{
			b: "pub trait Port { fn bar(&mut self); }",
			c: "pub trait Bar { fn bar(self) where Self: Sized; }",
			lib: "use b::Port;\nuse c::Bar;\npub fn call<P: Port>(x: P) where for<'a> &'a P: Bar { x.bar(); }",
		},
		"bar",
		"::bar",
	],
])(
	"takes a fact as certain only with a proof: %s",
	async (_name, given, method, want) => {
		const files = {
			[LIB]: `mod a;\nmod b;\nmod c;\n${given.lib}`,
			"src/a.rs": given.a ?? "pub struct Foo;",
			"src/b.rs": `use crate::a::Foo;\n${given.b ?? BAR_REF}`,
			"src/c.rs": given.c ?? TWO,
		};
		expect(await calls(files, method)).toEqual([want]);
	},
);

it("takes a fact as certain only with a proof: Self in a default body", async () => {
	const source = `
pub trait Port {
	fn bar(&mut self);
	fn call(mut self: Box<Self>) { self.bar(); }
}
pub trait Two { fn bar(&self); }
impl<T: Port> Two for T { fn bar(&self) {} }
`;
	expect(await calls(source, "bar", "Port.call")).toEqual(["Port.bar+trait"]);
});

type MethodCases = {
	callers: string[];
	bodies: string[];
	cases: Array<[number, number, string, string, string]>;
};

it("matches rustc or stays unproved, case by case", async () => {
	const fixture = new URL(
		"../../../fixtures/rust-method-cases.json",
		import.meta.url,
	);
	const { callers, bodies, cases } = JSON.parse(
		await readFile(fixture, "utf8"),
	) as MethodCases;
	const files: Files = {
		"Cargo.toml": manifest("dep"),
		[LIB]: cases.map((_, n) => `mod c${n};`).join("\n"),
	};
	cases.forEach(([caller, body], n) => {
		files[`src/c${n}/mod.rs`] = callers[caller];
		files[`src/c${n}/b.rs`] = bodies[body];
	});
	const analysis = await analyze(files);
	const callsFrom = new Map<string, typeof analysis.calls>();
	for (const call of analysis.calls) {
		const own = callsFrom.get(call.from);
		if (own) own.push(call);
		else callsFrom.set(call.from, [call]);
	}
	const refsFrom = new Map<string, NonNullable<typeof analysis.refs>>();
	for (const ref of analysis.refs ?? []) {
		const from = ref.from ?? "";
		const own = refsFrom.get(from);
		if (own) own.push(ref);
		else refsFrom.set(from, [ref]);
	}
	const outcomes = (n: number, name: string): string[] => {
		const caller = `src/c${n}/mod.rs::call`;
		const own = {
			...analysis,
			calls: callsFrom.get(caller) ?? [],
			refs: refsFrom.get(caller) ?? [],
		};
		const traits = new Set(
			[...bodies[cases[n][1]].matchAll(/\btrait\s+(\w+)/gu)].map((m) => m[1]),
		);
		const all = targets(own, caller, name);
		// `list.into_iter()` is a call of the same name, before the one of the case.
		const loops =
			name === "into_iter" &&
			callers[cases[n][0]].includes("in list.into_iter()");
		return (loops && all.length === 2 ? all.slice(1) : all).map((target) => {
			const plain = target.replace(/(#\d+)?(\+trait)?$/u, "");
			const [, file, key] = /^src\/c\d+\/(mod|b)\.rs::(.*)$/u.exec(plain) ?? [];
			if (!file) return plain;
			// A key of an `impl` in an inline module starts with the module.
			if (file === "mod")
				return `mod.rs::${key.split(".").slice(-2).join(".")}`;
			const [container] = key.split(".").slice(-2);
			return traits.has(container) ? `b.rs::${key}` : "b.rs";
		});
	};
	const found = cases.map((c, n) => outcomes(n, c[2]));
	const wrong = cases.flatMap((c, n) =>
		found[n].length === 1 && found[n][0] === c[4]
			? []
			: [{ n, rustc: c[3], want: c[4], got: found[n].join() }],
	);
	expect(wrong).toEqual([]);
	expect(cases.filter((c) => c[4] !== c[3] && !c[4].startsWith("::"))).toEqual(
		[],
	);
}, 120_000);

it("keeps a call through another crate's wrapper unproved", async () => {
	const files = {
		"Cargo.toml": manifest("parking_lot"),
		[LIB]: `
pub struct Store;
impl Store { pub fn hit(&self) {} }
pub fn call(g: parking_lot::MutexGuard<Store>) { g.hit(); g.unlock_fair(); }`,
	};
	const analysis = await analyze(files);
	expect(targets(analysis, `${LIB}::call`, "hit")).toEqual(["::hit"]);
	expect(targets(analysis, `${LIB}::call`, "unlock_fair")).toEqual(["none"]);
});

const DERIVE_CLONE = "#[derive(Clone)] pub struct A;";

it.each([
	["derived std trait", DERIVE_CLONE, "a.clone()", "clone", "none"],
	[
		"implemented std trait",
		"pub struct A;\nimpl Iterator for A { type Item = u8; fn next(&mut self) -> Option<u8> { None } }",
		"a.count()",
		"count",
		"none",
	],
	["std blanket", "pub struct A;", "a.to_string()", "to_string", "none"],
	["underived std trait", "pub struct A;", "a.clone()", "clone", "::clone"],
	[
		"third-party derive",
		"#[derive(Parser)] pub struct A;",
		"a.update_from(x)",
		"update_from",
		"::update_from",
	],
	[
		"third-party derive, associated",
		"#[derive(Parser)] pub struct A;",
		"A::parse()",
		"parse",
		"::parse",
	],
])("decides a missing method: %s", async (_name, items, body, method, want) => {
	const source = `${items}
pub struct Z;
impl Z { pub fn clone(&self) {} pub fn count(&self) {} pub fn to_string(&self) {} pub fn update_from(&self) {} pub fn parse() {} }
pub fn call(mut a: A) { ${body}; }`;
	expect(await calls(source, method)).toEqual([want]);
});

it.each([
	["repo type", "struct A;", "a: A", "a.nope()", "nope", "::nope"],
	[
		"repo type in a pointer",
		"struct A;",
		"a: std::rc::Rc<A>",
		"a.nope()",
		"nope",
		"::nope",
	],
	["repo type, associated", "struct A;", "", "A::nope()", "nope", "::nope"],
	["underived std trait", "struct A;", "a: A", "a.clone()", "clone", "::clone"],
	[
		"third-party derive",
		"#[derive(Parser)] struct A;",
		"mut a: A",
		"a.update_from(x)",
		"update_from",
		"::update_from",
	],
	[
		"third-party derive, associated",
		"#[derive(Parser)] struct A;",
		"",
		"A::parse()",
		"parse",
		"::parse",
	],
	[
		"dependency's trait in scope",
		"use anyhow::Context; struct A;",
		"a: A",
		"a.context(1)",
		"context",
		"::context",
	],
	[
		"dependency's trait, implemented",
		"use serde::Serializer; struct A; impl Serializer for A {}",
		"a: A",
		"a.collect_str(x)",
		"collect_str",
		"::collect_str",
	],
	[
		"Deref to a type of another crate",
		"struct A; impl std::ops::Deref for A { type Target = dep::Conn; }",
		"a: A",
		"a.query()",
		"query",
		"::query",
	],
	[
		"parameter with a repo trait",
		"trait Port {}",
		"<P: Port>(p: P)",
		"p.nope()",
		"nope",
		"::nope",
	],
	[
		"dyn with a repo trait",
		"trait Port {}",
		"p: &dyn Port",
		"p.nope()",
		"nope",
		"::nope",
	],
	["derived std trait", DERIVE_CLONE, "a: A", "a.clone()", "clone", "none"],
	["std blanket", "struct A;", "a: A", "a.to_string()", "to_string", "none"],
	["std type", "", "v: Vec<u8>", "v.nope()", "nope", "none"],
	[
		"parameter with a std trait",
		"",
		"<P: Iterator>(p: P)",
		"p.nope()",
		"nope",
		"none",
	],
	["type of another crate", "", "c: dep::Conn", "c.query()", "query", "none"],
	["unknown type", "", "", "mystery().query()", "query", "none"],
	[
		"unknown type, the name is in a macro body",
		"macro_rules! g { () => { fn query(&self) {} } }",
		"",
		"mystery().query()",
		"query",
		"::query",
	],
])(
	"decides a missing method that has no namesake: %s",
	async (_name, items, parameter, body, method, want) => {
		const files = {
			"Cargo.toml": manifest("dep", "anyhow", "serde"),
			[LIB]: `${items}\npub fn call${parameter.startsWith("<") ? parameter : `(${parameter})`} { ${body}; }`,
		};
		expect(await calls(files, method)).toEqual([want]);
	},
);

it("writes one trait_impls row per trait for fmt", async () => {
	const source = `
use std::fmt::{Debug, Display};
pub struct X;
impl Display for X { fn fmt(&self, _: ${FMT}) -> std::fmt::Result { Ok(()) } }
impl Debug for X { fn fmt(&self, _: ${FMT}) -> std::fmt::Result { Ok(()) } }
`;
	const { traitImpls } = await analyze({ [LIB]: source });
	expect(traitImpls).toEqual([
		{ methodKey: `${LIB}::X.fmt`, methodDef: 1, traitName: "Display" },
		{ methodKey: `${LIB}::X.fmt`, methodDef: 2, traitName: "Debug" },
	]);
});

it("links an impl method to its repo trait method", async () => {
	const { traitImpls } = await analyze({ [LIB]: PORT });
	expect(traitImpls).toEqual([
		{
			methodKey: `${LIB}::Wire.send`,
			traitName: "Port",
			traitMethodKey: `${LIB}::Port.send`,
		},
	]);
});

it("keeps a call on a supertrait of std unproved when a repo impl writes it", async () => {
	const source = `${CLONE_FOO}
pub trait El: Clone {}
impl El for Foo {}
pub fn call<E: El>(e: &E) { e.clone(); }
`;
	expect(await calls(source, "clone")).toEqual(["::clone"]);
});

it.each([
	["comes from Clone", "#[derive(Clone)]", "", "Foo.hit"],
	[
		"is written by the repo",
		"",
		"impl ToOwned for Foo { type Owned = Bar; fn to_owned(&self) -> Bar { Bar } }",
		"::hit",
	],
])(
	"types what a Cow owns only when ToOwned %s",
	async (_name, derive, impl, want) => {
		const source = `
use std::borrow::Cow;
${derive}
pub struct Foo;
pub struct Bar;
impl Foo { pub fn hit(&self) {} }
impl Bar { pub fn hit(&self) {} }
${impl}
pub fn call(c: Cow<Foo>) { c.into_owned().hit(); }
`;
		expect(await calls(source, "hit")).toEqual([want]);
	},
);

it.each([
	["thread_local!", "thread_local! { static X: u8 = 0; }", "Foo.baz"],
	["compile_error!", 'compile_error!("no");', "Foo.baz"],
	[
		"a macro that imports nothing",
		"macro_rules! mk { () => { fn made() {} } }\nmk!();",
		"Foo.baz",
	],
	["include!", 'include!("other.rs");', "::baz"],
	[
		"a macro that writes use",
		"macro_rules! mk { () => { use dep::Ext; } }\nmk!();",
		"::baz",
	],
	["a macro of a dependency", "dep::mk!();", "::baz"],
])(
	"opens a module to unseen imports only for a macro that may bring one: %s",
	async (_name, item, want) => {
		const files = {
			"Cargo.toml": manifest("dep"),
			[LIB]: `${item}\npub struct Foo;\nimpl Foo { pub fn baz(&self) {} }\npub fn call(f: Foo) { f.baz(); }`,
		};
		expect(await calls(files, "baz")).toEqual([want]);
	},
);

it.each([
	["a call under it", "#[cfg(test)]", "src/ext.rs::Foo.loud"],
	["a call that is not", "", "::loud"],
])(
	"compares the cfg of an import with that of the call: %s",
	async (_name, cfg, want) => {
		// The trait's `&self` method comes before the inherent `&mut self` one, if the trait is certainly in scope.
		const source = `
mod ext;
pub struct Foo;
impl Foo { pub fn loud(&mut self) {} }
#[cfg(test)]
use crate::ext::Loud;
${cfg}
mod tests {
	use super::*;
	fn call(mut f: Foo) { f.loud(); }
}
`;
		const files = {
			[LIB]: source,
			"src/ext.rs":
				"pub trait Loud { fn loud(&self); }\nimpl Loud for crate::Foo { fn loud(&self) {} }",
		};
		const found = targets(await analyze(files), `${LIB}::tests.call`, "loud");
		expect(found).toEqual([want]);
	},
);

it("does not take a type of a body for a repo type of its name", async () => {
	const source = `
pub struct Foo;
impl Foo { pub fn hit(&self) {} }
pub fn other() { struct Foo; impl Foo { fn hit(&self) {} } }
pub fn call(f: Foo) { f.hit(); }
`;
	expect(await calls(source, "hit")).toEqual(["Foo.hit"]);
});

it.each([
	["a supertrait of a dependency", "pub trait Port: dep::Sz {}", "maybe"],
	["only repo bounds", "pub trait Port {}", "no"],
])("knows whether a parameter has a size with %s", (_name, source, want) => {
	const { index, find, scope } = indexOf(source);
	const type: Ty = {
		k: "bound",
		traits: [find("Port")],
		outside: [],
		dyn: false,
		sized: false,
		target: null,
	};
	const sized = {
		trait: { path: ["std", "marker", "Sized"] },
		args: false,
	};
	expect(hasTrait(index, type, sized, scope)).toBe(want);
});

it.each([
	[
		"a std trait's function on a type parameter",
		`pub trait Extension: Default {}
#[cfg(unix)]
pub struct Cache<W>(W);
#[cfg(windows)]
pub struct Cache<W>(W, W);
impl<W: Extension> Default for Cache<W> { fn default() -> Self { todo!() } }
pub fn call<T: Extension>() { T::default(); }`,
		"default",
		"::default",
	],
	[
		"try_from that std may give through From",
		`pub struct Text;
impl From<String> for Text { fn from(_: String) -> Text { Text } }
impl TryFrom<u8> for Text { type Error = (); fn try_from(_: u8) -> Result<Text, ()> { Ok(Text) } }
pub fn call(s: String) { Text::try_from(s); }`,
		"try_from",
		"::try_from",
	],
])("does not link %s", async (_name, source, method, want) => {
	expect(await calls(source, method)).toEqual([want]);
});

it.each([
	[
		"a path from outside that may be the trait of a repo impl",
		`use dep::event::*;
pub struct Config;
impl Default for Config { fn default() -> Self { Config } }
pub fn take(_: Config) {}
pub fn call() { take(Default::default()); }`,
		"default",
		["::default"],
	],
	[
		"a trait function past an impl whose trait did not resolve",
		`use core::borrow::BorrowMut;
pub struct Buf([u32; 2]);
macro_rules! imports { () => { use crate::Buf as Other; }; }
imports!();
impl BorrowMut<[u32]> for Buf { fn borrow_mut(&mut self) -> &mut [u32] { &mut self.0 } }
mod tests {
	use std::borrow::BorrowMut;
	pub fn call(mut a: super::Buf) { BorrowMut::<[u32]>::borrow_mut(&mut a); }
}`,
		"borrow_mut",
		["::borrow_mut"],
	],
])("does not call %s outside", async (_name, source, method, want) => {
	const caller = source.includes("mod tests") ? "tests.call" : "call";
	expect(await calls(source, method, caller)).toEqual(want);
});

// `Store` and `Other` both have `hit`, so a call on a result of an unknown type stays unproved.
const DECLARED = `
pub struct Store;
impl Store { pub fn hit(&self) {} }
pub struct Other;
impl Other { pub fn hit(&self) {} }
pub trait Whisper { fn start(&self) {} }
`;

it.each([
	[
		"a dyn receiver",
		`trait Fake { fn whisper(&self) -> &dyn Whisper; }
pub fn call(fake: &dyn Fake) { fake.whisper().start(); }`,
		"start",
		"Whisper.start+trait",
	],
	[
		"a bounded receiver",
		`trait Fake { fn whisper(&self) -> &dyn Whisper; }
pub fn call<F: Fake>(fake: F) { fake.whisper().start(); }`,
		"start",
		"Whisper.start+trait",
	],
	[
		"a default body",
		`trait Fake { fn store(&self) -> Store { Store } }
pub struct Wire;
impl Fake for Wire {}
pub fn call(w: Wire) { w.store().hit(); }`,
		"hit",
		"Store.hit",
	],
	[
		"impl Trait",
		`trait Fake { fn whisper(&self) -> impl Whisper; }
pub fn call<F: Fake>(fake: F) { fake.whisper().start(); }`,
		"start",
		"Whisper.start+trait",
	],
	[
		"Self of a repo type",
		`trait Fake { fn me(&self) -> &Self { self } }
impl Fake for Store {}
pub fn call(s: Store) { s.me().hit(); }`,
		"hit",
		"Store.hit",
	],
	[
		"Self of a dyn type",
		`trait Fake { fn me(&self) -> Option<&Self>; fn go(&self) {} }
pub fn call(f: &dyn Fake) { f.me().unwrap().go(); }`,
		"go",
		"Fake.go+trait",
	],
	[
		"Self of T::make",
		`trait Fake { fn make() -> Self; fn go(&self) {} }
pub fn call<F: Fake>() { F::make().go(); }`,
		"go",
		"Fake.go+trait",
	],
	[
		"Self of a parameter passed to Trait::method",
		`trait Fake { fn me(&self) -> &Self; fn go(&self) {} }
pub fn call<F: Fake>(f: F) { Fake::me(&f).go(); }`,
		"go",
		"Fake.go+trait",
	],
	[
		"a turbofish",
		`trait Fake { fn pick<T>(&self) -> T; }
pub fn call<F: Fake>(f: F) { f.pick::<Store>().hit(); }`,
		"hit",
		"Store.hit",
	],
	[
		"a name of the trait's module",
		`mod inner {
	pub struct Thing;
	impl Thing { pub fn hit(&self) {} }
	pub trait Fake { fn thing(&self) -> Thing; }
}
pub struct Thing;
impl Thing { pub fn hit(&self) {} }
pub fn call(f: &dyn inner::Fake) { f.thing().hit(); }`,
		"hit",
		"inner.Thing.hit",
	],
	[
		"a type parameter of the method",
		`trait Fake { fn pick<Store>(&self) -> Store; }
pub fn call<F: Fake>(f: F) { f.pick().hit(); }`,
		"hit",
		"::hit",
	],
	[
		"a type parameter of the trait",
		`trait Fake<Store> { fn get(&self) -> Store; }
pub fn call(f: &dyn Fake<Other>) { f.get().hit(); }`,
		"hit",
		"::hit",
	],
	[
		"a type parameter of the trait in a parameter",
		`trait Fake<Store> { fn each(&self, f: fn(Store)) {} }
pub fn call(f: &dyn Fake<Other>) { f.each(|x| { x.hit(); }); }`,
		"hit",
		"::hit",
	],
	[
		"an associated type",
		`trait Fake { type Out; fn get(&self) -> Self::Out; }
pub fn call<F: Fake>(f: F) { f.get().hit(); }`,
		"hit",
		"::hit",
	],
	[
		"Self without a receiver",
		`trait Fake { fn make() -> Self; fn go(&self) {} }
impl Fake for Store { fn make() -> Self { Store } }
pub struct Wire;
impl Wire { fn go(&self) {} }
pub fn call() { Fake::make().go(); }`,
		"go",
		"::go",
	],
	[
		"Self behind references that are not known",
		`trait Fake { fn me(&self) -> &Self { self } }
impl Fake for Store {}
pub fn call(list: Vec<Store>) { for s in list.into_iter() { s.me().hit(); } }`,
		"hit",
		"::hit",
	],
])(
	"reads the result of a declared method: %s",
	async (_name, body, name, want) => {
		expect(await calls(`${DECLARED}${body}`, name)).toEqual([want]);
	},
);

it("reads Self in a declared result anew for each receiver", async () => {
	const source = `${DECLARED}
trait Fake { fn me(&self) -> &Self { self } }
impl Fake for Store {}
impl Fake for Other {}
pub fn call(s: Store, o: Other) { s.me().hit(); o.me().hit(); }
`;
	expect(await calls(source, "hit")).toEqual(["Store.hit", "Other.hit"]);
});

it("leaves Self unknown when the receiver of a declared method may be a reference or not", async () => {
	// With `Store: dep::Marker` the call takes `self` as `Store`, and without it as `&Store`.
	const source = `
pub struct Store;
pub trait Dup: Sized { fn dup(self) -> Self { self } }
impl<T: dep::Marker> Dup for T {}
impl Dup for &Store {}
pub trait Go { fn go(self); }
impl Go for Store { fn go(self) {} }
impl Go for &Store { fn go(self) {} }
pub fn call(s: Store) { s.dup().go(); }
`;
	const files = { [LIB]: source, "Cargo.toml": manifest("dep") };
	expect(await calls(files, "dup")).toEqual(["Dup.dup"]);
	expect(await calls(files, "go")).toEqual(["::go"]);
});

const TWO_GO = `
pub struct A;
pub struct B;
impl A { pub fn go(&self) {} }
impl B { pub fn go(&self) {} }
`;

it.each([
	["a bound of a type parameter", "fn with<F: FnOnce(&Self)>(&self, f: F) {}"],
	["a where clause", "fn with<F>(&self, f: F) where F: FnOnce(&Self) {}"],
])("reads Self anew from %s", async (_name, method) => {
	const source = `${TWO_GO}
pub trait With { ${method} }
impl With for A {}
impl With for B {}
pub fn call() { A.with(|x| x.go()); B.with(|x| x.go()); }
pub fn swapped() { B.with(|x| x.go()); A.with(|x| x.go()); }
pub fn paths() { With::with(&A, |x| x.go()); <B as With>::with(&B, |x| x.go()); }
`;
	expect(await calls(source, "go")).toEqual(["A.go", "B.go"]);
	expect(await calls(source, "go", "swapped")).toEqual(["B.go", "A.go"]);
	// Without a receiver in the path, the argument that decides `Self` is read only after the closure.
	expect(await calls(source, "go", "paths")).toEqual(["::go", "B.go"]);
});

const SHOUT = `
pub struct Foo;
impl Foo { pub fn go(&self) {} }
pub trait Shout { fn go(&self) {} }
impl<T> Shout for T {}
`;

it.each([
	["a reference to a type of another crate", "c: &dep::Conn", "c.go();"],
	[
		"a reference to an unknown value",
		"",
		"let y = mystery(); let r = &y; r.go();",
	],
	["a pointer behind a reference", "c: &Box<dep::Conn>", "c.go();"],
])("leaves a blanket method unproved on %s", async (_name, parameter, body) => {
	const files = {
		[LIB]: `${SHOUT}pub fn call(${parameter}) { ${body} }`,
		"Cargo.toml": manifest("dep"),
	};
	expect(await calls(files, "go")).toEqual(["::go"]);
});

const REFS = `
pub struct Foo;
impl Foo { pub fn go() {} }
pub trait Port { fn go() {} fn send(&self); }
impl Port for Foo { fn go() {} fn send(&self) {} }
`;

it.each([
	[
		"Self in an impl for a reference",
		"impl Port for &Foo { fn send(&self) { Self::go(); } }",
		"Port.go",
	],
	[
		"a reference type written in angle brackets",
		"impl Port for &Foo { fn send(&self) {} }\nfn send() { <&Foo>::go(); }",
		"Port.go",
	],
	[
		"an alias of a reference type",
		"type R = &'static Foo;\nimpl Port for &Foo { fn send(&self) {} }\nfn send() { R::go(); }",
		"Port.go",
	],
])("does not dereference in a path call: %s", async (_name, rest, want) => {
	const caller = rest.includes("fn send() {") ? "send" : "Foo.send";
	const all = await analyze({ [LIB]: `${REFS}${rest}` });
	const from = caller === "send" ? "send" : caller;
	expect(
		targets(all, `${LIB}::${from}`, "go").map((t) => t.replace(`${LIB}::`, "")),
	).toContain(want);
});

it("runs the impl of the type behind a reference for Self::name of a blanket impl", async () => {
	const source = `
pub trait Port { fn go(&self) {} fn send(&self); }
impl<T: Port> Port for &T { fn go(&self) {} fn send(&self) { Self::go(self) } }
`;
	expect(await calls(source, "go", "T.send")).toEqual(["T.go"]);
});

it("keeps a path call on a reference to an outside type that a blanket impl covers", async () => {
	const files = {
		[LIB]: `
pub trait Shout { fn go(&self) {} }
impl<T> Shout for T {}
pub fn call(c: dep::Conn) { <&dep::Conn>::go(&&c); }
`,
		"Cargo.toml": manifest("dep"),
	};
	expect(await calls(files, "go")).toEqual(["Shout.go"]);
});

const BOUNDS = `
pub struct Foo;
pub struct W<T>(T);
pub trait A { fn go(&mut self); }
mod m { pub trait B { fn go(&self); } }
pub mod n { pub trait C: super::m::B {} }
`;

it.each([
	[
		"an imported trait on a parameter of the impl",
		"use m::B;\nimpl<T> W<T> { fn g(&self, x: &T) where T: B { x.go(); } }",
		"W.g",
		"m.B.go+trait",
	],
	[
		"a trait that is not imported, beside a bound of the impl",
		"impl<T: A> W<T> { fn f(&self, mut x: T) where T: m::B { x.go(); } }",
		"W.f",
		"m.B.go+trait",
	],
	[
		"a supertrait that brings the method",
		"impl<T> W<T> { fn g(&self, x: &T) where T: n::C { x.go(); } }",
		"W.g",
		"m.B.go+trait",
	],
	[
		"Self of a trait's method",
		"pub trait S { fn go(&mut self); fn f(&self) where Self: m::B { self.go(); } }",
		"S.f",
		"m.B.go+trait",
	],
	[
		"nothing for a type that only holds a parameter, without the import",
		"pub trait S { fn go(&mut self); }\nimpl<T> S for W<T> { fn go(&mut self) {} }\nimpl<T> W<T> { fn f(&mut self) where W<T>: m::B { self.go(); } }",
		"W.f",
		"W.go",
	],
])("adds the bounds of a method: %s", async (_name, rest, caller, want) => {
	expect(await calls(`${BOUNDS}${rest}`, "go", caller)).toEqual([want]);
});

it.each([
	[
		"a returned impl Trait whose trait is not imported",
		"mod m { pub trait Port { fn go(&self) {} } }\nimpl m::Port for Foo {}\npub trait Bar { fn go(&self) {} }\nimpl<T> Bar for T {}\nfn make() -> impl m::Port { Foo }\npub fn call() { make().go(); }",
		"Bar.go",
	],
	[
		"a returned impl Trait whose trait is imported",
		"mod m { pub trait Port { fn go(&self) {} } }\nuse m::Port;\nimpl Port for Foo {}\nfn make() -> impl Port { Foo }\npub fn call() { make().go(); }",
		"m.Port.go+trait",
	],
	[
		"an impl Trait argument, which needs no import",
		"mod m { pub trait Port { fn go(&self) {} } }\npub fn call(x: impl m::Port) { x.go(); }",
		"m.Port.go+trait",
	],
])("needs the import for %s", async (_name, rest, want) => {
	expect(await calls(`pub struct Foo;\n${rest}`, "go")).toEqual([want]);
});

const WITH_TWO = `
pub struct A;
pub trait Two { fn go(&self) {} }
`;

it.each([
	[
		"a tuple of another size",
		"pub trait Bar { fn go(self) {} }\nimpl Bar for () {}\nimpl<T: ?Sized> Two for T {}\npub fn call(x: (A, A)) { x.go(); }",
		["Two.go"],
	],
	[
		"another argument of a dyn trait",
		"pub struct B;\npub trait Get<T> { fn get(&self) {} }\nimpl dyn Get<A> { fn go(&self) {} }\nimpl<T: ?Sized> Two for T {}\npub fn call(x: &(dyn Get<B> + 'static)) { x.go(); }",
		["::go"],
	],
	[
		"a trait impl for a dyn trait with another argument",
		"pub struct B;\npub trait Get<T> { fn get(&self) {} }\npub trait Bar { fn go(&self) {} }\nimpl Bar for dyn Get<A> {}\nimpl Two for dyn Get<B> {}\npub fn call(x: &(dyn Get<B> + 'static)) { x.go(); }",
		["::go"],
	],
	[
		"an array length behind an alias",
		"pub type K4 = [u8; 4];\npub trait Bar { fn go(self) {} }\nimpl Bar for K4 {}\nimpl<T: ?Sized> Two for T {}\npub fn call(y: [u8; 8]) { y.go(); }",
		["::go"],
	],
	[
		"another kind of raw pointer",
		"pub trait Bar { fn go(self) {} }\nimpl Bar for *const u8 {}\nimpl<T: ?Sized> Two for T {}\npub fn call(x: *mut u8) { x.go(); }",
		["::go"],
	],
	[
		"a default of a trait of a body",
		"impl A { fn go(&self) {} }\npub fn call() { trait L: Sized { fn go(self) {} } impl L for A {} A.go(); }",
		["::go"],
	],
	[
		"a default of a repo trait that a body implements",
		"pub trait L: Sized { fn go(self) {} }\nimpl A { fn go(&self) {} }\npub fn call() { impl L for A {} A.go(); }",
		["::go"],
	],
])("does not take for certain %s", async (_name, rest, want) => {
	expect(await calls(`${WITH_TWO}${rest}`, "go")).toEqual(want);
});

it("does not call the clone of a generic impl outside for a supertrait", async () => {
	const source = `
pub struct Foo;
pub struct W<T>(T);
impl<T: Clone> Clone for W<T> { fn clone(&self) -> Self { todo!() } }
pub trait Q: Clone + Sized { fn dup(&self) -> Self { self.clone() } }
impl Q for W<Foo> {}
`;
	expect(await calls(source, "clone", "Q.dup")).toEqual(["::clone"]);
});

it("ends a question that bounds make ever larger", async () => {
	const source = `
pub trait Ser {}
pub struct Foo;
impl Foo { pub fn go(&self) {} }
pub trait Ext { fn go(&self) {} }
impl<T: Ser> Ext for T {}
impl<T> Ser for T where Box<T>: Ser, Vec<T>: Ser, Option<T>: Ser {}
pub fn call(f: Foo) { f.go(); }
`;
	const spent = cpuTimer();
	expect(await calls(source, "go")).toEqual(["Foo.go"]);
	expect(spent()).toBeLessThan(10_000);
}, 30_000);

const BASE = `
mod m { pub trait Base { fn go(&self) {} } }
pub trait Two { fn go(&self) {} }
impl<T> Two for T {}
`;

it.each([
	[
		"Self beside it",
		"pub trait Try: m::Base + Sized { fn chk(self) -> Result<Self, impl core::fmt::Debug> { Ok::<Self, u8>(self) } fn call(self) { self.chk().unwrap().go(); } }",
		"Try.call",
	],
	[
		"a parameter beside it",
		"pub struct W<T>(T);\nimpl<T> W<T> { fn pair(&self) -> (&T, impl Sized) { (&self.0, 1u8) } }\nfn call(w: W<impl m::Base>) { w.pair().0.go() }",
		"call",
	],
])(
	"marks only the returned impl Trait, not %s",
	async (_name, rest, caller) => {
		expect(await calls(`${BASE}${rest}`, "go", caller)).toEqual([
			"m.Base.go+trait",
		]);
	},
);

it("reads many impls in function bodies without scanning the file for each", async () => {
	const source =
		"pub struct A;\n" +
		Array.from(
			{ length: 1000 },
			(_, i) =>
				`fn f${i}() {\n\ttrait L${i} { fn go${i}(&self) {} }\n\timpl L${i} for A {}\n${"\tlet _ = (1, 2);\n".repeat(10)}}\n`,
		).join("");
	const spent = cpuTimer();
	await analyze({ [LIB]: source });
	expect(spent()).toBeLessThan(5_000);
}, 60_000);

it("asks anew for a field after a lookup that ran out of questions", async () => {
	const source = `
pub trait Ser {}
pub struct Foo;
impl Foo { pub fn go(&self) {} }
pub trait Ext { fn go(&self) {} }
impl<T: Ser> Ext for T {}
impl<T> Ser for T where Box<T>: Ser, Vec<T>: Ser, Option<T>: Ser {}
pub struct Leaf;
impl Leaf { pub fn hit(&self) {} }
pub struct Inner { pub leaf: Leaf }
pub trait Mk {}
pub struct M;
impl Mk for M {}
pub struct D<T>(T, Inner);
impl<T: Mk> core::ops::Deref for D<T> { type Target = Inner; fn deref(&self) -> &Inner { &self.1 } }
pub fn call(f: Foo, d: D<M>) { f.go(); let l = &d.leaf; l.hit(); }
`;
	expect(await calls(source, "hit")).toEqual(["Leaf.hit"]);
}, 30_000);

it.each([
	[
		"where Self of a method of a blanket impl",
		"pub trait S { fn go(&mut self) {} fn g(&self) where Self: m::B; }\nimpl<T> S for T { fn g(&self) where Self: m::B { self.go(); } }",
		"T.g",
	],
	[
		"a bound behind for<'a>",
		"mod n { pub trait B<'a> { fn go(&self) {} } }\nfn f<T: A>(mut t: T) where for<'a> T: n::B<'a> { t.go(); }",
		"f",
	],
	[
		"a bound behind for<'a> of a method",
		"mod n { pub trait B<'a> { fn go(&self) {} } }\npub struct V<T>(T);\nimpl<T: A> V<T> { fn f(&self, mut t: T) where for<'a> T: n::B<'a> { t.go(); } }",
		"V.f",
	],
])("adds %s", async (_name, rest, caller) => {
	const want = rest.includes("mod n") ? "n.B.go+trait" : "m.B.go+trait";
	expect(await calls(`${BOUNDS}${rest}`, "go", caller)).toEqual([want]);
});

const TWICE = `
pub struct W<X, Y>(pub X, pub Y);
impl<T> W<T, T> { pub fn hit(&self) {} }
pub trait Hit { fn hit(&self); }
impl<A, B> Hit for W<A, B> { fn hit(&self) {} }
pub trait Port {}
pub trait Two { fn two(&self, w: W<&Self, &Self>) { w.hit(); } }
`;

it.each([
	["two parameters", "<A, B>(w: W<A, B>)", "W.hit#2"],
	["one parameter twice", "<A>(w: W<A, A>)", "W.hit#1"],
	["two with one bound", "<A: Port, B: Port>(w: W<A, B>)", "W.hit#2"],
	["one with a bound", "<A: Port>(w: W<A, A>)", "W.hit#1"],
	["two behind a list", "<A, B>(w: W<Vec<A>, Vec<B>>)", "W.hit#2"],
	["one behind a list", "<A>(w: W<Vec<A>, Vec<A>>)", "W.hit#1"],
	["two behind references", "<A, B>(w: W<&A, &B>)", "W.hit#2"],
	["a parameter and a type", "<A>(w: W<A, u8>)", "W.hit#2"],
	["one type twice", "(w: W<u8, u8>)", "W.hit#1"],
	["two unnamed ones", "(w: W<impl Port, impl Port>)", "W.hit#2"],
	["arrays that may differ", "(w: W<[u8; 1], [u8; 2]>)", "W.hit#0"],
	["two dyn types", "(w: W<Box<dyn Fn(u8)>, Box<dyn Fn(i8)>>)", "W.hit#0"],
	["types of another crate", "(w: W<dep::V<u8>, dep::V<i8>>)", "W.hit#0"],
	["lists that are not known", "(w: W<Vec<<u8 as P>::A>, Vec<u8>>)", "W.hit#0"],
])("tells the parameters of a function apart: %s", async (_n, head, want) => {
	const files = {
		[LIB]: `${TWICE}pub fn call${head} { w.hit(); }`,
		"Cargo.toml": manifest("dep"),
	};
	expect(await calls(files, "hit")).toEqual([want]);
});

it("takes Self of a trait for one type", async () => {
	expect(await calls(TWICE, "hit", "Two.two")).toEqual(["W.hit#1"]);
});

const SAVE = "pub trait Save { fn save(&self) {} }\npub struct X;\n";
const saves = (...overrides: string[]): string =>
	`${SAVE}impl Save for X { ${overrides.map((cfg) => `#[cfg(${cfg})] fn save(&self) {}`).join(" ")} }\n`;
const EVERY_WAY = [
	"x.save();",
	"X::save(&x);",
	"<X as Save>::save(&x);",
	"Save::save(&x);",
];

it.each([
	["under one cfg", saves("windows"), "", "::save"],
	["under two that leave a gap", saves("windows", "unix"), "", "::save"],
	["called under it", saves("windows"), "#[cfg(windows)] ", "X.save"],
	["under a pair", saves("windows", "not(windows)"), "", "X.save#0"],
	[
		"under three that leave no gap",
		saves("windows", "unix", "not(any(unix, windows))"),
		"",
		"X.save#0",
	],
	[
		"under two that leave none where it is called",
		saves("windows", "unix"),
		"#[cfg(any(unix, windows))] ",
		"X.save#0",
	],
	[
		"in an impl under it",
		`${SAVE}#[cfg(windows)] impl Save for X { fn save(&self) {} }\n`,
		"",
		"X.save",
	],
	[
		"of a method without a default",
		saves("windows").replace("fn save(&self) {} }", "fn save(&self); }"),
		"",
		"X.save",
	],
])(
	"counts the default body where cfg may leave the override out: %s",
	async (_name, items, cfg, want) => {
		for (const body of EVERY_WAY) {
			const source = `${items}${cfg}pub fn call(x: X) { ${body} }`;
			expect([body, ...(await calls(source, "save"))]).toEqual([body, want]);
		}
	},
);

it.each([
	["a method that std gives too", "size_hint", "::size_hint"],
	["one that every impl writes", "next", "X.next"],
])("does so for a trait of std: %s", async (_name, name, want) => {
	const source = `pub struct X;
impl Iterator for X { type Item = u8; #[cfg(windows)] fn ${name}(&mut self) {} }
pub fn call(mut x: X) { x.${name}(); }`;
	expect(await calls(source, name)).toEqual([want]);
});

const parts = (part: string, count: number): string =>
	Array<string>(count).fill(part).join(",");

it.each([
	["an array", `[(${parts("u8", 300)}); 1]`, `[(${parts("0u8", 300)})]`],
	["a tuple", `((${parts("u8", 300)}), u8)`, `((${parts("0u8", 300)}), 1u8)`],
])(
	"does not rule out an impl for %s that is too large to read",
	async (_name, type, value) => {
		const files = {
			[LIB]: `mod z;
pub trait A { fn hit(self); }
impl A for ${type} { fn hit(self) {} }
pub fn call() { use crate::z::B; ${value}.hit() }
`,
			"src/z.rs":
				"pub trait B { fn hit(&self); }\nimpl<T> B for T { fn hit(&self) {} }",
		};
		expect(await calls(files, "hit")).toEqual(["::hit"]);
	},
);

it("rules out an impl for a type of another shape that is too large to read", async () => {
	const source = `
pub trait A { fn hit(&self); }
impl A for (${parts("u8", 300)}) { fn hit(&self) {} }
pub trait B { fn hit(&self); }
impl B for [u8] { fn hit(&self) {} }
pub fn call(s: &[u8]) { s.hit() }
`;
	expect(await calls(source, "hit")).toEqual(["slice.hit"]);
});

it.each([
	["an Arc of another crate", "a: std::sync::Arc<dep::Conn>", "a.go();"],
	["a Box of another crate", "a: Box<dep::Conn>", "a.go();"],
	[
		"an Arc of an unknown value",
		"",
		"let a = std::sync::Arc::new(mystery()); a.go();",
	],
])(
	"leaves a method that takes self by value unproved on %s",
	async (_name, parameter, body) => {
		const files = {
			[LIB]: `pub trait Spawn { fn go(self) {} }\nimpl<T> Spawn for T {}\npub fn call(${parameter}) { ${body} }`,
			"Cargo.toml": manifest("dep"),
		};
		expect(await calls(files, "go")).toEqual(["::go"]);
	},
);
