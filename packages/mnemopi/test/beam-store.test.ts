import { beamState, owned } from "./helpers/Umnemopi1";
import { afterEach, describe, expect, it } from "bun:test";
import { sleep, sleepAllSessions } from "@oh-my-pi/pi-mnemopi/core/beam/consolidate";
import { recallEnhanced } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import {
	exportToDict,
	forgetWorking,
	get,
	getContext,
	getGlobalWorkingStats,
	getWorkingStats,
	importFromDict,
	invalidate,
	remember,
	rememberBatch,
	scratchpadClear,
	scratchpadRead,
	scratchpadWrite,
	updateWorking,
} from "@oh-my-pi/pi-mnemopi/core/beam/store";
import type { BeamEvent, BeamMemoryState } from "@oh-my-pi/pi-mnemopi/core/beam/types";
import { EpisodicGraph } from "@oh-my-pi/pi-mnemopi/core/episodic-graph";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";

const states: BeamMemoryState[] = [];

function makeState(sessionId = "session-a", events: BeamEvent[] = []): BeamMemoryState {
	const state = beamState(sessionId);
	state.authorId = "author-a";
	state.authorType = "user";
	state.channelId = "channel-a";
	state.eventEmitter = event => {
		events.push(event);
	};
	state.pluginManager = {
		emit: event => {
			events.push({ ...event, type: `plugin:${event.type}` });
		},
	};
	states.push(state);
	return state;
}

afterEach(() => {
	while (states.length > 0) states.pop()?.db.close();
});

function seedArtifacts({ db, sessionId }: BeamMemoryState, id: string): void {
	const gist = `gist_${id}`;
	const fact = `fact-${id}`;
	db.run("INSERT INTO annotations (memory_id, kind, value) VALUES (?, 'mentions', 'Alice')", [id]);
	db.run("INSERT INTO memory_embeddings (memory_id, embedding_json, model) VALUES (?, '[0.1]', 't')", [id]);
	db.run(
		"INSERT INTO facts (fact_id, session_id, subject, predicate, object, source_msg_id) VALUES (?, ?, 'Alice', 'is', 'User', ?)",
		[fact, sessionId, id],
	);
	db.run(
		"INSERT INTO memoria_facts (session_id, fact_type, key, value, source_memory_id) VALUES (?, 'name', 'name', 'Alice', ?)",
		[sessionId, id],
	);
	db.run("INSERT INTO gists (id, text, memory_id) VALUES (?, 'g', ?)", [gist, id]);
	db.run("INSERT INTO graph_edges (source, target, edge_type) VALUES (?, ?, 'ctx'), (?, ?, 'rel')", [
		id,
		gist,
		gist,
		fact,
	]);
}

function artifactCount({ db }: BeamMemoryState, id: string): number {
	const gist = `gist_${id}`;
	return db
		.query<{ count: number }, [string, string]>(`SELECT
		(SELECT COUNT(*) FROM annotations WHERE memory_id = ?1) +
		(SELECT COUNT(*) FROM memory_embeddings WHERE memory_id = ?1) +
		(SELECT COUNT(*) FROM facts WHERE source_msg_id = ?1) +
		(SELECT COUNT(*) FROM memoria_facts WHERE source_memory_id = ?1) +
		(SELECT COUNT(*) FROM gists WHERE memory_id = ?1) +
		(SELECT COUNT(*) FROM graph_edges WHERE source IN (?1, ?2) OR target IN (?1, ?2)) AS count`)
		.get(id, gist)!.count;
}

