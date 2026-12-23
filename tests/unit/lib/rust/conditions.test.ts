import { describe, expect, it } from "vitest";
import { analyze, targets } from "../../../helpers/rust-analyze.js";

type Files = Record<string, string>;

const manifest = (name: string, more = ""): string =>
	`[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n${more}`;

const callsOf = async (
	files: Files,
	caller: string,
	name: string,
): Promise<string[]> =>
	targets(
		await analyze({ "Cargo.toml": manifest("app"), ...files }),
		caller,
		name,
	);

const SAVE =
	"pub struct X; pub trait Save { fn save(&self) {} } impl Save for X {}";
const OWN = "use crate::X; impl X { pub fn save(&self) {} }";

describe("the cfg of the module that a method is in", () => {
	it.each<[string, Files]>([
		[
			"a file of its own",
			{
				"src/lib.rs": `${SAVE} #[cfg(windows)] mod win; pub fn run(x: X) { x.save(); }`,
				"src/win.rs": OWN,
			},
		],
		[
			"a file below such a module",
			{
				"src/lib.rs": `${SAVE} #[cfg(windows)] mod win; pub fn run(x: X) { x.save(); }`,
				"src/win.rs": "mod deep;",
				"src/win/deep.rs": OWN,
			},
		],
		[
			"a file below an inline module",
			{
				"src/lib.rs": `${SAVE} #[cfg(windows)] mod win { mod deep; } pub fn run(x: X) { x.save(); }`,
				"src/win/deep.rs": OWN,
			},
		],
		[
			"a file of one of two modules",
			{
				"src/lib.rs": `${SAVE} #[cfg(windows)] #[path = "own.rs"] mod a; #[cfg(test)] #[path = "own.rs"] mod b; pub fn run(x: X) { x.save(); }`,
				"src/own.rs": OWN,
			},
		],
		[
			"a file, for a call by path",
			{
				"src/lib.rs": `${SAVE} #[cfg(windows)] mod win; pub fn run(x: X) { X::save(&x); }`,
				"src/win.rs": OWN,
			},
		],
		[
			"a file with the impl of a trait",
			{
				"src/lib.rs":
					"pub struct X; pub trait Save { fn save(self); } pub trait Other { fn save(&self); } impl<T> Other for T { fn save(&self) {} } #[cfg(windows)] mod win; pub fn run(x: X) { x.save(); }",
				"src/win.rs":
					"use crate::{X, Save}; impl Save for X { fn save(self) {} }",
			},
		],
		[
			"a file with a derive",
			{
				"src/lib.rs":
					"#[cfg(windows)] mod t; #[cfg(windows)] pub use t::X; #[cfg(not(windows))] mod u; #[cfg(not(windows))] pub use u::X; pub trait Save { fn save(&self); } impl<T: Clone> Save for T { fn save(&self) {} } pub trait Other { fn save(self: &&Self); } impl<T> Other for T { fn save(self: &&Self) {} } pub fn run(x: X) { x.save(); }",
				"src/t.rs": "#[derive(Clone)] pub struct X;",
				"src/u.rs": "pub struct X;",
			},
		],
	])("may leave it out: %s", async (_n, files) => {
		expect(await callsOf(files, "src/lib.rs::run", "save")).toEqual(["::save"]);
	});

	it("does not hold for a caller in only one of the modules of its file", async () => {
		const files = {
			"src/lib.rs": `${SAVE} #[cfg(windows)] mod win; #[cfg(windows)] #[path = "use_it.rs"] mod a; #[cfg(not(windows))] #[path = "use_it.rs"] mod b;`,
			"src/win.rs": OWN,
			"src/use_it.rs": "use crate::{Save, X}; pub fn run(x: X) { x.save(); }",
		};
		expect(await callsOf(files, "src/use_it.rs::run", "save")).toEqual([
			"::save",
		]);
	});

	it("does not hold for a caller that is more modules than are read", async () => {
		const lines = Array.from(
			{ length: 65 },
			(_, i) =>
				`#[cfg(${i < 64 ? "windows" : "unix"})] #[path = "use_it.rs"] mod m${i};`,
		);
		const files = {
			"src/lib.rs": `${SAVE} #[cfg(windows)] mod win; ${lines.join(" ")}`,
			"src/win.rs": OWN,
			"src/use_it.rs": "use crate::{Save, X}; pub fn run(x: X) { x.save(); }",
		};
		expect(await callsOf(files, "src/use_it.rs::run", "save")).toEqual([
			"::save",
		]);
	});

	it.each<[string, Files, string, string]>([
		[
			"the caller is in the same file",
			{
				"src/lib.rs": `${SAVE} #[cfg(windows)] mod win;`,
				"src/win.rs": `${OWN} pub fn run(x: X) { x.save(); }`,
			},
			"src/win.rs::run",
			"src/win.rs::X.save",
		],
		[
			"the caller is in another file of the same cfg",
			{
				"src/lib.rs": `${SAVE} #[cfg(windows)] mod win; #[cfg(windows)] mod use_it;`,
				"src/win.rs": OWN,
				"src/use_it.rs": "use crate::X; pub fn run(x: X) { x.save(); }",
			},
			"src/use_it.rs::run",
			"src/win.rs::X.save",
		],
		[
			"the caller is under it itself",
			{
				"src/lib.rs": `${SAVE} #[cfg(windows)] mod win; #[cfg(windows)] pub fn run(x: X) { x.save(); }`,
				"src/win.rs": OWN,
			},
			"src/lib.rs::run",
			"src/win.rs::X.save",
		],
		[
			"the caller is under a narrower one",
			{
				"src/lib.rs": `${SAVE} #[cfg(windows)] mod win; #[cfg(all(windows, test))] pub fn run(x: X) { x.save(); }`,
				"src/win.rs": OWN,
			},
			"src/lib.rs::run",
			"src/win.rs::X.save",
		],
		[
			"the file is a module for each cfg",
			{
				"src/lib.rs": `${SAVE} #[cfg(windows)] #[path = "own.rs"] mod a; #[cfg(not(windows))] #[path = "own.rs"] mod b; pub fn run(x: X) { x.save(); }`,
				"src/own.rs": OWN,
			},
			"src/lib.rs::run",
			"src/own.rs::X.save",
		],
		[
			"nothing else has the method",
			{
				"src/lib.rs":
					"pub struct X; #[cfg(windows)] mod win; pub fn run(x: X) { x.save(); }",
				"src/win.rs": OWN,
			},
			"src/lib.rs::run",
			"src/win.rs::X.save",
		],
		[
			"the file is one of several crates",
			{
				"src/lib.rs": "pub mod own;",
				"src/main.rs": "mod own; fn main() {}",
				"src/own.rs": `${SAVE} #[cfg(test)] impl X { pub fn save(&self) {} } #[cfg(test)] pub fn run(x: X) { x.save(); }`,
			},
			"src/own.rs::run",
			"src/own.rs::X.save",
		],
	])("leaves the link where %s", async (_n, files, caller, want) => {
		expect(await callsOf(files, caller, "save")).toEqual([want]);
	});
});

