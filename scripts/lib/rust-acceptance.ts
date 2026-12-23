// Scores the call links of a Rust index against rust-analyzer's. It is the judge of the indexer, so it reads the
// store and the source itself and shares no code with src/lib/rust.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

/** A name in front of its arguments. Lines and columns start at 1, columns count UTF-16 units. */
export type Token = {
	file: string;
	name: string;
	line: number;
	column: number;
	closeLine: number;
	closeColumn: number;
};

export type Answers = {
	/** The files that the answers have a document for. */
	documents: ReadonlySet<string>;
	target(t: Token): string | null;
	definitions(
		symbol: string,
	): Array<{ file: string; line: number; column: number }>;
	/** Whether no document of the answers defines anything in the package of the symbol. */
	isOutside(symbol: string): boolean;
};

type Why = "no answer" | "local" | "derived" | "not a function";

export type Score = {
	real: number;
	right: number;
	unproved: number;
	wrong: Array<Token & { linked: string; expected: string }>;
	silent: Token[];
	invented: Token[];
	ambiguous: Token[];
	unscored: Array<Token & { why: Why }>;
	/** Files with calls that the answers have no document for. */
	unanswered: string[];
	/** Linked `call` and `method` rows that end where no call token does. */
	strays: string[];
	/** Call rows that their caller does not hold. */
	misplaced: string[];
};

const KEYWORDS = new Set(
	"as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while".split(
		" ",
	),
);

type Lexeme = { text: string; at: number; isName: boolean };

const SKIPPED = [
	/\s+/y,
	/\/\/[^\n]*/y,
	// Raw strings, then strings with escapes, then chars.
	/[bc]?r(#*)"[\s\S]*?"\1/y,
	/[bc]?"(?:\\[\s\S]|[^\\"])*"/y,
	/b?'(?:\\(?:u\{[^}]*\}|x..|.)|[^\\'\n])'/uy,
	// A lifetime or a label.
	/'[\p{XID_Start}_]\p{XID_Continue}*/uy,
];
const NAME = /(?:r#)?[\p{XID_Start}_]\p{XID_Continue}*/uy;
const OTHER = /\d[\w]*|::|->|=>|[\s\S]/uy;

function match(pattern: RegExp, source: string, at: number): string | null {
	pattern.lastIndex = at;
	return pattern.exec(source)?.[0] ?? null;
}

/** The names and punctuation of the source. Comments and literals give nothing. */
function lex(source: string): Lexeme[] {
	const found: Lexeme[] = [];
	let at = 0;
	next: while (at < source.length) {
		if (source.startsWith("/*", at)) {
			// Block comments nest.
			let depth = 0;
			do {
				const two = source.slice(at, at + 2);
				if (two === "/*") depth++;
				else if (two === "*/") depth--;
				at += two === "/*" || two === "*/" ? 2 : 1;
			} while (depth > 0 && at < source.length);
			continue;
		}
		for (const pattern of SKIPPED) {
			const skipped = match(pattern, source, at);
			if (skipped === null) continue;
			at += skipped.length;
			continue next;
		}
		const name = match(NAME, source, at);
		const text = name ?? match(OTHER, source, at)!;
		found.push({ text, at, isName: name !== null });
		at += text.length;
	}
	return found;
}

function lineStarts(source: string): number[] {
	const starts = [0];
	for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1))
		starts.push(i + 1);
	return starts;
}

/** The index of the `(` that gives the name at `i` its arguments, past `::<...>`. */
function openOf(lexemes: Lexeme[], i: number): number | null {
	let next = i + 1;
	if (lexemes[next]?.text === "::" && lexemes[next + 1]?.text === "<") {
		let depth = 0;
		// An array length or a const expression may hold `;` and `>`.
		let brackets = 0;
		for (next++; next < lexemes.length; next++) {
			const { text } = lexemes[next];
			if (text === "(" || text === "[" || text === "{") brackets++;
			else if (text === ")" || text === "]" || text === "}") brackets--;
			else if (brackets > 0) continue;
			else if (text === "<") depth++;
			else if (text === ">" && --depth === 0) break;
			else if (text === ";") return null;
		}
		next++;
	}
	return lexemes[next]?.text === "(" ? next : null;
}