describe("beam store free functions", () => {
	it("remembers one item, deduplicates exact content, emits events, and keeps FTS in sync", () => {
		const events: BeamEvent[] = [];
		const beam = makeState("session-a", events);

		const id = remember(beam, "User prefers terse answers", {
			source: "conversation",
			importance: 0.8,
			metadata: { topic: "style" },
			veracity: "stated",
		});
		const duplicate = remember(beam, "User prefers terse answers", {
			importance: 0.9,
			veracity: "unknown",
		});

		expect(duplicate).toBe(id);
		expect(events.map(event => event.type)).toEqual([
			"MEMORY_ADDED",
			"plugin:MEMORY_ADDED",
			"MEMORY_UPDATED",
			"plugin:MEMORY_UPDATED",
		]);
		expect(get(beam, id)).toMatchObject({
			memory_store: "working",
			content: "User prefers terse answers",
			importance: 0.9,
			veracity: "stated",
		});
		expect(beam.db.query("SELECT id FROM fts_working WHERE fts_working MATCH ?").all("terse")).toEqual([{ id }]);
	});

	it("batch remembers items and returns context ordered by global scope, importance, then recency", () => {
		const beam = makeState();
		// Timestamps must stay inside the 24h working-memory TTL or trimWorkingMemory
		// drops them, so anchor them to "now" rather than a fixed (and eventually
		// stale) calendar date. Order: low-priority oldest, global, high newest.
		const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
		const ids = rememberBatch(
			beam,
			[
				{ content: "Local low priority", importance: 0.1, timestamp: minutesAgo(3) },
				{
					content: "Global rule always include",
					importance: 0.2,
					scope: "global",
					timestamp: minutesAgo(2),
				},
				{ content: "Local high priority", importance: 0.9, timestamp: minutesAgo(1) },
			],
			{ veracity: "imported" },
		);

		expect(ids).toHaveLength(3);
		expect(getContext(beam, 3).map(row => row.content)).toEqual([
			"Global rule always include",
			"Local high priority",
			"Local low priority",
		]);
		expect(getWorkingStats(beam)).toMatchObject({ total: 3, count: 3 });
		expect(getGlobalWorkingStats(beam)).toMatchObject({ total: 3, count: 3 });
	});

	it("updates, invalidates, gets episodic fallback, forgets with authorized annotation cascade, and reports scoped stats", () => {
		const beam = makeState();
		const id = remember(beam, "Old wording", { importance: 0.2 });
		beam.db.prepare("INSERT INTO annotations (memory_id, kind, value) VALUES (?, 'mentions', 'Alice')").run(id);
		beam.db
			.prepare(
				"INSERT INTO episodic_memory (id, content, source, timestamp, session_id, importance, metadata_json, veracity) VALUES (?, ?, 'sleep', ?, ?, 0.7, '{}', 'unknown')",
			)
			.run("episodic-1", "Episodic fallback", "2026-05-30T00:00:00.000Z", beam.sessionId);

		expect(updateWorking(beam, id, "New wording", 0.6)).toBe(true);
		expect(get(beam, id)?.content).toBe("New wording");
		expect(beam.db.query("SELECT id FROM fts_working WHERE fts_working MATCH ?").all("New")).toEqual([{ id }]);
		expect(get(beam, "episodic-1")?.memory_store).toBe("episodic");
		expect(getWorkingStats(beam, "author-a", "user", "channel-a")).toMatchObject({ total: 1 });
		expect(invalidate(beam, id, "replacement-1")).toBe(true);
		expect(getContext(beam, 10).some(row => row.id === id)).toBe(false);
		expect(forgetWorking(beam, id)).toBe(true);
		expect(get(beam, id)).toBeNull();
		expect(beam.db.prepare("SELECT COUNT(*) AS count FROM annotations WHERE memory_id = ?").get(id)).toEqual({
			count: 0,
		});
		expect(forgetWorking(beam, id)).toBe(false);
	});

	it("keeps scratchpad scoped to the active session", () => {
		const first = makeState("session-a");
		const second = { ...first, sessionId: "session-b" };
		scratchpadWrite(first, "draft note");
		scratchpadWrite(second, "other session note");
		expect(scratchpadRead(first).map(row => row.content)).toEqual(["draft note"]);
		scratchpadClear(first);
		expect(scratchpadRead(first)).toEqual([]);
		expect(scratchpadRead(second).map(row => row.content)).toEqual(["other session note"]);
	});

	it("exports and imports working memory, episodic memory, scratchpad, and consolidation log idempotently", () => {
		const source = makeState("source-session");
		const id = remember(source, "Exported working memory", { veracity: "tool", importance: 0.75 });
		scratchpadWrite(source, "portable scratch");
		source.db
			.prepare(
				"INSERT INTO episodic_memory (id, content, source, timestamp, session_id, importance, metadata_json, summary_of) VALUES ('episode-1', 'Exported episode', 'sleep', '2026-05-30T00:00:00.000Z', 'source-session', 0.6, '{}', ?)",
			)
			.run(id);
		source.db
			.prepare(
				"INSERT INTO consolidation_log (session_id, items_consolidated, summary_preview, created_at) VALUES ('source-session', 1, 'Exported', '2026-05-30T00:00:00.000Z')",
			)
			.run();

		const exported = exportToDict(source);
		expect(exported.working_memory as unknown[]).toHaveLength(1);
		expect(exported.scratchpad as unknown[]).toHaveLength(1);

		const dest = makeState("dest-session");
		expect(importFromDict(dest, exported)).toEqual({
			working_memory: { inserted: 1, skipped: 0, overwritten: 0 },
			episodic_memory: { inserted: 1, skipped: 0, overwritten: 0, embeddings_inserted: 0 },
			scratchpad: { inserted: 1, updated: 0 },
			consolidation_log: { inserted: 1 },
		});
		expect(importFromDict(dest, exported)).toMatchObject({
			working_memory: { inserted: 0, skipped: 1, overwritten: 0 },
			episodic_memory: { inserted: 0, skipped: 1, overwritten: 0 },
			scratchpad: { inserted: 0, updated: 1 },
			consolidation_log: { inserted: 1 },
		});
		expect(importFromDict(dest, exported, true)).toMatchObject({
			working_memory: { inserted: 0, skipped: 0, overwritten: 1 },
			episodic_memory: { inserted: 0, skipped: 0, overwritten: 1 },
		});
		expect(get(dest, id)?.content).toBe("Exported working memory");
		expect(dest.db.prepare("SELECT COUNT(*) AS count FROM scratchpad").get()).toEqual({ count: 1 });
		expect(scratchpadRead(dest).map(row => row.content)).toEqual([]);
	});

	it("retains durable rows and removes artifacts on trim, overwrite and forget (#4819)", () => {
		const beam = makeState("restore");
		const { db } = beam;
		new EpisodicGraph({ db });
		const timestamp = new Date(Date.now() - 1000 * 3_600_000).toISOString();
		for (const [id, trustTier] of [
			["durable", "IMPORTED"],
			["transient", "STATED"],
		]) {
			db.run(
				"INSERT INTO working_memory (id, content, source, timestamp, session_id, trust_tier) VALUES (?, ?, 'backup', ?, 'restore', ?)",
				[id, id, timestamp, trustTier],
			);
			seedArtifacts(beam, id);
		}
		importFromDict(
			beam,
			{
				working_memory: [
					{
						id: "restored",
						content: "restored fact",
						session_id: "restore",
						timestamp,
						trust_tier: "STATED",
						consolidated_at: null,
					},
				],
			},
			true,
		);
		const restored = db
			.query<{ consolidated_at: string | null }, []>(
				"SELECT consolidated_at FROM working_memory WHERE id = 'restored'",
			)
			.get();
		expect(restored?.consolidated_at).toEqual(expect.any(String));

		remember(beam, "fresh note", { source: "conversation" });
		expect(get(beam, "restored")?.content).toBe("restored fact");
		expect(get(beam, "durable")?.content).toBe("durable");
		expect(get(beam, "transient")).toBeNull();
		expect(artifactCount(beam, "durable")).toBe(7);
		expect(artifactCount(beam, "transient")).toBe(0);

		importFromDict(
			beam,
			{
				working_memory: [
					{ id: "durable", content: "fresh replacement", session_id: "restore", trust_tier: "IMPORTED" },
				],
			},
			true,
		);
		expect(get(beam, "durable")?.content).toBe("fresh replacement");
		expect(artifactCount(beam, "durable")).toBe(0);

		seedArtifacts(beam, "durable");
		expect(forgetWorking(beam, "durable")).toBe(true);
		expect(artifactCount(beam, "durable")).toBe(0);
	});
});

