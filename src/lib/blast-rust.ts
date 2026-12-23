// What `blast_radius` needs for a Rust target: the walk over definitions, in memory or from the database.
import type Database from "better-sqlite3";
import type { BlastExtra, BlastRadiusResult } from "./blast-radius.js";
import {
	countHits,
	grouped,
	rowRange,
	splitKey,
	tiersOf,
} from "./blast-common.js";
import {
	type EdgeSource,
	type LinkedCall,
	type Reached,
	walkRustCallers,
} from "./blast-walk.js";
import type {
	BlastHit,
	CallEdge,
	FunctionNode,
	Range,
	SymbolNode,
	TraitImplRow,
} from "./models.js";

/** The tiers of a Rust walk, and those via a trait, which are left out when there are none. */
function rustTiers(
	proved: Reached[],
	viaTrait: Reached[],
	hitOf: (reached: Reached) => BlastHit,
): Pick<BlastRadiusResult, "tiers" | "totalAffected" | "callersViaTrait"> {
	const tiers = tiersOf(proved.map(hitOf), "callers");
	const via = tiersOf(viaTrait.map(hitOf), "callers via trait");
	return {
		tiers,
		totalAffected: countHits(tiers),
		...(via.length > 0
			? { callersViaTrait: { totalAffected: countHits(via), tiers: via } }
			: {}),
	};
}

function hitOf(reached: Reached, exported: boolean): BlastHit {
	const { file, name } = splitKey(reached.key);
	return {
		qualifiedName: name,
		file,
		hop: reached.hop,
		exported,
		...(reached.via ? { via: reached.via } : {}),
	};
}

function memorySource(
	calls: CallEdge[],
	traitImpls: TraitImplRow[],
): EdgeSource {
	const callsByCallee = grouped(calls, (c) => c.to);
	const implsByMethod = grouped(traitImpls, (t) => t.methodKey);
	return {
		callsTo: (key) =>
			callsByCallee(key).map((c) => ({
				from: c.from,
				fromDef: c.fromDef,
				to: c.to,
				toDef: c.toDef,
				traitDispatch: c.traitDispatch === true,
				site: c.site,
			})),
		traitImplsOf: implsByMethod,
	};
}

/** The definitions under a key in the order of their names, by which `from_def` and `to_def` count them. */
const inOrder = (symbols: readonly SymbolNode[]): SymbolNode[] =>
	[...symbols].sort(
		(a, b) =>
			a.nameRange.line - b.nameRange.line ||
			a.nameRange.column - b.nameRange.column,
	);

type Definition = Pick<SymbolNode, "exported"> & { range?: Range };

/** What the definitions of a target say about it: one that is exported is enough, and the first gives the place. */
const targetFrom = (definitions: readonly Definition[]): Definition => ({
	exported: definitions.some((d) => d.exported),
	range: definitions[0]?.range,
});

/** What the traits of a target add to its callers. A list that would be empty is left out. */
function traitSections(implementing: string[], external: string[]) {
	const implementations = [...new Set(implementing)]
		.map((key) => {
			const { file, name } = splitKey(key);
			return { qualifiedName: name, file };
		})
		.sort(
			(a, b) =>
				a.file.localeCompare(b.file) ||
				a.qualifiedName.localeCompare(b.qualifiedName),
		);
	const externalTraits = [...new Set(external)].sort();
	return {
		...(implementations.length > 0 ? { implementations } : {}),
		...(externalTraits.length > 0 ? { externalTraits } : {}),
	};
}

type Lookups = {
	kindsOf: (key: string) => Array<SymbolNode["kind"]>;
	// The methods of the impls of a trait of this name that were linked to no trait's method.
	unlinkedImplsOf: (traitName: string) => string[];
};

/**
 * Whether empty lists about the target can show that nothing calls it: not where it has no symbol, where it is no
 * function or method, or where it is a trait's method that an unrecognised impl may implement. A struct or variant is
 * out because only its calls have rows, and not its uses by name, such as `.map(Id)`, or in unknown macros.
 */
function canBeFull(
	targetKey: string,
	{ kindsOf, unlinkedImplsOf }: Lookups,
): boolean {
	const { file, name } = splitKey(targetKey);
	// A getter has the key of its field, and no use of a field is a call of the getter.
	const kinds = kindsOf(targetKey).filter((kind) => kind !== "property");
	if (
		kinds.length === 0 ||
		!kinds.every((kind) => kind === "function" || kind === "method")
	)
		return false;
	const owner = name.split(".");
	const method = owner.pop()!;
	const isOfTrait =
		owner.length > 0 &&
		kindsOf(`${file}::${owner.join(".")}`).includes("interface");
	return (
		!isOfTrait ||
		!unlinkedImplsOf(owner.at(-1)!).some((key) => key.endsWith(`.${method}`))
	);
}

/**
 * Without `extra` there are no traits to walk through, and the calls that the Rust walk keeps out of `tiers` count as
 * unresolved.
 */
