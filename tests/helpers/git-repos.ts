// tests/helpers/git-repos.ts
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { PROJECT_ALIAS_ENV } from "../../src/lib/project-alias.js";

function git(cwd: string, args: string[]): void {
	execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
}

function configureLocalUser(dir: string): void {
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	git(dir, ["config", "commit.gpgsign", "false"]);
}

export function makeTempRoot(prefix: string): string {
	return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function initRepo(
	dir: string,
	files: Record<string, string> = {},
): string {
	fs.mkdirSync(dir, { recursive: true });
	git(dir, ["init", "-b", "main"]);
	configureLocalUser(dir);
	for (const [name, content] of Object.entries(files)) {
		const file = path.join(dir, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
	}
	git(dir, ["add", "-A"]);
	git(dir, ["commit", "--allow-empty", "-m", "init"]);
	return dir;
}

export function cloneRepo(source: string, dir: string): string {
	execFileSync("git", ["clone", source, dir], { stdio: "ignore" });
	configureLocalUser(dir);
	return dir;
}

export function addWorktree(repo: string, dir: string): string {
	git(repo, ["worktree", "add", "-b", `wt-${path.basename(dir)}`, dir]);
	return dir;
}

export function stubAlias(
	value: Record<string, string> | string | undefined,
): void {
	if (value === undefined) {
		vi.stubEnv(PROJECT_ALIAS_ENV, undefined);
		return;
	}
	vi.stubEnv(
		PROJECT_ALIAS_ENV,
		typeof value === "string" ? value : JSON.stringify(value),
	);
}

export type AliasRepos = {
	root: string;
	project: string;
	clone: string;
	other: string;
	plain: string;
};

export function makeAliasRepos(): AliasRepos {
	const root = makeTempRoot("alias-");
	const project = initRepo(path.join(root, "project"));
	const clone = cloneRepo(project, path.join(root, "clone"));
	const other = initRepo(path.join(root, "other"));
	const plain = path.join(root, "plain");
	fs.mkdirSync(plain);
	return { root, project, clone, other, plain };
}

export const BAD_ALIASES: [
	name: string,
	value: (repos: AliasRepos) => Record<string, string> | string,
][] = [
	["malformed", () => "{not json"],
	[
		"invalid target",
		(repos) => ({ [repos.clone]: path.join(repos.root, "missing") }),
	],
];
