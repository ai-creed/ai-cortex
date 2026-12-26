import type { Node, Tree } from "web-tree-sitter";
import {
	conditionsFrom,
	TEST_ATTRIBUTES,
	testCondition,
} from "./attributes.js";
import type { Crate } from "./cargo.js";
import {
	certainNames,
	coversAll,
	opposite,
	topicsOf,
	type Ways,
} from "./cfg.js";
import {
	attributedIn,
	attributeOf,
	type FileDecls,
	parentsOf,
} from "./declarations.js";
import {
	type Module,
	type ModuleGraph,
	modulesAt,
	type Scope,
	scopeKey,
	textIn,
} from "./module-graph.js";
import { around, nest, type Nested } from "./nested.js";

const cfgText = (attributes: readonly Node[], source: string): string[] =>
	attributes.flatMap((attribute) => conditionsFrom(textIn(source, attribute)));

/** The range of a node that has `cfg` attributes, in front of it or at the start of its content. */
interface Gate extends Nested<Gate> {
	conditions: string[];
}

const gates = new WeakMap<Tree, readonly Gate[]>();

function gatesIn(tree: Tree, source: string): readonly Gate[] {
	const known = gates.get(tree);
	if (known) return known;
	const found: Gate[] = [];
	const add = (node: Node, attributes: readonly Node[]): void => {
		const conditions = cfgText(attributes, source);
		const { startIndex: from, endIndex: to } = node;
		if (conditions.length > 0)
			found.push({ from, to, conditions, outer: null });
	};
	// Of two nodes with one range, the one with attributes in front of it is the outer one.
	for (const { node, attributes } of attributedIn(tree).values()) {
		// The attributes of a match arm are inside the arm, in front of its pattern.
		const arm = node.type === "match_pattern" ? node.parent : null;
		add(arm ?? node, attributes);
	}
	for (const node of parentsOf(tree, "inner_attribute_item")) {
		const inner = node.namedChildren.filter(
			(child) => child?.type === "inner_attribute_item",
		);
		add(
			node,
			inner.flatMap((child) => attributeOf(child!)),
		);
	}
	const nested = nest(found);
	gates.set(tree, nested);
	return nested;
}

/** The innermost gate around the code that starts at `at`, which may be a single letter such as the type `T`. */
const gateAt = (tree: Tree, source: string, at: number): Gate | null =>
	around(gatesIn(tree, source), at + 0.5);

/** The `cfg` attributes of a gate and of those around it, as far as they start behind `start`. */
function conditionsOfGate(innermost: Gate | null, start = -1): string[] {
	const found: string[] = [];
	for (let gate = innermost; gate && gate.from > start; gate = gate.outer)
		found.push(...gate.conditions);
	return found;
}

/** The offset of the function around a node, or one before the file. */
const functionStart = (node: Node): number => {
	let up = node.parent;
	while (up && up.type !== "function_item") up = up.parent;
	return up?.startIndex ?? -1;
};

/**
 * The `cfg` attributes of the file on `node` and on everything around it, up to the function around it when `inFunction`.
 */
export const conditionsOf = (
	node: Node,
	source: string,
	inFunction = false,
): string[] =>
	conditionsOfGate(
		gateAt(node.tree, source, node.startIndex),
		inFunction ? functionStart(node) : -1,
	);

export type Verdict = "yes" | "no" | "maybe";

/** What holds for some code. */
export type Held = {
	key: string; // tells it from any other one
	of: CrateConditions; // those of the crate of the code
	conditions: ReadonlySet<string>;
	names: ReadonlySet<string>; // those that are on, also through a feature
	topics: ReadonlySet<string>; // what both of these are about
	answers: Map<string, boolean>;
	verdicts: WeakMap<Ways, Verdict>;
};

function holds(held: Held, condition: string): boolean {
	if (held.conditions.has(condition)) return true;
	let answer = held.answers.get(condition);
	if (answer === undefined) {
		answer = coversAll([[condition]], held.conditions, held.names);
		held.answers.set(condition, answer);
	}
	return answer;
}

/** Whether all of `conditions` hold wherever `held` does. */
export const allHold = (held: Held, conditions: readonly string[]): boolean =>
	conditions.every((condition) => holds(held, condition));

/** Whether at least one of `ways` holds wherever `held` does. */
export const oneHolds = (held: Held, ways: Ways): boolean =>
	ways.some((way) => allHold(held, way)) ||
	(ways.length > 1 && coversAll(ways, held.conditions, held.names));

