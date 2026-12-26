import path from "node:path";
import { parse } from "smol-toml";
import {
	featuresIn,
	type Group,
	type Package,
	type RepoDependency,
} from "./features.js";
import { globMatcher } from "./glob.js";

export type Crate = {
	kind: "lib" | "bin" | "test" | "example" | "bench" | "build";
	name: string; // as used in code, "-" replaced by "_"
	root: string; // repo-relative path of the root file
	edition: string;
	names: ReadonlyMap<string, string>; // usable crate name -> root file of a library crate in the repo
	outside: ReadonlyMap<
		string,
		{ package: string; versions: readonly string[] }
	>; // other usable crate names; versions: all in Cargo.lock, [] without one
	unclear: ReadonlySet<string>; // declared names that may be in the repo but have no usable root
	package: string; // what marks the `cfg` names of its package
	turnsOn: (name: string) => readonly string[]; // the features that a feature turns on, as marked `cfg` names
	writesTokens: boolean; // it holds proc macros, or functions that may give a proc macro what that writes
};

type Table = Record<string, unknown>;

type Repo = {
	manifests: ReadonlyMap<string, string>;
	files: ReadonlySet<string>;
	/** By package folder, "" for the repo root. A folder with a broken manifest has no entry. */
	parsed: ReadonlyMap<string, Table>;
	/** The member folders of a workspace by its folder, filled as they are asked for. */
	members: Map<string, Set<string>>;
};

type Workspace = { dir: string; table: Table };

type Meaning = { name: string } & (
	| { root: string }
	| { package: string }
	| { unclear: true }
);

type Dependencies = Record<Group, Meaning[]>;

type Library = { name: string; root: string; linkable: boolean };

type Target = {
	kind: Crate["kind"];
	name: string;
	root: string;
	edition: string;
};

const DEPENDENCY_TABLES = [
	["normal", "dependencies", "dependencies"],
	["dev", "dev-dependencies", "dev_dependencies"],
	["build", "build-dependencies", "build_dependencies"],
] as const;

const TARGET_KINDS = [
	{ kind: "bin", dir: "src/bin", auto: "autobins" },
	{ kind: "test", dir: "tests", auto: "autotests" },
	{ kind: "example", dir: "examples", auto: "autoexamples" },
	{ kind: "bench", dir: "benches", auto: "autobenches" },
] as const;

const LINKABLE = new Set(["lib", "rlib", "dylib", "proc-macro"]);

// Only with one of these can another library than one of proc macros make tokens.
const TOKEN_CRATES = new Set(["quote", "proc-macro2"]);

function isTable(value: unknown): value is Table {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		!(value instanceof Date)
	);
}

const table = (value: unknown): Table => (isTable(value) ? value : {});

const text = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

const texts = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];

const crateName = (name: string): string => name.replaceAll("-", "_");

function parseToml(source: string): Table | undefined {
	try {
		return parse(source);
	} catch {
		return undefined;
	}
}

const join = (dir: string, name: string): string =>
	dir === "" ? name : `${dir}/${name}`;

/** Undefined when the path leaves the repo. */
function resolve(dir: string, relative: string): string | undefined {
	if (path.posix.isAbsolute(relative)) return undefined;
	const joined = path.posix.join(dir, relative).replace(/\/$/, "");
	if (joined === ".." || joined.startsWith("../")) return undefined;
	return joined === "." ? "" : joined;
}

const isUnder = (dir: string, base: string): boolean =>
	base === "" || dir === base || dir.startsWith(`${base}/`);

const packageTable = (manifest: Table): Table =>
	table(manifest.package ?? manifest.project);

// Cargo reads `exclude` as folder prefixes, not globs, and a literal `members` entry wins over it.
function isExcluded(root: Workspace, dir: string): boolean {
	const covers = (entry: string): boolean => {
		const base = resolve(root.dir, entry);
		return base !== undefined && isUnder(dir, base);
	};
	const workspace = table(root.table.workspace);
	return (
		texts(workspace.exclude).some(covers) &&
		!texts(workspace.members).some(covers)
	);
}

function workspaceAt(repo: Repo, dir: string): Workspace | undefined {
	const manifest = repo.parsed.get(dir);
	return manifest && isTable(manifest.workspace)
		? { dir, table: manifest }
		: undefined;
}

