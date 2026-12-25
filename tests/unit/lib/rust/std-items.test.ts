import { describe, expect, it } from "vitest";
import {
	PRELUDE,
	PRELUDE_TRAIT_MODULES,
	PRIMITIVES,
} from "../../../../src/lib/rust/prelude.js";
import {
	globOfStdBrings,
	isInStd,
	kindInStd,
	mayBeAlias,
	mayBeTypeOutside,
} from "../../../../src/lib/rust/std-items.js";
import { STD_TRAIT_MODULES } from "../../../../src/lib/rust/std-names.js";
import { STD_TYPES } from "../../../../src/lib/rust/std-table.js";

const at = (path: string): string[] => path.split("::");

describe("what std has at a path", () => {
	it.each([
		["std", "module"],
		["std::collections::hash_map", "module"],
		["std::i32", "module"],
		["std::vec", "module"],
		["alloc::vec::Vec", "type"],
		["std::time::Instant", "type"],
		["std::fmt::Write", "trait"],
		["std::error::Error", "trait"],
		["std::io::Error", "type"],
		["std::fmt::Display", "trait"],
		["std::path::Display", "type"],
		["std::fmt::Debug", "trait"], // and a macro
		["core::marker::Send", "trait"],
		["std::os::unix::fs::MetadataExt", "trait"],
		["std::os::windows::fs::MetadataExt", "trait"],
		["std::prelude::v1::Iterator", "trait"],
		["std::net::IpAddr", "type"],
		["std::net::IpAddr::V4", "both"],
		["std::cmp::Reverse", "both"],
		["std::fmt::Error", "both"],
		["std::io::Result", "alias"],
		["std::primitive::bool", "alias"],
		["std::os::raw::c_int", "alias"],
		["std::os::fd::RawFd", "alias"],
		["std::num::NonZeroU8", "type"],
		["std::sync::atomic::AtomicBool", "type"],
		["std::mem::swap", "value"],
		["std::f64::consts::PI", "value"],
		["std::alloc::alloc", "value"],
		["std::println", "macro"],
		["std::prelude::v1::Vec", "type"],
		["std::mem::other", "untold"],
		["std::other::go", "untold"],
		["std::arch::x86_64::_mm_pause", "untold"],
	])("tells the kind of %s", (path, want) => {
		expect(kindInStd(at(path))).toBe(want);
	});

	it.each([
		["std::mem", true, false],
		["std::fmt::Write", true, false],
		["std::option::Option::None", true, true],
		["std::mem::swap", false, true],
		["std::println", false, false],
		["std::mem::other", null, null],
	])("tells the namespaces of %s", (path, type, value) => {
		expect(isInStd(at(path), "type")).toBe(type);
		expect(isInStd(at(path), "value")).toBe(value);
	});

	it.each([
		["a function", "std::mem", "swap", false, true],
		["a type of C", "std::os::raw", "c_int", true, false],
		["nothing", "std::mem", "go", false, false],
		["something of a module that is not listed", "std::arch", "go", true, true],
		["something of no known module", "std::other", "go", true, true],
		["a variant", "std::cmp::Ordering", "Less", true, true],
	])("tells what a glob brings: %s", (_n, owner, name, type, value) => {
		expect(globOfStdBrings(at(owner), name, "type")).toBe(type);
		expect(globOfStdBrings(at(owner), name, "value")).toBe(value);
	});

	it.each([
		["std::os::raw::c_int", true, true],
		["std::num::NonZeroU8", false, true],
		["std::mem::other", true, true],
		["std::mem", false, false],
		["std::mem::swap", false, false],
		["dep::Text", true, true],
		["dep::c_int", true, true],
		["dep::parse", true, false],
		["dep", false, false],
	])("tells what may be a type or its alias: %s", (path, alias, type) => {
		expect(mayBeAlias(at(path))).toBe(alias);
		expect(mayBeTypeOutside(at(path))).toBe(type);
	});

	it("has each trait of the other tables as one", () => {
		// Those of `os` stand in a module of each system.
		const paths = [...STD_TRAIT_MODULES]
			.filter(([, module]) => module !== "os")
			.map(([name, m]) => `std::${m}::${name.replace(/^.*::/u, "")}`);
		expect(paths.length).toBeGreaterThan(50);
		expect(paths.filter((path) => kindInStd(at(path)) !== "trait")).toEqual([]);
	});

	it("has all that the other tables name", () => {
		// `std::primitive` leaves out the types that only a nightly rustc has.
		const primitives = [...PRIMITIVES].filter((n) => !/^f(?:16|128)$/u.test(n));
		const paths = [
			...[...STD_TYPES.keys()].map((path) => `std::${path}`),
			...primitives.map((name) => `std::primitive::${name}`),
			...[...PRELUDE.type.values(), ...PRELUDE.value.values()].map((path) =>
				path.join("::"),
			),
			...[...PRELUDE_TRAIT_MODULES].map(([name, m]) => `std::${m}::${name}`),
		];
		expect(paths.length).toBeGreaterThan(100);
		expect(paths.filter((path) => kindInStd(at(path)) === "untold")).toEqual(
			[],
		);
	});
});