describe("fact-id read path (issue #4725)", () => {
	function insertFact(beam: BeamMemoryState, id: string, session = beam.sessionId): void {
		beam.db.run(
			"INSERT INTO facts (fact_id, session_id, subject, predicate, object, timestamp, confidence) VALUES (?, ?, 'service', 'uses', 'postgres database', '2026-05-30T00:00:00.000Z', 0.91)",
			[id, session],
		);
	}

	it("resolves an id surfaced by fact recall to a read-only fact row", async () => {
		const beam = makeState();
		insertFact(beam, "fact-postgres");

		const results = await recallEnhanced(beam, "postgres", 5, { includeFacts: true });
		const surfaced = results.find(result => result.source === "facts");
		expect(surfaced?.id).toBe("fact-postgres");

		// memory://<id> reads and memory_edit both resolve ids via get(); a
		// surfaced fact id must not be a dead end.
		const row = get(beam, "fact-postgres");
		expect(row).toMatchObject({
			id: "fact-postgres",
			content: "service uses postgres database",
			source: "facts",
			importance: 0.91,
			session_id: beam.sessionId,
			memory_store: "fact",
		});
		expect(JSON.parse(String(row?.metadata))).toMatchObject({
			subject: "service",
			predicate: "uses",
			object: "postgres database",
		});
	});

	it("keeps fact reads session-scoped like fact recall, honoring explicit global scope", () => {
		const beam = makeState();
		insertFact(beam, "fact-other", "session-other");
		expect(get(beam, "fact-other")).toBeNull();

		beam.db.run("ALTER TABLE facts ADD COLUMN scope TEXT DEFAULT 'session'");
		beam.db.run("UPDATE facts SET scope = 'global' WHERE fact_id = 'fact-other'");
		expect(get(beam, "fact-other")?.memory_store).toBe("fact");
	});

	it("keeps working rows first on id collision and never deletes facts via forgetWorking", () => {
		const beam = makeState();
		insertFact(beam, "shared-id");
		const workingId = remember(beam, "working row shadowing a fact id");
		beam.db.prepare("UPDATE working_memory SET id = ? WHERE id = ?").run("shared-id", workingId);

		expect(get(beam, "shared-id")?.memory_store).toBe("working");

		expect(forgetWorking(beam, "shared-id")).toBe(true);
		expect(forgetWorking(beam, "shared-id")).toBe(false);
		expect(get(beam, "shared-id")?.memory_store).toBe("fact");
	});
});