function pointedRoot(repo: Repo, dir: string): Workspace | undefined {
	const manifest = repo.parsed.get(dir);
	const pointer = manifest && text(packageTable(manifest).workspace);
	if (pointer === undefined) return undefined;
	const target = resolve(dir, pointer);
	return target === undefined ? undefined : workspaceAt(repo, target);
}

/** The workspace Cargo would pick for a package, whether or not it turns out to be a member. */
function findRoot(repo: Repo, dir: string): Workspace | undefined {
	const own = workspaceAt(repo, dir);
	if (own) return own;
	const manifest = repo.parsed.get(dir);
	if (manifest && text(packageTable(manifest).workspace) !== undefined) {
		return pointedRoot(repo, dir);
	}
	let current = dir;
	while (current !== "") {
		const parent = path.posix.dirname(current);
		current = parent === "." ? "" : parent;
		const found = workspaceAt(repo, current);
		if (found && !isExcluded(found, dir)) return found;
		const pointed = pointedRoot(repo, current);
		if (pointed) return pointed;
	}
	return undefined;
}

/** `everywhere`: not for some targets only. */
function dependencyTables(
	manifest: Table,
): { group: Group; entries: Table; everywhere: boolean }[] {
	const platforms = Object.values(table(manifest.target)).map(table);
	return [manifest, ...platforms].flatMap((owner) =>
		DEPENDENCY_TABLES.map(([group, key, oldKey]) => ({
			group,
			entries: table(owner[key] ?? owner[oldKey]),
			everywhere: owner === manifest,
		})),
	);
}

/** The specification that counts for a dependency and the folder its `path` starts at. */
function specification(
	key: string,
	value: unknown,
	dir: string,
	root: Workspace | undefined,
): { spec: Table; base: string } | undefined {
	if (typeof value === "string") return { spec: {}, base: dir };
	if (!isTable(value)) return undefined;
	if (value.workspace !== true) return { spec: value, base: dir };
	if (!root) return undefined;
	const shared = table(table(root.table.workspace).dependencies)[key];
	if (typeof shared === "string") return { spec: {}, base: root.dir };
	return isTable(shared) ? { spec: shared, base: root.dir } : undefined;
}

function workspaceMembers(repo: Repo, root: Workspace): Set<string> {
	const members = new Set<string>();
	const add = (dir: string, isPathDependency: boolean): void => {
		const manifest = repo.parsed.get(dir);
		if (!manifest || members.has(dir)) return;
		if (
			isPathDependency &&
			!isUnder(dir, root.dir) &&
			findRoot(repo, dir)?.dir !== root.dir
		) {
			return;
		}
		if (isExcluded(root, dir)) return;
		members.add(dir);
		for (const { entries } of dependencyTables(manifest)) {
			for (const [key, value] of Object.entries(entries)) {
				const found = specification(key, value, dir, root);
				const relative = text(found?.spec.path);
				if (!found || relative === undefined) continue;
				const target = resolve(found.base, relative);
				if (target !== undefined) add(target, true);
			}
		}
	};
	add(root.dir, false);
	const matchers = texts(table(root.table.workspace).members)
		.map((pattern) => resolve(root.dir, pattern))
		.filter((pattern) => pattern !== undefined)
		.map((pattern) => {
			const matches = globMatcher(pattern);
			return (dir: string): boolean => dir === pattern || matches(dir);
		});
	for (const dir of repo.parsed.keys()) {
		if (matchers.some((matches) => matches(dir))) add(dir, false);
	}
	return members;
}

/** The workspace that a package is a member of. */
function rootOf(repo: Repo, dir: string): Workspace | undefined {
	const root = findRoot(repo, dir);
	if (!root) return undefined;
	let members = repo.members.get(root.dir);
	if (!members) {
		members = workspaceMembers(repo, root);
		repo.members.set(root.dir, members);
	}
	return members.has(dir) ? root : undefined;
}

function editionOf(repo: Repo, dir: string): string {
	const { edition } = packageTable(repo.parsed.get(dir)!);
	const inherited = (): string | undefined =>
		table(edition).workspace === true
			? text(table(table(rootOf(repo, dir)?.table.workspace).package).edition)
			: undefined;
	return text(edition) ?? inherited() ?? "2015";
}

const CRATES_IO = new Set([
	"registry+https://github.com/rust-lang/crates.io-index",
	"sparse+https://index.crates.io/",
]);

