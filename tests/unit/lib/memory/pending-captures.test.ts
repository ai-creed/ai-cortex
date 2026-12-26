import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	openLifecycle,
	createMemory,
	rewriteMemory,
	addEvidence,
} from "../../../../src/lib/memory/lifecycle.js";
import { writeSession } from "../../../../src/lib/history/store.js";
import { mkRepoKey, cleanupRepo } from "../../../helpers/memory-fixtures.js";
import { reviewPendingCaptures } from "../../../../src/lib/memory/pending-captures.js";
import {
	openRetrieve,
	listMemoriesPendingRewrite,
} from "../../../../src/lib/memory/retrieve.js";
import type {
	SessionRecord,
	UserPromptEvidence,
} from "../../../../src/lib/history/types.js";

function sess(
	id: string,
	userPrompts: UserPromptEvidence[],
	overrides: Partial<SessionRecord> = {},
): SessionRecord {
	const maxTurn = userPrompts.reduce((m, u) => Math.max(m, u.turn), 0);
	return {
		version: 2,
		id,
		startedAt: "2026-04-30T00:00:00Z",
		endedAt: "2026-04-30T01:00:00Z",
		turnCount: maxTurn,
		lastProcessedTurn: maxTurn,
		hasSummary: false,
		hasRaw: true,
		rawDroppedAt: null,
		transcriptPath: "/tmp/does-not-exist-pending-captures",
		summary: "",
		evidence: {
			toolCalls: [],
			filePaths: [],
			userPrompts,
			corrections: [],
		},
		chunks: [],
		...overrides,
	};
}

