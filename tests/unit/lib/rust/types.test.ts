import { createRequire } from "node:module";
import { Language, type Node, Parser } from "web-tree-sitter";
import { beforeAll, describe, expect, it } from "vitest";
import { blocksAround } from "../../../../src/lib/rust/blocks.js";
import { readCrates } from "../../../../src/lib/rust/cargo.js";
import {
	collectDeclarations,
	type FileDecls,
} from "../../../../src/lib/rust/declarations.js";
import { buildModules } from "../../../../src/lib/rust/modules.js";
import { DEP_TRAITS } from "../../../../src/lib/rust/dep-traits.js";
import {
	BLANKET_TRAITS,
	OWN_TRAITS,
	STD_DYN_METHODS,
	STD_SELF_METHODS,
	STD_TRAIT_MODULES,
	STD_TRAITS,
	STD_UNSTABLE,
	SUPERTRAITS,
} from "../../../../src/lib/rust/std-names.js";
import {
	DEP_ALIASES,
	POINTERS,
	stdMethod,
	versionFits,
} from "../../../../src/lib/rust/std-table.js";
import { parseRust } from "../../../../src/lib/rust/source.js";
import {
	boundOf,
	bringsSized,
	type Ty,
	typeOf,
} from "../../../../src/lib/rust/types.js";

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

const UNKNOWN: Ty = { k: "unknown" };
const std = (name: string, ...args: Ty[]): Ty => ({ k: "std", name, args });

function printTy(t: Ty): string {
	switch (t.k) {
		case "repo":
		case "std": {
			const name = t.k === "repo" ? t.decl.name : t.name;
			return t.args.length ? `${name}<${t.args.map(printTy).join()}>` : name;
		}
		case "bound": {
			const names = t.traits.length
				? t.traits.map((d) => d.name)
				: t.outside.map((path) => path.at(-1));
			return `dyn ${names.join("+")}`;
		}
		case "ref":
			return `&${t.mut ? "mut " : ""}${printTy(t.to)}`;
		case "maybeRef":
			return `~${printTy(t.to)}`;
		case "outside":
			return "outside";
		case "unknown":
			return "?";
	}
}

const PRELUDE = `
use std::{cell::RefCell, collections::{BTreeMap, HashMap}, panic::AssertUnwindSafe, pin::Pin, rc::Rc};
use std::{borrow::Cow, sync::{Arc, Mutex}};
pub struct Store;
pub trait Port {}
pub type Alias = Store;
pub type RefAlias = &'static Store;
`;

function crate(source: string) {
	const manifest =
		'[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nmystd = "1"\n';
	const contents = new Map([
		["Cargo.toml", manifest],
		["src/lib.rs", source],
	]);
	const decls = collectDeclarations(
		"src/lib.rs",
		source,
		parseRust(parser, source)!,
	);
	const files = new Map<string, FileDecls>([["src/lib.rs", decls]]);
	const graph = buildModules(
		readCrates(contents, new Set(contents.keys())),
		files,
	);
	return { graph, decls };
}

/** The types of the parameters of `fn probe` in a crate made of PRELUDE, `extra` and the probe. */
function read(
	written: string,
	extra = "",
	generics: ReadonlyMap<string, Ty> = new Map(),
	body = "",
): Ty {
	const { graph, decls } = crate(
		`${PRELUDE}${extra}\nfn probe() { ${body} let x: ${written} = todo!(); }`,
	);
	const store = decls.decls.find((d) => d.name === "Store")!;
	const lets = decls.tree.rootNode.descendantsOfType("let_declaration");
	const type = lets.at(-1)!.childForFieldName("type")!;
	return typeOf(
		type,
		{ file: "src/lib.rs", modPath: [], locals: blocksAround(decls, type) },
		{ k: "repo", decl: store, args: [] },
		generics,
		graph,
	);
}

const ty = (written: string, extra?: string): string =>
	printTy(read(written, extra));

