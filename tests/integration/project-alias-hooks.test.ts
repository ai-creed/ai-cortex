// tests/integration/project-alias-hooks.test.ts
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runListWorkflowRules } from "../../src/lib/memory/cli/list-workflow-rules.js";
import { runSurfaceHook } from "../../src/lib/memory/cli/surface-hook.js";
import { createMemory, openLifecycle } from "../../src/lib/memory/lifecycle.js";
import { resolveRepoIdentity } from "../../src/lib/repo-identity.js";
import {
	BAD_ALIASES,
	makeAliasRepos,
	stubAlias,
} from "../helpers/git-repos.js";
import type { AliasRepos } from "../helpers/git-repos.js";

let repos: AliasRepos;

beforeEach(() => {
	repos = makeAliasRepos();
	vi.stubEnv("AI_CORTEX_CACHE_HOME", path.join(repos.root, "cache"));
});

afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(repos.root, { recursive: true, force: true });
});

const sink = () => {
	let buf = "";
	return {
		write: (s: string) => {
			buf += s;
			return true;
		},
		text: () => buf,
	};
};

async function surface(payload: unknown) {
	const out = sink();
	const code = await runSurfaceHook({
		stdin: Readable.from([JSON.stringify(payload)]),
		stdout: out,
		now: () => 0,
	});
	return { code, json: JSON.parse(out.text()) };
}

async function rules(format: "text" | "json" | "hook", cwd: string) {
	const stdout = sink();
	const stderr = sink();
	const code = await runListWorkflowRules({ cwd, format, stdout, stderr });
	return { code, stdout: stdout.text(), stderr: stderr.text() };
}

const edit = (cwd: string) => ({
	session_id: "s",
	cwd,
	tool_name: "Edit",
	tool_input: { file_path: "a.ts" },
});
const patch = (cwd: string) => ({
	session_id: "s",
	cwd,
	tool_name: "apply_patch",
	tool_input: {
		command: "*** Begin Patch\n*** Add File: a.ts\n+x\n*** End Patch\n",
	},
});

describe.each(BAD_ALIASES)("%s alias", (_name, value) => {
	beforeEach(() => stubAlias(value(repos)));

	it.each([
		["edit", edit, "allow"],
		["patch", patch, undefined],
	])("edit-time hook still allows (%s)", async (_kind, payload, decision) => {
		const { code, json } = await surface(payload(repos.clone));
		expect(code).toBe(0);
		expect(json.hookSpecificOutput.hookEventName).toBe("PreToolUse");
		expect(json.hookSpecificOutput.permissionDecision).toBe(decision);
		expect(json.hookSpecificOutput.additionalContext).toContain(
			"AI_CORTEX_PROJECT_ALIAS",
		);
		expect(json.hookSpecificOutput.additionalContext).toContain(
			"project memories are not available",
		);
	});

	it("session-start hook format reports it and exits 0", async () => {
		const r = await rules("hook", repos.clone);
		expect(r.code).toBe(0);
		const out = JSON.parse(r.stdout).hookSpecificOutput;
		expect(out.hookEventName).toBe("SessionStart");
		expect(out.additionalContext).toContain("AI_CORTEX_PROJECT_ALIAS");
	});

	it.each(["text", "json"] as const)(
		"%s format fails on stderr",
		async (format) => {
			const r = await rules(format, repos.clone);
			expect(r.code).toBe(1);
			expect(r.stdout).toBe("");
			expect(r.stderr).toContain("AI_CORTEX_PROJECT_ALIAS");
		},
	);
});

describe("alias unset, folder that is not a git repository", () => {
	beforeEach(() => stubAlias(undefined));

	it("edit-time hook stays silent", async () => {
		const { code, json } = await surface(edit(repos.plain));
		expect(code).toBe(0);
		expect(json.hookSpecificOutput.permissionDecision).toBe("allow");
		expect(json.hookSpecificOutput.additionalContext).toBeUndefined();
		const p = await surface(patch(repos.plain));
		expect(p.code).toBe(0);
		expect(p.json.hookSpecificOutput.permissionDecision).toBeUndefined();
		expect(p.json.hookSpecificOutput.additionalContext).toBeUndefined();
	});

	it("rules command exits 0 and writes nothing to stderr", async () => {
		const text = await rules("text", repos.plain);
		expect(text).toEqual({ code: 0, stdout: "", stderr: "" });
		const json = await rules("json", repos.plain);
		expect(json).toEqual({ code: 0, stdout: "[]\n", stderr: "" });
		const hook = await rules("hook", repos.plain);
		expect(hook.code).toBe(0);
		expect(hook.stderr).toBe("");
		expect(JSON.parse(hook.stdout)).toEqual({
			hookSpecificOutput: { hookEventName: "SessionStart" },
		});
	});
});

it("AI_CORTEX_SURFACE=0 keeps a malformed alias silent", async () => {
	stubAlias("{not json");
	vi.stubEnv("AI_CORTEX_SURFACE", "0");
	const { code, json } = await surface(edit(repos.clone));
	expect(code).toBe(0);
	expect(json.hookSpecificOutput.permissionDecision).toBe("allow");
	expect(json.hookSpecificOutput.additionalContext).toBeUndefined();
});

it("a working alias surfaces the target project's memory", async () => {
	stubAlias(undefined);
	const { repoKey } = resolveRepoIdentity(repos.project);
	const lc = await openLifecycle(repoKey, { agentId: "t" });
	try {
		await createMemory(lc, {
			type: "decision",
			title: "target rule",
			body: "## r\nx",
			scope: { files: ["a.ts"], tags: [] },
			source: "explicit",
		});
	} finally {
		lc.close();
	}
	stubAlias({ [repos.clone]: repos.project });
	const { json } = await surface(edit(repos.clone));
	expect(json.hookSpecificOutput.additionalContext).toContain("target rule");
});