describe("reviewPendingCaptures", () => {
	let repoKey: string;
	beforeEach(async () => {
		repoKey = await mkRepoKey("pending-captures");
	});
	afterEach(async () => {
		await cleanupRepo(repoKey);
	});

	it("returns only source=extracted status=candidate; ordered by signalScore desc; body-only when no session", async () => {
		const lc = await openLifecycle(repoKey);
		try {
			const weak = await createMemory(lc, {
				type: "capture",
				title: "we changed the color",
				body: "we changed the button color",
				scope: { files: [], tags: [] },
				source: "extracted",
			});
			const strong = await createMemory(lc, {
				type: "capture",
				title: "always run tests",
				body: "always run tests before commit because CI is slow",
				scope: { files: [], tags: [] },
				source: "extracted",
			});
			await createMemory(lc, {
				type: "decision",
				title: "explicit one",
				body: "x",
				scope: { files: [], tags: [] },
				source: "explicit",
			});
			// `weak` is type:"capture" → confirmMemory is disallowed (would
			// leave active+capture). rewriteMemory is the valid keep path: it
			// assigns a real type AND promotes, dropping it from the queue.
			await rewriteMemory(lc, weak, {
				title: "we changed the color",
				body: "Rule: button color is X.",
				scopeFiles: [],
				scopeTags: [],
				type: "decision",
			});
			const out = await reviewPendingCaptures(repoKey, { limit: 10 });
			expect(out.map((o) => o.id)).toEqual([strong]); // weak promoted, explicit not extracted
			expect(out[0].context.kind).toBe("body-only");
			expect(out[0].signalScore).toBeGreaterThanOrEqual(1);
			// internal sort key must not leak
			expect(
				(out[0] as unknown as { _updatedAt?: string })._updatedAt,
			).toBeUndefined();
		} finally {
			lc.close();
		}
	});

	it("resolves the evidence-pair tier when the session has a matching userPrompt turn", async () => {
		await writeSession(
			repoKey,
			sess("s-ev", [
				{
					turn: 7,
					text: "always run the linter before pushing",
					nextAssistantSnippet: "Understood — I will run the linter first.",
				},
			]),
		);
		const lc = await openLifecycle(repoKey);
		try {
			const id = await createMemory(lc, {
				type: "capture",
				title: "lint before push",
				body: "always run the linter before pushing because CI is slow",
				scope: { files: [], tags: [] },
				source: "extracted",
			});
			await addEvidence(lc, id, {
				sessionId: "s-ev",
				turn: 7,
				kind: "user_prompt",
			});
			const out = await reviewPendingCaptures(repoKey, { limit: 10 });
			expect(out).toHaveLength(1);
			expect(out[0].context.kind).toBe("evidence");
			if (out[0].context.kind === "evidence") {
				expect(out[0].context.userTurn).toBe(
					"always run the linter before pushing",
				);
				expect(out[0].context.assistantSnippet).toBe(
					"Understood — I will run the linter first.",
				);
			}
			expect(out[0].source).toEqual({ sessionId: "s-ev", turn: 7 });
		} finally {
			lc.close();
		}
	});

	it("falls back to body-only when the provenance turn has no matching userPrompt", async () => {
		await writeSession(
			repoKey,
			sess("s-nomatch", [{ turn: 1, text: "unrelated prompt" }]),
		);
		const lc = await openLifecycle(repoKey);
		try {
			const id = await createMemory(lc, {
				type: "capture",
				title: "orphan turn",
				body: "always document public APIs because consumers depend on them",
				scope: { files: [], tags: [] },
				source: "extracted",
			});
			await addEvidence(lc, id, {
				sessionId: "s-nomatch",
				turn: 99,
				kind: "user_prompt",
			});
			const out = await reviewPendingCaptures(repoKey, { limit: 10 });
			expect(out).toHaveLength(1);
			expect(out[0].context.kind).toBe("body-only");
		} finally {
			lc.close();
		}
	});

	it("resolves the transcript-window tier from a real JSONL transcript", async () => {
		const tdir = fs.mkdtempSync(path.join(os.tmpdir(), "rpc-trans-"));
		const tpath = path.join(tdir, "transcript.jsonl");
		const lines = [
			{
				type: "user",
				turn: 4,
				message: { content: "always run the linter before pushing" },
			},
			{
				type: "assistant",
				turn: 5,
				message: {
					content: [{ type: "text", text: "Got it, linting before push." }],
				},
			},
			{
				type: "user",
				turn: 12,
				message: { content: "unrelated far-away prompt" },
			},
		];
		fs.writeFileSync(
			tpath,
			lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
		);
		try {
			await writeSession(
				repoKey,
				sess("s-tr", [{ turn: 5, text: "always run the linter before pushing" }], {
					transcriptPath: tpath,
				}),
			);
			const lc = await openLifecycle(repoKey);
			try {
				const id = await createMemory(lc, {
					type: "capture",
					title: "lint before push",
					body: "always run the linter before pushing because CI is slow",
					scope: { files: [], tags: [] },
					source: "extracted",
				});
				await addEvidence(lc, id, {
					sessionId: "s-tr",
					turn: 5,
					kind: "user_prompt",
				});
				const out = await reviewPendingCaptures(repoKey, { limit: 10 });
				expect(out).toHaveLength(1);
				expect(out[0].context.kind).toBe("transcript");
				if (out[0].context.kind === "transcript") {
					const texts = out[0].context.turns.map((t) => t.text);
					expect(texts.join(" ")).toContain(
						"always run the linter before pushing",
					);
					expect(texts.join(" ")).toContain("Got it, linting before push.");
					expect(texts.join(" ")).not.toContain("unrelated far-away prompt");
				}
			} finally {
				lc.close();
			}
		} finally {
			fs.rmSync(tdir, { recursive: true, force: true });
		}
	});

	it("honors limit by slicing the signalScore-sorted full set", async () => {
		const lc = await openLifecycle(repoKey);
		try {
			await createMemory(lc, {
				type: "capture",
				title: "low",
				body: "we changed the button color",
				scope: { files: [], tags: [] },
				source: "extracted",
			});
			const high = await createMemory(lc, {
				type: "capture",
				title: "high",
				body: "always run tests before commit because CI is slow; no, don't skip",
				scope: { files: [], tags: [] },
				source: "extracted",
			});
			const out = await reviewPendingCaptures(repoKey, { limit: 1 });
			expect(out.map((o) => o.id)).toEqual([high]);
		} finally {
			lc.close();
		}
	});

	it("hides low-signal captures by default and exposes them via includeLowSignal", async () => {
		const lc = await openLifecycle(repoKey);
		try {
			await createMemory(lc, {
				type: "capture",
				title: "low",
				body: "push it and prepare a new patch release",
				scope: { files: [], tags: [] },
				source: "extracted",
			});
			await createMemory(lc, {
				type: "capture",
				title: "high",
				body: "always run pnpm build before tagging",
				scope: { files: [], tags: [] },
				source: "extracted",
			});
		} finally {
			lc.close();
		}
		const def = await reviewPendingCaptures(repoKey);
		expect(def.map((p) => p.title)).toEqual(["high"]);
		expect(def[0]!.tier).toBe("high");

		const all = await reviewPendingCaptures(repoKey, { includeLowSignal: true });
		expect(all.map((p) => p.title).sort()).toEqual(["high", "low"]);
		expect(all.find((p) => p.title === "low")!.tier).toBe("low");
	});

	it("never returns non-capture extracted candidates (queue disjointness, capture side)", async () => {
		const lc = await openLifecycle(repoKey);
		try {
			await createMemory(lc, {
				type: "decision",
				title: "legacy extracted decision",
				body: "always do X because Y",
				scope: { files: [], tags: [] },
				source: "extracted",
			});
		} finally {
			lc.close();
		}
		const out = await reviewPendingCaptures(repoKey, { includeLowSignal: true });
		expect(out).toEqual([]);
	});

	it("listMemoriesPendingRewrite returns non-capture candidates only (queue disjointness, generic side)", async () => {
		const lc = await openLifecycle(repoKey);
		try {
			await createMemory(lc, {
				type: "capture",
				title: "cap",
				body: "always run pnpm build before tagging",
				scope: { files: [], tags: [] },
				source: "extracted",
			});
			await createMemory(lc, {
				type: "decision",
				title: "legacy candidate",
				body: "some extracted decision body",
				scope: { files: [], tags: [] },
				source: "extracted",
			});
		} finally {
			lc.close();
		}
		const rh = openRetrieve(repoKey);
		try {
			const rows = listMemoriesPendingRewrite(rh);
			expect(rows.map((r) => r.title)).toEqual(["legacy candidate"]);
		} finally {
			rh.close();
		}
	});

	describe("foldedPrompts", () => {
		const ORIGINAL = "always export reports as JSON because scripts parse it";

		// One capture whose first prompt is ORIGINAL, with `later` folded into it.
		async function captureWithFolded(
			later: { text: string; excerpt?: string; stored?: boolean }[],
		) {
			const prompts = [{ text: ORIGINAL }, ...later];
			await writeSession(
				repoKey,
				sess(
					"s-fold",
					prompts.flatMap((p, turn) =>
						"stored" in p && p.stored === false ? [] : [{ turn, text: p.text }],
					),
				),
			);
			const lc = await openLifecycle(repoKey);
			try {
				const id = await createMemory(lc, {
					type: "capture",
					title: "export format",
					body: `${ORIGINAL}\n\n_Acknowledged:_ Switching to JSON.`,
					scope: { files: [], tags: [] },
					source: "extracted",
				});
				for (const [turn, p] of prompts.entries()) {
					await addEvidence(lc, id, {
						sessionId: "s-fold",
						turn,
						kind: "user_prompt",
						excerpt: ("excerpt" in p && p.excerpt) || p.text.slice(0, 280),
					});
				}
			} finally {
				lc.close();
			}
			const [item] = await reviewPendingCaptures(repoKey);
			return item!.foldedPrompts;
		}

		it("shows a re-send whose wording was corrected", async () => {
			const corrected = ORIGINAL.replace("JSON", "YAML");
			expect(await captureWithFolded([{ text: corrected }])).toEqual([
				corrected,
			]);
		});

		it("is absent when every re-send says the same thing", async () => {
			expect(
				await captureWithFolded([{ text: `  ${ORIGINAL.toUpperCase()}\n` }]),
			).toBeUndefined();
		});

		it("shows a correction made after the stored excerpt ends", async () => {
			const long = `${ORIGINAL} ${"and keep the columns in order ".repeat(12)}`;
			const edited = `${long}but drop the totals row`;
			expect(
				await captureWithFolded([{ text: long }, { text: edited }]),
			).toEqual([edited, long.trim()]);
		});

		it("falls back to the excerpt when the session no longer has the prompt", async () => {
			expect(
				await captureWithFolded([
					{ text: "gone", excerpt: "always export as YAML", stored: false },
				]),
			).toEqual(["always export as YAML"]);
		});

		it("does not mistake the cut-off excerpt of the same prompt for a new wording", async () => {
			expect(
				await captureWithFolded([
					{ text: "gone", excerpt: ORIGINAL.slice(0, 30), stored: false },
				]),
			).toBeUndefined();
		});

		it("lists the three newest wordings, newest first, without repeats", async () => {
			const variants = ["CSV", "XML", "YAML", "TOML"].map((f) =>
				ORIGINAL.replace("JSON", f),
			);
			const [, xml, yaml, toml] = variants;
			expect(
				await captureWithFolded([...variants, xml!].map((text) => ({ text }))),
			).toEqual([xml, toml, yaml]);
		});
	});
});
