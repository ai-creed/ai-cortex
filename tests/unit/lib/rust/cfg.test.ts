import { expect, it } from "vitest";
import {
	certainNames,
	coversAll,
	topicsOf,
} from "../../../../src/lib/rust/cfg.js";

it.each<[string, string[][], string[], boolean]>([
	["a predicate", [["cfg(unix)"]], [], false],
	["a pair", [["cfg(unix)"], ["cfg(not(unix))"]], [], true],
	[
		"a pair with a value",
		[['cfg(feature="a,b)")'], ['cfg(not(feature="a,b)"))']],
		[],
		true,
	],
	[
		"two values of one key",
		[['cfg(target_os="linux")'], ['cfg(not(target_os="macos"))']],
		[],
		false,
	],
	["two predicates", [["cfg(unix)"], ["cfg(windows)"]], [], false],
	[
		"two with the rest",
		[["cfg(unix)"], ["cfg(windows)"], ["cfg(not(any(unix,windows,)))"]],
		[],
		true,
	],
	[
		"two attributes on one item",
		[["cfg(unix)", "cfg(test)"], ["cfg(not(all(unix,test)))"]],
		[],
		true,
	],
	["what holds around", [["cfg(unix)"]], ["cfg(unix)"], true],
	["a wider one around", [["cfg(unix)"]], ["cfg(any(unix,windows))"], false],
	["a narrower one", [["cfg(unix)"]], ["cfg(all(unix,test))"], true],
	["another one around", [["cfg(unix)"]], ["cfg(test)"], false],
	["an operator of its own", [["cfg(version(1.0))"]], [], false],
	[
		"a pair of it",
		[["cfg(version(1.0))"], ["cfg(not(version(1.0)))"]],
		[],
		true,
	],
	["nothing", [], [], false],
	["what always holds", [["cfg(all())"]], [], true],
	["what never does", [["cfg(any())"]], [], false],
	["what does not parse", [["cfg(not(unix)"], ["cfg(unix)"]], [], false],
	["an empty one", [["cfg()"], [""]], [], false],
	[
		"too many atoms to try",
		[["cfg(any(a,b,c,d,e,f,g,h,i))"], ["cfg(not(any(a,b,c,d,e,f,g,h,i)))"]],
		[],
		false,
	],
])("tells whether cfg leaves nothing out: %s", (_name, ways, held, want) => {
	expect(coversAll(ways, held)).toBe(want);
});

const OS = ["linux", "macos", "ios", "android", "netbsd", "openbsd"];
const isOs = (name: string): string => `target_os="${name}"`;

it.each<[string, string, string, boolean]>([
	["another system", 'not(target_os="redox")', 'target_os="linux"', true],
	["the same system", 'not(target_os="linux")', 'target_os="linux"', false],
	[
		"one of two other systems",
		'not(target_os="redox")',
		'any(target_os="linux",target_os="macos")',
		true,
	],
	[
		"one of two systems",
		'not(target_os="macos")',
		'any(target_os="linux",target_os="macos")',
		false,
	],
	["another processor", 'not(target_arch="arm")', 'target_arch="x86"', true],
	["another key", 'not(target_arch="arm")', 'target_os="linux"', false],
	["another way to panic", 'not(panic="abort")', 'panic="unwind"', true],
	["Windows by its short name", "windows", 'target_os="windows"', true],
	["Windows by its long name", 'target_os="windows"', "windows", true],
	["the family of Windows", 'target_family="windows"', "windows", true],
	["the family of Unix", 'target_family="unix"', "unix", true],
	["Windows on Unix", "not(windows)", "unix", true],
	["Windows on another system", "not(windows)", 'target_os="linux"', true],
	["Unix on a system of it", "unix", 'target_os="linux"', false],
	["a family beside Unix", 'not(target_family="wasm")', "unix", false],
	[
		"two things that a processor can have",
		'not(target_feature="sse2")',
		'target_feature="avx"',
		false,
	],
	["two features", 'not(feature="a")', 'feature="b"', false],
	[
		"more systems than other names can be tried",
		`not(any(${[...OS, "ios"].map(isOs)},windows,target_os="hurd"))`,
		'target_os="freebsd"',
		true,
	],
])("knows what a target has only one of: %s", (_name, way, held, want) => {
	const all = [`cfg(${held})`];
	expect(coversAll([[`cfg(${way})`]], all)).toBe(want);
	const names = new Set(all.flatMap(certainNames));
	expect(coversAll([[`cfg(${way})`]], [], names)).toBe(want && names.size > 0);
	const topics = new Set(all.flatMap(topicsOf));
	const isAbout = topicsOf(`cfg(${way})`).some((topic) => topics.has(topic));
	expect(isAbout || !want).toBe(true);
});

it("knows which texts say nothing about one another", () => {
	expect(topicsOf('cfg(all(test,not(feature="a")))')).toEqual([
		"test",
		'feature="a"',
	]);
	expect(topicsOf("cfg(any(unix,windows))")).toEqual(
		topicsOf('cfg(any(target_os="linux",target_os="ios"))'),
	);
	expect(topicsOf("cfg(not(unix)")).toEqual(["cfg(not(unix)"]);
});

it("knows of too many names only what stands there word for word", () => {
	const way = ["cfg(z)", `cfg(any(${[..."abcdefghij"]}))`];
	expect(coversAll([["cfg(q)"], way], [...way, "cfg(x)"])).toBe(true);
	expect(coversAll([[...way, "cfg(q)"]], way)).toBe(false);
	expect(coversAll([way], way.slice(1))).toBe(false);
});

it("tries every system where each has a branch of its own", () => {
	const all = [...OS, "windows", "freebsd", "dragonfly"].map(isOs);
	const rest = `cfg(not(any(${all})))`;
	const ways = [...all.map((os) => [`cfg(${os})`]), [rest]];
	expect(coversAll(ways, [])).toBe(true);
	expect(coversAll(ways.slice(1), [])).toBe(false);
	expect(coversAll(ways.slice(0, -1), [])).toBe(false);
});
