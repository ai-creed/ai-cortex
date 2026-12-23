import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createServer } from "../../../src/mcp/server.js";
import * as coordinator from "../../../src/lib/cache-coordinator.js";
import * as blast from "../../../src/lib/blast-radius.js";
import * as rehydrate from "../../../src/lib/rehydrate.js";

const SESSION_CACHE_HOME = process.env.AI_CORTEX_CACHE_HOME;
let tmp: string;
let repo: string;

function git(...a: string[]): void {
	execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" });
}
async function makeClient(): Promise<Client> {
	const server = createServer();
	const [st, ct] = InMemoryTransport.createLinkedPair();
	await server.connect(st);
	const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
	await client.connect(ct);
	return client;
}
function callBlast(
	client: Client,
	args: Record<string, unknown>,
): Promise<{ content: Array<{ text: string }> }> {
	return client.callTool({
		name: "blast_radius",
		arguments: { qualifiedName: "bar", file: "src/b.ts", path: repo, ...args },
	}) as Promise<{ content: Array<{ text: string }> }>;
}

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-cortex-blast-mcp-"));
	process.env.AI_CORTEX_CACHE_HOME = tmp;
	repo = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "ai-cortex-blast-repo-")),
	);
	fs.mkdirSync(path.join(repo, "src"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, "package.json"),
		JSON.stringify({ name: "p", version: "1.0.0" }),
	);
	fs.writeFileSync(path.join(repo, "src/b.ts"), "export function bar(){return 1;}\n");
	fs.writeFileSync(
		path.join(repo, "src/a.ts"),
		'import { bar } from "./b.js";\nexport function foo(){return bar();}\n',
	);
	git("init", "-b", "main");
	git("config", "user.email", "t@t");
	git("config", "user.name", "t");
	git("add", "-A");
	git("commit", "-m", "i");
});
afterEach(() => {
	process.env.AI_CORTEX_CACHE_HOME = SESSION_CACHE_HOME;
	vi.restoreAllMocks();
	fs.rmSync(tmp, { recursive: true, force: true });
	fs.rmSync(repo, { recursive: true, force: true });
});

describe("MCP blast_radius handler", () => {
	it("uses ensureFreshDb + queryBlastRadiusDb (NOT rehydrateRepo) and returns callers", async () => {
		const ensureSpy = vi.spyOn(coordinator, "ensureFreshDb");
		const qSpy = vi.spyOn(blast, "queryBlastRadiusDb");
		const rehydSpy = vi.spyOn(rehydrate, "rehydrateRepo");

		const client = await makeClient();
		const res = await callBlast(client, {});
		const parsed = JSON.parse(res.content[0]!.text) as {
			tiers: Array<{ hits: Array<{ qualifiedName: string }> }>;
		};
		expect(
			parsed.tiers.flatMap((t) => t.hits.map((h) => h.qualifiedName)),
		).toContain("foo");

		expect(ensureSpy).toHaveBeenCalled();
		expect(qSpy).toHaveBeenCalled();
		expect(rehydSpy).not.toHaveBeenCalled(); // proves the swap off rehydrateRepo
	});

	it("covers reindexed/fresh/stale through the real handler", async () => {
		const ensureSpy = vi.spyOn(coordinator, "ensureFreshDb");
		const client = await makeClient();

		await callBlast(client, {}); // cold
		expect((await ensureSpy.mock.results.at(-1)!.value).cacheStatus).toBe(
			"reindexed",
		);
		await callBlast(client, {}); // warm clean
		expect((await ensureSpy.mock.results.at(-1)!.value).cacheStatus).toBe(
			"fresh",
		);
		fs.appendFileSync(path.join(repo, "src/a.ts"), "\nexport const z = 1;\n");
		await callBlast(client, { stale: true }); // dirty + stale
		expect((await ensureSpy.mock.results.at(-1)!.value).cacheStatus).toBe(
			"stale",
		);
	});
});

describe("MCP blast_radius on Rust", () => {
	it("returns the new sections over MCP", async () => {
		fs.writeFileSync(
			path.join(repo, "Cargo.toml"),
			'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
		);
		fs.writeFileSync(
			path.join(repo, "src/lib.rs"),
			[
				"pub trait Storage { fn save(&self); }",
				"pub struct Disk;",
				"impl Storage for Disk { fn save(&self) {} }",
				"pub fn run(s: &dyn Storage) { s.save() }",
				"impl std::fmt::Display for Disk { fn fmt(&self, _: &mut std::fmt::Formatter) -> std::fmt::Result { Ok(()) } }",
				"pub fn parse() {}",
				"pub fn load() { custom!(parse()); }",
				"",
			].join("\n"),
		);
		git("add", "-A");
		git("commit", "-m", "rust");
		const client = await makeClient();
		const of = async (qualifiedName: string) => {
			const res = await callBlast(client, {
				qualifiedName,
				file: "src/lib.rs",
			});
			return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
		};

		expect((await of("Storage.save")).implementations).toEqual([
			{ qualifiedName: "Disk.save", file: "src/lib.rs" },
		]);
		expect(await of("Disk.save")).toMatchObject({
			callersViaTrait: {
				totalAffected: 1,
				tiers: [{ hits: [{ qualifiedName: "run", via: "Storage.save" }] }],
			},
		});
		expect((await of("Disk.fmt")).externalTraits).toEqual(["Display"]);
		expect(await of("parse")).toMatchObject({
			confidence: "partial",
			unprovedCallers: {
				total: 1,
				entries: [
					{ qualifiedName: "load", text: "pub fn load() { custom!(parse()); }" },
				],
			},
		});
	});

	it("describes the sections", async () => {
		const client = await makeClient();
		const { tools } = await client.listTools();
		const { description } = tools.find((t) => t.name === "blast_radius")!;
		for (const statement of [
			/tiers[^.]*for Rust they are proved/u,
			/callersViaTrait[^.]*may run this implementation/u,
			/[Cc]heck each unproved entry before relying on it/u,
			/callers of a function, method or constructor/u,
			/for a constructor[^.]*the class or struct itself[^.]*not 'Ranker\.constructor'/u,
			/mostly not listed[^.]*in the repo[^.]*\.into\(\)/u,
			/In Rust, empty lists with 'partial'[^.]*not indexed/u,
			/Outside Rust, 'full' does not mean that every caller is listed, only that no unresolved call of this name was seen/u,
			/Many calls are in no list, among them[^.]*top-level callback, such as a test case/u,
			/this\.store\.save\(\)[^.]*search the text for the name as well before you rely on the list/u,
		])
			expect.soft(description).toMatch(statement);
	});

	it.each([
		["a Rust", "src/lib.rs"],
		["a TypeScript", "src/b.ts"],
	])(
		"returns the whole answer as structured content for %s target",
		async (_, file) => {
			fs.writeFileSync(
				path.join(repo, "Cargo.toml"),
				'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n',
			);
			fs.writeFileSync(
				path.join(repo, "src/lib.rs"),
				"pub fn bar() {}\npub fn foo() { bar() }\n",
			);
			git("add", "-A");
			git("commit", "-m", "rust");
			const client = await makeClient();
			const res = (await callBlast(client, { file })) as Awaited<
				ReturnType<typeof callBlast>
			> & { structuredContent: unknown };
			const text = JSON.parse(res.content[0]!.text) as object;
			expect(res.structuredContent).toEqual({
				...text,
				cacheStatus: "reindexed",
			});
			expect(text).toMatchObject({ totalAffected: 1 });
		},
	);
});