const topics = new WeakMap<Ways, readonly string[]>();

function topicsIn(ways: Ways): readonly string[] {
	let found = topics.get(ways);
	if (!found) {
		found = [...new Set(ways.flat().flatMap(topicsOf))];
		topics.set(ways, found);
	}
	return found;
}

function verdictOf(held: Held, ways: Ways): Verdict {
	let verdict = held.verdicts.get(ways);
	if (!verdict) {
		// Each of many items can be under a condition of its own, which would have to be compared with all others.
		const least = held.of.hold([]);
		const isAbout = topicsIn(ways).some((topic) => held.topics.has(topic));
		if (!isAbout && held !== least) verdict = verdictOf(least, ways);
		else if (oneHolds(held, ways)) verdict = "yes";
		else {
			const isOff = ways.every((way) => holds(held, opposite(way)));
			verdict = isOff ? "no" : "maybe";
		}
		held.verdicts.set(ways, verdict);
	}
	return verdict;
}

/** Whether one of `ways` holds for code that is in several modules, for each of which `all` has what holds there. */
export function whether(all: readonly Held[], ways: Ways): Verdict {
	const [first, ...rest] = all.map((held) => verdictOf(held, ways));
	return rest.every((verdict) => verdict === first) ? first : "maybe";
}

// Each case costs an answer of its own; a file is hardly ever more modules under different attributes.
const MOST_CASES = 16;

/** What holds in each case when one of `ways` does too, because the code would not compile without it. */
export function heldWith(all: readonly Held[], ways: Ways): readonly Held[] {
	if (whether(all, ways) === "yes") return all;
	const cases = all.flatMap((held) =>
		ways
			.filter((way) => !holds(held, opposite(way)))
			.map((way) => held.of.hold([...held.conditions, ...way])),
	);
	return cases.length === 0 || cases.length > MOST_CASES ? all : cases;
}

// What the target decides, for all crates of a build alike. A name that is not known is not among them.
const OF_TARGET = /^(?:unix|windows|target_\w+|panic|miri)$/u;
const OF_CRATE = new Set(["test", "doc", "doctest", "proc_macro"]);
const OPERATORS = new Set(["cfg", "all", "any", "not"]);
const CONSTANTS = new Set(["true", "false"]);
// Cargo builds these with `test` only.
const TEST_CRATES = new Set<Crate["kind"] | undefined>(["test", "bench"]);

// Far more than the lines of real packages turn on.
const MOST_FEATURES = 1000;

/** The `cfg` conditions of one crate. Two crates may use one name for something that is not the same. */
export class CrateConditions {
	private readonly marked = new Map<string, string>();
	private readonly sets = new Map<string, Held>();
	private readonly turned = new Map<string, readonly string[]>();
	private readonly always: readonly string[]; // the names that are on in every build of the crate
	private readonly test: string;
	private readonly underTest: readonly string[];

	constructor(
		private readonly crate: Crate | null,
		private readonly id: string,
	) {
		this.test = `${id}:test`;
		this.always = TEST_CRATES.has(crate?.kind) ? [this.test] : [];
		// No macro of that name is known to leave out its function under `test`.
		this.underTest = this.own(TEST_ATTRIBUTES.map(testCondition)).flatMap(
			certainNames,
		);
	}

	private mark(condition: string): string {
		return condition.replace(
			/"(?:[^"\\]|\\.)*"|([^\s"(),=]+)(?=(\(?))/gu,
			(whole, name: string | undefined, list: string) => {
				if (name === undefined || (list ? OPERATORS : CONSTANTS).has(name))
					return whole;
				if (OF_TARGET.test(name)) return whole;
				const isOfCrate =
					!this.crate || OF_CRATE.has(name) || name.startsWith("#");
				return `${isOfCrate ? this.id : this.crate!.package}:${name}`;
			},
		);
	}

	private turnsOn(name: string): readonly string[] {
		if (name === this.test) return this.underTest;
		let others = this.turned.get(name);
		if (!others) {
			others = this.crate?.turnsOn(name) ?? [];
			this.turned.set(name, others);
		}
		return others;
	}

	/** `conditions` as written in a file of the crate, with every name marked by whose it is. */
	own(conditions: readonly string[]): readonly string[] {
		if (conditions.length === 0) return conditions;
		return conditions.map((condition) => {
			let marked = this.marked.get(condition);
			if (marked === undefined) {
				marked = this.mark(condition);
				this.marked.set(condition, marked);
			}
			return marked;
		});
	}

	/** What holds for code of the crate under marked `conditions`. */
	hold(conditions: readonly string[]): Held {
		const all = [...new Set(conditions)].sort();
		const key = all.join("\0");
		let held = this.sets.get(key);
		if (!held) {
			const names = new Set([...this.always, ...all.flatMap(certainNames)]);
			// The set grows while it is read.
			for (const name of names) {
				if (names.size > MOST_FEATURES) break;
				for (const other of this.turnsOn(name)) names.add(other);
			}
			held = {
				key: `${this.id}\0${key}`,
				of: this,
				conditions: new Set(all),
				names,
				topics: new Set([...all, ...names].flatMap(topicsOf)),
				answers: new Map(),
				verdicts: new WeakMap(),
			};
			this.sets.set(key, held);
		}
		return held;
	}
}

