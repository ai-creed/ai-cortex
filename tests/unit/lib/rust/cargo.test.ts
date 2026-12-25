import { describe, expect, it } from "vitest";
import { readCrates, type Crate } from "../../../../src/lib/rust/cargo.js";
import { versionFits } from "../../../../src/lib/rust/std-table.js";
import { cpuTimer } from "../../../helpers/cpu-time.js";

const pkg = (name: string, rest = ""): string =>
	`[package]\nname = "${name}"\nversion = "0.1.0"\n${rest}`;

function crates(manifests: Record<string, string>, files: string[]): Crate[] {
	return readCrates(new Map(Object.entries(manifests)), new Set(files));
}

function crateAt(all: Crate[], root: string): Crate {
	const found = all.find((c) => c.root === root);
	if (!found) throw new Error(`no crate at ${root}`);
	return found;
}

const targets = (all: Crate[]): string[] =>
	all.map((c) => `${c.kind} ${c.name} ${c.root}`).sort();

const names = (all: Crate[], root: string): string[] =>
	[...crateAt(all, root).names.keys()].sort();

const outside = (all: Crate[], root: string): string[] =>
	[...crateAt(all, root).outside.keys()].sort();

it("reads names and explicit target paths", () => {
	const all = crates(
		{
			"Cargo.toml": pkg(
				"my-app",
				'[lib]\nname = "core_x"\npath = "lib/entry.rs"\n[[bin]]\nname = "tool"\npath = "cli/t.rs"\n',
			),
		},
		["lib/entry.rs", "cli/t.rs"],
	);
	expect(targets(all)).toEqual([
		"bin tool cli/t.rs",
		"lib core_x lib/entry.rs",
	]);
});

it.each([
	["lib", "src/lib.rs"],
	["bin", "src/main.rs"],
	["bin", "src/bin/a.rs"],
	["bin", "src/bin/b/main.rs"],
	["test", "tests/t.rs"],
	["test", "tests/u/main.rs"],
	["example", "examples/e.rs"],
	["bench", "benches/b.rs"],
	["build", "build.rs"],
])("finds each default target: %s %s", (kind, root) => {
	const all = crates({ "Cargo.toml": pkg("app") }, [root]);
	expect(all.map((c) => [c.kind, c.root])).toEqual([[kind, root]]);
});

it.each([
	["proc-macro = true", "[lib]\nproc-macro = true\n", true],
	["the old key", "[lib]\nproc_macro = true\n", true],
	["its crate type", '[lib]\ncrate-type = ["proc-macro"]\n', true],
	["quote", '[dependencies]\nquote = "1"\n', true],
	["a renamed one", '[dependencies]\npm = { package = "proc-macro2" }\n', true],
	["quote for its tests", '[dev-dependencies]\nquote = "1"\n', false],
	["another dependency", '[dependencies]\nquoted = "1"\n', false],
])("tells whether a library may write tokens: %s", (_n, rest, want) => {
	const files = ["src/lib.rs", "tests/t.rs"];
	const all = crates({ "Cargo.toml": pkg("app", rest) }, files);
	expect(all.map((c) => c.writesTokens)).toEqual([want, false]);
});

it("does not take tests/common/mod.rs as a target", () => {
	const all = crates({ "Cargo.toml": pkg("app") }, [
		"tests/common/mod.rs",
		"tests/t.rs",
	]);
	expect(all.map((c) => c.root)).toEqual(["tests/t.rs"]);
});

it("honors autobins = false and build = false", () => {
	const all = crates(
		{
			"Cargo.toml": pkg(
				"app",
				'autobins = false\nbuild = false\n[[bin]]\nname = "kept"\npath = "cli/kept.rs"\n',
			),
		},
		["src/main.rs", "src/bin/a.rs", "build.rs", "cli/kept.rs"],
	);
	expect(all.map((c) => c.root)).toEqual(["cli/kept.rs"]);
});

it("resolves workspace and renamed dependencies", () => {
	const all = crates(
		{
			"Cargo.toml":
				'[workspace]\nmembers = ["a", "core-lib", "util"]\n[workspace.dependencies]\ncore-lib = { path = "core-lib" }\n',
			"a/Cargo.toml": pkg(
				"a",
				'[dependencies]\ncore-lib.workspace = true\ntools = { path = "../util", package = "util" }\n',
			),
			"core-lib/Cargo.toml": pkg("core-lib"),
			"util/Cargo.toml": pkg("util"),
		},
		["a/src/lib.rs", "core-lib/src/lib.rs", "util/src/lib.rs"],
	);
	expect([...crateAt(all, "a/src/lib.rs").names]).toEqual([
		["core_lib", "core-lib/src/lib.rs"],
		["tools", "util/src/lib.rs"],
	]);
});