export function rustInMemory(
	targetKey: string,
	calls: CallEdge[],
	functions: FunctionNode[],
	maxHops: number,
	extra: BlastExtra | undefined,
) {
	const walk = walkRustCallers(
		targetKey,
		memorySource(calls, extra?.traitImpls ?? []),
		maxHops,
	);
	const symbolsOf = grouped(
		extra?.symbols ?? [],
		(s) => `${s.file}::${s.qualifiedName}`,
	);
	const toHit = (reached: Reached): BlastHit => {
		const { file, name } = splitKey(reached.key);
		const fn = functions.find(
			(f) => f.file === file && f.qualifiedName === name,
		);
		const symbol = inOrder(symbolsOf(reached.key))[(reached.def ?? 1) - 1];
		return hitOf(reached, symbol?.exported ?? fn?.exported ?? false);
	};
	return {
		...rustTiers(walk.proved, extra ? walk.viaTrait : [], toHit),
		target: targetFrom(inOrder(symbolsOf(targetKey))),
		shared: { keys: walk.sharedKeys, calls: walk.sharedName },
		// With `extra` these are listed as callers via a trait.
		keptOut: extra ? 0 : walk.keptOut.length,
		sections: traitSections(
			(extra?.traitImpls ?? []).flatMap((row) =>
				row.traitMethodKey === targetKey ? [row.methodKey] : [],
			),
			(extra?.traitImpls ?? []).flatMap((row) =>
				row.methodKey === targetKey && !row.traitMethodKey
					? [row.traitName]
					: [],
			),
		),
		canBeFull:
			!extra ||
			canBeFull(targetKey, {
				kindsOf: (key) => symbolsOf(key).map((s) => s.kind),
				unlinkedImplsOf: (traitName) =>
					(extra.traitImpls ?? []).flatMap((row) =>
						row.traitName === traitName && !row.traitMethodKey
							? [row.methodKey]
							: [],
					),
			}),
	};
}

function sqlSource(db: Database.Database): EdgeSource {
	const calls = db.prepare(
		`SELECT from_key, from_def, to_key, to_def, trait_dispatch, site_line, site_col, site_end_line, site_end_col
		 FROM calls WHERE to_key = ?`,
	);
	const impls = db.prepare(
		"SELECT method_def, trait_name, trait_method_key FROM trait_impls WHERE method_key = ?",
	);
	return {
		callsTo: (key) =>
			(
				calls.all(key) as Array<{
					from_key: string;
					from_def: number | null;
					to_key: string;
					to_def: number | null;
					trait_dispatch: number | null;
					site_line: number | null;
					site_col: number;
					site_end_line: number;
					site_end_col: number;
				}>
			).map(
				(r): LinkedCall => ({
					from: r.from_key,
					fromDef: r.from_def ?? undefined,
					to: r.to_key,
					toDef: r.to_def ?? undefined,
					traitDispatch: r.trait_dispatch === 1,
					site: rowRange(
						r.site_line,
						r.site_col,
						r.site_end_line,
						r.site_end_col,
					),
				}),
			),
		traitImplsOf: (key) =>
			(
				impls.all(key) as Array<{
					method_def: number | null;
					trait_name: string;
					trait_method_key: string | null;
				}>
			).map((r) => ({
				methodKey: key,
				methodDef: r.method_def ?? undefined,
				traitName: r.trait_name,
				traitMethodKey: r.trait_method_key ?? undefined,
			})),
	};
}

export function rustFromDb(
	db: Database.Database,
	targetKey: string,
	maxHops: number,
) {
	const walk = walkRustCallers(targetKey, sqlSource(db), maxHops);
	const exportedFn = db.prepare(
		"SELECT MAX(exported) AS e FROM functions WHERE file = ? AND qualified_name = ?",
	);
	const symbols = db.prepare(
		"SELECT exported, line, col, end_line, end_col FROM symbols WHERE key = ? ORDER BY name_line, name_col",
	);
	const definitionsOf = (key: string): Definition[] =>
		(
			symbols.all(key) as Array<{
				exported: number;
				line: number;
				col: number;
				end_line: number;
				end_col: number;
			}>
		).map((r) => ({
			exported: r.exported === 1,
			range: rowRange(r.line, r.col, r.end_line, r.end_col),
		}));
	const kinds = db.prepare("SELECT kind FROM symbols WHERE key = ?");
	// `IS NULL` is what the index on `trait_method_key` answers.
	const unlinked = db.prepare(
		"SELECT method_key AS k FROM trait_impls WHERE trait_method_key IS NULL AND trait_name = ?",
	);
	const toHit = (reached: Reached): BlastHit => {
		const { file, name } = splitKey(reached.key);
		const fn = exportedFn.get(file, name) as { e: number | null };
		const symbol = definitionsOf(reached.key)[(reached.def ?? 1) - 1];
		const hit = hitOf(reached, symbol?.exported ?? fn.e === 1);
		if (symbol) hit.range = symbol.range;
		if (reached.site) hit.callSite = reached.site;
		return hit;
	};
	const implementing = db
		.prepare(
			"SELECT method_key AS k FROM trait_impls WHERE trait_method_key = ?",
		)
		.all(targetKey) as Array<{ k: string }>;
	const external = db
		.prepare(
			"SELECT trait_name AS n FROM trait_impls WHERE method_key = ? AND trait_method_key IS NULL",
		)
		.all(targetKey) as Array<{ n: string }>;
	return {
		...rustTiers(walk.proved, walk.viaTrait, toHit),
		target: targetFrom(definitionsOf(targetKey)),
		shared: { keys: walk.sharedKeys, calls: walk.sharedName },
		sections: traitSections(
			implementing.map((r) => r.k),
			external.map((r) => r.n),
		),
		canBeFull: canBeFull(targetKey, {
			kindsOf: (key) =>
				(kinds.all(key) as Array<{ kind: SymbolNode["kind"] }>).map(
					(r) => r.kind,
				),
			unlinkedImplsOf: (traitName) =>
				(unlinked.all(traitName) as Array<{ k: string }>).map((r) => r.k),
		}),
	};
}