describe("consolidated memory retirement", () => {
	it("keeps retired facts out of recall without retiring unrelated memories", async () => {
		using memory = owned(new Mnemopi({ dbPath: ":memory:", noEmbeddings: true, llm: false }));

		const timestamp = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString();
		const retired = memory.remember("Orchid deployment requires the violet release branch.", {
			source: "retired",
			timestamp,
		});
		const sibling = memory.remember("Jasmine releases require signed artifacts.", {
			source: "retired",
			timestamp,
		});
		const kept = memory.remember("Cobalt backup requires quarterly recovery drills.", {
			source: "kept",
			timestamp,
		});
		memory.sleep();
		const recall = (query: string) => memory.recallEnhanced(query, 5, { includeFacts: true });
		expect((await recall("orchid")).map(row => row.id)).toEqual([retired]);

		expect(memory.beam.invalidate(retired)).toBe(true);

		expect(await recall("orchid")).toEqual([]);
		expect((await recall("cobalt")).map(row => row.id)).toEqual([kept]);
		expect((await recall("jasmine")).map(row => row.id)).toEqual([sibling]);
	});

	it("rolls back source retirement when a linked summary cannot be retired", async () => {
		using memory = owned(new Mnemopi({ dbPath: ":memory:", noEmbeddings: true, llm: false }));

		const id = memory.remember("Orchid deployment requires the violet release branch.", {
			timestamp: new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString(),
		});
		memory.sleep();
		memory.db.run(`
				CREATE TEMP TRIGGER prevent_summary_retirement
				BEFORE UPDATE OF valid_until ON episodic_memory
				BEGIN SELECT RAISE(ABORT, 'blocked episode retirement'); END
			`);

		expect(() => memory.beam.invalidate(id)).toThrow("blocked episode retirement");
		expect((await memory.recallEnhanced("orchid")).map(row => row.id)).toEqual([id]);
	});
});