it.each([
	[
		"matched by members",
		'[workspace]\nmembers = ["crates/*"]',
		"crates/app",
		true,
	],
	[
		"excluded",
		'[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/app"]',
		"crates/app",
		false,
	],
	[
		"path dependency of a member",
		'[workspace]\nmembers = ["top"]',
		"crates/app",
		true,
	],
	["in neither", '[workspace]\nmembers = ["other"]', "crates/app", false],
])(
	"inherits only as a workspace member: %s",
	(label, workspace, dir, inherits) => {
		const manifests: Record<string, string> = {
			"Cargo.toml": `${workspace}\n[workspace.dependencies]\ncore-lib = { path = "core-lib" }\n`,
			[`${dir}/Cargo.toml`]: pkg(
				"app",
				"[dependencies]\ncore-lib.workspace = true\n",
			),
			"core-lib/Cargo.toml": pkg("core-lib"),
		};
		if (label === "path dependency of a member") {
			manifests["top/Cargo.toml"] = pkg(
				"top",
				'[dependencies]\napp = { path = "../crates/app" }\n',
			);
		}
		const all = crates(manifests, [`${dir}/src/lib.rs`, "core-lib/src/lib.rs"]);
		expect(names(all, `${dir}/src/lib.rs`)).toEqual(
			inherits ? ["core_lib"] : [],
		);
	},
);

const tables = {
	"Cargo.toml": pkg(
		"p",
		[
			"[dependencies]",
			'n = { path = "n" }',
			"[dev-dependencies]",
			'd = { path = "d" }',
			"[build-dependencies]",
			'b = { path = "b" }',
			"[target.'cfg(unix)'.dependencies]",
			't = { path = "t" }',
		].join("\n"),
	),
	"n/Cargo.toml": pkg("n"),
	"d/Cargo.toml": pkg("d"),
	"b/Cargo.toml": pkg("b"),
	"t/Cargo.toml": pkg("t"),
};

const tableFiles = [
	"src/lib.rs",
	"src/main.rs",
	"tests/x.rs",
	"examples/e.rs",
	"benches/h.rs",
	"build.rs",
	"n/src/lib.rs",
	"d/src/lib.rs",
	"b/src/lib.rs",
	"t/src/lib.rs",
];

it("gives each target the names of its own tables", () => {
	const all = crates(tables, tableFiles);
	expect(names(all, "src/lib.rs")).toEqual(["d", "n", "t"]);
	for (const root of [
		"src/main.rs",
		"tests/x.rs",
		"examples/e.rs",
		"benches/h.rs",
	]) {
		expect(names(all, root)).toEqual(["d", "n", "p", "t"]);
	}
	expect(names(all, "build.rs")).toEqual(["b"]);
});

it("lets each target name its own library", () => {
	const all = crates({ "Cargo.toml": pkg("app") }, tableFiles);
	for (const root of [
		"src/main.rs",
		"tests/x.rs",
		"examples/e.rs",
		"benches/h.rs",
	]) {
		expect([...crateAt(all, root).names]).toEqual([["app", "src/lib.rs"]]);
	}
	expect(names(all, "src/lib.rs")).toEqual([]);
	expect(names(all, "build.rs")).toEqual([]);
});

it("leaves out a registry dependency and a path outside the repo", () => {
	const all = crates(
		{
			"app/Cargo.toml": pkg(
				"app",
				'[dependencies]\nserde = "1"\nfar = { path = "../../far" }\nabs = { path = "/opt/abs" }\ngone = { path = "../vendor/gone" }\n',
			),
		},
		["app/src/lib.rs"],
	);
	expect(names(all, "app/src/lib.rs")).toEqual([]);
	expect(outside(all, "app/src/lib.rs")).toEqual([
		"abs",
		"far",
		"gone",
		"serde",
	]);
});

