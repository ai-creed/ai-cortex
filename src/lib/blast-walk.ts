import type { Range, TraitImplRow } from "./models.js";

export type LinkedCall = {
	from: string;
	fromDef?: number;
	to: string;
	toDef?: number;
	traitDispatch: boolean;
	site?: Range;
};

export type EdgeSource = {
	callsTo(key: string): LinkedCall[];
	traitImplsOf(methodKey: string): TraitImplRow[];
};

export type Reached = {
	key: string;
	def?: number;
	hop: number;
	site?: Range;
	via?: string;
};

/** The keys at which the walk ends for want of a definition, and whether it does so at a call to one of them. */
export type SharedNames = {
	keys: string[];
	isUnclear(
		call: Pick<LinkedCall, "to" | "toDef" | "traitDispatch">,
	): boolean;
};

export type Walk = {
	proved: Reached[];
	viaTrait: Reached[];
	shared: SharedNames;
	sharedName: LinkedCall[];
	keptOut: LinkedCall[];
};

/** A definition under a key. `viaKey` is the trait method nearest the target, absent for a proved one. */
type Definition = {
	key: string;
	def?: number;
	hop: number;
	site?: Range;
	viaKey?: string;
};

type Level = {
	seen: Set<string>;
	next: Map<string, Definition>;
	// The steps to a trait's method that were taken: each finds the same calls again.
	stepped: Set<string>;
};

const idOf = ({ key, def }: { key: string; def?: number }): string =>
	`${key}\0${def ?? ""}`;

function compareKeys(a: string, b: string): number {
	const [fileA, nameA = ""] = a.split("::");
	const [fileB, nameB = ""] = b.split("::");
	return fileA.localeCompare(fileB) || nameA.localeCompare(nameB);
}

const compareSites = (a?: Range, b?: Range): number =>
	(a?.line ?? Infinity) - (b?.line ?? Infinity) ||
	(a?.column ?? Infinity) - (b?.column ?? Infinity) ||
	0;

const compareDefinitions = (a: Definition, b: Definition): number =>
	a.hop - b.hop ||
	compareKeys(a.viaKey ?? "", b.viaKey ?? "") ||
	(a.def ?? 0) - (b.def ?? 0) ||
	compareSites(a.site, b.site);

function once<T>(read: (key: string) => T): (key: string) => T {
	const found = new Map<string, T>();
	return (key) => {
		if (!found.has(key)) found.set(key, read(key));
		return found.get(key)!;
	};
}

/** One entry per key: the definition that was reached first. */
function byKey(definitions: Iterable<Definition>): Map<string, Reached> {
	const kept = new Map<string, Reached>();
	for (const { viaKey, ...found } of [...definitions].sort(
		compareDefinitions,
	)) {
		if (kept.has(found.key)) continue;
		kept.set(found.key, {
			...found,
			...(viaKey ? { via: viaKey.slice(viaKey.indexOf("::") + 2) } : {}),
		});
	}
	return kept;
}

/**
 * The callers of a Rust target, breadth first from definition to definition. A proved caller calls the very definition
 * that was reached. A caller via a trait only may run it, because the call goes to a trait's method.
 */
export function walkRustCallers(
	targetKey: string,
	source: EdgeSource,
	maxHops: number,
): Walk {
	const callsTo = once((key) => source.callsTo(key));
	const traitImplsOf = once((key) => source.traitImplsOf(key));
	const proved = new Map<string, Definition>();
	const viaTrait = new Map<string, Definition>();
	const keptOut: LinkedCall[] = [];
	// From the target, a trait call is followed whichever definition it means.
	const followedKeys = new Set([
		targetKey,
		...traitImplsOf(targetKey).map((row) => row.traitMethodKey),
	]);
	const sharedTraitKeys = new Set<string>();

	const reach = (
		level: Level,
		hop: number,
		call: LinkedCall,
		viaKey?: string,
	): void => {
		if (call.from === targetKey) return;
		const found: Definition = {
			key: call.from,
			def: call.fromDef,
			hop,
			site: call.site,
			viaKey,
		};
		const id = idOf(found);
		if (level.seen.has(id)) return;
		const other = level.next.get(id);
		if (!other || compareDefinitions(found, other) < 0)
			level.next.set(id, found);
	};

	const expand = (
		node: Definition,
		provedLevel: Level,
		viaLevel: Level,
	): void => {
		const hop = node.hop + 1;
		// The target is a key, so every definition of it and every call linked to it counts.
		const isTarget = node.key === targetKey;
		const isProved = node.viaKey === undefined;
		for (const call of callsTo(node.key)) {
			// A `toDef` of 0 is no definition, so such a call is followed from the target only.
			if (!isTarget && call.toDef !== node.def) continue;
			if (isTarget) reach(provedLevel, hop, call);
			else if (call.traitDispatch) {
				if (isProved) keptOut.push(call);
				reach(viaLevel, hop, call, node.viaKey ?? node.key);
			} else if (isProved) reach(provedLevel, hop, call);
			else reach(viaLevel, hop, call, node.viaKey);
		}
		for (const row of traitImplsOf(node.key)) {
			const trait = row.traitMethodKey;
			if (!trait || (!isTarget && row.methodDef !== node.def)) continue;
			const viaKey = node.viaKey ?? trait;
			const step = `${trait}\0${viaKey}`;
			if (viaLevel.stepped.has(step)) continue;
			viaLevel.stepped.add(step);
			if (!isTarget) sharedTraitKeys.add(trait);
			for (const call of callsTo(trait))
				if (call.traitDispatch && (isTarget || call.toDef !== 0))
					reach(viaLevel, hop, call, viaKey);
		}
	};

	let provedFrontier: Definition[] = [{ key: targetKey, hop: 0 }];
	let viaFrontier: Definition[] = [];
	const provedSeen = new Set<string>();
	const viaSeen = new Set<string>();
	for (
		let hop = 0;
		hop < maxHops && provedFrontier.length + viaFrontier.length > 0;
		hop++
	) {
		const levelOf = (seen: Set<string>): Level => ({
			seen,
			next: new Map(),
			stepped: new Set(),
		});
		const provedLevel = levelOf(provedSeen);
		const viaLevel = levelOf(viaSeen);
		for (const node of [provedFrontier, viaFrontier].flat())
			expand(node, provedLevel, viaLevel);
		for (const [level, all] of [
			[provedLevel, proved],
			[viaLevel, viaTrait],
		] as const)
			for (const [id, node] of level.next) {
				level.seen.add(id);
				all.set(id, node);
			}
		provedFrontier = [...provedLevel.next.values()];
		viaFrontier = [...viaLevel.next.values()];
	}

	const provedByKey = byKey(proved.values());
	const viaByKey = byKey(viaTrait.values());
	// A caller of a key that was reached at `maxHops` would be a hop too far.
	const reachedKeys = new Set(
		[...provedByKey.values(), ...viaByKey.values()]
			.filter((reached) => reached.hop < maxHops)
			.map((reached) => reached.key),
	);
	const shared: SharedNames = {
		keys: [...new Set([...reachedKeys, ...sharedTraitKeys])],
		isUnclear: (call) =>
			call.toDef === 0 &&
			(call.traitDispatch
				? !followedKeys.has(call.to)
				: reachedKeys.has(call.to)),
	};
	for (const key of provedByKey.keys()) viaByKey.delete(key);
	return {
		proved: [...provedByKey.values()],
		viaTrait: [...viaByKey.values()],
		shared,
		sharedName: shared.keys.flatMap(callsTo).filter(shared.isUnclear),
		keptOut,
	};
}