it.each([
	["Store", "Store"],
	["&'a mut Store", "&mut Store"],
	["&&Store", "&&Store"],
	["Alias", "Store"],
	["RefAlias", "&Store"],
	["Self", "Store"],
	["Option<Store>", "Option<Store>"],
	["[Store]", "slice<Store>"],
	["[Store; 2]", "array<Store>"],
	["(Store, u8)", "tuple<Store,u8>"],
	["&dyn Port", "&dyn Port"],
	["Box<dyn Port + Send>", "Box<dyn Port>"],
	["impl Port", "dyn Port"],
	["chrono::Duration", "outside"],
	["Mystery", "?"],
	["Rc<&Store>", "Rc<&Store>"],
	["Mutex<&mut Store>", "Mutex<&mut Store>"],
	["Pin<&mut Store>", "Pin<&mut Store>"],
	["AssertUnwindSafe<Store>", "?"],
])("reads the type %s", (written, want) => {
	expect(ty(written)).toBe(want);
});

it.each([
	["&'static mut Store", "&mut Store"],
	["*const Store", "pointer<Store>"],
	["fn(Store) -> u8", "fn<Store,u8>"],
	["unsafe fn()", "?"],
	["!", "?"],
	["_", "?"],
	["()", "tuple"],
	["(Store,)", "tuple<Store>"],
	["(dyn Port)", "dyn Port"],
	["dyn Fn(&str) -> bool + Send", "dyn Fn+Send"],
	["Box<dyn for<'a> Port>", "Box<dyn Port>"],
	["impl Iterator<Item = Store>", "dyn Iterator"],
	["Option<Self>", "Option<Store>"],
	["crate::Store", "Store"],
	["self::Store", "Store"],
	["<Store>::x", "?"],
	["<Store as Port>::Out", "?"],
	["Self::Out", "?"],
	["Store::Out", "?"],
	["mystd::Vec<u8>", "outside"],
	["std::vec::Vec<u8>", "Vec<u8>"],
	["alloc::sync::Arc<u8>", "Arc<u8>"],
	["core::option::Option<u8>", "Option<u8>"],
	["std::collections::hash_map::HashMap<u8, u8>", "HashMap<u8,u8>"],
	["std::sync::poison::MutexGuard<'a, u8>", "MutexGuard<u8>"],
	["std::primitive::str", "str"],
	["std::io::Result<Store>", "Result<Store,?>"],
	["std::fmt::Result", "Result<tuple,?>"],
	["std::thread::Result<u8>", "?"],
	["std::ffi::c_char", "?"],
	["std::slice::Iter<'a, Store>", "?"],
	["std::fmt::Error", "fmt::Error"],
	["std::rc::Weak<u8>", "rc::Weak<u8>"],
	["Vec<_>", "Vec<?>"],
	["Vec", "Vec<?>"],
	["Option<vec![u8]>", "Option<?>"],
	["fn(&Store)", "fn<&Store,tuple>"],
	["fn(*const Store)", "fn<pointer<Store>,tuple>"],
	["fn(Vec<Store>)", "fn<Vec<Store>,tuple>"],
	["fn(&mut Vec<Store>)", "fn<&mut Vec<Store>,tuple>"],
	["fn(x: &Store, y: Vec<u8>) -> u8", "fn<&Store,Vec<u8>,u8>"],
	["fn(#[allow(unused)] u8, u16)", "fn<u8,u16,tuple>"],
	["fn(#[cfg(unix)] u8, u16)", "?"],
	["fn(_)", "fn<?,tuple>"],
	["fn(_, u8) -> u16", "fn<?,u8,u16>"],
	["fn(x: _, u8)", "fn<?,u8,tuple>"],
	["Vec::<Store>", "Vec<Store>"],
	["std::vec::Vec::<Store>", "Vec<Store>"],
	["Option<std::vec::Vec::<u8>>", "Option<Vec<u8>>"],
])("reads the edge case %s", (written, want) => {
	expect(ty(written)).toBe(want);
});