export function findCallTokens(file: string, source: string): Token[] {
	const lexemes = lex(source);
	const closers = new Map<number, number>();
	const open: number[] = [];
	lexemes.forEach(({ text }, i) => {
		if (text === "(") open.push(i);
		else if (text === ")" && open.length > 0) closers.set(open.pop()!, i);
	});
	const starts = lineStarts(source);
	const position = (at: number): { line: number; column: number } => {
		let low = 0;
		let high = starts.length;
		while (high - low > 1) {
			const middle = (low + high) >> 1;
			if (starts[middle] <= at) low = middle;
			else high = middle;
		}
		return { line: low + 1, column: at - starts[low] + 1 };
	};
	return lexemes.flatMap(({ text, at, isName }, i) => {
		// `fn` and `struct` define the name behind them.
		const previous = lexemes[i - 1]?.text;
		if (
			!isName ||
			KEYWORDS.has(text) ||
			previous === "fn" ||
			previous === "struct"
		)
			return [];
		const opened = openOf(lexemes, i);
		const closed = opened === null ? undefined : closers.get(opened);
		if (closed === undefined) return [];
		const close = position(lexemes[closed].at);
		return [
			{
				file,
				name: text,
				...position(at),
				closeLine: close.line,
				closeColumn: close.column,
			},
		];
	});
}

/** The fields of one protobuf message: their number, and a number or the bounds of their bytes. */
function* fields(
	data: Buffer,
	from: number,
	to: number,
): Generator<[number, number, number]> {
	let at = from;
	const within = (end: number): void => {
		if (end > to) throw new Error("the answers file is cut off");
	};
	const varint = (): number => {
		let value = 0;
		let scale = 1;
		let byte: number;
		do {
			within(at + 1);
			byte = data[at++];
			value += (byte & 0x7f) * scale;
			scale *= 0x80;
		} while (byte & 0x80);
		return value;
	};
	while (at < to) {
		const tag = varint();
		const wire = tag & 7;
		if (wire === 0) {
			const value = varint();
			yield [tag >>> 3, value, value];
		} else if (wire === 2) {
			const length = varint();
			within(at + length);
			yield [tag >>> 3, at, at + length];
			at += length;
		} else {
			throw new Error(`unexpected wire type ${wire} in the answers`);
		}
	}
}

/** The start of the range and the symbol of one occurrence, and whether it is the definition. */
function occurrence(data: Buffer, from: number, to: number) {
	let line = 0;
	let byte = 0;
	let symbol = "";
	let isDefinition = false;
	for (const [field, start, end] of fields(data, from, to)) {
		if (field === 1) {
			const range: number[] = [];
			for (let at = start, value = 0, scale = 1; at < end; at++) {
				value += (data[at] & 0x7f) * scale;
				scale *= 0x80;
				if (data[at] & 0x80) continue;
				range.push(value);
				value = 0;
				scale = 1;
			}
			[line, byte] = range;
		} else if (field === 2) {
			symbol = data.toString("utf8", start, end);
		} else if (field === 3) {
			isDefinition = (start & 1) === 1;
		}
	}
	return { line, byte, symbol, isDefinition };
}

// A scheme, a manager, a package name and a version.
const PACKAGE = /^(?:\S+ ){4}/u;
// The crate name of a test, binary, example or bench, under one of which a shared file is defined.
const CRATE_NAME = /^((?:\S+ ){4}(?:test|bin|example|bench)\/)[^/]+\//u;

const withoutCrate = (symbol: string): string =>
	symbol.replace(CRATE_NAME, "$1*/");

