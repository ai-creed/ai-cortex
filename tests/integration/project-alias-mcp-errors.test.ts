// tests/integration/project-alias-mcp-errors.test.ts
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { listSources } from "../../src/lib/library/source-registry.js";
import { createServer } from "../../src/mcp/server.js";
import {
	BAD_ALIASES,
	makeAliasRepos,
	stubAlias,
} from "../helpers/git-repos.js";
import type { AliasRepos } from "../helpers/git-repos.js";

let repos: AliasRepos;
let client: Client;

async function makeClient(): Promise<Client> {
	const server = createServer();
	const [s, c] = InMemoryTransport.createLinkedPair();
	await server.connect(s);
	const cl = new Client({ name: "t", version: "0.0.1" }, { capabilities: {} });
	await cl.connect(c);
	return cl;
}

beforeEach(async () => {
	repos = makeAliasRepos();
	vi.stubEnv("AI_CORTEX_CACHE_HOME", path.join(repos.root, "cache"));
	client = await makeClient();
});

afterEach(async () => {
	await client.close();
	vi.unstubAllEnvs();
	fs.rmSync(repos.root, { recursive: true, force: true });
});

const calls = {
	search_history: (dir: string) => ({ query: "x", path: dir }),
	library_search: (dir: string) => ({ query: "x", worktreePath: dir }),
	library_register_source: (dir: string) => ({ rootPath: dir }),
};

const textOf = (r: unknown): string =>
	(r as { content: { text: string }[] }).content[0].text;

describe.each(BAD_ALIASES)("%s alias", (_name, value) => {
	it.each(Object.entries(calls))(
		"%s returns a tool error",
		async (name, args) => {
			stubAlias(value(repos));
			const r = await client.callTool({
				name,
				arguments: args(repos.clone),
			});
			expect(r.isError).toBe(true);
			expect(textOf(r)).toContain("AI_CORTEX_PROJECT_ALIAS");
			expect(textOf(r)).not.toContain("not in a git repo");
			expect(listSources()).toEqual([]);
		},
	);
});

describe("unset, in a folder that is not a git repository", () => {
	beforeEach(() => stubAlias(undefined));

	it("search_history replies with normal text", async () => {
		const r = await client.callTool({
			name: "search_history",
			arguments: calls.search_history(repos.plain),
		});
		expect(r.isError).toBeFalsy();
		expect(textOf(r)).toContain("not in a git repo");
	});

	it("library_search still searches", async () => {
		const r = await client.callTool({
			name: "library_search",
			arguments: calls.library_search(repos.plain),
		});
		expect(r.isError).toBeFalsy();
	});

	it("library_register_source registers a plain directory", async () => {
		await client.callTool({
			name: "library_register_source",
			arguments: calls.library_register_source(repos.plain),
		});
		expect(listSources().map((s) => s.kind)).toEqual(["dir"]);
	});
});