it.each([
	["a repo type with a std name", "pub struct Vec;", "Vec", "Vec"],
	["a repo type with a prelude name", "pub struct Option;", "Option", "Option"],
	["a generic alias", "type Pair<T> = Vec<T>;", "Pair<Store>", "Vec<Store>"],
	[
		"an alias of an alias",
		"type A<T> = Option<T>; type B = A<Alias>;",
		"B",
		"Option<Store>",
	],
	["a default of an alias", "type D<T = u8> = Option<T>;", "D", "Option<u8>"],
	["aliases that name each other", "type A = B; type B = A;", "A", "?"],
	["an alias of itself in arguments", "type A = Vec<A>;", "A", "Vec<?>"],
	["the same alias twice", "type P<T> = Vec<T>;", "P<P<u8>>", "Vec<Vec<u8>>"],
	[
		"an alias body read where the alias is",
		"mod m { pub struct Store; pub type There = Store; }",
		"m::There",
		"Store",
	],
	["generic defaults", "struct W<T, U = u8>(T, U);", "W<Store>", "W<Store,u8>"],
	[
		"a default behind a parameter under a cfg",
		"struct W<#[cfg(x)] T = u16, U = u8>(#[cfg(x)] T, U);",
		"W",
		"W<u16,u8>",
	],
	[
		"a default beside the argument of a parameter under a cfg",
		"struct W<#[cfg(x)] T = u16, U = u8>(#[cfg(x)] T, U);",
		"W<Store>",
		"W<Store,?>",
	],
	[
		"a default of an alias behind a parameter under a cfg",
		"type D<#[cfg(x)] T = u16, U = u8> = Option<U>;",
		"D",
		"Option<u8>",
	],
	[
		"a default of an alias beside the argument of a parameter under a cfg",
		"type D<#[cfg(x)] T = u16, U = u8> = Option<U>;",
		"D<Store>",
		"Option<?>",
	],
	[
		"defaults of two parameters of one name",
		"struct W<#[cfg(x)] T = u16, #[cfg(not(x))] T = u8>(T);",
		"W",
		"W<?,?>",
	],
	[
		"defaults of two parameters of an alias with one name",
		"type D<#[cfg(x)] T = u16, #[cfg(not(x))] T = u8> = Option<T>;",
		"D",
		"Option<?>",
	],
	[
		"missing generic arguments",
		"struct W<'a, T>(&'a T);",
		"W<'static>",
		"W<?>",
	],
	[
		"const arguments",
		"struct Matrix<const N: usize, T>([T; N]);",
		"Matrix<3, u8>",
		"Matrix<?,u8>",
	],
	[
		"a cfg choice",
		"#[cfg(unix)] struct C; #[cfg(windows)] struct C;",
		"C",
		"?",
	],
	["a trait without dyn", "", "Port", "?"],
	["a macro-named primitive", "items!();", "u8", "u8"],
	["a declared type named like a primitive", "struct str;", "str", "str"],
])("reads %s", (_n, extra, written, want) => {
	expect(ty(written, extra)).toBe(want);
});

describe("types with many parts", () => {
	const wide = (levels: number): string =>
		`${Array.from({ length: levels }, (_, i) => `type A${i} = (${Array(8).fill(`A${i + 1}`)});`).join("\n")}\ntype A${levels} = Store;`;

	it("reads a type of ordinary size whole", () => {
		expect(ty("A0", wide(2))).toBe(
			`tuple<${Array(8).fill(`tuple<${Array(8).fill("Store")}>`)}>`,
		);
	});

	it.each([
		["the type itself", "A0", wide(3)],
		["what an alias leaves out", "First<Store, A0>", wide(3)],
		["a long tuple", `(${Array(300).fill("Store")})`, ""],
		[
			"the bounds of dyn",
			`Box<dyn ${Array(300).fill("Port").join(" + ")}>`,
			"",
		],
	])("does not know a type when too much is in %s", (_n, written, extra) => {
		const first = "type First<T, U> = T;";
		expect(ty(written, `${first}\n${extra}`)).toBe("?");
	});
});

it("keeps a declared primitive name apart from the primitive", () => {
	expect(read("str", "struct str;").k).toBe("repo");
	expect(read("str", "items!();").k).toBe("std");
	expect(read("u8", "mod m { pub struct X; } use m::X as u8;").k).toBe("repo");
});

it.each([
	["use std::str;", "str", "str"],
	["use std::str; items!();", "&str", "&str"],
	["use dep::prelude::*;", "u8", "u8"],
	["use std::io::{self, Write};", "io::Result<u8>", "Result<u8,?>"],
	["use std::fmt;", "fmt::Result", "Result<tuple,?>"],
	["use std::fmt::*;", "Result", "Result<tuple,?>"],
	["use dep::Thing as u8;", "u8", "outside"],
	["use anyhow::Result;", "Result<u8>", "outside"],
])("reads beside `%s` the type %s", (extra, written, want) => {
	expect(ty(written, extra)).toBe(want);
});

