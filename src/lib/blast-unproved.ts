// The call sites that could reach a target and that no list of callers shows.
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import type { BlastExtra } from "./blast-radius.js";
import { splitKey } from "./blast-tiers.js";
import type { LinkedCall } from "./blast-walk.js";
import type { CallEdge, Range } from "./models.js";
import { lexRust } from "./rust/lexer.js";

export type UnprovedReason =
	| "unknown target"
	| "passed by name"
	| "module scope"
	| "shared name";

export type UnprovedCaller = {
	qualifiedName?: string;
	file: string;
	callSite?: Range;
	text?: string;
	reason: UnprovedReason;
};

export type Unproved = { total: number; entries: UnprovedCaller[] };

type CallRow = { from: string; kind: CallEdge["kind"]; site?: Range };
type ModuleRow = {
	file: string;
	kind: CallEdge["kind"];
	toDef?: number;
	traitDispatch: boolean;
	site?: Range;
};
type NameRow = { name: string; range: Range };
type ValueRow = NameRow & { file: string; from?: string };

/** What the search reads of an index, from memory or from the database. */
export type UnprovedSource = {
	callsTo(toKey: string): CallRow[];
	moduleCallsTo(toKey: string): ModuleRow[];
	valuesTo(toKey: string): ValueRow[];
	ambiguousValues(name: string): ValueRow[];
	traitMethodsOf(key: string): string[];
	isMethod(key: string): boolean;
	importersOf(file: string): ReadonlySet<string>;
	callRefs(file: string, fromLine: number, toLine: number): NameRow[];
};

/** A call site, with what it takes to find the called name in it. */
type Site = {
	entry: UnprovedCaller;
	name: string;
	range?: Range; // of the name itself, where the row is that of the name
};

const MOST_ENTRIES = 20;
const MOST_TEXT = 160;

const isRust = (file: string): boolean => file.endsWith(".rs");

/** The last name of a qualified name or of a written callee. */
const shortName = (name: string): string =>
	name.slice(Math.max(name.lastIndexOf("."), name.lastIndexOf(":")) + 1);

function lineStarts(source: string): number[] {
	const starts = [0];
	for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1))
		starts.push(i + 1);
	return starts;
}

/** The line of `site` that holds the called name, or undefined when `source` no longer has `name` at `nameRange`. */
export function callSiteText(
	source: string,
	site: Range,
	nameRange: Range,
	name: string,
): string | undefined {
	if (nameRange.line < site.line || nameRange.line > site.endLine)
		return undefined;
	let start = 0;
	for (let line = 1; line < nameRange.line && start >= 0; line++)
		start = source.indexOf("\n", start) + 1 || -1;
	if (start < 0) return undefined;
	const end = source.indexOf("\n", start);
	const line = source.slice(start, end < 0 ? source.length : end);
	const found = line.slice(nameRange.column - 1, nameRange.endColumn);
	if (found !== name && found !== `r#${name}`) return undefined;
	const text = line.trim().slice(0, MOST_TEXT);
	// A cut between the two units of a character would leave half of it.
	return /[\uD800-\uDBFF]$/u.test(text) ? text.slice(0, -1) : text;
}

