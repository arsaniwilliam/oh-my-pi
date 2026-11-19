import { afterEach, describe, expect, it } from "bun:test";
import { sleep, sleepAllSessions } from "@oh-my-pi/pi-mnemopi/core/beam/consolidate";
import { remember } from "@oh-my-pi/pi-mnemopi/core/beam/store";
import type { BeamMemoryState } from "@oh-my-pi/pi-mnemopi/core/beam/types";
import { beamState } from "./helpers/Umnemopi1";

const states: BeamMemoryState[] = [];

function makeState(sessionId = "session-a"): BeamMemoryState {
	const state = beamState(sessionId);
	state.authorId = "author-a";
	state.authorType = "user";
	state.channelId = "channel-a";
	states.push(state);
	return state;
}

afterEach(() => {
	while (states.length > 0) states.pop()?.db.close();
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
