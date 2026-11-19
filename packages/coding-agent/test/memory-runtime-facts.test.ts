/**
 * `ctx.memory` is the API extensions build memory policy on: extract facts from user text, store them
 * reconciled against what is already known, retire a memory, and search with an optional relevance judge.
 * These tests drive it through `createMemoryRuntimeContext` over real Mnemopi banks on the store worker.
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { Judge } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createMemoryRuntimeContext, type MemoryRuntimeContext } from "@oh-my-pi/pi-coding-agent/memory-backend";
import { loadMnemopiConfig, type MnemopiProviderOptions } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { MnemopiSessionState, setMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import type { MnemopiLlmCompleteOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { TempDir } from "@oh-my-pi/pi-utils";
import { judgeChain, memoryRelevanceJudge } from "./helpers/memory-relevance-judge";

// Mnemopi is lazy-loaded at runtime; preload it for synchronous state construction.
await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const states: MnemopiSessionState[] = [];
const dirs: TempDir[] = [];

afterEach(async () => {
	for (const state of states.splice(0)) await state.dispose({ consolidate: false });
	for (const dir of dirs.splice(0)) await dir.remove();
});

interface Completion {
	task: MnemopiLlmCompleteOptions["task"];
}

interface Fixture {
	memory: MemoryRuntimeContext;
	state: MnemopiSessionState;
	/** Every completion the memory model was asked, in order. */
	completions: Completion[];
	/** What the memory model answers to a `memory-reconcile` / `memory-extraction` task. */
	replies: { reconcile: string; extraction: string };
}

/** Facts about the same subject embed identically; different subjects are orthogonal. */
function topicVector(text: string): number[] {
	if (/\bport\b/i.test(text)) return [1, 0, 0];
	if (/\btabs?\b/i.test(text)) return [0, 1, 0];
	return [0, 0, 1];
}

/**
 * An OpenAI-compatible `/embeddings` endpoint answering {@link topicVector}. The banks embed on the
 * store worker, which reaches it over HTTP like a hosted provider.
 */
let embeddingServer: Bun.Server<undefined>;

beforeAll(() => {
	embeddingServer = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async request => {
			const { input } = (await request.json()) as { input: string[] };
			return Response.json({ data: input.map(text => ({ embedding: topicVector(text) })) });
		},
	});
});

afterAll(() => embeddingServer.stop(true));

interface FixtureOptions {
	settings?: Record<string, unknown>;
	automaticRecallJudge?: ConstructorParameters<typeof MnemopiSessionState>[0]["automaticRecallJudge"];
	/** Gives the bank an embedding provider and a scripted memory model; otherwise it has neither. */
	scripted?: boolean;
}

function startMemory({
	settings: overrides = {},
	automaticRecallJudge,
	scripted = false,
}: FixtureOptions = {}): Fixture {
	const dir = TempDir.createSync("@memory-runtime-facts-");
	dirs.push(dir);
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		...overrides,
	});
	const completions: Completion[] = [];
	const replies = { reconcile: "", extraction: "NO_FACTS" };
	const config = loadMnemopiConfig(settings, dir.path());
	const providerOptions: MnemopiProviderOptions = scripted
		? {
				embeddingModel: "topic-embedding",
				embeddingApiUrl: embeddingServer.url.href,
				llm: {
					enabled: true,
					complete: (_prompt, options) => {
						completions.push({ task: options?.task });
						return options?.task?.kind === "memory-reconcile" ? replies.reconcile : replies.extraction;
					},
				},
			}
		: config.providerOptions;
	const session = {
		sessionId: "runtime-facts",
		settings,
		sessionManager: {
			getEntries: () => [],
			getBranch: () => [],
			appendCustomEntry: () => "",
			getCwd: () => "/tmp/project",
		},
		modelRegistry: { getApiKeyForProvider: async () => undefined, resolver: () => async () => undefined },
		getXdevToolEntries: () => [],
		emitNotice: vi.fn(),
		getHindsightSessionState: () => undefined,
		subscribe: () => () => {},
	};
	const state = new MnemopiSessionState({
		sessionId: session.sessionId,
		config: { ...config, providerOptions },
		session: session as never,
		automaticRecallJudge,
	});
	setMnemopiSessionState(session as never, state);
	states.push(state);
	const memory = createMemoryRuntimeContext({ agentDir: dir.path(), cwd: "/tmp/project", session: session as never });
	return { memory, state, completions, replies };
}