it("reads generic parameters before repo types", () => {
	const generics = new Map<string, Ty>([["Store", std("u8")]]);
	expect(printTy(read("Store", "", generics))).toBe("u8");
	expect(printTy(read("Vec<Store>", "", generics))).toBe("Vec<u8>");
	expect(printTy(read("Store::Item", "", generics))).toBe("?");
});

it.each([
	["Store", "struct Store;"],
	["Vec<Store>", "struct Vec<T>(T);"],
	["Box<dyn Port>", "trait Port {}"],
])("does not see past a body item: %s", (written, item) => {
	expect(printTy(read(written, "", new Map(), item))).not.toBe(
		printTy(read(written)),
	);
});

describe("bounds", () => {
	const bound = (written: string, extra = "") => {
		const t = read(written, extra);
		if (t.k !== "bound") throw new Error(printTy(t));
		return t;
	};

	it("separates repo traits from outside ones", () => {
		const t = bound("&'a (dyn Port + Send + 'static)".slice(4));
		expect(t.traits.map((d) => d.name)).toEqual(["Port"]);
		expect(t.outside).toEqual([["std", "marker", "Send"]]);
		expect([t.dyn, t.sized]).toEqual([true, false]);
	});

	it("is sized for impl and reads a Deref target", () => {
		const t = bound("impl std::ops::Deref<Target = Store> + Port");
		expect([t.dyn, t.sized, printTy(t.target!)]).toEqual([
			false,
			true,
			"Store",
		]);
		expect(bound("impl Port").target).toBeNull();
	});

	it("is unknown when a bound is", () => {
		expect(ty("impl Port + Mystery")).toBe("?");
		expect(ty("Box<dyn Store>")).toBe("Box<?>");
	});

	it.each([
		["?Sized + Port", "", false],
		["?Sized + Clone", "", true],
		["?Sized + Port2", "trait Port2: Sized {}", true],
		["?Sized + Port3", "trait Port2: Clone {} trait Port3: Port2 {}", true],
		["?Sized + Port4", "trait Port4 where Self: Sized {}", true],
		["Port", "", true],
	])("knows whether a parameter is sized: %s", (written, extra, sized) => {
		const { graph, decls } = crate(
			`${PRELUDE}${extra}\nfn probe<P: ${written}>() {}`,
		);
		const bounds = decls.tree.rootNode
			.descendantsOfType("trait_bounds")
			.at(-1)!
			.namedChildren.filter((n): n is Node => n !== null);
		const t = boundOf(
			bounds,
			false,
			{ file: "src/lib.rs", modPath: [], locals: [] },
			UNKNOWN,
			new Map(),
			graph,
		);
		expect(t.k === "bound" && t.sized).toBe(sized);
	});
});

it("knows whether `Self` in a trait is sized", () => {
	const { graph, decls } = crate(
		"trait A {} trait B: Clone {} trait C where Self: Sized {}",
	);
	expect(decls.decls.map((d) => bringsSized(d, graph))).toEqual([
		false,
		true,
		true,
	]);
});

const parse = (written: string): Ty => {
	// Short forms such as "slice<Store>" are not Rust, so the tables below are read here.
	const [, name, args] = /^([^<]*)(?:<(.*)>)?$/.exec(written)!;
	if (name.startsWith("&"))
		return { k: "ref", mut: false, to: parse(written.slice(1)) };
	if (name.startsWith("~"))
		return { k: "maybeRef", to: parse(written.slice(1)) };
	if (name === "?") return UNKNOWN;
	if (name === "Store") return read("Store");
	const parts: string[] = [];
	let depth = 0;
	for (const part of args?.split(",") ?? []) {
		if (depth > 0) parts[parts.length - 1] += `,${part}`;
		else parts.push(part);
		depth += part.split("<").length - part.split(">").length;
	}
	return std(name, ...parts.map(parse));
};

