import type { Node } from "web-tree-sitter";
import { conditionsFrom } from "./attributes.js";
import { coversAll } from "./cfg.js";
import { nameIn } from "./nodes.js";

/** An entry of a list: a parameter, an argument, a field, a generic, an element, a match arm or a statement. */
export type Entry = {
	node: Node;
	gated: boolean; // it has a `cfg` of its own, so it may not be there
	modifier: Node | null; // the visibility in front of a field without a name
};

const NONE: ReadonlySet<string> = new Set();

/** Whether an attribute gives a `cfg` that the conditions that hold anyway leave open. */
function gates(item: Node, source: string, held: ReadonlySet<string>): boolean {
	const attribute = item.namedChildren.find((c) => c?.type === "attribute");
	if (!attribute) return false;
	const text = source.slice(attribute.startIndex, attribute.endIndex);
	return conditionsFrom(text).some(
		(condition) => !held.has(condition) && !coversAll([[condition]], held),
	);
}

/** The entries of a list without its attributes and comments. `held`: the `cfg` conditions that the list is under. */
export function entriesOf(
	list: Node | null | undefined,
	source: string,
	held: ReadonlySet<string> = NONE,
): Entry[] {
	const entries: Entry[] = [];
	// Only a parameter can be a bare `_`, which is a token without a name.
	const children = list?.type.endsWith("parameters")
		? list.children.filter((c) => c?.isNamed || c?.type === "_")
		: list?.namedChildren;
	let gated = false;
	let modifier: Node | null = null;
	for (const child of children ?? []) {
		if (!child) continue;
		const { type } = child;
		if (type === "attribute_item") gated ||= gates(child, source, held);
		else if (type === "visibility_modifier") modifier = child;
		else if (!type.includes("comment")) {
			// The grammar puts the attributes of an arm into the arm.
			const own = type === "match_arm" ? child.namedChildren : [];
			gated ||= own.some(
				(c) => c?.type === "attribute_item" && gates(c, source, held),
			);
			entries.push({ node: child, gated, modifier });
			gated = false;
			modifier = null;
		}
	}
	return entries;
}

/** The first and the last place that each entry may have: a `cfg` on an entry moves the ones behind it. */
export function rangesOf(
	entries: readonly { gated: boolean }[],
): [first: number, last: number][] {
	let first = 0;
	return entries.map(({ gated }, last) => {
		const range: [number, number] = [first, last];
		if (!gated) first++;
		return range;
	});
}

/** For each place, the `values` of the entries that may have it. */
export function byPlace<T>(
	entries: readonly { gated: boolean }[],
	values: readonly T[],
): T[][] {
	const places = entries.map((): T[] => []);
	rangesOf(entries).forEach(([first, last], i) => {
		for (let at = first; at <= last; at++) places[at].push(values[i]);
	});
	return places;
}

/** For each entry, what `places` has where the entry may be. */
export const byEntry = <T>(
	entries: readonly { gated: boolean }[],
	places: readonly T[],
): T[][] =>
	rangesOf(entries).map(([first, last]) => places.slice(first, last + 1));

/** Whether a parameter is the `self` of a method, also one with a written type such as `self: Rc<Self>`. */
export const isReceiver = (parameter: Node): boolean =>
	parameter.type === "self_parameter" ||
	parameter.childForFieldName("pattern")?.type === "self";

/** The type and const parameters in `<...>`. */
export const genericsIn = (list: Node | null, source: string): Entry[] =>
	entriesOf(list, source).filter(({ node }) => !node.type.includes("lifetime"));

const NO_PLACES: ReadonlySet<number> = new Set();

/** The places of those in `genericsIn` that have a `cfg`. */
export function gatedIn(
	list: Node | null,
	source: string,
): ReadonlySet<number> {
	if (!list || !source.slice(list.startIndex, list.endIndex).includes("#"))
		return NO_PLACES;
	const entries = genericsIn(list, source);
	return new Set(entries.flatMap(({ gated }, i) => (gated ? [i] : [])));
}

/** What a predicate of a `where` clause bounds, without the `for<'a>` before it. */
export function subjectOf(predicate: Node): Node | null {
	const left = predicate.childForFieldName("left");
	return left?.type === "higher_ranked_trait_bound"
		? left.childForFieldName("type")
		: left;
}

/** The bounds of the generic parameter `name` of an item: inline, for each `cfg` variant of it, and after `where`. */
export function boundsOf(item: Node, name: string, source: string): Node[] {
	const isNamed = (node: Node | null) =>
		node !== null && nameIn(source, node) === name;
	const where = item.namedChildren.filter((c) => c?.type === "where_clause");
	return [
		...entriesOf(item.childForFieldName("type_parameters"), source).filter(
			({ node }) => isNamed(node.childForFieldName("name")),
		),
		...where
			.flatMap((clause) => entriesOf(clause, source))
			.filter(({ node }) => isNamed(subjectOf(node))),
	]
		.flatMap(({ node }) => entriesOf(node.childForFieldName("bounds"), source))
		.map(({ node }) => node);
}