it("reads the locked versions of outside crates", () => {
	const manifest = pkg(
		"app",
		'[dependencies]\nanyhow = "1"\nclock = { package = "chrono", version = "0.4" }\n',
	);
	const lock = [
		["anyhow", "1.0.105"],
		["chrono", "0.4.45"],
		["chrono", "0.3.1"],
	]
		.map(([n, v]) => `[[package]]\nname = "${n}"\nversion = "${v}"\n`)
		.join("\n");
	const locked = crates(
		{ "Cargo.toml": manifest, "Cargo.lock": `version = 4\n${lock}` },
		["src/lib.rs"],
	);
	expect(Object.fromEntries(crateAt(locked, "src/lib.rs").outside)).toEqual({
		anyhow: { package: "anyhow", versions: ["1.0.105"] },
		clock: { package: "chrono", versions: ["0.3.1", "0.4.45"] },
	});
	const unlocked = crates({ "Cargo.toml": manifest }, ["src/lib.rs"]);
	expect(Object.fromEntries(crateAt(unlocked, "src/lib.rs").outside)).toEqual({
		anyhow: { package: "anyhow", versions: [] },
		clock: { package: "chrono", versions: [] },
	});
});

const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

it.each([
	["crates.io", CRATES_IO, true],
	["the sparse index of crates.io", "sparse+https://index.crates.io/", true],
	["git", "git+https://example.com/anyhow#abc123", false],
	["another registry", "registry+https://example.com/index", false],
])("fits a locked version only when it comes from %s", (_n, source, fits) => {
	const manifest = pkg("app", '[dependencies]\nanyhow = "1"\n');
	const lock = `[[package]]\nname = "anyhow"\nversion = "1.0.105"\nsource = "${source}"\n`;
	const all = crates({ "Cargo.toml": manifest, "Cargo.lock": lock }, [
		"src/lib.rs",
	]);
	const versions = crateAt(all, "src/lib.rs").outside.get("anyhow")!.versions;
	expect(versionFits("1.0.105", versions)).toBe(fits);
});

it("takes the lock file at the workspace root of the member", () => {
	const lock = (version: string): string =>
		`[[package]]\nname = "anyhow"\nversion = "${version}"\n`;
	const member = pkg("app", '[dependencies]\nanyhow = "1"\n');
	const all = crates(
		{
			"ws/Cargo.toml": '[workspace]\nmembers = ["app"]\n',
			"ws/Cargo.lock": lock("1.0.2"),
			"ws/app/Cargo.toml": member,
			"ws/app/Cargo.lock": lock("1.0.1"),
			"solo/Cargo.toml": member,
			"solo/Cargo.lock": lock("1.0.3"),
		},
		["ws/app/src/lib.rs", "solo/src/lib.rs"],
	);
	const versions = (root: string) =>
		crateAt(all, root).outside.get("anyhow")?.versions;
	expect(versions("ws/app/src/lib.rs")).toEqual(["1.0.2"]);
	expect(versions("solo/src/lib.rs")).toEqual(["1.0.3"]);
});

describe("the features of a package", () => {
	const all = crates(
		{
			"app/Cargo.toml": pkg(
				"app",
				[
					"[features]",
					'default = ["full"]',
					'full = ["util/fast", "t/slow", "gone", "dep:serde", "other/x"]',
					"[dependencies]",
					'util = { path = "../util", optional = true }',
					'serde = { version = "1", optional = true }',
					'other = "1"',
					"[dev-dependencies]",
					't = { package = "tools", path = "../tools" }',
				].join("\n"),
			),
			"util/Cargo.toml": pkg("util", '[features]\nfast = ["std"]\nstd = []\n'),
			"tools/Cargo.toml": pkg("tools", "[features]\nslow = []\n"),
		},
		[
			"app/src/lib.rs",
			"app/src/main.rs",
			"app/tests/it.rs",
			"util/src/lib.rs",
			"tools/src/lib.rs",
		],
	);
	const own = (root: string, feature: string): string =>
		`${crateAt(all, root).package}:feature="${feature}"`;
	const lib = "app/src/lib.rs";

	it("belong to all crates of the package and to no other one", () => {
		const ids = all.map((c) => [c.root.split("/")[0], c.package]);
		expect(new Set(ids.map((id) => id.join())).size).toBe(3);
		expect(new Set(all.map((c) => c.package)).size).toBe(3);
	});

	it("turn on what their lines name in packages of the repo", () => {
		expect(crateAt(all, lib).turnsOn(own(lib, "default"))).toEqual([
			own(lib, "full"),
		]);
		expect(crateAt(all, lib).turnsOn(own(lib, "full"))).toEqual([
			own("util/src/lib.rs", "fast"),
		]);
		expect(crateAt(all, lib).turnsOn(own("util/src/lib.rs", "fast"))).toEqual([
			own("util/src/lib.rs", "std"),
		]);
	});

	it("reach a dev-dependency only from the tests", () => {
		const test = crateAt(all, "app/tests/it.rs");
		expect(test.turnsOn(own(lib, "full"))).toEqual([
			own("util/src/lib.rs", "fast"),
			own("tools/src/lib.rs", "slow"),
		]);
	});

	it.each(["test", "p99:test", 'p99:feature="x"', "feature"])(
		"are no other name: %s",
		(name) => {
			expect(crateAt(all, lib).turnsOn(name)).toEqual([]);
		},
	);
});

