// tests/integration/project-alias-cli.test.ts
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BAD_ALIASES,
	makeAliasRepos,
	stubAlias,
	type AliasRepos,
} from "../helpers/git-repos.js";

const CLI = path.resolve(__dirname, "../../dist/src/cli.js");
const commands = [
	["history", "list"],
	["memory", "list"],
];

let repos: AliasRepos;

beforeEach(() => {
	repos = makeAliasRepos();
	vi.stubEnv("AI_CORTEX_CACHE_HOME", path.join(repos.root, "cache"));
});

afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(repos.root, { recursive: true, force: true });
});

function cli(args: string[], alias: Parameters<typeof stubAlias>[0]) {
	stubAlias(alias);
	return spawnSync("node", [CLI, ...args], { encoding: "utf8" });
}

describe.each(BAD_ALIASES)("%s alias", (_name, value) => {
	it.each(commands)("%s %s names the alias", (...cmd) => {
		const r = cli([...cmd, "--cwd", repos.clone], value(repos));
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("AI_CORTEX_PROJECT_ALIAS");
		expect(r.stderr).not.toContain("not in a git repo");
	});
});

it.each(commands)("%s %s is unchanged outside a git repo", (...cmd) => {
	const r = cli([...cmd, "--cwd", repos.plain], undefined);
	expect(r.status).toBe(1);
	expect(r.stderr).toContain("history: not in a git repo");
});

it("--repo-key still works with a malformed alias", () => {
	const r = cli(
		["history", "list", "--repo-key", "b1c2d3e4f5a6b7c8"],
		"{not json",
	);
	expect(r.status).toBe(0);
});
