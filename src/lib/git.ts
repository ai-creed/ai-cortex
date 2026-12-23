import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);

/**
 * The output of a git command that reads the repo at `worktreePath`. `git status` and `git diff` also rewrite
 * `.git/index` when the time of a file has changed, `git diff` even without optional locks, and an indexed repo is
 * never written to.
 */
export async function readGit(
	worktreePath: string,
	args: string,
): Promise<string> {
	const { stdout } = await execAsync(
		`git --no-optional-locks -c diff.autoRefreshIndex=false -C ${JSON.stringify(worktreePath)} ${args}`,
	);
	return stdout;
}
