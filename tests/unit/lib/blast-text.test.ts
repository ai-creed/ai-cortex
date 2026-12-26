import { describe, expect, it } from "vitest";
import { calledName, callSiteText } from "../../../src/lib/blast-text.js";
import { growth } from "../../helpers/cpu-time.js";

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

	const NO_JSX = ["a.ts", "a.mts", "a.cts"];
	const MAYBE_JSX = ["a.tsx", "a.jsx", "a.js", "a.mjs", "a.cjs"];
	const inFiles = (
		files: string[],
		sources: [string, string][],
	): [string, string, string][] =>
		files.flatMap((file) =>
			sources.map(([what, source]): [string, string, string] => [
				what,
				file,
				source,
			]),
		);

	it.each([
		...inFiles(
			[...NO_JSX, ...MAYBE_JSX],
			[
				["a comparison", "x.save(a < /\\)/.source,\ny.save(b < /\\(/.source))"],
				["without blanks", "x.save(a</\\)/.source,\ny.save(b</\\(/.source))"],
				[
					"like the end of an element",
					"x.save(a </b>\\)/.source,\ny.save(b </b>\\(/.source))",
				],
				[
					"like an element",
					"x.save(a <b, c </b>\\)/.source,\ny.save(a <b, c </b>\\(/.source))",
				],
			],
		),
		...inFiles(NO_JSX, [
			["a type in front", "x.save(<b>c </b>\\)/,\ny.save(<b>c </b>\\(/))"],
		]),
	])("reads a regex literal behind `<`: %s, %s", (_, file, source) =>
		expect(found(file, source, ["save", "save"], "save")).toBe(1),
	);

	it.each(
		inFiles(MAYBE_JSX, [
			["elements", "x.save(<b>x</b>,\ny.save(<i>y</i>))"],
			["elements in one another", "x.save(<a><b></b><b/></a>,\ny.save(1))"],
			["fragments", "x.save(<><b></b></>,\ny.save(<></>))"],
			["other names", "x.save(<a.b><c-d></c-d></a.b>,\ny.save(<x:y></x:y>))"],
			["an element in text", "x.save(<p>see <b>x</b></p>,\ny.save(1))"],
			["one name twice", "x.save(<b><b>x</b></b>,\ny.save(1))"],
			["code in it", "x.save(<b c={f(1)}>{g(2)}</b>,\ny.save(1))"],
			["a comparison in it", "x.save(<b>{a <b}</b>,\ny.save(1))"],
			["a regex in it", "x.save(<b>{a < /\\)/}</b>,\ny.save(1))"],
			["an element in its code", "x.save(<a>{f(<b>x</b>)}</a>,\ny.save(1))"],
			["a comment in it", "x.save(<b>{/* ) */}</b>,\ny.save(1))"],
			["a text in its tag", "x.save(<b c=')'>x</b>,\ny.save(1))"],
			["an apostrophe", "x.save(<b>don't</b>,\ny.save(1))"],
			["a list of them", "x.save(a.map((b) => (<i>{b}</i>)),\ny.save(1))"],
			["a generic function", "x.save(<T,>(a: T) => a,\ny.save(1))"],
			["a call beside them", "x.save(<a></a>, f(<b/>),\ny.save(<i></i>))"],
			["a bound", "x.save(<T extends A>(a: T) => <b/>,\ny.save(1))"],
			["behind a call", "x.save(f(a) < b, <i>)</i>,\ny.save(<i>(</i>))"],
			["operators", "x.save(f(a) <= b << (c) << d, <i/>,\ny.save(1))"],
			["behind an arrow", "x.save(() => <b>)</b>,\ny.save(<b>(</b>))"],
			["behind return", "x.save(() => { return <b>)</b> },\ny.save(/\\(/))"],
			["brackets in its text", "x.save(<b>)</b>,\ny.save(<b>(</b>))"],
			["brackets in two texts", "x.save(<b>(</b>, <b>)</b>,\ny.save(1))"],
			["a bracket and code", "x.save(<b>{a})</b>,\ny.save(<b>{a}(</b>))"],
			["a bracket behind one in it", "x.save(<a><b/>)</a>,\ny.save(<a>(</a>))"],
			["an address", "x.save(<b>http://a.b</b>, f(\ny.save(1)))"],
			["apostrophes", "x.save(<b>don't)</b>, <i>can't</i>,\ny.save(<b>(</b>))"],
			["a slash", "x.save(<b>: / )</b>, 1 / 2,\ny.save(<b>(</b>))"],
			["a line end in its tag", 'x.save(<b c=")\n"/>,\ny.save(<b c="(\n"/>))'],
			["a backslash", 'x.save(<b c="\\"/>, ")",\ny.save(<b c="\\"/>, "("))'],
			["notes in its tag", "x.save(<b /* > ) */ c />,\ny.save(<b // > (\n/>))"],
			["a regex in its tag", "x.save(<b c={/\\)/} />,\ny.save(/\\(/))"],
			["one in its tag", "x.save(<b c={<i>)</i>} />,\ny.save(<b>(</b>))"],
			["blocks", "x.save(<b>{() => { a({}) }})</b>,\ny.save(<b>(</b>))"],
			["a template", "x.save(<b>{`)${a}`})</b>,\ny.save(<b>(</b>))"],
		]),
	)("reads an element: %s, %s", (_, file, source) =>
		expect(found(file, source, ["save", "save"], "save")).toBe(1),
	);

	it.each(
		inFiles(MAYBE_JSX, [
			["no comparison", "x.save(() => { if (a) <b>)</b> },\ny.save(/\\(/))"],
			["type arguments in a tag", "x.save(<a<b>>)</a>,\ny.save(<a<b>>(</a>))"],
			["a generic type", "x.save(a as (<T>(b: T) => T), <b/>,\ny.save(1))"],
			["an element without an end", "x.save(<a>)<b/>,\ny.save(<a>(<b/>))"],
		]),
	)("takes no name where %s hides the arguments, %s", (_, file, source) =>
		expect(found(file, source, ["save", "save"], "save")).toBeUndefined(),
	);

	it("reads elements in elements in time that grows with the code", async () => {
		const run = (size: number) => {
			const deep = `${"<a>{(".repeat(size)}1${")}</a>".repeat(size)}`;
			const flat = "<a b={f(1) < 2}>(</a>, ".repeat(size);
			const source = `x.save(${deep},\n${flat}y.save(1))`;
			expect(found("a.tsx", source, ["save", "save"], "save")).toBe(1);
		};
		expect(await growth(run, 4000)).toBeLessThan(8);
	});

	it.each([
		["a letter", "x.save(() => {\nif (a) /q/.test(b); }).save(1 / 2)"],
		["a brace, behind a word", "x.save(() => {\nreturn /{/ }).save(1 / 2)"],
		["no brace, in a division", "x.save(() => {\n(a) / b / 2 }).save(1 / 2)"],
	])("takes the outer name beside a regex with %s", (_, source) =>
		expect(found("a.ts", source, ["save", "save"], "save")).toBe(2),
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
		[
			"an opening brace in a regex or a division",
			"a.ts",
			"x.save(() => {\nif (a) /{/.test(b); }).save(1 / 2)",
		],
		[
			"a closing brace in a regex or a division",
			"a.ts",
			"x.save(() => {\nif (a) /}/.test(b); }).save(1 / 2)",
		],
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
