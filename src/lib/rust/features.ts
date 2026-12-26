export type Group = "normal" | "dev" | "build";

/** A dependency of a package on another one of the repo. */
export type RepoDependency = {
	key: string; // its name in the manifest, which a rename makes another one than that of the package
	dir: string;
	group: Group;
	isSure: boolean; // neither optional nor for some targets only
	optional: boolean;
};

export type Package = {
	id: string; // what marks the `cfg` names of the package
	features: ReadonlyMap<string, readonly string[]>; // what the line of each one lists
	dependencies: readonly RepoDependency[];
	optional: ReadonlySet<string>; // the keys of all optional dependencies, each of which is a feature too
};

const cfgName = ({ id }: Package, feature: string): string =>
	`${id}:feature="${feature}"`;

/** Whether a package has `to` among its dependencies, or among theirs, without the one called `except`. */
function leadsTo(
	packages: ReadonlyMap<string, Package>,
	from: Package,
	to: string,
	except: string,
): boolean {
	const queue = from.dependencies.filter((d) => d.key !== except);
	const seen = new Set<string>();
	// The queue grows while it is read.
	for (const { dir } of queue) {
		if (dir === to) return true;
		if (seen.has(dir)) continue;
		seen.add(dir);
		queue.push(...(packages.get(dir)?.dependencies ?? []));
	}
	return false;
}

/**
 * The features that one turns on, in its own package and in those that it depends on, all as marked `cfg` names. `groups`:
 * the kinds of dependencies that the crate at hand uses; of any other package it uses the library.
 */
export function featuresIn(
	packages: ReadonlyMap<string, Package>,
): (own: Package, groups: readonly Group[]) => (name: string) => string[] {
	const byId = new Map([...packages.values()].map((p) => [p.id, p]));
	return (own, groups) => (name) => {
		const [, id, feature] = /^([^:]+):feature="(.*)"$/su.exec(name) ?? [];
		const from = byId.get(id);
		if (!from) return [];
		const used = from === own ? groups : ["normal"];
		return (from.features.get(feature) ?? []).flatMap((line) => {
			const [, key, weak, other] = /^([^/?]+)(\??)\/(.+)$/su.exec(line) ?? [];
			if (key === undefined)
				return from.features.has(line) || from.optional.has(line)
					? cfgName(from, line)
					: [];
			return from.dependencies.flatMap((dependency) => {
				const { dir, isSure, optional } = dependency;
				const to = packages.get(dir);
				if (!to || dependency.key !== key || !used.includes(dependency.group))
					return [];
				// The line may do nothing where the dependency is left out. Code that reaches the package anyway then does so
				// through another one.
				const counts =
					isSure ||
					(optional && !weak) ||
					!leadsTo(packages, from, dir, dependency.key);
				return counts ? cfgName(to, other) : [];
			});
		});
	};
}
