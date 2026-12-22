import { isIdentifier, lexRust } from "../lexer.js";
import type { ModuleGraph } from "../module-graph.js";
import { words } from "../std-table.js";

const LITERAL = '"'; // stands for a string or a character, which the lexer leaves out
const LIFETIME = "'";

const BEFORE_PATTERN = words("let mut ref");
const AFTER_PATTERN = words("= => -> @ in |");
const SEPARATORS = words("( [ { ) ] } , ; : =>");

const BEFORE_OPERAND = words(
	"( [ { } , ; : => | & * - ! .. ..= break if match return while yield",
);
const AFTER_OPERAND = words(") ] } , ; . ( [ { .. ..= as");
const OPERATORS = words("+ - * / % ^ & | < > = !");
const ENDS_OPERAND = words(`) ] } ? ${LITERAL}`);
const STARTS_OPERAND = words(`( [ { .. ..= ${LITERAL}`);

const LOGGING = words(
	"trace debug info warn error log event span trace_span debug_span info_span warn_span error_span",
);

/** Whether `name!` is one of `log` or `tracing`, which bind nothing, though `?x` and `%x` are syntax of their own. */
export function isLogging(graph: ModuleGraph, name: string): boolean {
	if (!LOGGING.has(name)) return false;
	graph.macroNames ??= new Set(
		[...graph.files.values()].flatMap(({ source }) =>
			[...source.matchAll(/\bmacro_rules\s*!\s*(?:r#)?(\w+)/gu)].map(
				([, own]) => own,
			),
		),
	);
	return !graph.macroNames.has(name);
}

const isWord = (text = ""): boolean => /^(?:r#)?[_\p{XID_Start}]/u.test(text);
const isNumber = (text = ""): boolean => /^\d/u.test(text);

function textsOf(source: string): string[] {
	const texts: string[] = [];
	let end = 0;
	for (const token of lexRust(source)) {
		if (/["']/u.test(source.slice(end, token.start))) texts.push(LITERAL);
		const isLifetime = isWord(token.text) && !isIdentifier(token);
		texts.push(isLifetime ? LIFETIME : token.text);
		end = token.end;
	}
	return texts;
}

const endsOperand = (text: string): boolean =>
	isWord(text) || isNumber(text) || ENDS_OPERAND.has(text);
const startsOperand = (text: string): boolean =>
	isWord(text) || isNumber(text) || STARTS_OPERAND.has(text);

/** Whether the words around the one at `i` can stand around an operand of an expression. */
function canBeOperand(texts: string[], i: number): boolean {
	const [left, before] = [texts[i - 2], texts[i - 1]];
	let end = i;
	while (texts[end + 1] === "?") end++;
	const [after, right] = [texts[end + 1], texts[end + 2]];
	const isEarlier = (text: string): boolean => {
		const at = texts.indexOf(text);
		return at >= 0 && at < i - 1;
	};
	// Without an operand in front of it, `<` opens a list of types.
	const isInTypes = (): boolean =>
		texts.some((t, at) => t === "<" && at < i && !endsOperand(texts[at - 1]));

	const canFollow =
		BEFORE_OPERAND.has(before) ||
		(before === "in" && isEarlier("for")) ||
		(before === LIFETIME && left === "break") ||
		(OPERATORS.has(before) &&
			(endsOperand(left) || OPERATORS.has(left)) &&
			!(before === ">" && isEarlier("<")));
	const canPrecede =
		AFTER_OPERAND.has(after) ||
		(after === "else" && isEarlier("let")) ||
		(OPERATORS.has(after) &&
			(startsOperand(right) || OPERATORS.has(right)) &&
			!(after === ">" && (before === "<" || isInTypes())));
	return canFollow && canPrecede;
}

/**
 * The names that a macro may bind when it is a statement with the arguments `source`, brackets included. Hygiene keeps
 * every name that is not written there. Of those that are, a name may be bound where a pattern can stand, and where no
 * operand of an expression can stand, as in `y as x`, `in x`, `<x>`, `#x` or `with x`: there the syntax is the macro's
 * own. A receiver, a field, a callee and a part of a path are neither.
 */
export function boundIn(source: string): Set<string> {
	const texts = textsOf(source);
	const names = new Set<string>();
	texts.forEach((text, i) => {
		const [before, after] = [texts[i - 1], texts[i + 1]];
		if (!isWord(text) || text === "self") return;
		if ([".", "::"].includes(before) || [".", "(", "::"].includes(after))
			return;
		const isPattern =
			BEFORE_PATTERN.has(before) ||
			(AFTER_PATTERN.has(after) && !(after === "=" && texts[i + 2] === "=")) ||
			(SEPARATORS.has(before) && SEPARATORS.has(after)) ||
			(after === "<" && texts[i + 2] === "-");
		if (isPattern || !canBeOperand(texts, i))
			names.add(text.replace(/^r#/u, ""));
	});
	return names;
}
