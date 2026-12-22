import type { SymbolNode } from "../models.js";
import type { Decl } from "./declarations.js";

/**
 * Which of the definitions that share a key a declaration is, counted from 1 in the order of their names in the file;
 * undefined when the key has one.
 */
export function definitionNumbers(
	symbols: SymbolNode[],
): (decl: Decl) => number | undefined {
	const byKey = new Map<string, SymbolNode[]>();
	for (const symbol of symbols) {
		const key = `${symbol.file}::${symbol.qualifiedName}`;
		const own = byKey.get(key);
		if (own) own.push(symbol);
		else byKey.set(key, [symbol]);
	}
	for (const own of byKey.values())
		own.sort(
			(a, b) =>
				a.nameRange.line - b.nameRange.line ||
				a.nameRange.column - b.nameRange.column,
		);
	return (decl) => {
		const own = byKey.get(decl.key);
		if (!own || own.length < 2) return undefined;
		return own.indexOf(decl.symbol) + 1 || undefined;
	};
}

/** The definition that runs, or null when more than one is left. */
export function pickDefinition(candidates: Decl[]): Decl | null {
	return new Set(candidates).size === 1 ? candidates[0] : null;
}
