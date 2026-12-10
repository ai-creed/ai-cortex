// tests/unit/lib/repo-identity-alias.test.ts
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ProjectAliasError,
	RepoIdentityError,
} from "../../../src/lib/models.js";
import { resolveRepoIdentity } from "../../../src/lib/repo-identity.js";
import {
	addWorktree,
	makeAliasRepos,
	stubAlias,
} from "../../helpers/git-repos.js";
import type { AliasRepos } from "../../helpers/git-repos.js";

const sha16 = (s: string) =>
	createHash("sha256").update(s).digest("hex").slice(0, 16);

let repos: AliasRepos;
let tree: string;
let link: string;
let plink: string;

beforeEach(() => {
	repos = makeAliasRepos();
	tree = addWorktree(repos.project, path.join(repos.root, "tree"));
	link = path.join(repos.root, "link");
	fs.symlinkSync(repos.clone, link);
	plink = path.join(repos.root, "plink");
	fs.symlinkSync(repos.project, plink);
});

afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(repos.root, { recursive: true, force: true });
});

const identityWithoutAlias = (dir: string) => {
	stubAlias(undefined);
	return resolveRepoIdentity(dir);
};

const resolveWith = (value: Record<string, string> | string, dir: string) => {
	stubAlias(value);
	return resolveRepoIdentity(dir);
};

const aliasedKey = () => identityWithoutAlias(repos.project).repoKey;

function expectAliasError(
	value: Record<string, string> | string,
	dir: string,
	...texts: string[]
): ProjectAliasError {
	stubAlias(value);
	let caught: unknown;
	try {
		resolveRepoIdentity(dir);
	} catch (err) {
		caught = err;
	}
	expect(caught).toBeInstanceOf(ProjectAliasError);
	const aliasError = caught as ProjectAliasError;
	expect(aliasError.message).toContain("AI_CORTEX_PROJECT_ALIAS");
	for (const text of texts) expect(aliasError.message).toContain(text);
	return aliasError;
}

describe("today's identity is unchanged", () => {
	it.each([
		["unset", () => undefined],
		["empty", () => ""],
		["blank", () => "  \n"],
		["alias for another folder", () => ({ [repos.clone]: repos.other })],
	])("%s", (_name, value) => {
		const { project } = repos;
		stubAlias(value());
		const gitDir = path.join(project, ".git");
		expect(resolveRepoIdentity(project)).toEqual({
			repoKey: sha16(gitDir),
			worktreeKey: sha16(project),
			gitCommonDir: gitDir,
			worktreePath: project,
		});
		expect(resolveRepoIdentity(tree)).toEqual({
			repoKey: sha16(gitDir),
			worktreeKey: sha16(tree),
			gitCommonDir: gitDir,
			worktreePath: tree,
		});
	});
});

describe("alias applied", () => {
	it("takes the target's repoKey and keeps the clone's own fields", () => {
		const { clone, project } = repos;
		const own = identityWithoutAlias(clone);
		const expected = {
			...own,
			repoKey: aliasedKey(),
			aliasTargetPath: project,
		};
		expect(resolveWith({ [clone]: project }, clone)).toEqual(expected);

		const sub = path.join(clone, "a", "b");
		fs.mkdirSync(sub, { recursive: true });
		expect(resolveWith({ [clone]: project }, sub)).toEqual(expected);
	});

	it.each([
		[
			"key through a symlink",
			() => ({ [link]: repos.project }),
			() => repos.clone,
		],
		[
			"input through a symlink",
			() => ({ [repos.clone]: repos.project }),
			() => link,
		],
		[
			"trailing slash in the key",
			() => ({ [`${repos.clone}/`]: repos.project }),
			() => repos.clone,
		],
		[
			"missing key next to a matching key",
			() => ({
				[path.join(repos.root, "missing")]: repos.other,
				[repos.clone]: repos.project,
			}),
			() => repos.clone,
		],
		[
			"target also listed as a key",
			() => ({ [repos.clone]: repos.project, [repos.project]: repos.other }),
			() => repos.clone,
		],
	])("aliased: %s", (_name, value, input) => {
		expect(resolveWith(value(), input()).repoKey).toBe(aliasedKey());
	});

	it("aliased: different letter case in the key", (ctx) => {
		const upper = path.join(repos.root, "CLONE");
		if (!fs.existsSync(upper)) ctx.skip();
		expect(resolveWith({ [upper]: repos.project }, repos.clone).repoKey).toBe(
			aliasedKey(),
		);
	});

	it("same folder twice with the same project, in either key order", () => {
		const { clone, project } = repos;
		const forward = resolveWith({ [clone]: project, [link]: tree }, clone);
		const reversed = resolveWith({ [link]: tree, [clone]: project }, clone);
		expect(forward.repoKey).toBe(aliasedKey());
		expect(forward.aliasTargetPath).toBe(project);
		expect(reversed).toEqual(forward);
	});

	it("target through a symlink keeps the symlinked path's key", () => {
		const viaLink = identityWithoutAlias(plink).repoKey;
		expect(resolveWith({ [repos.clone]: plink }, repos.clone).repoKey).toBe(
			viaLink,
		);
	});
});

