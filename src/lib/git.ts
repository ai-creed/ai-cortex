import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * The output of a git command that reads the repo at `worktreePath`. `git status` and `git diff` also rewrite
 * `.git/index` when the time of a file has changed, `git diff` even without optional locks, and an indexed repo is
 * never written to. There is no shell in between, which would run a `$(...)` in the name of a folder.
 */
export async function readGit(
	worktreePath: string,
	args: readonly string[],
): Promise<string> {
	const { stdout } = await execFileAsync("git", [
		"--no-optional-locks",
		"-c",
		"diff.autoRefreshIndex=false",
		"-C",
		worktreePath,
		...args,
	]);
	return stdout;
}