it("skips a manifest that does not parse and keeps the others", () => {
	const all = crates(
		{
			"Cargo.toml": "[package\nname = ",
			"Cargo.lock": "[[package",
			"a/Cargo.toml": pkg(
				"a",
				'[dependencies]\nbroken = { path = "../broken" }\n',
			),
			"broken/Cargo.toml": "= nonsense",
			"odd/Cargo.toml": "[package]\nname = 3\n",
			"types/Cargo.toml": [
				"bin = 3",
				'test = [1, "x", { name = 2 }]',
				"workspace = 4",
				'target = "x"',
				"dependencies = 5",
				"[package]",
				'name = "types"',
				"edition = 2021",
				"build = 1",
				'autotests = "no"',
				"[dev-dependencies]",
				"one = 1",
				"two = { path = 2, package = 3, workspace = 'yes' }",
				"[lib]",
				"name = 1",
				"path = 2",
				"crate-type = 3",
			].join("\n"),
		},
		["src/lib.rs", "a/src/lib.rs", "broken/src/lib.rs", "types/src/lib.rs"],
	);
	expect(targets(all)).toEqual([
		"lib a a/src/lib.rs",
		"lib types types/src/lib.rs",
	]);
	expect(names(all, "a/src/lib.rs")).toEqual([]);
	// The code behind a broken manifest is in the repo, so its name is not an outside one.
	expect(outside(all, "a/src/lib.rs")).toEqual([]);
});

it("finds the workspace through package.workspace and through a parent folder", () => {
	const dependency = "[dependencies]\ncore-lib.workspace = true\n";
	const all = crates(
		{
			"ws/Cargo.toml":
				'[workspace]\nmembers = ["../pointing", "deep/er/child"]\n[workspace.dependencies]\ncore-lib = { path = "../core-lib" }\n',
			"ws/deep/er/child/Cargo.toml": pkg("child", dependency),
			"pointing/Cargo.toml": pkg(
				"pointing",
				`workspace = "../ws"\n${dependency}`,
			),
			"core-lib/Cargo.toml": pkg("core-lib"),
		},
		[
			"ws/deep/er/child/src/lib.rs",
			"pointing/src/lib.rs",
			"core-lib/src/lib.rs",
		],
	);
	expect(names(all, "ws/deep/er/child/src/lib.rs")).toEqual(["core_lib"]);
	expect(names(all, "pointing/src/lib.rs")).toEqual(["core_lib"]);
});

