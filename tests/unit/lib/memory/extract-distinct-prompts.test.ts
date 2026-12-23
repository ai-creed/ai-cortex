import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { extractFromSession } from "../../../../src/lib/memory/extract.js";
import { writeSession } from "../../../../src/lib/history/store.js";
import { openMemoryIndex } from "../../../../src/lib/memory/index.js";
import { mkRepoKey, cleanupRepo } from "../../../helpers/memory-fixtures.js";

// Different prompts often score above the 0.85 dedup threshold in real stores,
// so a constant vector stands in for "the embedding says similar".
vi.mock("../../../../src/lib/embed-provider.js", () => ({
	MODEL_NAME: "Xenova/all-MiniLM-L6-v2",
	EMBEDDING_DIM: 384,
	getProvider: async () => ({
		embed: async (texts: string[]) =>
			texts.map(() => new Float32Array(384).fill(1)),
	}),
}));

describe("extractFromSession — similar embeddings, different prompts", () => {
	let repoKey: string;
	beforeEach(async () => {
		repoKey = await mkRepoKey("extract-distinct");
	});
	afterEach(async () => {
		await cleanupRepo(repoKey);
	});

	async function capture(
		sessionId: string,
		text: string,
		nextAssistantSnippet?: string,
	) {
		await writeSession(repoKey, {
			version: 2,
			id: sessionId,
			startedAt: "2026-04-30T00:00:00Z",
			endedAt: "2026-04-30T01:00:00Z",
			turnCount: 1,
			lastProcessedTurn: 1,
			hasSummary: false,
			hasRaw: true,
			rawDroppedAt: null,
			transcriptPath: "/nonexistent",
			summary: "",
			evidence: {
				toolCalls: [],
				filePaths: [],
				userPrompts: [{ turn: 1, text, nextAssistantSnippet }],
				corrections: [],
			},
			chunks: [],
		});
		return extractFromSession(repoKey, sessionId);
	}

	function titles(): string[] {
		const idx = openMemoryIndex(repoKey);
		try {
			return (
				idx
					.rawDb()
					.prepare("SELECT title FROM memories WHERE status='candidate'")
					.all() as { title: string }[]
			).map((r) => r.title);
		} finally {
			idx.close();
		}
	}

	const JSON_DEFAULT =
		"The export command should write JSON by default, since scripts need to parse it";
	const NO_OVERWRITE =
		"The export command must not overwrite a file, because people lose edits";

	it("keeps a different decision as its own capture even when a tag is shared", async () => {
		await capture("s-1", JSON_DEFAULT);
		const r = await capture("s-2", NO_OVERWRITE);

		expect(r.candidatesCreated).toBe(1);
		expect(r.evidenceAppended).toBe(0);
		expect(titles()).toHaveLength(2);
	});

	it("still folds the same prompt sent again", async () => {
		await capture("s-1", JSON_DEFAULT);
		const r = await capture("s-2", `  ${JSON_DEFAULT.toUpperCase()}\n`);

		expect(r.candidatesCreated).toBe(0);
		expect(r.evidenceAppended).toBe(1);
		expect(titles()).toHaveLength(1);
	});

	it("still folds a re-send with one word edited", async () => {
		await capture("s-1", JSON_DEFAULT);
		const r = await capture("s-2", JSON_DEFAULT.replace("JSON", "YAML"));

		expect(r.candidatesCreated).toBe(0);
		expect(r.evidenceAppended).toBe(1);
	});

	it("compares the prompts only, not the agent's reply stored with them", async () => {
		const reply =
			"Understood. I will update the export command, add tests for it and report back when the suite is green.";
		await capture("s-1", JSON_DEFAULT, reply);

		const different = await capture("s-2", NO_OVERWRITE, reply);
		expect(different.candidatesCreated).toBe(1);

		const repeat = await capture("s-3", JSON_DEFAULT, "Already done.");
		expect(repeat.evidenceAppended).toBe(1);
	});

	it("folds into the capture with the same prompt when another one is as similar", async () => {
		await capture("s-1", NO_OVERWRITE);
		const target = await capture("s-2", JSON_DEFAULT);
		const r = await capture("s-3", JSON_DEFAULT);

		expect(r.appendedToMemoryIds).toEqual(target.createdMemoryIds);
	});

	it("counts words outside the Latin alphabet", async () => {
		await capture(
			"s-1",
			"The export command must be: пишет отчёт в новый файл",
		);
		const r = await capture(
			"s-2",
			"The export command must be: удаляет старые записи раз в сутки",
		);

		expect(r.candidatesCreated).toBe(1);
	});
});