/** Nothing is known to hold. */
export const NOTHING_HELD: readonly Held[] = [
	new CrateConditions(null, "").hold([]),
];

/** The `cfg` attributes of a file around the code at the offset `at`. */
export function writtenAt(
	graph: ModuleGraph,
	file: string,
	at: number | undefined,
): readonly string[] {
	if (at === undefined) return [];
	const { tree, source } = graph.files.get(file)!;
	return conditionsOfGate(gateAt(tree, source, at));
}

/** What holds in a module for its code at the offset `at`. */
export const heldAt = (
	graph: ModuleGraph,
	module: Module,
	at: number | undefined,
): Held => heldUnder(module, writtenAt(graph, module.file, at));

/** What holds in a module for its code under the conditions `written`. */
export function heldUnder(module: Module, written: readonly string[]): Held {
	if (written.length === 0) return module.held;
	const { conditions } = module.crate;
	const own = written.map((condition) =>
		condition.replace(/#\[(\w+)\]/gu, (attribute, name: string) =>
			module.testsOfStd.has(name) ? "test" : attribute,
		),
	);
	return conditions.hold([...module.conditions, ...conditions.own(own)]);
}

/** Whether the tree does not have every module that the file of `module` is. */
function isCrowded({ crowded }: ModuleGraph, module: Module): boolean {
	if (crowded.size === 0) return false;
	for (let at: Module | null = module; at; at = at.parent)
		if (crowded.has(at.file)) return true;
	return false;
}

/** What holds for the code of a scope, for each module that its file is. */
export function heldInEach(
	graph: ModuleGraph,
	{ file, modPath, at, under = [] }: Scope,
): readonly Held[] {
	const modules = modulesAt(graph, file, modPath);
	if (modules.some((m) => isCrowded(graph, m)))
		return modules.map(() => NOTHING_HELD[0]);
	const written = [...writtenAt(graph, file, at), ...under];
	return modules.map((module) => heldUnder(module, written));
}

/** What holds for the code of a scope, in every case. */
export function heldIn(graph: ModuleGraph, scope: Scope): readonly Held[] {
	const all = heldInEach(graph, scope);
	return all.length === 0 ? NOTHING_HELD : [...new Set(all)];
}

export const ALWAYS: Ways = [[]];

const known = new WeakMap<ModuleGraph, Map<string, Ways>>();

/**
 * The conditions of an item and `more`, for each module that its file is. All that is under the same attributes gets one
 * answer.
 */
export function waysOf(
	graph: ModuleGraph,
	{ file, source, tree }: FileDecls,
	modPath: readonly string[],
	item: Node,
	more: readonly string[] = [],
): Ways {
	let answers = known.get(graph);
	if (!answers) {
		answers = new Map();
		known.set(graph, answers);
	}
	const gate = gateAt(tree, source, item.startIndex);
	const key = [scopeKey(file, modPath), gate?.from, gate?.to, ...more].join(
		"\0",
	);
	let ways = answers.get(key);
	if (!ways) {
		const written = [...conditionsOfGate(gate), ...more];
		ways = readWays(graph, file, modPath, written);
		answers.set(key, ways);
	}
	return ways;
}

function readWays(
	graph: ModuleGraph,
	file: string,
	modPath: readonly string[],
	written: readonly string[],
): Ways {
	const modules = modulesAt(graph, file, modPath);
	if (modules.length === 0) return written.length > 0 ? [written] : ALWAYS;
	const ways = new Map(
		modules.map(({ conditions, crate }) => {
			const all = new Set([...conditions, ...crate.conditions.own(written)]);
			return [[...all].sort().join("\0"), [...all]];
		}),
	);
	return ways.has("") ? ALWAYS : [...ways.values()];
}