describe("workspace membership as Cargo decides it", () => {
	const root = (workspace: string): string =>
		`${workspace}\n[workspace.dependencies]\ncore-lib = { path = "core-lib" }\n`;
	const app = pkg("app", "[dependencies]\ncore-lib.workspace = true\n");
	const files = ["crates/app/src/lib.rs", "core-lib/src/lib.rs"];

	it.each([
		[
			"exclude is not a glob",
			'[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/a*"]',
			true,
		],
		[
			"exclude covers a whole folder",
			'[workspace]\nmembers = ["crates/*"]\nexclude = ["crates"]',
			false,
		],
		[
			"a literal member beats exclude",
			'[workspace]\nmembers = ["crates/app"]\nexclude = ["crates/app"]',
			true,
		],
		[
			"a single star stays in one folder",
			'[workspace]\nmembers = ["*"]',
			false,
		],
		[
			"a member path with a trailing slash",
			'[workspace]\nmembers = ["crates/app/"]',
			true,
		],
	])("%s", (_label, workspace, inherits) => {
		const all = crates(
			{
				"Cargo.toml": root(workspace),
				"crates/app/Cargo.toml": app,
				"core-lib/Cargo.toml": pkg("core-lib"),
			},
			files,
		);
		expect(names(all, "crates/app/src/lib.rs")).toEqual(
			inherits ? ["core_lib"] : [],
		);
	});

	const isMember = (pattern: string, dir: string): boolean => {
		const all = crates(
			{
				"Cargo.toml": root(`[workspace]\nmembers = ['${pattern}']`),
				[`${dir}/Cargo.toml`]: app,
				"core-lib/Cargo.toml": pkg("core-lib"),
			},
			[`${dir}/src/lib.rs`, "core-lib/src/lib.rs"],
		);
		return names(all, `${dir}/src/lib.rs`).length > 0;
	};

	it.each([
		["crates/*", "crates/app", true],
		["crates/*", "crates/.app", true],
		["crates/*", "crates/a/b", false],
		["*/app", "crates/app", true],
		["crates/a*p", "crates/ap", true],
		["crates/a*b*c", "crates/a-b-b-cc", true],
		["crates/a*b*c", "crates/a-c-b", false],
		["crates/a?p", "crates/app", true],
		["crates/a?p", "crates/ap", false],
		["crates/?", "crates/é", true],
		["crates/?", "crates/𝒳", true],
		["crates/[ab]pp", "crates/app", true],
		["crates/[!ab]pp", "crates/app", false],
		["crates/[!ab]pp", "crates/cpp", true],
		["crates/v[0-9]", "crates/v2", true],
		["crates/v[0-9]", "crates/v", false],
		["crates/v[0-9]", "crates/v-", false],
		["crates/v[!0-9]", "crates/vx", true],
		["crates/[a-]", "crates/-", true],
		["crates/[]x]", "crates/]", true],
		["crates/[!]]", "crates/]", false],
		["**/app", "crates/deep/app", true],
		["**/app", "app", true],
		["crates/**", "crates/deep/er/app", true],
		["crates/**/app", "crates/app", true],
		["crates/**/app", "crates/a/b/app", true],
		["crates/**/a/**/app", "crates/b/a/c/a/app", true],
		["crates/**/a/**/app", "crates/b/c/app", false],
		["**/x/*", "a/x/b/x/c", true],
	])("matches %s against %s", (pattern, dir, expected) => {
		expect(isMember(pattern, dir)).toBe(expected);
	});

	it.each([
		["!crates/app", "crates/app"],
		["crates/(app|x)", "crates/app"],
		["crates/{app,x}", "crates/app"],
		["crates/a+", "crates/aa"],
		["crates/+(a)", "crates/aa"],
		["crates/a.p", "crates/axp"],
		["crates/^a", "crates/a"],
		["crates/[ab", "crates/a"],
		["crates/[]", "crates/a"],
	])("reads the other characters of %s as they are", (pattern, other) => {
		expect(isMember(pattern, pattern)).toBe(true);
		expect(isMember(pattern, other)).toBe(false);
	});

	it.each([
		["*a*a*a*a*a*a*a*ab", "a".repeat(44)],
		["(a+)+b", "a".repeat(26)],
		["**/a/**/a/**/a/**/a/**/a/**/a/**/b", "a/".repeat(44).slice(0, -1)],
	])("does not try every way to match %s", (pattern, dir) => {
		const spent = cpuTimer();
		expect(isMember(pattern, dir)).toBe(false);
		expect(spent()).toBeLessThan(250);
	});

	it('accepts the root package listed as "."', () => {
		const all = crates(
			{
				"Cargo.toml": `${pkg("app", "[dependencies]\ncore-lib.workspace = true\n")}${root('[workspace]\nmembers = ["."]')}`,
				"core-lib/Cargo.toml": pkg("core-lib"),
			},
			["src/lib.rs", "core-lib/src/lib.rs"],
		);
		expect(names(all, "src/lib.rs")).toEqual(["core_lib"]);
	});

	it("does not add a path dependency outside the workspace folder", () => {
		const all = crates(
			{
				"ws/Cargo.toml":
					'[workspace]\nmembers = ["top"]\n[workspace.dependencies]\nanyhow = "1"\n',
				"ws/top/Cargo.toml": pkg(
					"top",
					'[dependencies]\nfar = { path = "../../far" }\n',
				),
				"far/Cargo.toml": pkg(
					"far",
					"[dependencies]\nanyhow.workspace = true\n",
				),
			},
			["ws/top/src/lib.rs", "far/src/lib.rs"],
		);
		expect(names(all, "ws/top/src/lib.rs")).toEqual(["far"]);
		expect(outside(all, "far/src/lib.rs")).toEqual([]);
	});

	it("goes on to an outer workspace when the nearer one excludes the package", () => {
		const all = crates(
			{
				"Cargo.toml": root('[workspace]\nmembers = ["in/app"]'),
				"in/Cargo.toml": '[workspace]\nexclude = ["app"]\n',
				"in/app/Cargo.toml": app,
				"core-lib/Cargo.toml": pkg("core-lib"),
			},
			["in/app/src/lib.rs", "core-lib/src/lib.rs"],
		);
		expect(names(all, "in/app/src/lib.rs")).toEqual(["core_lib"]);
	});
});