/** A caller in `demo` and what it calls in `util`, each a package of its own. */
const packages = (
	demo: { manifest?: string; cfg: string; more?: string },
	util: { manifest?: string; cfg: string },
	more: Files = {},
): Files => ({
	"Cargo.toml": '[workspace]\nmembers = ["demo", "util", "mid"]\n',
	"demo/Cargo.toml": manifest(
		"demo",
		demo.manifest ?? '[dependencies]\nutil = { path = "../util" }\n',
	),
	"demo/src/lib.rs": `use util::{X, Save}; ${demo.more ?? ""} #[cfg(${demo.cfg})] pub fn run(x: X) { x.save(); }`,
	"util/Cargo.toml": manifest("util", util.manifest),
	"util/src/lib.rs": `pub struct X; pub trait Save { fn save(&self) {} } impl Save for X { #[cfg(${util.cfg})] fn save(&self) {} }`,
	...more,
});

const DEP = '[dependencies]\nutil = { path = "../util" }\n';
const FAST = 'feature = "fast"';
const HAS_FAST = "[features]\nfast = []\n";

describe("whose a cfg condition is", () => {
	it.each<[string, Files]>([
		[
			"a feature of the same name in another package",
			packages(
				{ manifest: `${HAS_FAST}${DEP}`, cfg: FAST },
				{ manifest: HAS_FAST, cfg: FAST },
			),
		],
		[
			"a feature that turns on the one of a third package",
			packages(
				{
					manifest: `[features]\nfast = ["mid/fast"]\n${DEP}mid = { path = "../mid" }\n`,
					cfg: FAST,
				},
				{ manifest: HAS_FAST, cfg: FAST },
				{
					"mid/Cargo.toml": manifest("mid", HAS_FAST),
					"mid/src/lib.rs": "",
				},
			),
		],
		[
			"a feature that turns on one of the build script's dependency",
			packages(
				{
					manifest:
						'[features]\nfast = ["util/fast"]\n[dependencies]\nmid = { path = "../mid" }\n[build-dependencies]\nutil = { path = "../util" }\n',
					cfg: FAST,
				},
				{ manifest: HAS_FAST, cfg: FAST },
				{
					"demo/src/lib.rs": `use mid::{X, Save}; #[cfg(${FAST})] pub fn run(x: X) { x.save(); }`,
					"mid/Cargo.toml": manifest("mid", DEP),
					"mid/src/lib.rs": "pub use util::*;",
				},
			),
		],
		[
			"a feature that may leave its dependency out, where another one leads to it",
			packages(
				{
					manifest:
						'[features]\nfast = ["util?/fast"]\n[dependencies]\nutil = { path = "../util", optional = true }\nmid = { path = "../mid" }\n',
					cfg: FAST,
				},
				{ manifest: HAS_FAST, cfg: FAST },
				{
					"demo/src/lib.rs": `use mid::{X, Save}; #[cfg(${FAST})] pub fn run(x: X) { x.save(); }`,
					"mid/Cargo.toml": manifest("mid", DEP),
					"mid/src/lib.rs": "pub use util::*;",
				},
			),
		],
		[
			"a feature of a dependency of some targets only, where another one leads to it",
			packages(
				{
					manifest:
						'[features]\nfast = ["util/fast"]\n[target.\'cfg(windows)\'.dependencies]\nutil = { path = "../util" }\n[dependencies]\nmid = { path = "../mid" }\n',
					cfg: FAST,
				},
				{ manifest: HAS_FAST, cfg: FAST },
				{
					"demo/src/lib.rs": `use mid::{X, Save}; #[cfg(${FAST})] pub fn run(x: X) { x.save(); }`,
					"mid/Cargo.toml": manifest("mid", DEP),
					"mid/src/lib.rs": "pub use util::*;",
				},
			),
		],
		[
			"a feature that the called package turns on in turn",
			packages(
				{ manifest: `${HAS_FAST}${DEP}`, cfg: FAST },
				{
					manifest:
						'[features]\nfast = []\nall = ["fast"]\n[dependencies]\ndemo = { path = "../demo", optional = true }\n',
					cfg: FAST,
				},
			),
		],
		[
			"a name of the build",
			packages({ manifest: DEP, cfg: "loom" }, { cfg: "loom" }),
		],
		[
			"the assertions, which a profile sets for each package",
			packages(
				{ manifest: DEP, cfg: "debug_assertions" },
				{ cfg: "debug_assertions" },
			),
		],
		[
			"a name that is not known",
			packages(
				{ manifest: DEP, cfg: "overflow_checks" },
				{ cfg: "overflow_checks" },
			),
		],
		[
			"the tests of another package",
			packages({ manifest: DEP, cfg: "test" }, { cfg: "test" }),
		],
	])("does not take over: %s", async (_n, files) => {
		expect(await callsOf(files, "demo/src/lib.rs::run", "save")).toEqual([
			"::save",
		]);
	});

	it.each<[string, Files]>([
		["unix", packages({ manifest: DEP, cfg: "unix" }, { cfg: "unix" })],
		[
			"the system",
			packages(
				{ manifest: DEP, cfg: 'target_os = "linux"' },
				{ cfg: 'target_os = "linux"' },
			),
		],
		[
			"the way to panic",
			packages(
				{ manifest: DEP, cfg: 'panic = "unwind"' },
				{ cfg: 'panic = "unwind"' },
			),
		],
		["miri", packages({ manifest: DEP, cfg: "miri" }, { cfg: "miri" })],
	])("takes over what the target decides: %s", async (_n, files) => {
		expect(await callsOf(files, "demo/src/lib.rs::run", "save")).toEqual([
			"util/src/lib.rs::X.save",
		]);
	});

	it.each<[string, string, string]>([
		["by its name", 'fast = ["util/fast"]', DEP],
		["through one of its own", 'fast = ["all"]\nall = ["util/fast"]', DEP],
		[
			"under another name",
			'fast = ["u/fast"]',
			'[dependencies]\nu = { package = "util", path = "../util" }\n',
		],
		[
			"where it is there",
			'fast = ["util?/fast"]',
			'[dependencies]\nutil = { path = "../util", optional = true }\n',
		],
		[
			"beside the dependency itself",
			'fast = ["dep:util", "util/fast"]',
			'[dependencies]\nutil = { path = "../util", optional = true }\n',
		],
		[
			"where the dependency is optional",
			'fast = ["util/fast"]',
			'[dependencies]\nutil = { path = "../util", optional = true }\n',
		],
		[
			"where the dependency is for some targets",
			'fast = ["util/fast"]',
			"[target.'cfg(unix)'.dependencies]\nutil = { path = \"../util\" }\n",
		],
		[
			"of a name with a hyphen",
			'fast = ["my-util/fast"]',
			'[dependencies]\nmy-util = { package = "util", path = "../util" }\n',
		],
	])(
		"takes over a feature that turns on the one of the dependency: %s",
		async (_n, line, dependency) => {
			const name = /^u =/mu.test(dependency)
				? "u"
				: /^my-util/mu.test(dependency)
					? "my_util"
					: "util";
			const files = packages(
				{ manifest: `[features]\n${line}\n${dependency}`, cfg: FAST },
				{ manifest: HAS_FAST, cfg: FAST },
			);
			files["demo/src/lib.rs"] = files["demo/src/lib.rs"].replace(
				"use util::",
				`use ${name}::`,
			);
			expect(await callsOf(files, "demo/src/lib.rs::run", "save")).toEqual([
				"util/src/lib.rs::X.save",
			]);
		},
	);

	it("gives the tests of a package the features of its dev-dependencies", async () => {
		const files = packages(
			{
				manifest:
					'[features]\nfast = ["util/fast"]\n[dev-dependencies]\nutil = { path = "../util" }\n',
				cfg: FAST,
			},
			{ manifest: HAS_FAST, cfg: FAST },
			{
				"demo/src/lib.rs": "",
				"demo/tests/it.rs": `use util::{X, Save}; #[cfg(${FAST})] fn run(x: X) { x.save(); }`,
			},
		);
		expect(await callsOf(files, "demo/tests/it.rs::run", "save")).toEqual([
			"util/src/lib.rs::X.save",
		]);
	});

	it("follows the features from one dependency to the next", async () => {
		const files = packages(
			{
				manifest:
					'[features]\nfast = ["mid/fast"]\n[dependencies]\nmid = { path = "../mid" }\n',
				cfg: FAST,
			},
			{ manifest: HAS_FAST, cfg: FAST },
			{
				"mid/Cargo.toml": manifest(
					"mid",
					`[features]\nfast = ["util/fast"]\n${DEP}`,
				),
				"mid/src/lib.rs": "pub use util::*;",
				"demo/src/lib.rs": `use mid::{X, Save}; #[cfg(${FAST})] pub fn run(x: X) { x.save(); }`,
			},
		);
		expect(await callsOf(files, "demo/src/lib.rs::run", "save")).toEqual([
			"util/src/lib.rs::X.save",
		]);
	});

	const TESTED =
		"pub struct X; pub trait Save { fn save(&self) {} } impl Save for X { #[cfg(test)] fn save(&self) {} } #[cfg(test)] fn run_unit(x: X) { x.save(); }";

	it("keeps the tests of a crate from the library that they use", async () => {
		const files = {
			"src/lib.rs": TESTED,
			"tests/it.rs":
				"use app::{X, Save}; #[cfg(test)] fn run(x: X) { x.save(); }",
		};
		expect(await callsOf(files, "tests/it.rs::run", "save")).toEqual([
			"::save",
		]);
		expect(await callsOf(files, "src/lib.rs::run_unit", "save")).toEqual([
			"src/lib.rs::X.save",
		]);
	});

	it("shares the features of a package between its crates", async () => {
		const files = {
			"Cargo.toml": manifest("app", HAS_FAST),
			"src/lib.rs": TESTED.replace("cfg(test)", `cfg(${FAST})`),
			"tests/it.rs": `use app::{X, Save}; #[cfg(${FAST})] fn run(x: X) { x.save(); }`,
		};
		expect(await callsOf(files, "tests/it.rs::run", "save")).toEqual([
			"src/lib.rs::X.save",
		]);
	});

	it("tells a function by path apart in the same way", async () => {
		const demo = `#[cfg(${FAST})] pub fn run() { util::go(); }`;
		for (const [line, want] of [
			["fast = []", "::go"],
			['fast = ["util/fast"]', "util/src/lib.rs::go"],
		])
			expect(
				await callsOf(
					{
						...packages(
							{ manifest: `[features]\n${line}\n${DEP}`, cfg: FAST },
							{ manifest: HAS_FAST, cfg: FAST },
						),
						"demo/src/lib.rs": demo,
						"util/src/lib.rs": `#[cfg(${FAST})] pub fn go() {} pub use other::*;`,
					},
					"demo/src/lib.rs::run",
					"go",
				),
			).toEqual([want]);
	});
});

