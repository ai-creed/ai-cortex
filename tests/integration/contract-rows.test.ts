// tests/integration/contract-rows.test.ts
import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeTempRoot } from "../helpers/git-repos.js";
import {
	OTHER_LANGUAGE_FIXTURES,
	contractRows,
	indexFixture,
} from "../helpers/index-fixture.js";

const GOLDEN = new URL(
	"../fixtures/golden/contract-3.2-rows.json",
	import.meta.url,
);

let root: string;
let golden: Record<string, Record<string, unknown[]>>;

beforeAll(() => {
	golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
	root = makeTempRoot("rows-");
});
afterAll(() => {
	if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe("index rows", () => {
	it.each(OTHER_LANGUAGE_FIXTURES)(
		"rows for each other language equal 3.2: %s",
		async (name) => {
			const { dbPath } = await indexFixture(name, root);
			expect(contractRows(dbPath)).toEqual(golden[name]);
		},
	);
});