function lockedVersions(repo: Repo, dir: string): Map<string, string[]> {
	const source = repo.manifests.get(join(dir, "Cargo.lock"));
	const lock = source === undefined ? undefined : parseToml(source);
	const versions = new Map<string, string[]>();
	for (const entry of Array.isArray(lock?.package) ? lock.package : []) {
		const name = text(table(entry).name);
		let version = text(table(entry).version);
		if (name === undefined || version === undefined) continue;
		// A fork or a private crate under the same version number need not have the same items.
		const from = text(table(entry).source);
		if (from !== undefined && !CRATES_IO.has(from))
			version = `${version} from ${from}`;
		const all = versions.get(name) ?? [];
		if (!all.includes(version)) all.push(version);
		versions.set(name, all);
	}
	for (const all of versions.values()) {
		all.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
	}
	return versions;
}

function libraryOf(repo: Repo, dir: string): Library | undefined {
	const manifest = repo.parsed.get(dir);
	if (!manifest) return undefined;
	const pkg = packageTable(manifest);
	const packageName = text(pkg.name);
	if (packageName === undefined) return undefined;
	const lib = isTable(manifest.lib) ? manifest.lib : undefined;
	if (!lib && pkg.autolib === false) return undefined;
	const name = crateName(text(lib?.name) ?? packageName);
	let relative = text(lib?.path) ?? "src/lib.rs";
	if (
		lib &&
		lib.path === undefined &&
		!repo.files.has(join(dir, relative)) &&
		editionOf(repo, dir) === "2015"
	) {
		relative = `src/${text(lib.name) ?? packageName}.rs`;
	}
	const root = resolve(dir, relative);
	if (root === undefined || !repo.files.has(root)) return undefined;
	const types = texts(lib?.["crate-type"] ?? lib?.crate_type);
	const linkable =
		types.length === 0 || types.some((type) => LINKABLE.has(type));
	return { name, root, linkable };
}

function writesTokens(repo: Repo, dir: string): boolean {
	const manifest = repo.parsed.get(dir)!;
	const lib = table(manifest.lib);
	const types = texts(lib["crate-type"] ?? lib.crate_type);
	return (
		(lib["proc-macro"] ?? lib.proc_macro) === true ||
		types.includes("proc-macro") ||
		dependencyTables(manifest).some(
			({ group, entries }) =>
				group === "normal" &&
				Object.entries(entries).some(([key, value]) => {
					const { spec } =
						specification(key, value, dir, rootOf(repo, dir)) ?? {};
					return TOKEN_CRATES.has(text(spec?.package) ?? key);
				}),
		)
	);
}

/** Packages that `[patch]` replaces with code in the repo. */
function patchedPackages(repo: Repo, dir: string): Set<string> {
	const patched = new Set<string>();
	for (const registry of Object.values(table(repo.parsed.get(dir)?.patch))) {
		for (const [key, value] of Object.entries(table(registry))) {
			const relative = text(table(value).path);
			if (relative === undefined) continue;
			const target = resolve(dir, relative);
			if (
				target !== undefined &&
				repo.manifests.has(join(target, "Cargo.toml"))
			) {
				patched.add(text(table(value).package) ?? key);
			}
		}
	}
	return patched;
}

function dependenciesOf(
	repo: Repo,
	dir: string,
	root: Workspace | undefined,
): Dependencies {
	const found: Dependencies = { normal: [], dev: [], build: [] };
	const patched = patchedPackages(repo, root?.dir ?? dir);
	for (const { group, entries } of dependencyTables(repo.parsed.get(dir)!)) {
		for (const [key, value] of Object.entries(entries)) {
			const declared = specification(key, value, dir, root);
			if (!declared) {
				found[group].push({ name: crateName(key), unclear: true });
				continue;
			}
			const { spec, base } = declared;
			const rename =
				text(spec.package) === undefined ? undefined : crateName(key);
			const packageName = text(spec.package) ?? key;
			const relative = text(spec.path);
			const target =
				relative === undefined ? undefined : resolve(base, relative);
			// A manifest in the repo means the code is in the repo, so the name is never an outside one.
			if (
				target !== undefined &&
				repo.manifests.has(join(target, "Cargo.toml"))
			) {
				const manifest = repo.parsed.get(target);
				const library =
					manifest && packageTable(manifest).name === packageName
						? libraryOf(repo, target)
						: undefined;
				found[group].push(
					library?.linkable
						? { name: rename ?? library.name, root: library.root }
						: {
								name: rename ?? library?.name ?? crateName(key),
								unclear: true,
							},
				);
			} else if (relative !== undefined || !patched.has(packageName)) {
				found[group].push({
					name: rename ?? crateName(key),
					package: packageName,
				});
			} else {
				found[group].push({ name: rename ?? crateName(key), unclear: true });
			}
		}
	}
	return found;
}