function factRowCount(state: MnemopiSessionState): number {
	// The store worker's committed writes are visible to a second connection (WAL).
	using db = new Database(state.memory.dbPath!);
	const row = db.query("SELECT COUNT(*) AS n FROM working_memory WHERE memory_type = 'fact'").get() as {
		n: number;
	};
	return row.n;
}

describe("ctx.memory fact storage", () => {
	it("supersedes a corrected fact so a later search returns only the new value", async () => {
		const { memory, replies } = startMemory({ scripted: true });
		const [stored] = (await memory.saveFacts(["The API server listens on port 7311"])).applied;
		expect(stored?.verdict).toBe("new");

		replies.reconcile = "1: UPDATES 1";
		const { applied } = await memory.saveFacts(["The API server listens on port 5434"]);
		expect(applied).toHaveLength(1);
		expect(applied[0]).toMatchObject({ verdict: "updates", replacedId: stored?.id });

		const found = await memory.search("API server port");
		const contents = found.items.map(item => item.content);
		expect(contents).toContain("The API server listens on port 5434");
		expect(contents).not.toContain("The API server listens on port 7311");
	});

	it("reports a restated fact as same and adds no row", async () => {
		const { memory, state, replies } = startMemory({ scripted: true });
		const [stored] = (await memory.saveFacts(["The user prefers tabs over spaces for indentation"])).applied;
		expect(factRowCount(state)).toBe(1);

		replies.reconcile = "1: SAME 1";
		const { applied } = await memory.saveFacts(["The user wants tabs for indentation"]);
		expect(applied).toEqual([
			{ fact: "The user wants tabs for indentation", verdict: "same", id: stored?.id as string },
		]);
		expect(factRowCount(state)).toBe(1);
	});

	it("records the session, cwd and operation next to the caller's metadata", async () => {
		const { memory, state } = startMemory({ scripted: true });
		const { applied } = await memory.saveFacts(["The staging database is pg-staging.internal:5433"], {
			metadata: { turn: 4 },
		});
		const stored = await state.getScopedMemory(applied[0]?.id as string);
		expect(JSON.parse(stored?.row.metadata as string)).toMatchObject({
			turn: 4,
			session_id: "runtime-facts",
			cwd: "/tmp/project",
			operation: "memory.saveFacts",
		});
	});

	it("hides an invalidated memory from search and rejects an unknown id", async () => {
		const { memory } = startMemory({ scripted: true });
		const [stored] = (await memory.saveFacts(["The API server listens on port 7311"])).applied;
		expect((await memory.search("API server port")).items.map(item => item.id)).toContain(stored?.id);

		expect(await memory.invalidate(stored?.id as string)).toEqual({ backend: "mnemopi", invalidated: true });
		expect((await memory.search("API server port")).items.map(item => item.id)).not.toContain(stored?.id);

		const unknown = await memory.invalidate("no-such-memory");
		expect(unknown.invalidated).toBe(false);
		expect(unknown.message).toContain("no-such-memory");
	});
});

describe("ctx.memory fact extraction", () => {
	it("returns the model's fact lines and never shows it pasted material", async () => {
		const { memory, completions, replies } = startMemory({ scripted: true });
		replies.extraction = "The deploy host is alpha-7\nThe user prefers yarn over npm";
		const pasted = Array.from({ length: 14 }, (_, i) => `const pasted${i} = ${i};`).join("\n");
		const text = `the deploy host is alpha-7, and I prefer yarn over npm.\n\`\`\`ts\n${pasted}\n\`\`\``;

		const result = await memory.extractFacts(text);

		expect(result).toEqual({
			backend: "mnemopi",
			facts: ["The deploy host is alpha-7", "The user prefers yarn over npm"],
		});
		const input = completions.find(completion => completion.task?.kind === "memory-extraction")?.task?.input;
		expect(input).toContain("the deploy host is alpha-7");
		expect(input).not.toContain("pasted0");
	});

	it("returns no facts when the model finds none", async () => {
		const { memory } = startMemory({ scripted: true });
		expect((await memory.extractFacts("merged the PR, 212 tests pass now")).facts).toEqual([]);
	});
});