describe("fact row lifetime", () => {
	const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
	const activeFacts = (beam: BeamMemoryState) =>
		(
			beam.db
				.query(
					"SELECT content FROM working_memory WHERE memory_type = 'fact' AND superseded_by IS NULL AND (valid_until IS NULL OR valid_until > ?) ORDER BY content",
				)
				.all(new Date().toISOString()) as { content: string }[]
		).map(row => row.content);
	const storedContents = (beam: BeamMemoryState) =>
		(beam.db.query("SELECT content FROM working_memory ORDER BY content").all() as { content: string }[]).map(
			row => row.content,
		);

	it("keeps fact rows past the TTL and the count cap while transcript rows are trimmed", () => {
		const beam = makeState();
		beam.config.workingMemoryLimit = 2;
		remember(beam, "fact: old port is 7311", { memoryType: "fact", timestamp: hoursAgo(48) });
		remember(beam, "transcript: old", { source: "coding-agent-transcript", timestamp: hoursAgo(48) });
		remember(beam, "transcript: a", { source: "coding-agent-transcript", timestamp: hoursAgo(3) });
		remember(beam, "fact: editor is helix", { memoryType: "fact", timestamp: hoursAgo(2) });
		remember(beam, "transcript: b", { source: "coding-agent-transcript", timestamp: hoursAgo(1) });
		remember(beam, "transcript: c", { source: "coding-agent-transcript" });

		expect(storedContents(beam)).toEqual([
			"fact: editor is helix",
			"fact: old port is 7311",
			"transcript: b",
			"transcript: c",
		]);
	});

	it("keeps a re-stated fact exempt when the duplicate carries no memory type", () => {
		const beam = makeState();
		beam.config.workingMemoryLimit = 1;
		remember(beam, "fact: shell is fish", { memoryType: "fact", timestamp: hoursAgo(48) });
		remember(beam, "fact: shell is fish", { timestamp: hoursAgo(48) });
		remember(beam, "transcript: later", { source: "coding-agent-transcript" });

		expect(activeFacts(beam)).toEqual(["fact: shell is fish"]);
	});

	it("leaves fact rows out of sleep consolidation", () => {
		const beam = makeState();
		const factId = remember(beam, "fact: CI runs on buildkite", { memoryType: "fact", timestamp: hoursAgo(20) });
		expect(sleepAllSessions(beam).items_consolidated).toBe(0);

		const transcriptId = remember(beam, "transcript: tuned CI", {
			source: "coding-agent-transcript",
			timestamp: hoursAgo(20),
		});
		const result = sleep(beam);

		expect(result.consolidated_ids).toEqual([transcriptId]);
		const consolidated = beam.db.query("SELECT id, consolidated_at FROM working_memory ORDER BY id").all() as {
			id: string;
			consolidated_at: string | null;
		}[];
		expect(consolidated.find(row => row.id === factId)?.consolidated_at).toBeNull();
		expect(consolidated.find(row => row.id === transcriptId)?.consolidated_at).not.toBeNull();
	});

	it("soft-invalidates the oldest never-recalled facts past factLimit, keeping recalled and fresh ones", () => {
		const beam = makeState();
		beam.config.factLimit = 3;
		const recalledId = remember(beam, "fact: recalled long ago", { memoryType: "fact", timestamp: hoursAgo(4) });
		beam.db.run("UPDATE working_memory SET last_recalled = ?, recall_count = 1 WHERE id = ?", [
			hoursAgo(4),
			recalledId,
		]);
		const oldestId = remember(beam, "fact: never recalled, oldest", { memoryType: "fact", timestamp: hoursAgo(3) });
		remember(beam, "fact: never recalled, newer", { memoryType: "fact", timestamp: hoursAgo(2) });
		remember(beam, "fact: just written", { memoryType: "fact" });

		expect(activeFacts(beam)).toEqual([
			"fact: just written",
			"fact: never recalled, newer",
			"fact: recalled long ago",
		]);
		const evicted = beam.db
			.query("SELECT valid_until, superseded_by FROM working_memory WHERE id = ?")
			.get(oldestId) as { valid_until: string | null; superseded_by: string | null } | null;
		expect(evicted?.valid_until).not.toBeNull();
		expect(evicted?.superseded_by).toBeNull();
	});
});