/** What the feature lines of a package can name. */
function packageOf(repo: Repo, dir: string, id: string): Package {
	const manifest = repo.parsed.get(dir)!;
	const root = rootOf(repo, dir);
	const optional = new Set<string>();
	const dependencies: RepoDependency[] = [];
	for (const { group, entries, everywhere } of dependencyTables(manifest)) {
		for (const [key, value] of Object.entries(entries)) {
			const isOptional = table(value).optional === true;
			if (isOptional) optional.add(key);
			const declared = specification(key, value, dir, root);
			const relative = text(declared?.spec.path);
			if (!declared || relative === undefined) continue;
			const target = resolve(declared.base, relative);
			if (target === undefined || !repo.parsed.has(target)) continue;
			dependencies.push({
				key,
				dir: target,
				group,
				isSure: everywhere && !isOptional,
				optional: everywhere && isOptional,
			});
		}
	}
	const features = new Map(
		Object.entries(table(manifest.features)).map(([name, turnsOn]) => [
			name,
			texts(turnsOn),
		]),
	);
	return { id, features, dependencies, optional };
}

const USED_GROUPS: Record<Crate["kind"], readonly Group[]> = {
	lib: ["normal"],
	bin: ["normal"],
	test: ["normal", "dev"],
	example: ["normal", "dev"],
	bench: ["normal", "dev"],
	build: ["build"],
};

/** A name with two meanings is dropped: it must neither link to one of them nor count as outside. */
function usableNames(
	meanings: Meaning[],
	versions: ReadonlyMap<string, string[]>,
): Pick<Crate, "names" | "outside" | "unclear"> {
	const byName = new Map<string, Meaning | null>();
	for (const meaning of meanings) {
		const known = byName.get(meaning.name);
		const same =
			known === undefined ||
			(known !== null &&
				("root" in known
					? "root" in meaning && meaning.root === known.root
					: "package" in known &&
						"package" in meaning &&
						meaning.package === known.package));
		byName.set(meaning.name, same ? meaning : null);
	}
	const names = new Map<string, string>();
	const outside = new Map<string, { package: string; versions: string[] }>();
	const unclear = new Set<string>();
	for (const [name, meaning] of byName) {
		if (meaning === null || "unclear" in meaning) {
			unclear.add(name);
		} else if ("root" in meaning) {
			names.set(name, meaning.root);
		} else {
			outside.set(name, {
				package: meaning.package,
				versions: versions.get(meaning.package) ?? [],
			});
		}
	}
	return { names, outside, unclear };
}

/** Target name -> path, for the files Cargo finds by itself. */
function inferredTargets(
	repo: Repo,
	dir: string,
	kind: (typeof TARGET_KINDS)[number],
	packageName: string,
): [string, string][] {
	const found: [string, string][] = [];
	if (kind.kind === "bin") {
		const main = join(dir, "src/main.rs");
		if (repo.files.has(main)) found.push([packageName, main]);
	}
	const prefix = `${join(dir, kind.dir)}/`;
	const inFolder: [string, string][] = [];
	for (const file of repo.files) {
		if (!file.startsWith(prefix)) continue;
		const match = /^([^./][^/]*?)(?:\.rs|\/main\.rs)$/.exec(
			file.slice(prefix.length),
		);
		if (match) inFolder.push([match[1]!, file]);
	}
	inFolder.sort(([, a], [, b]) => (a < b ? -1 : 1));
	return [...found, ...inFolder];
}

