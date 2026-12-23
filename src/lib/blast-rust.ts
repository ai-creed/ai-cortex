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
import { reader } from "./blast-text.js";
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
	SymbolNode,
	TraitImplRow,
} from "./models.js";
import { afterGenerics, lexRust, matchingBrackets } from "./rust/lexer.js";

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

/** The symbol of one definition under a key, which counts the definitions in the order of their names. */
function memoryDefinitions(symbols: SymbolNode[]) {
	const byKey = grouped(symbols, (s) => `${s.file}::${s.qualifiedName}`);
	return ({ key, def }: Reached): SymbolNode | undefined =>
		[...byKey(key)].sort(
			(a, b) =>
				a.nameRange.line - b.nameRange.line ||
				a.nameRange.column - b.nameRange.column,
		)[(def ?? 1) - 1];
}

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

type Definition = Pick<SymbolNode, "kind" | "range" | "nameRange">;

/** Whether a tuple or a braced body follows the name, so that values of the definition are made by calls. */
function hasBody(
	source: string,
	{ range, nameRange }: Definition,
	name: string,
): boolean {
	const lines = source.split("\n").slice(nameRange.line - 1, range.endLine);
	if (lines.length === 0) return false;
	lines.push(lines.pop()!.slice(0, range.endColumn));
	const written = lines[0].slice(nameRange.column - 1, nameRange.endColumn);
	if (written !== name && written !== `r#${name}`) return false;
	lines[0] = lines[0].slice(nameRange.endColumn);
	const tokens = lexRust(lines.join("\n"));
	const at =
		tokens[0]?.text === "<"
			? afterGenerics(tokens, 0, matchingBrackets(tokens))
			: 0;
	const next = tokens[at]?.text;
	// Behind `where` stands the braced body of a struct, or the `;` of a unit one.
	return (
		next === "(" ||
		next === "{" ||
		(next === "where" && tokens.at(-1)?.text === "}")
	);
}

type Lookups = {
	definitionsOf: (key: string) => Definition[];
	// The methods of the impls of a trait of this name that were linked to no trait's method.
	unlinkedImplsOf: (traitName: string) => string[];
	read: (file: string) => string | undefined;
};

/**
 * Whether empty lists about the target can show that nothing calls it: not where it has no symbol, where its uses are
 * not recorded as calls, or where it is a trait's method that an unrecognised impl may implement.
 */
function canBeFull(
	targetKey: string,
	{ definitionsOf, unlinkedImplsOf, read }: Lookups,
): boolean {
	const { file, name } = splitKey(targetKey);
	const definitions = definitionsOf(targetKey);
	const owner = name.split(".");
	const method = owner.pop()!;
	const isCallable = (definition: Definition): boolean => {
		if (definition.kind === "function" || definition.kind === "method")
			return true;
		if (definition.kind !== "struct" && definition.kind !== "enum_member")
			return false;
		const source = read(file);
		return source !== undefined && hasBody(source, definition, method);
	};
	if (definitions.length === 0 || !definitions.every(isCallable)) return false;
	const isOfTrait =
		owner.length > 0 &&
		definitionsOf(`${file}::${owner.join(".")}`).some(
			(d) => d.kind === "interface",
		);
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
	const definitionOf = memoryDefinitions(extra?.symbols ?? []);
	const toHit = (reached: Reached): BlastHit => {
		const { file, name } = splitKey(reached.key);
		const fn = functions.find(
			(f) => f.file === file && f.qualifiedName === name,
		);
		return hitOf(
			reached,
			definitionOf(reached)?.exported ?? fn?.exported ?? false,
		);
	};
	return {
		...rustTiers(walk.proved, extra ? walk.viaTrait : [], toHit),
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
				definitionsOf: grouped(
					extra.symbols,
					(s) => `${s.file}::${s.qualifiedName}`,
				),
				unlinkedImplsOf: (traitName) =>
					(extra.traitImpls ?? []).flatMap((row) =>
						row.traitName === traitName && !row.traitMethodKey
							? [row.methodKey]
							: [],
					),
				read: reader(extra.worktreePath),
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
	worktreePath: string | undefined,
) {
	const walk = walkRustCallers(targetKey, sqlSource(db), maxHops);
	const exportedFn = db.prepare(
		"SELECT MAX(exported) AS e FROM functions WHERE file = ? AND qualified_name = ?",
	);
	const definitions = db.prepare(
		"SELECT exported, line, col, end_line, end_col FROM symbols WHERE key = ? ORDER BY name_line, name_col",
	);
	const shapes = db.prepare(
		"SELECT kind, line, col, end_line, end_col, name_line, name_col, name_end_line, name_end_col FROM symbols WHERE key = ?",
	);
	// `IS NULL` is what the index on `trait_method_key` answers.
	const unlinked = db.prepare(
		"SELECT method_key AS k FROM trait_impls WHERE trait_method_key IS NULL AND trait_name = ?",
	);
	const toHit = (reached: Reached): BlastHit => {
		const { file, name } = splitKey(reached.key);
		const fn = exportedFn.get(file, name) as { e: number | null };
		const symbol = definitions.all(reached.key)[(reached.def ?? 1) - 1] as
			| {
					exported: number;
					line: number;
					col: number;
					end_line: number;
					end_col: number;
			  }
			| undefined;
		const hit = hitOf(reached, (symbol?.exported ?? fn.e) === 1);
		if (symbol)
			hit.range = rowRange(
				symbol.line,
				symbol.col,
				symbol.end_line,
				symbol.end_col,
			);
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
		shared: { keys: walk.sharedKeys, calls: walk.sharedName },
		sections: traitSections(
			implementing.map((r) => r.k),
			external.map((r) => r.n),
		),
		canBeFull: canBeFull(targetKey, {
			definitionsOf: (key) =>
				(
					shapes.all(key) as Array<{
						kind: SymbolNode["kind"];
						line: number;
						col: number;
						end_line: number;
						end_col: number;
						name_line: number;
						name_col: number;
						name_end_line: number;
						name_end_col: number;
					}>
				).map((r) => ({
					kind: r.kind,
					range: rowRange(r.line, r.col, r.end_line, r.end_col)!,
					nameRange: rowRange(
						r.name_line,
						r.name_col,
						r.name_end_line,
						r.name_end_col,
					)!,
				})),
			unlinkedImplsOf: (traitName) =>
				(unlinked.all(traitName) as Array<{ k: string }>).map((r) => r.k),
			read: reader(worktreePath),
		}),
	};
}