it.each([
	["Option<Store>", "unwrap", "Store"],
	["Option<&Store>", "unwrap", "&Store"],
	["Option<Store>", "as_ref", "Option<~Store>"],
	["Option<&Store>", "as_ref", "Option<~Store>"],
	["Option<Store>", "ok_or", "Result<Store,?>"],
	["Result<Store,u8>", "ok", "Option<Store>"],
	["Result<Store,u8>", "unwrap_or_default", "Store"],
	["Vec<Store>", "iter", "Iterator<~Store>"],
	["Vec<Store>", "into_iter", "Iterator<~Store>"],
	["Vec<Store>", "pop", "Option<Store>"],
	["slice<Store>", "first", "Option<~Store>"],
	["Iterator<Store>", "next", "Option<Store>"],
	["Iterator<~Store>", "rev", "Iterator<~Store>"],
	["Iterator<Store>", "enumerate", "Iterator<tuple<usize,Store>>"],
	["HashMap<u8,Store>", "get", "Option<~Store>"],
	["BTreeMap<u8,Store>", "values", "Iterator<~Store>"],
	["Mutex<Store>", "lock", "Result<MutexGuard<Store>,?>"],
	["Mutex<&Store>", "lock", "Result<MutexGuard<&Store>,?>"],
	["RefCell<Store>", "borrow", "Ref<Store>"],
	["Cow<Store>", "into_owned", "Store"],
	["Arc<Store>", "clone", "Arc<Store>"],
	["Vec<Store>", "no_such_entry", "?"],
])("gives the result type of common methods: %s.%s", (on, method, want) => {
	expect(printTy(stdMethod(parse(on), method, UNKNOWN).result)).toBe(want);
});

it.each([
	["Option<Store>", "clone", "~Option<Store>"],
	["Option<u8>", "clone", "Option<u8>"],
	["Vec<&Store>", "clone", "Vec<&Store>"],
	["slice<Store>", "clone", "?"],
	["str", "clone", "?"],
	["str", "to_owned", "String"],
	["str", "trim", "~str"],
	["String", "trim", "~str"],
	["String", "clone", "String"],
	["Vec<Store>", "first", "Option<~Store>"],
	["array<Store>", "iter", "Iterator<~Store>"],
	["slice<Store>", "get", "?"],
	["Iterator<&Store>", "cloned", "Iterator<Store>"],
	["Iterator<~Store>", "cloned", "Iterator<~Store>"],
	["Iterator<Store>", "cloned", "Iterator<?>"],
	["Iterator<Store>", "peek", "?"],
	["Iterator<char>", "as_str", "?"],
	["Iterator<Store>", "collect", "?"],
	["str", "parse", "?"],
	["Store", "clone", "?"],
	["Option<Box<Store>>", "as_deref", "Option<~Store>"],
	["Option<Store>", "as_deref", "Option<?>"],
	["Option<Result<Store,u8>>", "transpose", "Result<Option<Store>,u8>"],
	["Cow<str>", "into_owned", "String"],
	["Cow<slice<u8>>", "to_mut", "~Vec<u8>"],
	["rc::Weak<Store>", "upgrade", "Option<Rc<Store>>"],
	["Weak<Store>", "upgrade", "Option<Arc<Store>>"],
	["Path", "join", "PathBuf"],
	["PathBuf", "parent", "Option<~Path>"],
	["u32", "checked_add", "Option<u32>"],
	["u32", "to_string", "String"],
	["Cow<str>", "to_string", "String"],
	["Box<u8>", "clone", "Box<u8>"],
	["Box<Store>", "clone", "~Box<Store>"],
	["u32", "abs", "?"],
	["i32", "abs", "i32"],
	["PathBuf", "push", "tuple"],
	["PathBuf", "pop", "bool"],
	["Vec", "pop", "Option<?>"],
])("says only what std promises: %s.%s", (on, method, want) => {
	expect(printTy(stdMethod(parse(on), method, UNKNOWN).result)).toBe(want);
});

it.each([
	["or_else", "Result<u32,u16>", "Result<Store,u16>"],
	["or_else", "?", "Result<Store,?>"],
	["and_then", "Result<u32,u16>", "Result<u32,u8>"],
	["and_then", "?", "Result<?,u8>"],
])(
	"keeps the receiver's part of a Result through %s with %s",
	(method, closure, want) => {
		const receiver = parse("Result<Store,u8>");
		const result = closure === "?" ? UNKNOWN : parse(closure);
		expect(printTy(stdMethod(receiver, method, result).result)).toBe(want);
	},
);

it.each([
	["Option<&Store>", "map_or"],
	["Option<&Store>", "map_or_else"],
	["Result<&Store,u8>", "map_or"],
	["Result<&Store,u8>", "map_or_else"],
	["Iterator<&Store>", "fold"],
])(
	"leaves a result that another argument can coerce unknown: %s.%s",
	(on, method) => {
		const { result, params } = stdMethod(parse(on), method, std("u8"));
		expect(printTy(result)).toBe("?");
		if (method !== "map_or_else" || on.startsWith("Option"))
			expect(printTy(params.at(-1)!)).toBe("&Store");
	},
);

