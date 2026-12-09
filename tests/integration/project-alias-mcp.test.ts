// tests/integration/project-alias-mcp.test.ts
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveRepoIdentity } from "../../src/lib/repo-identity.js";
import {
	createServer,
	resetReconciledKeys,
	withRepoIdentity,
} from "../../src/mcp/server.js";
import {
	cloneRepo,
	initRepo,
	makeTempRoot,
	stubAlias,
} from "../helpers/git-repos.js";

let root: string;
let cache: string;
let project: string;
let clone: string;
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
	root = makeTempRoot("alias-mcp-");
	cache = path.join(root, "cache");
	vi.stubEnv("AI_CORTEX_CACHE_HOME", cache);
	resetReconciledKeys();

	project = initRepo(path.join(root, "project"), {
		"src/projectOnlyWidget.ts": "export const a = 1;\n",
	});
	clone = cloneRepo(project, path.join(root, "clone"));
	fs.rmSync(path.join(clone, "src/projectOnlyWidget.ts"));
	fs.mkdirSync(path.join(clone, "src"), { recursive: true });
	fs.writeFileSync(
		path.join(clone, "src/cloneOnlyWidget.ts"),
		"export const b = 1;\n",
	);
	execFileSync("git", ["-C", clone, "add", "-A"], { stdio: "ignore" });
	execFileSync("git", ["-C", clone, "commit", "-m", "clone files"], {
		stdio: "ignore",
	});

	stubAlias({ [clone]: project });
	client = await makeClient();
});

afterEach(async () => {
	await client.close();
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

function seedOldStore(key: string): void {
	const dir = path.join(cache, key, "memory", "memories");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, `${key}.md`), "x");
}

type ToolReply = {
	isError?: boolean;
	content: { text: string }[];
	structuredContent?: unknown;
};

async function callTool(
	name: string,
	args: Record<string, unknown>,
): Promise<ToolReply> {
	const r = (await client.callTool({ name, arguments: args })) as ToolReply;
	if (r.isError) throw new Error(`${name} failed: ${r.content[0].text}`);
	return r;
}

async function record(dir: string, title: string): Promise<void> {
	await callTool("record_memory", {
		worktreePath: dir,
		type: "decision",
		title,
		body: `This is the decision recorded as ${title}.`,
	});
}

async function recall(dir: string, query: string): Promise<string> {
	const r = await callTool("recall_memory", { worktreePath: dir, query });
	return r.content[0].text;
}

async function suggestFiles(
	dir: string,
): Promise<{ cacheStatus: string; results: { path: string }[] }> {
	const r = await callTool("suggest_files", { path: dir, task: "OnlyWidget" });
	return r.structuredContent as {
		cacheStatus: string;
		results: { path: string }[];
	};
}

async function suggest(dir: string): Promise<string[]> {
	const { results } = await suggestFiles(dir);
	return results.map((r) => r.path).filter((p) => p.endsWith("OnlyWidget.ts"));
}

it("moves no old store for an aliased folder, and still does for the project itself", async () => {
	seedOldStore("project");
	seedOldStore("clone");
	const { repoKey } = resolveRepoIdentity(clone);
	const oldMemory = (name: string) =>
		path.join(cache, name, "memory", "memories", `${name}.md`);

	await withRepoIdentity(clone, async () => {});
	expect(fs.existsSync(oldMemory("project"))).toBe(true);
	expect(fs.existsSync(oldMemory("clone"))).toBe(true);
	expect(fs.existsSync(path.join(cache, repoKey))).toBe(false);

	await withRepoIdentity(project, async () => {});
	expect(
		fs.readdirSync(path.join(cache, repoKey, "memory", "memories")),
	).toEqual(["project.md"]);
	expect(fs.existsSync(oldMemory("project"))).toBe(false);
	expect(fs.existsSync(oldMemory("clone"))).toBe(true);
});

it("shares memories both ways", async () => {
	await record(project, "from project");
	expect(await recall(clone, "from project")).toContain("from project");
	await record(clone, "from clone");
	expect(await recall(project, "from clone")).toContain("from clone");
});

it("indexes the clone's own files inside the target's cache folder", async () => {
	expect(await suggest(clone)).toEqual(["src/cloneOnlyWidget.ts"]);
	expect(await suggest(project)).toEqual(["src/projectOnlyWidget.ts"]);
	const c = resolveRepoIdentity(clone);
	const p = resolveRepoIdentity(project);
	const dir = path.join(cache, p.repoKey);
	expect(fs.existsSync(path.join(dir, `${c.worktreeKey}.db`))).toBe(true);
	expect(fs.existsSync(path.join(dir, `${p.worktreeKey}.db`))).toBe(true);
});

it("writes nothing into either folder", async () => {
	await record(clone, "note");
	await suggest(clone);
	for (const dir of [clone, project]) {
		expect(
			execFileSync("git", ["-C", dir, "status", "--porcelain"], {
				encoding: "utf8",
			}),
		).toBe("");
	}
});
