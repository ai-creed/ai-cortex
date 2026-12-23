/** Lists of `cfg(...)` texts, of which one has to hold as a whole. */
export type Ways = readonly (readonly string[])[];

type Predicate =
	| { k: "atom"; text: string }
	| { k: "all" | "any" | "not"; of: Predicate[] };

// Every combination of the atoms that a target can have is tried.
const MOST_CASES = 256;

// So it is on every target that rustc has got.
const SAME = new Map([
	['target_family="unix"', "unix"],
	['target_family="windows"', "windows"],
	['target_os="windows"', "windows"],
]);

// `target_family`, `target_feature` and `target_has_atomic` can have several values at once.
const ONE_VALUE =
	/^(target_(?:abi|arch|endian|env|os|pointer_width|vendor)|panic)=/u;

const keyOf = (atom: string): string | undefined =>
	atom === "windows" ? "target_os" : ONE_VALUE.exec(atom)?.[1];

/** Whether no target has both atoms. */
function exclude(a: string, b: string): boolean {
	if (a === b) return false;
	if (a === "unix" || b === "unix") return a === "windows" || b === "windows";
	const key = keyOf(a);
	return key !== undefined && key === keyOf(b);
}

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
		const atom = tokens.slice(from, at).join("");
		return { k: "atom", text: SAME.get(atom) ?? atom };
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

const certainIn = (predicate: Predicate): string[] =>
	predicate.k === "atom"
		? [predicate.text]
		: predicate.k === "all"
			? predicate.of.flatMap(certainIn)
			: [];

/** The names in a `cfg(...)` text that are on wherever it holds. */
export function certainNames(text: string): string[] {
	const predicate = parse(text);
	return predicate ? certainIn(predicate) : [];
}

/**
 * Whether one of `ways` holds in every configuration in which `held` does. Each way is a list of `cfg(...)` texts that
 * have to hold together, without spaces. `certain`: the names that are on.
 */
export function coversAll(
	ways: Ways,
	held: Iterable<string>,
	certain: ReadonlySet<string> = new Set(),
): boolean {
	const parsed = ways.map((way) => way.map(parse));
	if (parsed.flat().includes(null)) return false;
	const all = parsed as Predicate[][];
	const atoms = [...new Set(all.flat().flatMap(atomsIn))].filter(
		(atom) => !certain.has(atom),
	);
	const says = (atom: string): boolean =>
		atoms.some((other) => atom === other || exclude(atom, other));
	const given = Array.from(held).flatMap((text) => {
		const predicate = parse(text);
		return predicate && atomsIn(predicate).some(says) ? [predicate] : [];
	});
	const read = new Set([...all.flat(), ...given].flatMap(atomsIn));
	const surely = [...certain].filter(
		(name) => read.has(name) || [...read].some((atom) => exclude(name, atom)),
	);
	let cases: (readonly string[])[] = [surely];
	for (const atom of read) {
		if (certain.has(atom)) continue;
		const withIt = cases.filter((on) => !on.some((o) => exclude(o, atom)));
		cases = [...cases, ...withIt.map((on) => [...on, atom])];
		if (cases.length > MOST_CASES) return false;
	}
	return cases.every((names) => {
		const on = new Set(names);
		return (
			!given.every((p) => holds(p, on)) ||
			all.some((way) => way.every((p) => holds(p, on)))
		);
	});
}