describe("usable dependency names", () => {
	const app = (dependencies: string, rest = ""): Record<string, string> => ({
		"app/Cargo.toml": pkg("app", `${rest}[dependencies]\n${dependencies}\n`),
		"core-lib/Cargo.toml": pkg("core-lib", '[lib]\nname = "engine"\n'),
	});
	const files = ["app/src/lib.rs", "app/src/main.rs", "core-lib/src/lib.rs"];

	it.each([
		["the library's own name", 'core-lib = { path = "../core-lib" }', "engine"],
		[
			"a rename",
			'my-core = { path = "../core-lib", package = "core-lib" }',
			"my_core",
		],
		[
			"a rename to the package's own name",
			'core-lib = { path = "../core-lib", package = "core-lib" }',
			"core_lib",
		],
		[
			"an optional dependency",
			'core-lib = { path = "../core-lib", optional = true }',
			"engine",
		],
	])("uses %s", (_label, dependency, name) => {
		const all = crates(app(dependency), files);
		expect(names(all, "app/src/lib.rs")).toEqual([name]);
	});

	it("uses the key of a dependency renamed in the workspace", () => {
		const all = crates(
			{
				...app("shared.workspace = true\nclock.workspace = true"),
				"Cargo.toml":
					'[workspace]\nmembers = ["app"]\n[workspace.dependencies]\nshared = { path = "core-lib", package = "core-lib" }\nclock = { package = "chrono", version = "0.4" }\n',
			},
			files,
		);
		expect(names(all, "app/src/lib.rs")).toEqual(["shared"]);
		expect(crateAt(all, "app/src/lib.rs").outside.get("clock")?.package).toBe(
			"chrono",
		);
	});

	it.each([
		["cdylib", "crate-type"],
		["staticlib", "crate_type"],
	])("cannot name a %s library", (type, key) => {
		const manifests = app('core-lib = { path = "../core-lib" }');
		manifests["core-lib/Cargo.toml"] = pkg(
			"core-lib",
			`[lib]\n${key} = ["${type}"]\n`,
		);
		const all = crates(manifests, [...files, "core-lib/src/main.rs"]);
		for (const root of ["app/src/lib.rs", "core-lib/src/main.rs"]) {
			expect(names(all, root)).toEqual([]);
			expect(outside(all, root)).toEqual([]);
		}
	});

	it("reads the underscore tables and [project]", () => {
		const all = crates(
			{
				"Cargo.toml":
					'[project]\nname = "old"\nversion = "0.1.0"\n[dev_dependencies]\nd = "1"\n[build_dependencies]\nb = "1"\n[target.x86_64-unknown-linux-gnu.dev_dependencies]\nt = "1"\n',
			},
			["src/lib.rs", "build.rs"],
		);
		expect(outside(all, "src/lib.rs")).toEqual(["d", "t"]);
		expect(outside(all, "build.rs")).toEqual(["b"]);
	});

	it("drops a name that could mean two crates", () => {
		const all = crates(
			{
				...app('app = { path = "../core-lib", package = "core-lib" }'),
			},
			files,
		);
		expect(names(all, "app/src/lib.rs")).toEqual(["app"]);
		expect(names(all, "app/src/main.rs")).toEqual([]);
		expect(outside(all, "app/src/main.rs")).toEqual([]);
	});

	it("keeps the library's name under a dev-dependency on itself", () => {
		const all = crates(
			{
				"Cargo.toml": pkg("app", '[dev-dependencies]\napp = { path = "." }\n'),
			},
			["src/lib.rs", "src/main.rs"],
		);
		for (const root of ["src/lib.rs", "src/main.rs"]) {
			expect([...crateAt(all, root).names]).toEqual([["app", "src/lib.rs"]]);
		}
	});

	it("leaves a registry dependency patched to a repo path unnamed", () => {
		const all = crates(
			{
				...app('far = "1"\nother = "1"'),
				"Cargo.toml":
					'[workspace]\nmembers = ["app"]\n[patch.crates-io]\nfar = { path = "far" }\n',
				"far/Cargo.toml": pkg("far"),
			},
			files,
		);
		expect(names(all, "app/src/lib.rs")).toEqual([]);
		expect(outside(all, "app/src/lib.rs")).toEqual(["other"]);
	});
});