/** `S` reaches the method of `A` only where the trait gives it none. */
const zap = (declared: string, more: string, impl = "impl Z for S {}") => ({
	"src/lib.rs": `use std::ops::Deref; pub struct A; pub struct S; impl Deref for S { type Target = A; fn deref(&self) -> &A { &A } } impl A { pub fn zap(&self) {} } pub trait Z { ${declared} } ${impl} ${more}`,
});
const RUN = "pub fn run() { S.zap() }";

describe("a body in a trait that cfg may leave out", () => {
	it.each<[string, Files]>([
		["for a method", zap("#[cfg(x)] fn zap(&self) {}", RUN)],
		[
			"for a method under two",
			zap("#[cfg(x)] #[cfg(y)] fn zap(&self) {}", `#[cfg(x)] ${RUN}`),
		],
		[
			"for a method that a trait of std declares too",
			{
				"src/lib.rs":
					"pub struct S; pub trait Z { #[cfg(x)] fn zap(self) where Self: Sized {} } impl Z for S {} pub trait Y { fn zap(&self); } impl<T> Y for T { fn zap(&self) {} } pub fn run() { S.zap() }",
			},
		],
		[
			"beside the body in the impl",
			zap(
				"fn zap(&self) {}",
				RUN,
				"impl Z for S { #[cfg(x)] fn zap(&self) {} }",
			),
		],
	])("is not certain: %s", async (_n, files) => {
		expect(await callsOf(files, "src/lib.rs::run", "zap")).toEqual(["::zap"]);
	});

	it.each<[string, Files, string]>([
		[
			"there is one for each cfg",
			zap("#[cfg(x)] fn zap(&self) {} #[cfg(not(x))] fn zap(&self) {}", RUN),
			"Z.zap#0",
		],
		[
			"the impl has one for each cfg",
			zap(
				"fn zap(&self);",
				RUN,
				"impl Z for S { #[cfg(x)] fn zap(&self) {} #[cfg(not(x))] fn zap(&self) {} }",
			),
			"S.zap#0",
		],
		[
			"the caller is under it",
			zap("#[cfg(x)] fn zap(&self) {}", `#[cfg(x)] ${RUN}`),
			"Z.zap",
		],
		[
			"the caller is under it and another one",
			zap("#[cfg(x)] fn zap(&self) {}", `#[cfg(all(x, y))] ${RUN}`),
			"Z.zap",
		],
		[
			"the impl has its own",
			zap(
				"#[cfg(x)] fn zap(&self); #[cfg(not(x))] fn zap(&self);",
				RUN,
				"impl Z for S { fn zap(&self) {} }",
			),
			"S.zap",
		],
	])("is linked where %s", async (_n, files, want) => {
		expect(await callsOf(files, "src/lib.rs::run", "zap")).toEqual([
			`src/lib.rs::${want}`,
		]);
	});
});