const C_LIKE =
	/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|[()<>]|[^\s()<>"'`/]+|\//gu;
const PYTHON =
	/#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[()<>]|[^\s()<>"'#]+/gu;

/** The brackets of the code behind a name, and whatever else stands between them. */
function tokensOf(file: string, code: string) {
	if (isRust(file)) return lexRust(code);
	const pattern = file.endsWith(".py") ? PYTHON : C_LIKE;
	return [...code.matchAll(pattern)]
		.filter(([text]) => !/^(?:\/[/*]|#)/u.test(text))
		.map((m) => ({ text: m[0], end: m.index + m[0].length }));
}

/** Whether `code`, which follows a name, is the argument list of a call of that name and nothing else. */
function isArgumentList(file: string, code: string): boolean {
	const tokens = tokensOf(file, code);
	let i = tokens[0]?.text === "::" ? 1 : 0;
	const pass = (open: string, close: string): boolean => {
		for (let depth = 0; i < tokens.length; i++) {
			if (tokens[i].text === open) depth++;
			else if (tokens[i].text === close && --depth === 0) return true;
		}
		return false;
	};
	if (tokens[i]?.text === "<") {
		if (!pass("<", ">")) return false;
		i++;
	}
	return (
		tokens[i]?.text === "(" && pass("(", ")") && tokens[i].end === code.length
	);
}

/** The name that a call calls: the one whose arguments close the call, else the last one of the stored name. */
function calledName(
	file: string,
	source: string,
	site: Range,
	refs: NameRow[],
	name: string,
): NameRow | undefined {
	const starts = lineStarts(source);
	const offset = (line: number, column: number): number =>
		(starts[line - 1] ?? source.length) + column;
	const before = (a: Range, b: Range): boolean =>
		a.line < b.line || (a.line === b.line && a.column <= b.column);
	const inside = refs.filter(
		({ range }) =>
			before(site, range) &&
			(range.endLine < site.endLine ||
				(range.endLine === site.endLine && range.endColumn <= site.endColumn)),
	);
	const end = offset(site.endLine, site.endColumn);
	const last = [...inside].reverse();
	return (
		last.find(({ range }) => {
			const after = offset(range.endLine, range.endColumn);
			return isArgumentList(file, source.slice(after, end));
		}) ?? last.find((ref) => ref.name === name)
	);
}

/** Reads files of the worktree only, each once. */
function reader(worktreePath: string | undefined) {
	const read = new Map<string, string | undefined>();
	return (file: string): string | undefined => {
		if (!read.has(file)) {
			let source: string | undefined;
			try {
				if (worktreePath) {
					const root = fs.realpathSync(worktreePath);
					const real = fs.realpathSync(path.join(root, file));
					if (real.startsWith(root + path.sep))
						source = fs.readFileSync(real, "utf8");
				}
			} catch {
				source = undefined;
			}
			read.set(file, source);
		}
		return read.get(file);
	};
}

function textOf(
	{ entry, name, range }: Site,
	source: UnprovedSource,
	read: (file: string) => string | undefined,
): string | undefined {
	const site = entry.callSite;
	const code = site && read(entry.file);
	if (!site || !code) return undefined;
	const called = range
		? { name, range }
		: calledName(
				entry.file,
				code,
				site,
				source.callRefs(entry.file, site.line, site.endLine),
				name,
			);
	return called && callSiteText(code, site, called.range, called.name);
}

function entryOf(
	file: string,
	from: string | undefined,
	callSite: Range | undefined,
	reason: UnprovedReason,
): UnprovedCaller {
	return {
		...(from ? { qualifiedName: splitKey(from).name } : {}),
		file,
		...(callSite ? { callSite } : {}),
		reason,
	};
}

/** Those of the calls and names of an index that could reach the target but are not proved to. */
function sitesOf(
	target: { qualifiedName: string; file: string },
	source: UnprovedSource,
	shared: { keys: readonly string[]; calls: readonly LinkedCall[] },
): Site[] {
	const rust = isRust(target.file);
	const key = `${target.file}::${target.qualifiedName}`;
	const short = target.qualifiedName.slice(
		target.qualifiedName.lastIndexOf(".") + 1,
	);
	const sites: Site[] = [];
	const add = (entry: UnprovedCaller, name: string, range?: Range): void => {
		sites.push({ entry, name: shortName(name), range });
	};
	// `x.name()` cannot call a Rust function that is no method.
	let method: boolean | undefined;
	const canCall = (kind: CallEdge["kind"]): boolean =>
		!rust || kind !== "method" || (method ??= source.isMethod(key));

	for (const name of new Set([target.qualifiedName, short])) {
		for (const call of source.callsTo(`::${name}`)) {
			const { file } = splitKey(call.from);
			if (isRust(file) === rust && canCall(call.kind))
				add(entryOf(file, call.from, call.site, "unknown target"), name);
		}
		if (!rust) continue;
		for (const call of source.moduleCallsTo(`::${name}`))
			if (canCall(call.kind))
				add(entryOf(call.file, undefined, call.site, "module scope"), name);
	}
	for (const call of shared.calls)
		add(
			entryOf(splitKey(call.from).file, call.from, call.site, "shared name"),
			splitKey(call.to).name,
		);
	if (!rust) return sites;

	const traits = source.traitMethodsOf(key);
	const moduleLinked = (to: string, call: ModuleRow): void =>
		add(
			entryOf(call.file, undefined, call.site, "module scope"),
			splitKey(to).name,
		);
	for (const call of source.moduleCallsTo(key)) moduleLinked(key, call);
	for (const trait of traits)
		for (const call of source.moduleCallsTo(trait))
			if (call.traitDispatch) moduleLinked(trait, call);
	for (const to of shared.keys)
		for (const call of source.moduleCallsTo(to))
			if (call.toDef === 0 && !(call.traitDispatch && traits.includes(to)))
				add(
					entryOf(call.file, undefined, call.site, "shared name"),
					splitKey(to).name,
				);
	for (const value of [
		...[key, ...traits].flatMap((to) => source.valuesTo(to)),
		...source.ambiguousValues(short),
	])
		add(
			entryOf(value.file, value.from, value.range, "passed by name"),
			value.name,
			value.range,
		);
	return sites;
}

const byPlace = (a: UnprovedCaller, b: UnprovedCaller): number =>
	a.file.localeCompare(b.file) ||
	(a.callSite?.line ?? 0) - (b.callSite?.line ?? 0) ||
	(a.callSite?.column ?? 0) - (b.callSite?.column ?? 0) ||
	(a.callSite?.endLine ?? 0) - (b.callSite?.endLine ?? 0) ||
	(a.callSite?.endColumn ?? 0) - (b.callSite?.endColumn ?? 0) ||
	(a.qualifiedName ?? "").localeCompare(b.qualifiedName ?? "");

/**
 * Every unproved site counts in `total`. Those in files that import the target's file come first, and only the entries
 * that are returned have their text read.
 */
export function unprovedCallers(
	target: { qualifiedName: string; file: string },
	source: UnprovedSource,
	shared: { keys: readonly string[]; calls: readonly LinkedCall[] },
	worktreePath: string | undefined,
): Unproved {
	const sites = sitesOf(target, source, shared);
	const importers = source.importersOf(target.file);
	const rank = ({ entry }: Site): number => (importers.has(entry.file) ? 0 : 1);
	sites.sort((a, b) => rank(a) - rank(b) || byPlace(a.entry, b.entry));
	const read = reader(worktreePath);
	return {
		total: sites.length,
		entries: sites.slice(0, MOST_ENTRIES).map((site) => {
			const { reason, ...entry } = site.entry;
			const text = textOf(site, source, read);
			return { ...entry, ...(text === undefined ? {} : { text }), reason };
		}),
	};
}

function grouped<T>(rows: readonly T[], keyOf: (row: T) => string | undefined) {
	let groups: Map<string, T[]> | undefined;
	return (key: string): T[] => {
		if (!groups) {
			groups = new Map();
			for (const row of rows) {
				const own = keyOf(row);
				if (own === undefined) continue;
				const group = groups.get(own);
				if (group) group.push(row);
				else groups.set(own, [row]);
			}
		}
		return groups.get(key) ?? [];
	};
}

/** Without `extra` only the calls are known, and none of them can be ruled out by the kind of the target. */
export function memoryUnproved(
	calls: CallEdge[],
	extra: BlastExtra | undefined,
): UnprovedSource {
	const values = (extra?.refs ?? []).filter((ref) => ref.kind === "value");
	const named = (refs: typeof values): ValueRow[] =>
		refs.map(({ file, name, range, from }) => ({ file, name, range, from }));
	const callsTo = grouped(calls, (c) => c.to);
	const moduleCallsTo = grouped(extra?.moduleCalls ?? [], (c) => c.to);
	const valuesTo = grouped(values, (v) => v.to);
	const ambiguous = grouped(values, (v) =>
		v.to === undefined ? v.name : undefined,
	);
	const refsIn = grouped(
		(extra?.refs ?? []).filter(
			(ref) => ref.kind === "call" || ref.kind === "new",
		),
		(ref) => ref.file,
	);
	return {
		callsTo,
		moduleCallsTo: (to) =>
			moduleCallsTo(to).map((c) => ({
				...c,
				traitDispatch: c.traitDispatch === true,
			})),
		valuesTo: (to) => named(valuesTo(to)),
		ambiguousValues: (name) => named(ambiguous(name)),
		traitMethodsOf: (key) => [
			...new Set(
				(extra?.traitImpls ?? []).flatMap((row) =>
					row.methodKey === key && row.traitMethodKey
						? [row.traitMethodKey]
						: [],
				),
			),
		],
		isMethod: (key) =>
			!extra ||
			extra.symbols.some(
				(s) => s.kind === "method" && `${s.file}::${s.qualifiedName}` === key,
			),
		importersOf: (file) =>
			new Set(
				(extra?.imports ?? []).flatMap((e) => (e.to === file ? [e.from] : [])),
			),
		callRefs: (file, fromLine, toLine) =>
			refsIn(file)
				.filter((r) => r.range.line >= fromLine && r.range.line <= toLine)
				.sort(
					(a, b) =>
						a.range.line - b.range.line || a.range.column - b.range.column,
				),
	};
}

type SiteColumns = {
	site_line: number | null;
	site_col: number;
	site_end_line: number;
	site_end_col: number;
};

const siteOf = (r: SiteColumns): Range | undefined =>
	r.site_line === null
		? undefined
		: {
				line: r.site_line,
				column: r.site_col,
				endLine: r.site_end_line,
				endColumn: r.site_end_col,
			};

type RefColumns = {
	file: string;
	name: string;
	line: number;
	col: number;
	end_line: number;
	end_col: number;
	from_key: string | null;
};

const valueOf = (r: RefColumns): ValueRow => ({
	file: r.file,
	name: r.name,
	range: {
		line: r.line,
		column: r.col,
		endLine: r.end_line,
		endColumn: r.end_col,
	},
	from: r.from_key ?? undefined,
});

export function dbUnproved(db: Database.Database): UnprovedSource {
	const SITE = "site_line, site_col, site_end_line, site_end_col";
	const REF = "file, name, line, col, end_line, end_col, from_key";
	const calls = db.prepare(
		`SELECT from_key, kind, ${SITE} FROM calls WHERE to_key = ?`,
	);
	const moduleCalls = db.prepare(
		`SELECT file, kind, to_def, trait_dispatch, ${SITE} FROM module_calls WHERE to_key = ?`,
	);
	const valuesTo = db.prepare(
		`SELECT ${REF} FROM refs WHERE to_key = ? AND kind = 'value'`,
	);
	// The `+` keeps the search on the names: every unresolved ref has no `to_key`.
	const ambiguous = db.prepare(
		`SELECT ${REF} FROM refs WHERE name = ? AND kind = 'value' AND +to_key IS NULL`,
	);
	const traits = db.prepare(
		"SELECT DISTINCT trait_method_key AS k FROM trait_impls WHERE method_key = ? AND trait_method_key IS NOT NULL",
	);
	const method = db.prepare(
		"SELECT 1 FROM symbols WHERE key = ? AND kind = 'method' LIMIT 1",
	);
	const importers = db.prepare(
		"SELECT from_path AS f FROM imports WHERE to_path = ?",
	);
	const callRefs = db.prepare(
		`SELECT ${REF} FROM refs WHERE file = ? AND line BETWEEN ? AND ? AND kind IN ('call', 'new') ORDER BY line, col`,
	);
	return {
		callsTo: (to) =>
			(
				calls.all(to) as Array<
					SiteColumns & { from_key: string; kind: CallEdge["kind"] }
				>
			).map((r) => ({ from: r.from_key, kind: r.kind, site: siteOf(r) })),
		moduleCallsTo: (to) =>
			(
				moduleCalls.all(to) as Array<
					SiteColumns & {
						file: string;
						kind: CallEdge["kind"];
						to_def: number | null;
						trait_dispatch: number | null;
					}
				>
			).map((r) => ({
				file: r.file,
				kind: r.kind,
				toDef: r.to_def ?? undefined,
				traitDispatch: r.trait_dispatch === 1,
				site: siteOf(r),
			})),
		valuesTo: (to) => (valuesTo.all(to) as RefColumns[]).map(valueOf),
		ambiguousValues: (name) =>
			(ambiguous.all(name) as RefColumns[]).map(valueOf),
		traitMethodsOf: (key) =>
			(traits.all(key) as Array<{ k: string }>).map((r) => r.k),
		isMethod: (key) => method.get(key) !== undefined,
		importersOf: (file) =>
			new Set((importers.all(file) as Array<{ f: string }>).map((r) => r.f)),
		callRefs: (file, fromLine, toLine) =>
			(callRefs.all(file, fromLine, toLine) as RefColumns[]).map(valueOf),
	};
}
