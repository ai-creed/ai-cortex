import { expect, it } from "vitest";
import { coversAll } from "../../../../src/lib/rust/cfg.js";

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
