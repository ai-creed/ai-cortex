// Which file a `mod name;` reads.
import path from "node:path";
import type { Node } from "web-tree-sitter";
import type { Attribute } from "./attributes.js";
import { opposite } from "./cfg.js";
import { attributesNamed } from "./declarations.js";
import { nameIn } from "./nodes.js";

/** Where the files of the `mod` lines of a file, or of an inline module, are looked up. */
export type Home = {
	dir: string;
	relative: string | null; // added to `dir` for a file such as `a.rs`
	when: readonly string[]; // the conditions of each `cfg_attr` that has a part in it
};

/** A `path` that a module may have, null for the usual place, and when it has it. */
export type ModulePath = { path: string | null; when: readonly string[] };

export type Place = Pick<Home, "dir" | "relative"> & { file: string };

/** The files that rustc may read in one build. */
export type Choice = { places: readonly Place[]; when: readonly string[] };

// Each `cfg_attr` with a `path` doubles the places of all that is in the module.
const MOST_PLACES = 64;

const dirOf = (file: string): string => {
	const dir = path.posix.dirname(file);
	return dir === "." ? "" : dir;
};

const join = (...parts: string[]): string => {
	const joined = path.posix.join(...parts);
	return joined === "." ? "" : joined;
};

/** The home of a file that is no module of another one. */
export const homeOfRoot = (file: string): Home => ({
	dir: dirOf(file),
	relative: null,
	when: [],
});

/** The home of a file such as `a.rs` that the line `mod a;` reads. */
export const homeOfModule = (file: string): Home => ({
	...homeOfRoot(file),
	relative: path.posix.basename(file, ".rs"),
});

export const homeOf = ({ dir, relative }: Place): Home => ({
	dir,
	relative,
	when: [],
});

/**
 * The `path`s that the attributes of a `mod` may give it, the first that is there counts. The last one is null for the
 * usual place, unless a `path` is always there. Null when they cannot be read.
 */
export function pathsFrom(
	attributes: readonly Attribute[],
): ModulePath[] | null {
	const written = attributes.filter(({ name }) => name === "path");
	if (written.length > MOST_PLACES || written.some((a) => a.value === null))
		return null;
	const found: ModulePath[] = [];
	const others: string[] = [];
	for (const { value, when } of written) {
		found.push({ path: value, when: [...others, ...when] });
		if (when.length === 0) return found;
		others.push(opposite(when));
	}
	return [...found, { path: null, when: others }];
}

export const pathsOf = (mod: Node, source: string): ModulePath[] | null =>
	pathsFrom(attributesNamed(mod, source, "path"));

/** The homes in an inline module; none where they cannot be told. */
export function homesInside(
	around: readonly Home[],
	name: string,
	paths: readonly ModulePath[] | null,
): Home[] {
	if (!paths || around.length * paths.length > MOST_PLACES) return [];
	return around.flatMap(({ dir, relative, when: ofHome }) =>
		paths.map(({ path, when }) => ({
			dir: join(dir, path ?? join(relative ?? "", name)),
			relative: null,
			when: [...ofHome, ...when],
		})),
	);
}

/** The homes at a node of a file, inside of the inline modules around it. */
export function homesAt(home: Home, node: Node, source: string): Home[] {
	const around: Node[] = [];
	for (let up = node.parent; up; up = up.parent)
		if (up.type === "mod_item") around.unshift(up);
	return around.reduce(
		(homes, mod) => {
			const name = mod.childForFieldName("name");
			const paths = pathsOf(mod, source);
			return homesInside(homes, name ? nameIn(source, name) : "", paths);
		},
		[home],
	);
}

/** What the line `mod name;` may read, one choice for each build; null where that cannot be told. */
export function choicesOf(
	homes: readonly Home[],
	name: string,
	paths: readonly ModulePath[] | null,
	isThere: (file: string) => boolean,
): Choice[] | null {
	if (!paths || homes.length === 0) return null;
	const found: Choice[] = [];
	let hasNamed = false; // a file that a `path` names is there
	for (const { dir, relative, when: ofHome } of homes) {
		const base = join(dir, relative ?? "");
		const folder = join(base, name);
		for (const { path, when } of paths) {
			const file = path === null ? `${folder}.rs` : join(dir, path);
			const places: Place[] =
				path === null
					? [
							{ file, dir: base, relative: name },
							{ file: `${folder}/mod.rs`, dir: folder, relative: null },
						]
					: [{ file, dir: dirOf(file), relative: null }];
			const isRead = places.some((place) => isThere(place.file));
			// rustc rejects a build without a file, so none is left for the usual places where a `path` names a file.
			if (path === null && hasNamed && !isRead) continue;
			hasNamed ||= path !== null && isRead;
			found.push({ places, when: [...ofHome, ...when] });
		}
	}
	return found;
}
