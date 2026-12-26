/** A small SCIP index, with the fields that rust-analyzer writes and the acceptance gate reads. */
function varint(value: number): number[] {
	const bytes: number[] = [];
	let rest = value;
	while (rest >= 0x80) {
		bytes.push((rest % 0x80) | 0x80);
		rest = Math.floor(rest / 0x80);
	}
	bytes.push(rest);
	return bytes;
}

const field = (number: number, wire: 0 | 2, body: number[]): number[] => [
	...varint(number * 8 + wire),
	...(wire === 2 ? varint(body.length) : []),
	...body,
];

const text = (number: number, value: string): number[] =>
	field(number, 2, [...Buffer.from(value, "utf8")]);

/** `range` is as rust-analyzer writes it: from 0, with columns in UTF-8 bytes. */
export function encodeScip(
	docs: Array<{
		path: string;
		occurrences: Array<{
			range: number[];
			symbol: string;
			definition: boolean;
		}>;
	}>,
): Buffer {
	return Buffer.from(
		docs.flatMap((doc) =>
			field(2, 2, [
				...text(1, doc.path),
				...doc.occurrences.flatMap((o) =>
					field(2, 2, [
						...field(1, 2, o.range.flatMap(varint)),
						...text(2, o.symbol),
						...(o.definition ? field(3, 0, varint(1)) : []),
					]),
				),
			]),
		),
	);
}