describe("ctx.memory search", () => {
	const QUERY = "Where is the deploy host?";
	const RUNBOOK = "Curated note: the deploy host runbook lives on the ops wiki.";
	const COOKING = "The deploy host hosted a cooking class.";
	const FILTERED = { "mnemopi.recallRelevance": "on" };

	async function seeded(options: FixtureOptions) {
		const fixture = startMemory(options);
		const runbook = await fixture.state.rememberScoped(RUNBOOK);
		const cooking = await fixture.state.rememberScoped(COOKING, { source: "learn" });
		return { ...fixture, runbook, cooking };
	}

	it("drops what the judge answers irrelevant when relevant is set", async () => {
		const judge = memoryRelevanceJudge(preview => (preview.includes("cooking class") ? "irrelevant" : "relevant"));
		const { memory } = await seeded({ settings: FILTERED, automaticRecallJudge: judge });

		const unfiltered = await memory.search(QUERY);
		expect(unfiltered.items.map(item => item.content)).toContain(COOKING);
		expect(unfiltered.relevance).toBeUndefined();

		const filtered = await memory.search(QUERY, { relevant: true });
		expect(filtered.relevance).toBe("applied");
		expect(filtered.items.map(item => item.content)).toEqual([RUNBOOK]);
	});

	it("returns no items and reports failed when the judge errors", async () => {
		const broken: Judge = {
			label: "broken",
			judge: () => Promise.reject(new Error("judge backend is down")),
		};
		const { memory } = await seeded({ settings: FILTERED, automaticRecallJudge: judgeChain(broken) });

		const result = await memory.search(QUERY, { relevant: true });

		expect(result).toMatchObject({ backend: "mnemopi", count: 0, items: [], relevance: "failed" });
	});

	it("returns unfiltered items as unavailable while relevance filtering is off", async () => {
		const judge = memoryRelevanceJudge(() => "irrelevant");
		const { memory } = await seeded({ automaticRecallJudge: judge });

		const result = await memory.search(QUERY, { relevant: true });

		expect(result.relevance).toBe("unavailable");
		expect(result.items.map(item => item.content)).toEqual(expect.arrayContaining([RUNBOOK, COOKING]));
		expect(judge.requests).toEqual([]);
	});

	it("removes excluded ids before the judge and the limit", async () => {
		const judge = memoryRelevanceJudge();
		const { memory, cooking } = await seeded({ settings: FILTERED, automaticRecallJudge: judge });

		const result = await memory.search(QUERY, { excludeIds: [cooking], relevant: true, limit: 1 });

		expect(result.items.map(item => item.content)).toEqual([RUNBOOK]);
		// Only the surviving candidate reached the judge.
		expect(judge.requests).toEqual([1]);
	});
});

describe("ctx.memory without a Mnemopi backend", () => {
	it.each(["hindsight", "off"] as const)("answers with a message instead of throwing on %s", async backend => {
		const memory = createMemoryRuntimeContext({
			agentDir: "/tmp/agent",
			cwd: "/tmp/project",
			session: { settings: Settings.isolated({ "memory.backend": backend }) } as never,
		});

		const extracted = await memory.extractFacts("the deploy host is alpha-7");
		const saved = await memory.saveFacts(["The deploy host is alpha-7"]);
		const invalidated = await memory.invalidate("any-id");

		expect(extracted).toMatchObject({ backend, facts: [] });
		expect(saved).toMatchObject({ backend, applied: [] });
		expect(invalidated).toMatchObject({ backend, invalidated: false });
		for (const message of [extracted.message, saved.message, invalidated.message]) {
			expect(message).toContain(backend);
		}
	});
});