/** `sources`: the text of the files of the repo by their paths. */
export function decodeScip(
	data: Buffer,
	sources: ReadonlyMap<string, string>,
): Answers {
	type Place = { file: string; line: number; column: number };
	const targets = new Map<string, string>();
	const exact = new Map<string, Place[]>();
	const shared = new Map<string, Place[]>();
	const packages = new Set<string>();
	const documents = new Set<string>();
	const add = (
		map: Map<string, Place[]>,
		symbol: string,
		place: Place,
	): void => {
		const list = map.get(symbol);
		if (list) list.push(place);
		else map.set(symbol, [place]);
	};
	for (const [number, from, to] of fields(data, 0, data.length)) {
		if (number !== 2) continue;
		let file = "";
		const occurrences: [number, number][] = [];
		for (const [field, start, end] of fields(data, from, to)) {
			if (field === 1) file = data.toString("utf8", start, end);
			else if (field === 2) occurrences.push([start, end]);
		}
		documents.add(file);
		const source = sources.get(file);
		if (source === undefined) continue;
		const lines = source.split("\n");
		for (const [start, end] of occurrences) {
			const { line, byte, symbol, isDefinition } = occurrence(data, start, end);
			const written = lines[line] ?? "";
			// rust-analyzer counts bytes of UTF-8, the index counts units of UTF-16.
			const column = Buffer.from(written).toString("utf8", 0, byte).length + 1;
			const place = { file, line: line + 1, column };
			const at = `${file}:${place.line}:${column}`;
			// A position can have several symbols, of which the function is the one that a call means.
			if (!targets.get(at)?.endsWith("().")) targets.set(at, symbol);
			if (!isDefinition || symbol.startsWith("local ")) continue;
			packages.add(PACKAGE.exec(symbol)?.[0] ?? symbol);
			add(exact, symbol, place);
			add(shared, withoutCrate(symbol), place);
		}
	}
	return {
		documents,
		target: (t) => targets.get(`${t.file}:${t.line}:${t.column}`) ?? null,
		definitions: (symbol) =>
			exact.get(symbol) ?? shared.get(withoutCrate(symbol)) ?? [],
		isOutside: (symbol) =>
			!symbol.startsWith("local ") &&
			!packages.has(PACKAGE.exec(symbol)?.[0] ?? symbol),
	};
}

type Row = { key: string; def: number | null; kind: string };
type Definition = { file: string; line: number; column: number };
type Span = {
	line: number;
	column: number;
	endLine: number;
	endColumn: number;
};

const isLinked = (key: string): boolean => !key.startsWith("::");

/** Whether `inner` stands in `outer`. */
const holds = (outer: Span, inner: Span): boolean =>
	(outer.line < inner.line ||
		(outer.line === inner.line && outer.column <= inner.column)) &&
	(outer.endLine > inner.endLine ||
		(outer.endLine === inner.endLine && outer.endColumn >= inner.endColumn));

/** The rows of the store that stand for calls, by the place where their site ends, and the definitions of each key. */
function readStore(dbPath: string) {
	const db = new Database(dbPath, { readonly: true });
	try {
		const calls = new Map<string, Row[]>();
		const rows = db
			.prepare(
				"SELECT substr(from_key, 1, instr(from_key, '::') - 1) AS file, to_key AS key, to_def AS def, kind, " +
					"site_end_line AS line, site_end_col AS col FROM calls UNION ALL " +
					"SELECT file, to_key, to_def, kind, site_end_line, site_end_col FROM module_calls",
			)
			.all() as Array<Row & { file: string; line: number; col: number }>;
		for (const row of rows) {
			const at = `${row.file}:${row.line}:${row.col}`;
			const list = calls.get(at);
			if (list) list.push(row);
			else calls.set(at, [row]);
		}
		const symbols = new Map<string, Definition[]>();
		const defined = db
			.prepare(
				"SELECT key, file, name_line AS line, name_col AS column FROM symbols ORDER BY name_line, name_col",
			)
			.all() as Array<Definition & { key: string }>;
		for (const symbol of defined) {
			const list = symbols.get(symbol.key);
			if (list) list.push(symbol);
			else symbols.set(symbol.key, [symbol]);
		}
		const callers = db
			.prepare(
				"SELECT from_key AS caller, site_line AS line, site_col AS column, site_end_line AS endLine, " +
					"site_end_col AS endColumn FROM calls",
			)
			.all() as Array<Span & { caller: string }>;
		const bodies = db
			.prepare(
				'SELECT key, line, col AS "column", end_line AS endLine, end_col AS endColumn FROM symbols',
			)
			.all() as Array<Span & { key: string }>;
		return { calls, symbols, callers, bodies };
	} finally {
		db.close();
	}
}

