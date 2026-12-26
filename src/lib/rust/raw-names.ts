// The places of raw names. The analysis reads `r#go` as `go`, and a row shows what is written.
import type { RepoAnalysis } from "../lang-adapter.js";
import type { Range } from "../models.js";
import type { Token } from "./lexer.js";
import { rangesIn } from "./sweep.js";

type Rows = Omit<RepoAnalysis, "imports" | "traitImpls">;

/** The rows with each range that starts with a raw name moved in front of its `r#`. */
export function withRawStarts(
	rows: Rows,
	files: readonly { file: string; source: string; tokens: readonly Token[] }[],
): Rows {
	const starts = new Set<string>();
	const placeOf = (file: string, { line, column }: Range): string =>
		`${file}:${line}:${column}`;
	for (const { file, source, tokens } of files) {
		const names = tokens.filter((token) => token.isRaw);
		if (names.length === 0) continue;
		const rangeOf = rangesIn(source);
		for (const { start, end } of names)
			starts.add(placeOf(file, rangeOf(start, end)));
	}
	if (starts.size === 0) return rows;
	const moved = (file: string, range: Range): Range =>
		starts.has(placeOf(file, range))
			? { ...range, column: range.column - "r#".length }
			: range;
	const withSite = <T extends { site?: Range }>(file: string, row: T): T =>
		row.site ? { ...row, site: moved(file, row.site) } : row;
	return {
		symbols: rows.symbols.map((symbol) => ({
			...symbol,
			range: moved(symbol.file, symbol.range),
			nameRange: moved(symbol.file, symbol.nameRange),
		})),
		calls: rows.calls.map((call) =>
			withSite(call.from.slice(0, call.from.indexOf("::")), call),
		),
		moduleCalls: rows.moduleCalls.map((call) => withSite(call.file, call)),
		refs: rows.refs.map((ref) => ({
			...ref,
			range: moved(ref.file, ref.range),
		})),
	};
}
