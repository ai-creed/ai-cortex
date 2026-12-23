const STAR = Symbol("any number of what is matched");

type Pattern<Item> = readonly (typeof STAR | ((item: Item) => boolean))[];

/**
 * Whether the pattern matches all of the items. Only the last star is tried again, since it can take what any star
 * before it could, so each part meets each item once at most.
 */
function matchesAll<Item>(pattern: Pattern<Item>, items: readonly Item[]) {
	let at = 0;
	let item = 0;
	let star = -1;
	let retry = 0;
	while (item < items.length) {
		const part = pattern[at];
		if (part === STAR) {
			star = at++;
			retry = item;
		} else if (part?.(items[item])) {
			at++;
			item++;
		} else if (star >= 0) {
			at = star + 1;
			item = ++retry;
		} else return false;
	}
	return pattern.slice(at).every((part) => part === STAR);
}

/** Whether a letter is in `[...]`, given what stands between the brackets: letters, and ranges such as `a-z`. */
function inSet(set: readonly string[], letter: string): boolean {
	const code = letter.codePointAt(0)!;
	for (let i = 0; i < set.length; i++) {
		if (set[i + 1] === "-" && i + 2 < set.length) {
			const [from, to] = [set[i], set[i + 2]].map((c) => c.codePointAt(0)!);
			if (from <= code && code <= to) return true;
			i += 2;
		} else if (set[i] === letter) return true;
	}
	return false;
}

function lettersOf(segment: string): Pattern<string> {
	const letters = [...segment];
	const lastClose = letters.lastIndexOf("]");
	const parts: (typeof STAR | ((letter: string) => boolean))[] = [];
	for (let i = 0; i < letters.length; i++) {
		const own = letters[i];
		const isNegated = letters[i + 1] === "!";
		const from = i + (isNegated ? 2 : 1);
		if (own === "*") parts.push(STAR);
		else if (own === "?") parts.push(() => true);
		// The first letter of a set belongs to it even when it is a `]`.
		else if (own === "[" && lastClose > from) {
			i = letters.indexOf("]", from + 1);
			const set = letters.slice(from, i);
			parts.push((letter) => inSet(set, letter) !== isNegated);
		} else parts.push((letter) => letter === own);
	}
	return parts;
}

/**
 * Matches paths against a pattern as Cargo reads it in `members`: `*`, `?`, `[...]`, `[!...]` and, as a whole part of
 * the path, `**`. Every other letter stands for itself. A pattern comes from the repo that is read, so it is no regular
 * expression: matching takes no more steps than the length of the pattern times that of the path.
 */
export function globMatcher(pattern: string): (path: string) => boolean {
	const parts: Pattern<readonly string[]> = pattern
		.split("/")
		.map((segment) => {
			if (segment === "**") return STAR;
			const letters = lettersOf(segment);
			return (folder) => matchesAll(letters, folder);
		});
	return (path) =>
		matchesAll(
			parts,
			path.split("/").map((folder) => [...folder]),
		);
}