it("gives `drain` only to the set that has it", () => {
	const drain = (on: string) =>
		printTy(stdMethod(parse(on), "drain", UNKNOWN).result);
	expect(drain("HashSet<Store>")).toBe("Iterator<Store>");
	expect(drain("BTreeSet<Store>")).toBe("?");
});

it("knows the module of a trait that std defines more than once", () => {
	for (const n of [
		"AsFd",
		"AsRawFd",
		"FromRawFd",
		"IntoRawFd",
		"PermissionsExt",
		"DirEntryExt",
	])
		expect(STD_TRAIT_MODULES.has(n)).toBe(true);
});

it("gives nothing for a type that is not from std", () => {
	expect(stdMethod(read("Store"), "unwrap", UNKNOWN)).toEqual({
		result: UNKNOWN,
		params: [],
	});
	expect(stdMethod(UNKNOWN, "unwrap", UNKNOWN).result).toEqual(UNKNOWN);
});

it("types closure parameters and uses the closure's result", () => {
	const { result, params } = stdMethod(
		parse("Option<Store>"),
		"map",
		std("u8"),
	);
	expect(params.map(printTy)).toEqual(["Store"]);
	expect(printTy(result)).toBe("Option<u8>");
});

it("takes the item out of a closure's result only when it shows one", () => {
	const over = (result: Ty) =>
		printTy(stdMethod(parse("Iterator<u8>"), "filter_map", result).result);
	expect(over(parse("Option<Store>"))).toBe("Iterator<Store>");
	expect(over(UNKNOWN)).toBe("Iterator<?>");
});

it("knows std method names, also ones from macros", () => {
	for (const n of ["map", "trim", "unwrap_or", "pow", "checked_add"])
		expect(STD_SELF_METHODS.has(n)).toBe(true);
	for (const n of ["loud", "shout"])
		expect(STD_SELF_METHODS.has(n)).toBe(false);
});

it("knows the methods of std traits, provided ones included", () => {
	expect([...STD_TRAITS.get("Clone")!]).toEqual([
		["clone", "ref"],
		["clone_from", "mut"],
	]);
	expect(
		["next", "map", "max", "by_ref"].map((m) =>
			STD_TRAITS.get("Iterator")!.get(m),
		),
	).toEqual(["mut", "value", "value", "mut"]);
	expect(STD_TRAITS.get("Into")!.get("into")).toBe("value");
	expect(
		["Error", "Read", "ToOwned", "Hash", "Iterator"].map((n) =>
			STD_TRAIT_MODULES.get(n),
		),
	).toEqual(["error", "io", "borrow", "hash", "iter"]);
	expect([
		STD_TRAITS.has("Write"),
		STD_TRAITS.get("fmt::Write")!.has("write_str"),
		STD_TRAITS.get("fmt::Write")!.has("flush"),
		STD_TRAITS.get("io::Write")!.has("flush"),
	]).toEqual([false, true, false, true]);
	expect(STD_UNSTABLE.has("Iterator.intersperse")).toBe(true);
	expect(STD_UNSTABLE.has("Iterator.next")).toBe(false);
	expect(STD_DYN_METHODS.has("downcast_ref")).toBe(true);
});

it("knows which std traits another one implies", () => {
	const table = (map: ReadonlyMap<string, readonly string[]>) =>
		Object.fromEntries([...map].map(([k, v]) => [k, [...v].sort()]));
	expect(table(BLANKET_TRAITS)).toEqual({
		"*": ["Any", "Borrow", "BorrowMut", "Into", "TryInto"],
		Clone: ["ToOwned"],
		Display: ["ToString"],
		Iterator: ["IntoIterator"],
		Future: ["IntoFuture"],
	});
	expect(table(SUPERTRAITS)).toEqual({
		Copy: ["Clone"],
		Eq: ["PartialEq"],
		PartialOrd: ["PartialEq"],
		Ord: ["Eq", "PartialOrd"],
		Error: ["Debug", "Display"],
		DoubleEndedIterator: ["Iterator"],
		ExactSizeIterator: ["Iterator"],
		FusedIterator: ["Iterator"],
		BufRead: ["Read"],
		BorrowMut: ["Borrow"],
		DerefMut: ["Deref"],
		IndexMut: ["Index"],
		Fn: ["FnMut"],
		FnMut: ["FnOnce"],
		AsyncFn: ["AsyncFnMut"],
		AsyncFnMut: ["AsyncFnOnce"],
	});
});

