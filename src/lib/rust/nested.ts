/** A range of places in a file, and the nearest range of the same list around it. */
export interface Nested<T> {
	from: number;
	to: number;
	outer: T | null;
}

/** Sorts the ranges of one list by where they open, and tells each the nearest of the list around it. */
export function nest<T extends Nested<T>>(list: T[]): T[] {
	list.sort((a, b) => a.from - b.from);
	let last: T | null = null;
	for (const range of list) {
		while (last && last.to <= range.from) last = last.outer;
		range.outer = last;
		last = range;
	}
	return list;
}

/** The innermost range of a nested list that opens before `at` and closes after it. */
export function around<T extends Nested<T>>(
	list: readonly T[],
	at: number,
): T | null {
	let low = 0;
	let high = list.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (list[middle].from < at) low = middle + 1;
		else high = middle;
	}
	let found: T | null = list[low - 1] ?? null;
	while (found && found.to <= at) found = found.outer;
	return found;
}