describe("alias not applied", () => {
	const keepsOwnIdentity = (
		value: Record<string, string>,
		dir: string,
	): void => {
		const own = identityWithoutAlias(dir);
		expect(resolveWith(value, dir)).toEqual(own);
		expect(own.aliasTargetPath).toBeUndefined();
	};

	it("missing key, unrelated folder", () => {
		keepsOwnIdentity(
			{ [path.join(repos.root, "missing")]: repos.project },
			repos.other,
		);
	});

	it("worktree of the clone", () => {
		const wt = addWorktree(repos.clone, path.join(repos.root, "clone-tree"));
		keepsOwnIdentity({ [repos.clone]: repos.project }, wt);
	});

	it("key is a sub-folder of the clone", () => {
		const sub = path.join(repos.clone, "a");
		fs.mkdirSync(sub);
		keepsOwnIdentity({ [sub]: repos.project }, repos.clone);
	});
});

describe("alias errors", () => {
	const missing = () => path.join(repos.root, "missing");
	const INVALID_TARGET = "is missing or is not a git checkout: ";
	const rows: [
		name: string,
		value: () => Record<string, string> | string,
		texts: () => string[],
	][] = [
		["malformed value", () => "{not json", () => ["not valid JSON"]],
		[
			"target does not exist",
			() => ({ [repos.clone]: missing() }),
			() => [INVALID_TARGET + missing()],
		],
		[
			"target is not a git repository",
			() => ({ [repos.clone]: repos.plain }),
			() => [INVALID_TARGET + repos.plain],
		],
		[
			"conflict",
			() => ({ [repos.clone]: repos.project, [link]: repos.other }),
			() => [repos.clone, link],
		],
		[
			"conflict, keys reversed",
			() => ({ [link]: repos.other, [repos.clone]: repos.project }),
			() => [repos.clone, link],
		],
		[
			"one of two targets invalid",
			() => ({ [repos.clone]: repos.project, [link]: missing() }),
			() => [INVALID_TARGET + missing()],
		],
		[
			"one of two targets invalid, keys reversed",
			() => ({ [link]: missing(), [repos.clone]: repos.project }),
			() => [INVALID_TARGET + missing()],
		],
	];

	it.each(rows)("%s", (_name, value, texts) => {
		const err = expectAliasError(value(), repos.clone, ...texts());
		if (err.message.includes(INVALID_TARGET)) {
			expect(err.cause).toBeInstanceOf(RepoIdentityError);
		}
	});

	it("malformed value fails for any folder", () => {
		expectAliasError("{not json", repos.other, "not valid JSON");
	});

	it.each(rows.slice(1))(
		"%s leaves an unrelated folder on its own identity",
		(_name, value) => {
			const own = identityWithoutAlias(repos.other);
			expect(resolveWith(value(), repos.other)).toEqual(own);
		},
	);

	it("a folder that is not a git repository still gets a plain RepoIdentityError", () => {
		stubAlias("{not json");
		let caught: unknown;
		try {
			resolveRepoIdentity(repos.plain);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(RepoIdentityError);
		expect(caught).not.toBeInstanceOf(ProjectAliasError);
	});
});