const EVERY =
	"pub trait Save { fn save(&self); } impl<T> Save for T { fn save(&self) {} }";
const TO_A =
	"pub struct S; pub struct A; impl A { pub fn save(&self) {} } impl std::ops::Deref for S { type Target = A; fn deref(&self) -> &A { &A } }";

describe("a type or trait that the call cannot do without", () => {
	it.each<[string, Files, string]>([
		[
			"a type of the same file",
			{
				"src/lib.rs": `${EVERY} #[cfg(x)] mod win; pub fn run(w: win::W) { w.save(); }`,
				"src/win.rs": "pub struct W; impl W { pub fn save(&self) {} }",
			},
			"src/win.rs::W.save",
		],
		[
			"a type under a narrower cfg",
			{
				"src/lib.rs": `${EVERY} #[cfg(all(x, y))] pub struct W; #[cfg(x)] impl W { pub fn save(&self) {} } pub fn run(w: W) { w.save(); }`,
			},
			"src/lib.rs::W.save",
		],
		[
			"a type behind a pointer",
			{
				"src/lib.rs":
					"pub trait Save { fn save(self: &&Self); } impl Save for win::W { fn save(self: &&Self) {} } #[cfg(x)] mod win; pub fn run(w: &Box<win::W>) { w.save(); }",
				"src/win.rs": "pub struct W; impl W { pub fn save(&self) {} }",
			},
			"src/win.rs::W.save",
		],
		[
			"a type for a call by path",
			{
				"src/lib.rs": `${EVERY} #[cfg(x)] mod win; pub fn run(w: win::W) { win::W::save(&w); }`,
				"src/win.rs": "pub struct W; impl W { pub fn save(&self) {} }",
			},
			"src/win.rs::W.save",
		],
		[
			"a trait that an import brings",
			{
				"src/lib.rs": `${TO_A} #[cfg(x)] mod win; use win::Tr; pub fn run(s: S) { s.save(); }`,
				"src/win.rs":
					"pub trait Tr { fn save(&self); } impl Tr for crate::S { fn save(&self) {} }",
			},
			"src/win.rs::S.save",
		],
	])("is there with its methods: %s", async (_n, files, want) => {
		expect(await callsOf(files, "src/lib.rs::run", "save")).toEqual([want]);
	});

	it.each<[string, Files]>([
		[
			"a type under another cfg",
			{
				"src/lib.rs": `${EVERY} #[cfg(y)] pub struct W; #[cfg(x)] impl W { pub fn save(&self) {} } pub fn run(w: W) { w.save(); }`,
			},
		],
		[
			"a type under a wider cfg",
			{
				"src/lib.rs": `${EVERY} #[cfg(any(x, y))] pub struct W; #[cfg(x)] impl W { pub fn save(&self) {} } pub fn run(w: W) { w.save(); }`,
			},
		],
		[
			"one of the two types alone has it",
			{
				"src/lib.rs": `${EVERY} #[cfg(x)] pub struct W; #[cfg(x)] impl W { pub fn save(&self) {} } #[cfg(y)] pub struct W; pub fn run(w: W) { w.save(); }`,
			},
		],
		[
			"an import that cfg may leave out",
			{
				"src/lib.rs": `${TO_A} #[cfg(x)] mod win; #[cfg(x)] use win::Tr; pub fn run(s: S) { s.save(); }`,
				"src/win.rs":
					"pub trait Tr { fn save(&self); } impl Tr for crate::S { fn save(&self) {} }",
			},
		],
	])("says nothing of a method under more: %s", async (_n, files) => {
		expect(await callsOf(files, "src/lib.rs::run", "save")).toEqual(["::save"]);
	});
});

