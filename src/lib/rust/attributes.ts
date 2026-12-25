import { eitherOf, opposite } from "./cfg.js";
import { lexRust, matchingBrackets, stringValue, type Token } from "./lexer.js";
import { LITERAL, type Tokens } from "./macro-tokens.js";
import { words } from "./std-table.js";

/** An attribute without the `cfg_attr` around it. No text of it but `list` has comments, spaces or `r#`. */
export type Attribute = {
	name: string; // its path, such as `derive` or `tokio::test`, without that of the prelude of std
	when: readonly string[]; // the conditions of the `cfg_attr` around it, as `cfg(...)`
	given: readonly string[]; // what stands between the commas of its list
	list: string; // its list as it is written
	value: string | null; // the string behind the `=`, when it has no escapes
	text: string;
};

// Real code does not put one `cfg_attr` into another more than once.
const MAX_NESTED = 8;

const PRELUDE_PATH = /^(?:core|std)::prelude::\w+::/u;

// `cfg(r#true)` asks for a name, and `cfg(true)` always holds.
const RAW = /^r#(?!(?:true|false)$)/u;

/** One text for a raw string and the plain one of the same value. Escapes are not read. */
function sameString(literal: string): string {
	const value = literal.startsWith("r") ? stringValue(literal) : null;
	return value === null ? literal : `"${value.replace(/["\\]/gu, "\\$&")}"`;
}

function tokensOf(text: string): Token[] {
	const strings: Token[] = [];
	const tokens = lexRust(text, strings).map((token) => ({
		...token,
		text: token.text.replace(RAW, ""),
	}));
	const others = strings.map((s) => ({ ...s, text: sameString(s.text) }));
	return [...tokens, ...others].sort((a, b) => a.start - b.start);
}

/** What the text between `#[` and `]` says, in its order: one attribute, or those that a `cfg_attr` may add. */
export function attributesIn(text: string): Attribute[] {
	const tokens = tokensOf(text);
	const pairs = matchingBrackets(tokens);
	const found: Attribute[] = [];
	const textOf = (from: number, to: number): string =>
		tokens
			.slice(from, to)
			.map((token) => token.text)
			.join("");

	/** The token ranges between the commas of the list that opens at `open`. */
	const partsOf = (open: number): [from: number, to: number][] => {
		const parts: [number, number][] = [];
		const close = pairs.get(open)!;
		let from = open + 1;
		for (let i = from; i <= close; i++) {
			const inner = pairs.get(i);
			if (inner !== undefined) i = inner;
			else if (i === close || tokens[i].text === ",") {
				if (i > from) parts.push([from, i]);
				from = i + 1;
			}
		}
		return parts;
	};

	const read = (
		start: number,
		to: number,
		when: readonly string[],
		nested: number,
	): void => {
		const from = tokens[start]?.text === "::" ? start + 1 : start;
		if (from >= to) return;
		let end = from + 1;
		while (end + 1 < to && tokens[end].text === "::") end += 2;
		const name = textOf(from, end).replace(PRELUDE_PATH, "");
		const hasList = pairs.get(end) === to - 1;
		const parts = hasList ? partsOf(end) : [];
		if (name === "unsafe" && hasList) {
			for (const [a, b] of parts) read(a, b, when, nested);
		} else if (name === "cfg_attr" && hasList && nested < MAX_NESTED) {
			const [condition, ...inner] = parts;
			if (!condition) return;
			const all = [...when, `cfg(${textOf(...condition)})`];
			for (const [a, b] of inner) read(a, b, all, nested + 1);
		} else {
			const value = tokens[end]?.text === "=" ? textOf(end + 1, to) : "";
			found.push({
				name,
				when,
				given: parts.map(([a, b]) => textOf(a, b)),
				list: hasList ? text.slice(tokens[end].end, tokens[to - 1].start) : "",
				value: value.includes("\\") ? null : stringValue(value),
				text: textOf(from, to),
			});
		}
	};
	read(0, tokens.length, [], 0);
	return found;
}

/** The same for the attribute that opens with the bracket at `open`; none where it does not close. */
export function attributesAt(tokens: Tokens, open: number): Attribute[] {
	const parts = tokens.list.slice(open + 1, tokens.closers.get(open) ?? open);
	const texts = parts.map(({ text }) =>
		text.startsWith(LITERAL) ? text.slice(LITERAL.length) : text,
	);
	return attributesIn(texts.join(" "));
}

const BUILT_IN_ATTRIBUTES = words(
	"cfg derive doc path allow warn deny forbid expect deprecated must_use non_exhaustive repr no_mangle export_name link link_name link_section inline cold track_caller target_feature used macro_use macro_export test should_panic ignore automatically_derived unsafe feature global_allocator panic_handler proc_macro proc_macro_derive proc_macro_attribute",
);
const TOOLS = words("rustfmt clippy diagnostic");
const BUILT_IN_DERIVES = words(
	"Clone Copy Debug Default PartialEq Eq PartialOrd Ord Hash",
);

/** Whether an attribute may run a macro that is not built in. */
export function runsMacro({ name, given }: Attribute): boolean {
	if (name === "derive")
		return given.some((path) => {
			const segments = path.split("::");
			const isStd =
				segments.length === 1 || ["std", "core", ""].includes(segments[0]);
			return !isStd || !BUILT_IN_DERIVES.has(segments.at(-1)!);
		});
	const [head] = name.split("::");
	return !BUILT_IN_ATTRIBUTES.has(head) && !TOOLS.has(head);
}

/** The attributes of std that leave their function out where `test` is off. */
export const TEST_ATTRIBUTES = ["test", "bench"] as const;

/** What stands for one of them, as the `use` lines around may give its name to another macro. */
export const testCondition = (name: string): string => `cfg(#[${name}])`;

/**
 * The `cfg(...)` texts that have to hold for what an attribute is on. `cfg_attr(a, cfg(b))` adds a `cfg` where `a` holds,
 * so there `b` has to hold or `a` not to.
 */
export function conditionsFrom(attribute: string): readonly string[] {
	if (!/^\s*(?:r#)?(?:cfg|test\b|bench\b|::|core\b|std\b)/u.test(attribute))
		return [];
	return attributesIn(attribute).flatMap(({ name, when, text }) => {
		const isTest = TEST_ATTRIBUTES.some((test) => test === name);
		if (!isTest && !name.startsWith("cfg")) return [];
		const condition = isTest
			? testCondition(name)
			: name === "cfg"
				? text
				: `cfg(${text})`;
		return when.length === 0
			? [condition]
			: eitherOf([[opposite(when)], [condition]]);
	});
}
