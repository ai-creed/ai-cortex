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