describe("what no cfg leaves out, or none allows", () => {
	it.each<[string, string, string]>([
		[
			"a method of the type that is not there with the caller",
			`${SAVE} #[cfg(windows)] impl X { pub fn save(&self) {} } #[cfg(not(windows))] pub fn run(x: X) { x.save(); }`,
			"src/lib.rs::Save.save",
		],
		[
			"an impl of another trait that is not there with the caller",
			`${SAVE} pub trait By { fn save(self); } #[cfg(windows)] impl By for X { fn save(self) {} } #[cfg(not(windows))] pub fn run(x: X) { x.save(); }`,
			"src/lib.rs::Save.save",
		],
		[
			"an impl of the type for each cfg",
			`${SAVE} #[cfg(x)] impl X { pub fn save(&self) {} } #[cfg(not(x))] impl X { pub fn save(&self) {} } pub fn run(x: X) { x.save(); }`,
			"src/lib.rs::X.save#0",
		],
		[
			"an impl of the trait for each cfg",
			"pub struct X; pub trait By { fn save(self); } #[cfg(x)] impl By for X { fn save(self) {} } #[cfg(not(x))] impl By for X { fn save(self) {} } pub trait Save { fn save(&self); } impl Save for X { fn save(&self) {} } pub fn run(x: X) { x.save(); }",
			"src/lib.rs::X.save#0",
		],
		[
			"a Deref for each cfg",
			`${SAVE} pub struct S(X); #[cfg(x)] impl std::ops::Deref for S { type Target = X; fn deref(&self) -> &X { &self.0 } } #[cfg(not(x))] impl std::ops::Deref for S { type Target = X; fn deref(&self) -> &X { &self.0 } } pub fn run(s: S) { s.save(); }`,
			"src/lib.rs::Save.save",
		],
		[
			"a trait of a bound for each cfg",
			`pub trait By { #[cfg(x)] fn save(&self); #[cfg(not(x))] fn save(&self); } ${EVERY} pub fn run<T: By>(x: T) { x.save(); }`,
			"src/lib.rs::By.save#0+trait",
		],
	])("is certain: %s", async (_n, source, want) => {
		expect(
			await callsOf({ "src/lib.rs": source }, "src/lib.rs::run", "save"),
		).toEqual([want]);
	});

	it.each<[string, string]>([
		[
			"two impls that leave a configuration out",
			`${SAVE} #[cfg(x)] impl X { pub fn save(&self) {} } #[cfg(all(not(x), y))] impl X { pub fn save(&self) {} } pub fn run(x: X) { x.save(); }`,
		],
		[
			"two impls of which only one takes self so",
			"pub struct X; #[cfg(x)] impl X { pub fn save(self) {} } #[cfg(not(x))] impl X { pub fn save(&mut self) {} } pub trait Save { fn save(&self); } impl Save for X { fn save(&self) {} } pub trait By { fn save(&self); } pub fn run(x: X) { x.save(); }",
		],
		[
			"a Deref to one of two types",
			`${SAVE} pub struct Y; impl Y { pub fn save(&self) {} } pub struct S; #[cfg(x)] impl std::ops::Deref for S { type Target = X; fn deref(&self) -> &X { &X } } #[cfg(not(x))] impl std::ops::Deref for S { type Target = Y; fn deref(&self) -> &Y { &Y } } pub fn run(s: S) { s.save(); }`,
		],
	])("is not certain: %s", async (_n, source) => {
		const [to, ...rest] = await callsOf(
			{ "src/lib.rs": source },
			"src/lib.rs::run",
			"save",
		);
		expect(rest).toEqual([]);
		expect(["::save", "src/lib.rs::X.save#0"]).toContain(to);
	});
});