export function scoreCalls(
	tokens: Token[],
	answers: Answers,
	dbPath: string,
): Score {
	const { calls, symbols, callers, bodies } = readStore(dbPath);
	const score: Score = {
		real: 0,
		right: 0,
		unproved: 0,
		wrong: [],
		silent: [],
		invented: [],
		ambiguous: [],
		unscored: [],
		unanswered: [
			...new Set(
				tokens.map((t) => t.file).filter((f) => !answers.documents.has(f)),
			),
		].sort(),
		strays: [],
		misplaced: [],
	};
	const ends = new Set(
		tokens.map((t) => `${t.file}:${t.closeLine}:${t.closeColumn}`),
	);
	for (const [at, rows] of calls) {
		const [file, line] = at.split(":");
		if (!file.endsWith(".rs") || ends.has(at)) continue;
		for (const { key, kind } of rows)
			if (isLinked(key) && kind !== "new")
				score.strays.push(`${file}:${line} ${kind} -> ${key}`);
	}
	const spans = new Map<string, Span[]>();
	for (const body of bodies) {
		const list = spans.get(body.key);
		if (list) list.push(body);
		else spans.set(body.key, [body]);
	}
	for (const site of callers) {
		const file = site.caller.slice(0, site.caller.indexOf("::"));
		if (!file.endsWith(".rs")) continue;
		if (!spans.get(site.caller)?.some((body) => holds(body, site)))
			score.misplaced.push(
				`${file}:${site.line}:${site.column} from ${site.caller}`,
			);
	}
	const isRight = ({ key, def }: Row, target: Definition): boolean => {
		const own = symbols.get(key) ?? [];
		// `to_def` counts the definitions of the key from 1 in the order of their names; 0 does not tell which.
		return (def ? own.slice(def - 1, def) : own).some(
			(s) =>
				s.file === target.file &&
				s.line === target.line &&
				s.column === target.column,
		);
	};
	for (const token of tokens) {
		const rows = (
			calls.get(`${token.file}:${token.closeLine}:${token.closeColumn}`) ?? []
		).filter((row) => row.kind !== "new");
		const linked = rows.filter((row) => isLinked(row.key));
		const symbol = answers.target(token);
		const isFunction =
			symbol !== null &&
			!symbol.startsWith("local ") &&
			!answers.isOutside(symbol) &&
			symbol.endsWith("().");
		const definitions = isFunction ? answers.definitions(symbol) : [];
		if (definitions.length > 1) {
			score.ambiguous.push(token);
		} else if (definitions.length === 1) {
			score.real++;
			if (linked.length === 0) {
				if (rows.length > 0) score.unproved++;
				else score.silent.push(token);
			} else if (linked.every((row) => isRight(row, definitions[0]))) {
				score.right++;
			} else {
				const { file, line, column } = definitions[0];
				score.wrong.push({
					...token,
					linked: linked.map((row) => row.key).join(", "),
					expected: `${file}:${line}:${column}`,
				});
			}
		} else if (linked.length > 0) {
			if (symbol !== null && answers.isOutside(symbol)) {
				score.invented.push(token);
				continue;
			}
			const why: Why =
				symbol === null
					? "no answer"
					: symbol.startsWith("local ")
						? "local"
						: isFunction
							? "derived"
							: "not a function";
			score.unscored.push({ ...token, why });
		}
	}
	return score;
}

/** The five release criteria, each with what was measured. */
export function gate(
	score: Score,
	refreshSeconds: number[],
): Array<{ criterion: number; pass: boolean; text: string }> {
	const { real, right, wrong, silent, invented, ambiguous } = score;
	const sorted = [...refreshSeconds].sort((a, b) => a - b);
	const median = sorted[sorted.length >> 1] ?? Infinity;
	// Rounded towards failure, so that a text never reads as the limit when the limit is missed.
	const percent = Math.floor((right / Math.max(1, real)) * 1000) / 10;
	const seconds = Math.ceil(Math.round(median * 1000) / 100) / 10;
	return [
		{
			criterion: 1,
			pass: real > 0 && right * 100 >= real * 95,
			text: `${percent.toFixed(1)}% right (${right} of ${real} real calls, at least 95%)`,
		},
		{
			criterion: 2,
			pass: invented.length === 0,
			text: `${invented.length} invented callers (none allowed)`,
		},
		{
			criterion: 3,
			// A token whose target cannot be told would leave the count of wrong links open.
			pass: wrong.length * 1000 <= real && ambiguous.length === 0,
			text: `${wrong.length} wrong of ${real} (at most 0.1%), ${ambiguous.length} ambiguous (none allowed)`,
		},
		{
			criterion: 4,
			pass: silent.length * 1000 <= real,
			text: `${silent.length} silent of ${real} (at most 0.1%)`,
		},
		{
			criterion: 5,
			pass: median <= 5,
			text: `median ${seconds.toFixed(1)} s of ${refreshSeconds.length} refreshes (at most 5 s)`,
		},
	];
}