it("knows what each pointer and reference has itself", () => {
	expect([...OWN_TRAITS.keys()].sort()).toEqual(
		["&", "&mut", ...POINTERS].sort(),
	);
	expect(OWN_TRAITS.get("&")!.always).toEqual([
		"Borrow",
		"Clone",
		"Deref",
		"Pointer",
		"Share",
	]);
	expect(OWN_TRAITS.get("&mut")!.always).toEqual([
		"Borrow",
		"BorrowMut",
		"Deref",
		"DerefMut",
		"Pointer",
		"SizeHint",
	]); // no Clone
	for (const n of ["AsFd", "Debug", "LowerHex", "PartialEq"])
		expect(OWN_TRAITS.get("&")!.whenInner).toContain(n); // LowerHex comes from a macro in the source
	expect([OWN_TRAITS.get("Arc")!.maybe, OWN_TRAITS.get("Cow")!.maybe]).toEqual([
		["Read", "Seek", "io::Write"],
		["Debug", "Display"],
	]);
	expect(OWN_TRAITS.get("Box")!.maybe).toContain("Future"); // only for Unpin types
	expect([
		[...OWN_TRAITS.get("Pin")!.methods],
		[...OWN_TRAITS.get("Cow")!.methods].sort(),
	]).toEqual([
		[["as_ref", "ref"]],
		[
			["into_owned", "value"],
			["to_mut", "mut"],
		],
	]);
	for (const n of ["Rc", "Arc", "Cow", "RwLockReadGuard", "Ref"])
		for (const k of ["always", "whenInner", "maybe"] as const)
			expect(OWN_TRAITS.get(n)![k]).not.toContain("DerefMut");
});

it("knows the traits of common dependencies", () => {
	expect([...DEP_TRAITS.keys()].sort()).toEqual([
		"anyhow",
		"chrono",
		"clap",
		"serde",
		"serde_json",
		"tempfile",
		"thiserror",
		"toml",
		"uuid",
		"wait-timeout",
	]);
	expect([...DEP_TRAITS.get("anyhow")!.traits.get("Context")!]).toEqual([
		["context", "value"],
		["with_context", "value"],
	]);
	expect(DEP_TRAITS.get("anyhow")!.traits.has("Result")).toBe(false);
	expect([...DEP_TRAITS.get("chrono")!.foreign]).toEqual(["Locale"]);
});

