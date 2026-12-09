// src/lib/repo-identity.ts
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ProjectAliasError, RepoIdentityError } from "./models.js";
import type { RepoIdentity } from "./models.js";
import { PROJECT_ALIAS_ENV, parseProjectAlias } from "./project-alias.js";

function execGit(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	}).trimEnd();
}

function sha16(input: string): string {
	return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

export class WorktreePathError extends Error {}

export function validateWorktreePath(input: string): void {
	if (typeof input !== "string" || input.length === 0) {
		throw new WorktreePathError("worktreePath must be a non-empty string");
	}
	if (!path.isAbsolute(input)) {
		throw new WorktreePathError(
			`worktreePath must be absolute (got ${JSON.stringify(input)})`,
		);
	}
	let stat: fs.Stats;
	try {
		stat = fs.statSync(input);
	} catch {
		throw new WorktreePathError(
			`worktreePath does not exist: ${input}`,
		);
	}
	if (!stat.isDirectory()) {
		throw new WorktreePathError(
			`worktreePath must be a directory: ${input}`,
		);
	}
}

function deriveIdentity(inputPath: string): RepoIdentity {
	try {
		const resolved = path.resolve(inputPath);
		const gitCommonDir = path.resolve(
			resolved,
			execGit(resolved, ["rev-parse", "--git-common-dir"]),
		);
		const worktreePath = path.resolve(
			execGit(resolved, ["rev-parse", "--show-toplevel"]),
		);
		return {
			repoKey: sha16(gitCommonDir),
			worktreeKey: sha16(worktreePath),
			gitCommonDir,
			worktreePath,
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		throw new RepoIdentityError(
			`Cannot resolve git repo at ${inputPath}: ${msg}`,
		);
	}
}

function realPathOrNull(p: string): string | null {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return null;
	}
}

function applyProjectAlias(
	own: RepoIdentity,
	aliases: [string, string][],
): RepoIdentity {
	const ownReal = realPathOrNull(own.worktreePath);
	if (ownReal === null) return own;

	const matches = aliases.filter(([key]) => realPathOrNull(key) === ownReal);
	if (matches.length === 0) return own;

	const targets = matches.map(([key, target]) => {
		try {
			return deriveIdentity(target);
		} catch (cause) {
			throw new ProjectAliasError(
				`${PROJECT_ALIAS_ENV} target for ${key} is missing or is not a git checkout: ${target}`,
				{ cause },
			);
		}
	});

	const repoKey = targets[0].repoKey;
	if (targets.some((t) => t.repoKey !== repoKey)) {
		const keys = matches.map(([key]) => key).sort();
		throw new ProjectAliasError(
			`${PROJECT_ALIAS_ENV} keys ${keys.join(", ")} are the same folder but point at different projects`,
		);
	}

	const [aliasTargetPath] = targets.map((t) => t.worktreePath).sort();
	return { ...own, repoKey, aliasTargetPath };
}

export function resolveRepoIdentity(inputPath: string): RepoIdentity {
	const own = deriveIdentity(inputPath);
	const raw = process.env[PROJECT_ALIAS_ENV];
	if (raw === undefined) return own;
	return applyProjectAlias(own, parseProjectAlias(raw));
}