describe("targets as Cargo infers them", () => {
	it("finds no more targets of a kind in 2015 once one is explicit", () => {
		const manifest = (edition: string): string =>
			pkg("app", `${edition}[[bin]]\nname = "x"\npath = "src/x.rs"\n`);
		const files = ["src/x.rs", "src/main.rs", "examples/e.rs"];
		expect(
			crates({ "Cargo.toml": manifest("") }, files).map((c) => c.root),
		).toEqual(["src/x.rs", "examples/e.rs"]);
		expect(
			crates({ "Cargo.toml": manifest('edition = "2021"\n') }, files).map(
				(c) => c.root,
			),
		).toEqual(["src/x.rs", "src/main.rs", "examples/e.rs"]);
	});

	it.each(["autolib", "autotests", "autoexamples", "autobenches"])(
		"honors %s = false",
		(flag) => {
			const all = crates({ "Cargo.toml": pkg("app", `${flag} = false\n`) }, [
				"src/lib.rs",
				"tests/t.rs",
				"examples/e.rs",
				"benches/b.rs",
			]);
			expect(all).toHaveLength(3);
		},
	);

	it("infers the path of an explicit target and does not repeat it", () => {
		const all = crates(
			{
				"Cargo.toml": pkg(
					"my-app",
					'edition = "2021"\n[lib]\n[[bin]]\nname = "my-app"\n[[bin]]\nname = "b"\n[[test]]\nname = "renamed"\npath = "./tests/t.rs"\n[[example]]\nname = "gone"\n',
				),
			},
			["src/lib.rs", "src/main.rs", "src/bin/b/main.rs", "tests/t.rs"],
		);
		expect(targets(all)).toEqual([
			"bin b src/bin/b/main.rs",
			"bin my_app src/main.rs",
			"lib my_app src/lib.rs",
			"test renamed tests/t.rs",
		]);
	});

	it("falls back to the 2015 paths", () => {
		const manifest = (edition: string): string =>
			pkg("app", `${edition}[lib]\nname = "engine"\n[[bin]]\nname = "other"\n`);
		const files = ["src/engine.rs", "src/main.rs"];
		expect(targets(crates({ "Cargo.toml": manifest("") }, files))).toEqual([
			"bin other src/main.rs",
			"lib engine src/engine.rs",
		]);
		// The default bin is still found; `other` itself has no file.
		expect(
			targets(crates({ "Cargo.toml": manifest('edition = "2021"\n') }, files)),
		).toEqual(["bin app src/main.rs"]);
	});

	it.each([
		["2015", ["2018"], "in/a/src/engine.rs"],
		["2021", ["2015"], undefined],
	])(
		"falls back to the 2015 path of a library that inherits edition %s from its own workspace",
		(edition, [other], root) => {
			const workspace = (members: string, own: string): string =>
				`[workspace]\nmembers = [${members}]\n[workspace.package]\nedition = "${own}"\n`;
			const all = crates(
				{
					"in/Cargo.toml": workspace('"a", "b"', edition),
					"in/a/Cargo.toml": pkg(
						"a",
						'edition.workspace = true\n[lib]\nname = "engine"\n',
					),
					"in/b/Cargo.toml": pkg(
						"b",
						'[dependencies]\na = { path = "../a" }\n',
					),
					"out/Cargo.toml": workspace('"c"', other),
					"out/c/Cargo.toml": pkg(
						"c",
						'edition.workspace = true\n[dependencies]\na = { path = "../../in/a" }\n',
					),
				},
				["in/a/src/engine.rs", "in/b/src/lib.rs", "out/c/src/lib.rs"],
			);
			for (const user of ["in/b/src/lib.rs", "out/c/src/lib.rs"])
				expect([...crateAt(all, user).names.values()]).toEqual(
					root ? [root] : [],
				);
			expect(all.map((c) => c.root).includes("in/a/src/engine.rs")).toBe(
				root !== undefined,
			);
		},
	);

	it("skips hidden files and roots that are not repo files", () => {
		const all = crates(
			{
				"a/Cargo.toml": pkg(
					"a",
					'build = "gen.rs"\n[lib]\npath = "../../lib.rs"\n[[bin]]\nname = "x"\npath = "missing.rs"\n',
				),
			},
			["a/examples/.h.rs", "a/src/bin/.hidden/main.rs"],
		);
		expect(all).toEqual([]);
	});

	it("reads build = true, a build path and the build script's crate name", () => {
		const all = crates(
			{
				"a/Cargo.toml": pkg("a", "build = true\n"),
				"b/Cargo.toml": pkg("b", 'build = "../shared/gen.rs"\n'),
			},
			["a/build.rs", "shared/gen.rs"],
		);
		expect(targets(all)).toEqual([
			"build build_script_build a/build.rs",
			"build build_script_gen shared/gen.rs",
		]);
	});

	it("reads the edition of a package, its workspace and a target", () => {
		const all = crates(
			{
				"Cargo.toml":
					'[workspace]\nmembers = ["a"]\n[workspace.package]\nedition = "2024"\n',
				"a/Cargo.toml": pkg(
					"a",
					'edition.workspace = true\n[[bin]]\nname = "old"\npath = "old.rs"\nedition = "2018"\n',
				),
				"b/Cargo.toml": pkg("b"),
			},
			["a/src/lib.rs", "a/old.rs", "b/src/lib.rs"],
		);
		expect(crateAt(all, "a/src/lib.rs").edition).toBe("2024");
		expect(crateAt(all, "a/old.rs").edition).toBe("2018");
		expect(crateAt(all, "b/src/lib.rs").edition).toBe("2015");
	});
});

