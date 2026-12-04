import { afterEach, describe, expect, it } from "bun:test";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import type { MnemopiLlmCompleteOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";

const instances: Mnemopi[] = [];

afterEach(async () => {
	for (const memory of instances) {
		await memory.flushExtractions();
		memory.close();
	}
	instances.length = 0;
});

/** Topic vectors: facts about the same subject embed identically, different subjects are orthogonal. */
function topicVector(text: string): number[] {
	if (/\bport\b/i.test(text)) return [1, 0, 0];
	if (/\btabs?\b/i.test(text)) return [0, 1, 0];
	return [0, 0, 1];
}

interface Completion {
	readonly prompt: string;
	readonly options: MnemopiLlmCompleteOptions | undefined;
}

function makeMemory(reply: string, options: { embeddings?: boolean } = {}): { memory: Mnemopi; calls: Completion[] } {
	const calls: Completion[] = [];
	const memory = new Mnemopi({
		sessionId: "facts",
		dbPath: ":memory:",
		llm: {
			enabled: true,
			complete: (prompt, completeOptions) => {
				calls.push({ prompt, options: completeOptions });
				return reply;
			},
		},
		...(options.embeddings === false
			? { noEmbeddings: true }
			: {
					embeddings: {
						provider: async function* (texts: readonly string[]) {
							yield texts.map(topicVector);
						},
					},
				}),
	});
	instances.push(memory);
	return { memory, calls };
}

async function storeFact(memory: Mnemopi, fact: string): Promise<string> {
	const [applied] = memory.applyReconciledFacts([{ fact, verdict: { kind: "new" } }]);
	await memory.flushExtractions();
	if (applied === undefined) throw new Error("fact was not stored");
	return applied.id;
}

async function retain(memory: Mnemopi, facts: readonly string[]) {
	const reconciled = await memory.reconcileFacts(await memory.findFactCandidates(facts));
	const applied = memory.applyReconciledFacts(reconciled, { metadata: { session_id: "s1" } });
	await memory.flushExtractions();
	return applied;
}

function factRows(memory: Mnemopi) {
	return memory.db
		.query(
			"SELECT id, content, timestamp, superseded_by FROM working_memory WHERE memory_type = 'fact' ORDER BY rowid",
		)
		.all() as { id: string; content: string; timestamp: string; superseded_by: string | null }[];
}

describe("fact reconciliation", () => {
	it("UPDATES supersedes the old fact so recall returns only the new value", async () => {
		const { memory, calls } = makeMemory("1: UPDATES 1");
		const oldId = await storeFact(memory, "The API server listens on port 7311");

		const [applied] = await retain(memory, ["The API server listens on port 5434"]);

		expect(calls).toHaveLength(1);
		expect(calls[0]?.options?.task?.kind).toBe("memory-reconcile");
		expect(calls[0]?.options?.task?.input).toContain("[1] The API server listens on port 7311");
		expect(applied?.verdict).toEqual({ kind: "updates", id: oldId });
		const contents = (await memory.recall("API server port", 10)).map(row => row.content);
		expect(contents).toContain("The API server listens on port 5434");
		expect(contents).not.toContain("The API server listens on port 7311");
		expect(factRows(memory).find(row => row.id === oldId)?.superseded_by).toBe(applied?.id);
	});

	it("SAME refreshes the stored fact instead of adding a row", async () => {
		const { memory } = makeMemory("1: SAME 1");
		const id = await storeFact(memory, "The user prefers tabs over spaces for indentation");
		const stale = "2020-01-01T00:00:00.000Z";
		memory.db.run("UPDATE working_memory SET timestamp = ? WHERE id = ?", [stale, id]);

		const [applied] = await retain(memory, ["The user wants tabs for indentation"]);

		expect(applied).toMatchObject({ verdict: { kind: "same", id }, id });
		const rows = factRows(memory);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.timestamp > stale).toBe(true);
	});

	it("stores facts as NEW when the reply is malformed, names another fact's candidate, or is missing", async () => {
		const { memory } = makeMemory("Sure, here you go:\n1: SAME 2\nthey look related");
		const portId = await storeFact(memory, "The API server listens on port 7311");
		const tabsId = await storeFact(memory, "The user prefers tabs over spaces");

		const applied = await retain(memory, ["The API server listens on port 5434", "The user wants tabs"]);

		expect(applied.map(fact => fact.verdict)).toEqual([{ kind: "new" }, { kind: "new" }]);
		const rows = factRows(memory);
		expect(rows).toHaveLength(4);
		expect(rows.every(row => row.superseded_by === null)).toBe(true);
		expect(rows.map(row => row.id)).toEqual(expect.arrayContaining([portId, tabsId]));
	});

	it("makes no model call for facts without a stored neighbour", async () => {
		const { memory, calls } = makeMemory("1: SAME 1");
		await storeFact(memory, "The deploy script is scripts/deploy.sh");

		const applied = await retain(memory, ["The API server listens on port 5434"]);

		expect(calls).toHaveLength(0);
		expect(applied.map(fact => fact.verdict)).toEqual([{ kind: "new" }]);
		expect(factRows(memory)).toHaveLength(2);
	});

	it("without embeddings, offers only stored facts with the same normalized text", async () => {
		const { memory } = makeMemory("1: SAME 1", { embeddings: false });
		const id = await storeFact(memory, "The API port is 7311.");

		const [restated, corrected] = await memory.findFactCandidates(["the  API port is 7311", "The API port is 5434"]);

		expect(restated?.candidates.map(candidate => candidate.id)).toEqual([id]);
		expect(corrected?.candidates).toEqual([]);
	});
});
