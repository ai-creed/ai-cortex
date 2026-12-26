// src/lib/adapters/_range.ts
import type { Range } from "../models.js";

type NodeLike = {
	startPosition: { row: number; column: number };
	endPosition: { row: number; column: number };
	text?: string;
};

/**
 * Convert a tree-sitter node's position to a cortex Range.
 * Tree-sitter: row/column 0-indexed; startPosition inclusive; endPosition.column
 * is exclusive (one past the last character). Cortex: 1-indexed, inclusive both ends.
 * endColumn maps directly: exclusive 0-indexed end == inclusive 1-indexed end.
 * A node that swallows its trailing newline (a `#define` line) ends at column 0
 * of the next row; its inclusive end is the last character before the newline.
 */
export function rangeFromNode(node: NodeLike): Range {
	// A node of tree-sitter works its end out each time that it is asked.
	const { startPosition: start, endPosition: end } = node;
	if (end.column === 0 && end.row > start.row && node.text !== undefined) {
		const lines = node.text.replace(/(\r?\n)+$/u, "").split("\n");
		const last = lines[lines.length - 1].replace(/\r$/u, "");
		return {
			line: start.row + 1,
			column: start.column + 1,
			endLine: start.row + lines.length,
			endColumn: lines.length === 1 ? start.column + last.length : last.length,
		};
	}
	return {
		line: start.row + 1,
		column: start.column + 1,
		endLine: end.row + 1,
		endColumn: end.column,
	};
}