it.each([
	[
		"a manifest that does not parse",
		'gone = { path = "../gone" }',
		{ "gone/Cargo.toml": "not toml [" },
	],
	[
		"another package name",
		'gone = { path = "../gone" }',
		{ "gone/Cargo.toml": pkg("other") },
	],
	[
		"a library without a root file",
		'gone = { path = "../gone" }',
		{ "gone/Cargo.toml": pkg("gone") },
	],
	[
		"a library that cannot be linked",
		'gone = { path = "../gone" }',
		{
			"gone/Cargo.toml": pkg(
				"gone",
				'[lib]\ncrate-type = ["cdylib"]\npath = "../app/src/lib.rs"\n',
			),
		},
	],
	["workspace = true outside a workspace", "gone.workspace = true", {}],
	[
		"a patched package",
		'gone = "1"\n[patch.crates-io]\ngone = { path = "../gone" }',
		{ "gone/Cargo.toml": pkg("gone") },
	],
	[
		"two meanings",
		'gone = "1"\n[dev-dependencies]\ngone = { package = "else", version = "1" }',
		{},
	],
])(
	"marks a declared name without a usable root as unclear: %s",
	(_n, deps, more) => {
		const all = crates(
			{
				"app/Cargo.toml": pkg("app", `[dependencies]\n${deps}\n`),
				...(more as Record<string, string>),
			},
			["app/src/lib.rs"],
		);
		const lib = crateAt(all, "app/src/lib.rs");
		expect([...lib.unclear]).toEqual(["gone"]);
		expect(lib.names.has("gone") || lib.outside.has("gone")).toBe(false);
	},
);

it("marks the own name as unclear for a binary when the library cannot be linked", () => {
	const all = crates(
		{ "Cargo.toml": pkg("my-app", '[lib]\ncrate-type = ["cdylib"]\n') },
		["src/lib.rs", "src/main.rs"],
	);
	expect([...crateAt(all, "src/main.rs").unclear]).toEqual(["my_app"]);
	expect([...crateAt(all, "src/lib.rs").unclear]).toEqual([]);
});