describe("a cfg that follows from the one around the call", () => {
	it.each<[string, string, string]>([
		[
			"a method of an impl under a wider one",
			"pub struct X; #[cfg(x)] impl X { pub fn go(&self) {} } pub trait T { fn go(&self) {} } impl T for X {} #[cfg(all(x, y))] pub fn run(v: X) { v.go(); }",
			"src/lib.rs::X.go",
		],
		[
			"a trait in scope under a wider one",
			"pub struct X; pub mod m { pub trait T { fn go(self); } impl T for crate::X { fn go(self) {} } } pub mod n { pub trait U { fn go(&self); } impl U for crate::X { fn go(&self) {} } } #[cfg(any(x, y))] use m::T; use n::U; #[cfg(x)] pub fn run(v: X) { v.go(); }",
			"src/lib.rs::m.X.go",
		],
		[
			"a function of the body under a wider one",
			"#[cfg(all(x, y))] pub fn run() { #[cfg(x)] fn go() {} go(); } pub fn go() {}",
			"none",
		],
		[
			"a function of the module under a wider one, beside a glob",
			"#[cfg(x)] pub fn go() {} use std::process::*; use gone::*; #[cfg(all(x, y))] pub fn run() { go(); }",
			"src/lib.rs::go",
		],
	])("leaves the link to %s", async (_n, source, want) => {
		expect(
			await callsOf({ "src/lib.rs": source }, "src/lib.rs::run", "go"),
		).toEqual([want]);
	});
});