function declaredTargets(repo: Repo, dir: string): Target[] {
	const manifest = repo.parsed.get(dir)!;
	const pkg = packageTable(manifest);
	const packageName = text(pkg.name)!;
	const edition = editionOf(repo, dir);
	const targets: Target[] = [];
	const add = (
		kind: Crate["kind"],
		name: string,
		file: string | undefined,
		own?: unknown,
	): void => {
		if (file === undefined || !repo.files.has(file)) return;
		targets.push({
			kind,
			name: crateName(name),
			root: file,
			edition: text(own) ?? edition,
		});
	};

	const library = libraryOf(repo, dir);
	if (library) {
		add("lib", library.name, library.root, table(manifest.lib).edition);
	}

	for (const kind of TARGET_KINDS) {
		const inferred = inferredTargets(repo, dir, kind, packageName);
		const entries = manifest[kind.kind];
		const explicit = (Array.isArray(entries) ? entries : [])
			.map(table)
			.filter((entry) => text(entry.name) !== undefined);
		const takenNames = new Set<string>();
		const takenPaths = new Set<string>();
		for (const entry of explicit) {
			const name = text(entry.name)!;
			const relative = text(entry.path);
			let file =
				relative === undefined
					? inferred.find(([other]) => other === name)?.[1]
					: resolve(dir, relative);
			if (file === undefined && kind.kind === "bin" && edition === "2015") {
				file = [
					...(library ? [] : [`src/${name}.rs`]),
					"src/main.rs",
					"src/bin/main.rs",
				]
					.map((candidate) => join(dir, candidate))
					.find((candidate) => repo.files.has(candidate));
			}
			takenNames.add(name);
			if (file !== undefined) takenPaths.add(file);
			add(kind.kind, name, file, entry.edition);
		}
		const flag = pkg[kind.auto];
		// Edition 2015 stops looking for a kind of target as soon as one of that kind is declared.
		const discovers =
			typeof flag === "boolean"
				? flag
				: edition !== "2015" || explicit.length === 0;
		if (!discovers) continue;
		for (const [name, file] of inferred) {
			if (takenNames.has(name) || takenPaths.has(file)) continue;
			add(kind.kind, name, file);
		}
	}

	if (pkg.build !== false) {
		const file = resolve(dir, text(pkg.build) ?? "build.rs");
		if (file !== undefined) {
			add("build", `build_script_${path.posix.basename(file, ".rs")}`, file);
		}
	}
	return targets;
}

export function readCrates(
	manifests: ReadonlyMap<string, string>,
	files: ReadonlySet<string>,
): Crate[] {
	const parsed = new Map<string, Table>();
	for (const [file, source] of [...manifests].sort(([a], [b]) =>
		a < b ? -1 : 1,
	)) {
		if (path.posix.basename(file) !== "Cargo.toml") continue;
		const manifest = parseToml(source);
		const dir = path.posix.dirname(file);
		if (manifest) parsed.set(dir === "." ? "" : dir, manifest);
	}
	const repo: Repo = { manifests, files, parsed, members: new Map() };

	const packages = new Map(
		[...parsed.keys()].map((dir, i) => [dir, packageOf(repo, dir, `p${i}`)]),
	);
	const featuresOf = featuresIn(packages);

	const crates: Crate[] = [];
	for (const [dir, manifest] of parsed) {
		if (text(packageTable(manifest).name) === undefined) continue;
		const root = rootOf(repo, dir);
		const { normal, dev, build } = dependenciesOf(repo, dir, root);
		const versions = lockedVersions(repo, root?.dir ?? dir);
		const library = libraryOf(repo, dir);
		const lib = manifest.lib;
		const own: Meaning[] = library?.linkable
			? [{ name: library.name, root: library.root }]
			: library || isTable(lib)
				? [
						{
							name:
								library?.name ??
								crateName(
									text(table(lib).name) ?? text(packageTable(manifest).name)!,
								),
							unclear: true,
						},
					]
				: [];
		const forLibrary = usableNames([...normal, ...dev], versions);
		const forOthers = usableNames([...normal, ...dev, ...own], versions);
		const forBuild = usableNames(build, versions);
		const ownPackage = packages.get(dir)!;
		for (const target of declaredTargets(repo, dir)) {
			const usable =
				target.kind === "lib"
					? forLibrary
					: target.kind === "build"
						? forBuild
						: forOthers;
			crates.push({
				...target,
				...usable,
				package: ownPackage.id,
				turnsOn: featuresOf(ownPackage, USED_GROUPS[target.kind]),
				writesTokens: target.kind === "lib" && writesTokens(repo, dir),
			});
		}
	}
	return crates;
}
