type Predicate =
	| { k: "atom"; text: string }
	| { k: "all" | "any" | "not"; of: Predicate[] };

// Every combination of the atoms is tried.
const MAX_ATOMS = 8;

/** A `cfg(...)` text; an operator that is not known, such as `version(...)`, is an atom. */
function parse(text: string): Predicate | null {
	const tokens = text.match(/"(?:[^"\\]|\\.)*"|[(),]|[^(),"]+/gu) ?? [];
	let at = 0;
	const list = (): Predicate[] | null => {
		const found: Predicate[] = [];
		while (at < tokens.length && tokens[at] !== ")") {
			const next = one();
			if (!next) return null;
			found.push(next);
			if (tokens[at] === ",") at++;
		}
		return tokens[at++] === ")" ? found : null;
	};
	const one = (): Predicate | null => {
		const from = at;
		if ("(),".includes(tokens[at])) return null;
		const name = tokens[at++];
		if (tokens[at] === "(") {
			at++;
			const of = list();
			if (!of) return null;
			if (name === "cfg") return { k: "all", of };
			if (name === "all" || name === "any" || name === "not")
				return { k: name, of };
		} else if (tokens[at]?.startsWith('"')) at++;
		return { k: "atom", text: tokens.slice(from, at).join("") };
	};
	const whole = tokens.length > 0 ? one() : null;
	return at === tokens.length ? whole : null;
}

const atomsIn = (predicate: Predicate): string[] =>
	predicate.k === "atom" ? [predicate.text] : predicate.of.flatMap(atomsIn);

function holds(predicate: Predicate, on: ReadonlySet<string>): boolean {
	switch (predicate.k) {
		case "atom":
			return on.has(predicate.text);
		case "all":
			return predicate.of.every((p) => holds(p, on));
		case "any":
			return predicate.of.some((p) => holds(p, on));
		case "not":
			return !predicate.of.some((p) => holds(p, on));
	}
}

// Real code does not put one `cfg_attr` into another more than once.
const MAX_NESTED = 8;

const STRING_OR_SPACE = /("(?:[^"\\]|\\.)*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*|\s+/gu;

/** What stands between the commas of `name(...)`, outside of the lists in it. */
function argumentsOf(text: string): string[] {
	const inside = text.slice(text.indexOf("(") + 1, text.lastIndexOf(")"));
	const found = [""];
	let depth = 0;
	for (const [token] of inside.matchAll(
		/"(?:[^"\\]|\\.)*"|[()[\]{},]|[^()[\]{},"]+|"/gu,
	)) {
		if (token === "," && depth === 0) {
			found.push("");
			continue;
		}
		if ("([{".includes(token)) depth++;
		else if (")]}".includes(token)) depth--;
		found[found.length - 1] += token;
	}
	return found.filter(Boolean);
}

/**
 * The `cfg(...)` texts that have to hold for what an attribute is on. `cfg_attr(a, cfg(b))` adds a `cfg` where `a` holds,
 * so there `b` has to hold or `a` not to.
 */
export function conditionsFrom(attribute: string, nested = 0): string[] {
	if (!/^\s*cfg/u.test(attribute)) return [];
	const text = attribute.replace(STRING_OR_SPACE, (_, string) => string ?? "");
	if (text.startsWith("cfg(")) return [text];
	if (!text.startsWith("cfg_attr(") || !text.includes("cfg(")) return [];
	if (nested > MAX_NESTED) return [text];
	const [when, ...attributes] = argumentsOf(text);
	return attributes
		.flatMap((inner) => conditionsFrom(inner, nested + 1))
		.map((inner) => `cfg(any(not(${when}),${inner.replace(/^cfg/u, "all")}))`);
}

const allOf = (conditions: readonly string[]): string =>
	`all(${conditions.map((c) => c.replace(/^cfg/u, "all"))})`;

/** One list of conditions for `ways`, of which one has to hold. */
export const eitherOf = (
	ways: readonly (readonly string[])[],
): readonly string[] =>
	ways.length === 1 ? ways[0] : [`cfg(any(${ways.map(allOf)}))`];

/** The condition that not all of `conditions` hold. */
export const opposite = (conditions: readonly string[]): string =>
	`cfg(not(${allOf(conditions)}))`;

/** `conditions`, and those of the features that the ones in them turn on. */
export function withFeatures(
	conditions: Iterable<string>,
	features: ReadonlyMap<string, readonly string[]> | undefined,
): Set<string> {
	const found = new Set(conditions);
	if (!features?.size) return found;
	// The set grows while it is read.
	for (const condition of found) {
		if (/\b(?:any|not)\(/u.test(condition)) continue;
		for (const [, name] of condition.matchAll(/[(,]feature="([^"]*)"/gu))
			for (const other of features.get(name) ?? [])
				if (features.has(other)) found.add(`cfg(feature="${other}")`);
	}
	return found;
}

/**
 * Whether one of `ways` holds in every configuration in which `held` does. Each way is a list of `cfg(...)` texts that
 * have to hold together, without spaces.
 */
export function coversAll(
	ways: readonly (readonly string[])[],
	held: readonly string[],
): boolean {
	const read = ways.map((way) => way.map(parse));
	if (read.flat().includes(null)) return false;
	const all = read as Predicate[][];
	const atoms = new Set(all.flat().flatMap(atomsIn));
	if (atoms.size > MAX_ATOMS) return false;
	const given = held.flatMap((text) => {
		const predicate = parse(text);
		return predicate && atomsIn(predicate).some((atom) => atoms.has(atom))
			? [predicate]
			: [];
	});
	const names = [...new Set([...atoms, ...given.flatMap(atomsIn)])];
	if (names.length > MAX_ATOMS) return false;
	return Array.from({ length: 2 ** names.length }, (_, bits) => {
		const on = new Set(names.filter((_name, i) => bits & (1 << i)));
		return (
			!given.every((p) => holds(p, on)) ||
			all.some((way) => way.every((p) => holds(p, on)))
		);
	}).every(Boolean);
}