describe("dependency aliases", () => {
	const pkg = (name: string, deps: string) =>
		`[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\n${deps}`;
	const lock = (...packages: [string, string][]) =>
		packages
			.map(([n, v]) => `[[package]]\nname = "${n}"\nversion = "${v}"\n`)
			.join("");
	const DEPS =
		'anyhow = "1"\nserde_json = "1"\nclap = "4"\nchrono = "0.4"\ntoml = "0.8"\nuuid = "1"\n';
	const LOCK = lock(
		["anyhow", "1.0.105"],
		["serde_json", "1.0.100"],
		["clap", "4.6.10"],
		["chrono", "0.4.45"],
		["toml", "0.8.23"],
		["uuid", "1.29.3"],
	);

	/** The type of `probe`'s parameter in `file` of a repo made of `files`. */
	function inRepo(files: Record<string, string>, file = "src/lib.rs"): string {
		const contents = new Map(Object.entries(files));
		const decls = new Map<string, FileDecls>();
		for (const [name, source] of contents) {
			if (name.endsWith(".rs"))
				decls.set(
					name,
					collectDeclarations(name, source, parseRust(parser, source)!),
				);
		}
		const graph = buildModules(
			readCrates(contents, new Set(contents.keys())),
			decls,
		);
		const [parameter] = decls
			.get(file)!
			.tree.rootNode.descendantsOfType("parameter");
		return printTy(
			typeOf(
				parameter!.childForFieldName("type"),
				{ file, modPath: [], locals: [] },
				UNKNOWN,
				new Map(),
				graph,
			),
		);
	}

	const alias = (
		written: string,
		extra = "",
		deps = DEPS,
		locked: string | null = LOCK,
	): string =>
		inRepo({
			"Cargo.toml": pkg("fixture", deps),
			...(locked === null ? {} : { "Cargo.lock": locked }),
			"src/lib.rs": `pub struct Store; ${extra}\nfn probe(x: ${written}) {}`,
		});

	it.each([
		["anyhow::Result<Store>", "", "Result<Store,?>"],
		["anyhow::Result<Store, u8>", "", "Result<Store,u8>"],
		["Result<Store>", "use anyhow::Result;", "Result<Store,?>"],
		["Result<Store, u8>", "use anyhow::Result;", "Result<Store,u8>"],
		["serde_json::Result<Store>", "", "Result<Store,?>"],
		["serde_json::error::Result<Store>", "", "Result<Store,?>"],
		["clap::error::Result<Store>", "", "Result<Store,?>"],
		["clap::error::Result<Store, u8>", "", "Result<Store,u8>"],
		["chrono::ParseResult<Store>", "", "Result<Store,?>"],
		["chrono::format::ParseResult<Store>", "", "Result<Store,?>"],
		["toml::value::Array", "", "Vec<?>"],
		["uuid::Bytes", "", "array<u8>"],
		["clap::Result<Store>", "", "outside"],
		["anyhow::Error", "", "outside"],
	])("reads %s beside '%s'", (written, extra, want) => {
		expect(alias(written, extra)).toBe(want);
	});

	it("looks a renamed dependency up by its package name", () => {
		const deps = 'oops = { package = "anyhow", version = "1" }\n';
		expect(alias("oops::Result<Store>", "", deps)).toBe("Result<Store,?>");
	});

	it.each([
		["no lock file", null, "outside"],
		["a lock file without the package", lock(["other", "1.0.0"]), "outside"],
		[
			"an older compatible version",
			lock(["anyhow", "1.0.90"]),
			"Result<Store,?>",
		],
		["a newer version", lock(["anyhow", "1.0.106"]), "outside"],
		["an incompatible version", lock(["anyhow", "0.9.9"]), "outside"],
		[
			"one of two versions that does not fit",
			lock(["anyhow", "1.0.105"], ["anyhow", "0.9.9"]),
			"outside",
		],
	])("needs a version that fits: %s", (_n, locked, want) => {
		expect(alias("anyhow::Result<Store>", "", DEPS, locked)).toBe(want);
	});

	it("leaves an undeclared crate alone", () => {
		expect(alias("anyhow::Result<Store>", "", "")).toBe("outside");
	});

	it.each([
		["1.0.105", "Result<Store,?>"],
		["2.0.0", "outside"],
	])("asks every crate of a file, the second one with %s", (version, want) => {
		const files = {
			"a/Cargo.toml": pkg("a", 'anyhow = "1"\n'),
			"a/Cargo.lock": lock(["anyhow", "1.0.105"]),
			"a/src/lib.rs": "mod shared;",
			"a/src/shared.rs":
				"pub struct Store; fn probe(x: anyhow::Result<Store>) {}",
			"b/Cargo.toml": pkg("b", 'anyhow = "1"\n'),
			"b/Cargo.lock": lock(["anyhow", version]),
			"b/src/lib.rs": '#[path = "../../a/src/shared.rs"] mod shared;',
		};
		expect(inRepo(files, "a/src/shared.rs")).toBe(want);
	});

	it.each([
		["1.2.3", "1.2.3", true],
		["1.2.3", "1.0.0", true],
		["1.2.3", "1.2.4", false],
		["1.2.3", "1.3.0", false],
		["1.2.3", "0.2.3", false],
		["1.2.3", "2.0.0", false],
		["0.8.23", "0.8.1", true],
		["0.8.23", "0.7.0", false],
		["0.0.3", "0.0.3", true],
		["0.0.3", "0.0.2", false],
		["1.2.3", "1.2.3+build.1", true],
		["1.2.3", "1.2.0-rc.1", false],
	])("fits %s as read and %s as locked: %s", (read, locked, fits) => {
		expect(versionFits(read, [locked])).toBe(fits);
	});

	it("fits no version without a lock file", () => {
		expect(versionFits("1.0.0", [])).toBe(false);
	});

	it("reads the versions that the trait table reads", () => {
		for (const { crate, version } of DEP_ALIASES.values())
			expect(version).toBe(DEP_TRAITS.get(crate)!.version);
	});
});