/** What fails the gate beside the criteria: without it they would be measured on less than the whole index. */
export function checks(score: Score): Array<{ pass: boolean; text: string }> {
	const none = (title: string, found: string[]) => ({
		pass: found.length === 0,
		text: `${title}: ${found.join(", ") || "none"}`,
	});
	return [
		none("files with calls but no answers", score.unanswered),
		none("links that stand at no call", score.strays),
		none("calls outside their caller", score.misplaced),
	];
}

const place = (t: Token): string => `${t.file}:${t.line}:${t.column} ${t.name}`;

/** The lines that name every token behind a criterion, and the criteria. */
export function report(
	score: Score,
	results: ReturnType<typeof gate>,
): string[] {
	const list = (title: string, lines: string[]): string[] =>
		lines.length === 0
			? []
			: [`${title}:`, ...lines.map((line) => `  ${line}`)];
	const all = [
		...results.map((r) => ({ ...r, name: `criterion ${r.criterion}` })),
		...checks(score).map((c) => ({ ...c, name: "check" })),
	];
	return [
		`${score.real} real calls, ${score.right} right, ${score.wrong.length} wrong, ` +
			`${score.unproved} unproved, ${score.silent.length} silent`,
		...list(
			"wrong",
			score.wrong.map(
				(t) => `${place(t)}: linked to ${t.linked}, defined at ${t.expected}`,
			),
		),
		...list("invented", score.invented.map(place)),
		...list("silent", score.silent.map(place)),
		...list("ambiguous definition", score.ambiguous.map(place)),
		...list(
			"linked but not scored",
			score.unscored.map((t) => `${place(t)} (${t.why})`),
		),
		...all.map(
			({ name, pass, text }) => `${pass ? "PASS" : "FAIL"}  ${name}: ${text}`,
		),
		`acceptance-rust: ${all.every((r) => r.pass) ? "OK" : "FAILED"}`,
	];
}

/** The text of each Rust file that git does not ignore, by its path in the repo. */
export function readSources(repo: string): Map<string, string> {
	const listed = execFileSync(
		"git",
		[
			"-C",
			repo,
			"ls-files",
			"-z",
			"--cached",
			"--others",
			"--exclude-standard",
			"--",
			"*.rs",
		],
		{ encoding: "utf8", maxBuffer: 1 << 28 },
	);
	const files = listed
		.split("\0")
		.filter((file) => file && fs.existsSync(path.join(repo, file)));
	return new Map(
		files.map((file) => [file, fs.readFileSync(path.join(repo, file), "utf8")]),
	);
}

/** `<repo> <answers.scip> <store.db> <seconds>...` */
function main([repo, answersPath, dbPath, ...seconds]: string[]): void {
	const sources = readSources(repo);
	const tokens = [...sources].flatMap(([file, source]) =>
		findCallTokens(file, source),
	);
	const answers = decodeScip(fs.readFileSync(answersPath), sources);
	const score = scoreCalls(tokens, answers, dbPath);
	const results = gate(score, seconds.map(Number));
	console.log(`${tokens.length} call tokens in ${sources.size} files`);
	const lines = report(score, results);
	const isOk = lines.at(-1) === "acceptance-rust: OK";
	if (process.env.AI_CORTEX_ACCEPTANCE_SKIP_BUILD === "1")
		lines.push(
			`${lines.pop()} (the build was skipped, so dist may be stale)`,
		);
	console.log(lines.join("\n"));
	process.exitCode = isOk ? 0 : 1;
}

// Real paths: through a link the two would differ, and the script would end without a word.
if (
	fs.realpathSync(process.argv[1] ?? ".") ===
	fs.realpathSync(fileURLToPath(import.meta.url))
)
	main(process.argv.slice(2));
