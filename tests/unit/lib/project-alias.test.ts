// tests/unit/lib/project-alias.test.ts
import { describe, expect, it } from "vitest";
import {
	ProjectAliasError,
	RepoIdentityError,
} from "../../../src/lib/models.js";
import {
	formatAliasHookNotice,
	parseProjectAlias,
} from "../../../src/lib/project-alias.js";

describe("parseProjectAlias", () => {
	it.each([undefined, "", "  \n\t", "{}"])("%j means no alias", (raw) => {
		expect(parseProjectAlias(raw)).toEqual([]);
	});

	it("returns every pair in order", () => {
		expect(parseProjectAlias('{"/a":"/b","/c":"/d"}')).toEqual([
			["/a", "/b"],
			["/c", "/d"],
		]);
	});

	it.each([
		"{not json",
		"null",
		"[]",
		'["/a"]',
		'"/a"',
		"1",
		'{"/a":1}',
		'{"/a":null}',
		'{"/a":{"/b":"/c"}}',
		'{"a":"/b"}',
		'{"/a":"b"}',
		'{"":"/b"}',
		'{"/a":""}',
		'{"/a":"/b","c":"/d"}',
	])("rejects %s", (raw) => {
		expect(() => parseProjectAlias(raw)).toThrow(ProjectAliasError);
		expect(() => parseProjectAlias(raw)).toThrow(RepoIdentityError);
		expect(() => parseProjectAlias(raw)).toThrow(/AI_CORTEX_PROJECT_ALIAS/);
	});
});

it("formatAliasHookNotice keeps the cause and says memories are unavailable", () => {
	const text = formatAliasHookNotice(new ProjectAliasError("CAUSE"));
	expect(text).toBe(
		"ai-cortex: CAUSE. The project alias is wrong, so project memories are not available.",
	);
});
