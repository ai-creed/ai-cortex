import { describe, expect, it } from "vitest";
import { calledName, callSiteText } from "../../../src/lib/blast-text.js";

const range = (
	line: number,
	column: number,
	endColumn: number,
	endLine = line,
) => ({ line, column, endLine, endColumn });

describe("callSiteText", () => {
	const source = "fn f() {\r\n\t  x.items()\r\n\t\t.save();\r\n}\r\n";
	const site = range(2, 4, 9, 3);

	it("takes the line that holds the name, without the CR", () =>
		expect(callSiteText(source, site, range(3, 4, 7), "save")).toBe(
			".save();",
		));

	it("gives nothing when the name is not at its place", () => {
		expect(callSiteText(source, site, range(3, 4, 7), "load")).toBeUndefined();
		expect(callSiteText(source, site, range(9, 1, 4), "save")).toBeUndefined();
	});

	it("takes a raw name for the plain one", () =>
		expect(
			callSiteText("\tr#try();\n", range(1, 2, 9), range(1, 2, 6), "try"),
		).toBe("r#try();"));

	it("counts columns in UTF-16 units", () =>
		expect(
			callSiteText('f("𝒳", g());\n', range(1, 1, 12), range(1, 9, 9), "g"),
		).toBe('f("𝒳", g());'));

	it.each([
		["a longer name that ends in it", "x_save();", undefined],
		["a name behind a dollar sign", " $save();", undefined],
		["a letter outside the BMP in front", "𝒳save();", undefined],
		["a longer name that starts with it", "  saved();", undefined],
		["a method", " .save();", ".save();"],
		["a path", "::save();", "::save();"],
		["a negated call", " !save();", "!save();"],
	])("shows a name only where it stands alone: %s", (_, line, text) =>
		expect(
			callSiteText(line, range(1, 1, line.length), range(1, 3, 6), "save"),
		).toBe(text),
	);

	it("does not cut a character in two", () => {
		const line = `f("${"a".repeat(156)}𝒳");`;
		expect(
			callSiteText(line, range(1, 1, line.length), range(1, 1, 1), "f"),
		).toBe(line.slice(0, 159));
	});
});

/** The refs of these names, found in `source` in order. */
function refsOf(source: string, names: string[]) {
	let at = 0;
	return names.map((name) => {
		at = source.indexOf(name, at);
		const before = source.slice(0, at).split("\n");
		const column = before.at(-1)!.length + 1;
		at += name.length;
		return {
			name,
			range: range(before.length, column, column + name.length - 1),
		};
	});
}

describe("calledName", () => {
	const whole = (source: string) => {
		const lines = source.split("\n");
		return range(1, 1, lines.at(-1)!.length, lines.length);
	};
	const found = (
		file: string,
		source: string,
		names: string[],
		stored: string,
	) =>
		calledName(file, source, whole(source), refsOf(source, names), stored)
			?.range.line;

	it.each([
		["Python", "a.py", "p(  # (\n)"],
		["Python text", "a.py", "p(\n'(',\n)"],
		["TypeScript", "a.ts", "p( // (\n)"],
		["TypeScript text", "a.ts", "p(\n')(',\n)"],
		["Rust", "a.rs", "p( /* ( */\n)"],
	])("reads the arguments as %s does", (_, file, source) =>
		expect(found(file, source, ["p"], "parse")).toBe(1),
	);

	it.each([
		["generic arguments", "a.rs", "p::<fn(u8) -> u8>(\n1)"],
		["an optional call", "a.ts", "p?.(\n1)"],
		["a comment", "a.ts", "p /* x */ (\n1)"],
	])("passes %s to the name", (_, file, source) =>
		expect(found(file, source, ["p"], "parse")).toBe(1),
	);

	it("takes no name that other code parts from the arguments", () =>
		expect(found("a.rs", "(pick(a))\n(1)", ["pick"], "parse")).toBeUndefined());

	it("takes no name from before the site", () => {
		const source = 'save(); x["save"](1)';
		const site = range(1, 9, source.length);
		expect(
			calledName("a.ts", source, site, refsOf(source, ["save"]), "save"),
		).toBeUndefined();
	});

	it("takes the one ref of the name where no arguments are found", () =>
		expect(found("a.ts", 'x.save.call(\n"(")', ["save"], "save")).toBe(1));

	it.each([
		["in the arguments", "x.save(/\\)/,\n  y.save(/\\(/))"],
		["in the outer call only", "x.save(/\\)\\)/,\nx.save(1))"],
		["in the inner call only", "x.save(\ny.save(/\\(/))"],
		["behind a word", "x.save(() => { return /\\)/ },\ny.save(typeof /\\(/))"],
		["behind an operator", "x.save(a && !/\\)/.test(b),\ny.save(c || /\\(/))"],
		["with a slash in a class", "x.save(/[/)]/,\ny.save(/[/(]/))"],
		["with a quote", "x.save(/[')]/,\ny.save(/['(]/))"],
		["beside a division", "x.save(a / b,\ny.save(c++ / d, /\\(\\)/))"],
		["that starts with an angle", "x.save(/> \\)/,\ny.save(() => /> \\(/))"],
		["beside elements", "x.save(<a></a>, /\\)/,\ny.save(<b c={1} />, /\\(/))"],
		["behind a letter outside the BMP", "x.save(𝒳 / g(1),\ny.save(2 / 3))"],
		["as a division", "x.save(n! / g(1),\ny.save(2 / 3))"],
	])("reads a regex literal as one token: %s", (_, source) =>
		expect(found("a.tsx", source, ["save", "save"], "save")).toBe(1),
	);

	it("reads no regex in a language that has none", () =>
		expect(
			found(
				"a.cpp",
				"x.save((a) / g(1) / 2,\nx.save(3))",
				["save", "save"],
				"save",
			),
		).toBe(1));

	it.each([
		["a regex or a division", "a.ts", "x.save((a) /\\)/,\ny.save((b) /\\(/))"],
		["C++ raw strings", "a.cpp", 'x.save(R"(")")",\ny.save(R"(")(")"))'],
		["nested templates", "a.ts", "x.save(`${`)`}`,\ny.save(`${`(`}`))"],
		["nested f-strings", "a.py", "x.save(f'{x[')']}',\ny.save(f'{x['(']}'))"],
	])("takes no name where %s cancel each other out", (_, file, source) =>
		expect(found(file, source, ["save", "save"], "save")).toBeUndefined(),
	);

	it.each([
		["a C++ raw string", "a.cpp", 'x.save(R"(")",\nx.save(1))'],
		["a nested template", "a.ts", "x.save(`${`)`}`,\nx.save(1))"],
		["a nested f-string", "a.py", "x.save(f'{x[')']}',\nx.save(1))"],
		["generic arguments", "a.rs", "x.save::<{ 1 > 2 }>(\nx.save(1))"],
		["an inner C++ raw string", "a.cpp", 'x.save(\ny.save(R"("(()"))'],
		["an inner nested template", "a.ts", "x.save(\ny.save(`${`(`}`))"],
		["an inner nested f-string", "a.py", "x.save(\ny.save(f'{x['(']}'))"],
	])(
		"takes no name where several are inside and %s hides the arguments",
		(_, file, source) =>
			expect(found(file, source, ["save", "save"], "save")).toBeUndefined(),
	);
});
