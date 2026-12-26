// Which macros of the repo a call can name: those of its own crate, and what others export to it.
import { type Area, Areas, isShared } from "./macro-areas.js";
import type { Definition, Definitions } from "./macro-makers.js";
import { addTo, type ModuleGraph } from "./module-graph.js";

/** The macros of one name that the same crates can call. They are read as one, since a call does not tell them apart. */
export type Namesakes = {
	id: number;
	name: string;
	reach: Area;
	definitions: Definition[];
};

/** What the code of an area can call. */
export type Callable = {
	own: ReadonlySet<string>;
	named: ReadonlyMap<string, readonly Namesakes[]>;
};

const callableOf = (list: readonly Namesakes[]): Callable => {
	const named = new Map<string, Namesakes[]>();
	for (const namesakes of list) addTo(named, namesakes.name, namesakes);
	return { own: new Set(named.keys()), named };
};

export class MacroReach {
	readonly list: readonly Namesakes[];
	/** What some code of the repo can call. */
	readonly all: Callable;
	readonly areas: Areas;
	readonly named: ModuleGraph["named"]; // that of the graph for which it was read
	private readonly holding = new Map<Definition, Namesakes>();
	private readonly from = new Map<Area, Callable>();

	constructor(graph: ModuleGraph, definitions: Definitions) {
		const areas = new Areas(graph);
		const list: Namesakes[] = [];
		for (const [name, all] of definitions) {
			const byReach = new Map<Area, Namesakes>();
			for (const definition of all) {
				const { file, seenIn } = definition;
				const source = graph.files.get(file);
				// Where a call has written a macro does not show.
				const reach = source ? areas.ofCalls(source, seenIn[0]) : areas.all;
				let found = byReach.get(reach);
				if (!found) {
					found = { id: list.length, name, reach, definitions: [] };
					byReach.set(reach, found);
					list.push(found);
				}
				found.definitions.push(definition);
				this.holding.set(definition, found);
			}
		}
		this.areas = areas;
		this.named = graph.named;
		this.list = list;
		this.all = callableOf(list);
	}

	of(definition: Definition): Namesakes {
		return this.holding.get(definition)!;
	}

	/** What can be called where the text of an area is written. */
	callableFrom(area: Area): Callable {
		let found = this.from.get(area);
		if (!found) {
			const seen = this.list.filter(({ reach }) => isShared(area, reach));
			found = seen.length === this.list.length ? this.all : callableOf(seen);
			this.from.set(area, found);
		}
		return found;
	}
}
