/**
 * Memory backend abstraction.
 *
 * Backends are mutually exclusive — `await resolveMemoryBackend(settings)` returns
 * exactly one. Implementations MUST be self-contained: they own the per-session
 * state they create in `start()` and tear it down on `clear()`.
 */

import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import type { HindsightSessionStateApi } from "../hindsight/state";
import type { MnemopiSessionStateApi } from "../mnemopi/state";
import type { AgentSession } from "../session/agent-session";
import type { SessionManager } from "../session/session-manager";

export type MemoryBackendId = "off" | "local" | "hindsight" | "mnemopi" | "sharpshooter";

export interface MemoryBackendStatus {
	backend: MemoryBackendId;
	active: boolean;
	writable: boolean;
	searchable: boolean;
	scope?: string;
	retainBank?: string;
	recallBanks?: string[];
	workingCount?: number;
	episodicCount?: number;
	tripleCount?: number;
	lastMemory?: string;
	lastRecall?: boolean;
	database?: string;
	message?: string;
	error?: string;
}

export interface MemoryBackendSearchOptions {
	limit?: number;
	/** Best-effort abort signal. Backends may only observe it before/after an underlying recall call. */
	signal?: AbortSignal;
	/** Drop these ids before ranking and relevance judging. */
	excludeIds?: readonly string[];
	/**
	 * Filter results through the session's relevance judge (the `judge` model role), as automatic recall does.
	 * Applied after `excludeIds` and before `limit`; see {@link MemoryBackendSearchResult.relevance}.
	 */
	relevant?: boolean;
}

export interface MemoryBackendSearchItem {
	id?: string;
	content: string;
	source?: string;
	timestamp?: string;
	score?: number;
}

export interface MemoryBackendSearchResult {
	backend: MemoryBackendId;
	query: string;
	count: number;
	items: MemoryBackendSearchItem[];
	message?: string;
	/**
	 * Set when {@link MemoryBackendSearchOptions.relevant} was requested. `applied`: the judge filtered `items`.
	 * `unavailable`: no judge is configured (or relevance filtering is off), so `items` are unfiltered.
	 * `failed`: the judge errored or timed out; `items` is empty.
	 */
	relevance?: "applied" | "unavailable" | "failed";
}

export interface MemoryBackendSaveInput {
	content: string;
	context?: string;
	source?: string;
	importance?: number;
}

export interface MemoryBackendSaveResult {
	backend: MemoryBackendId;
	stored: number;
	ids?: string[];
	queued?: boolean;
	message?: string;
}

export interface MemoryFactExtractionOptions {
	signal?: AbortSignal;
}

export interface MemoryFactExtractionResult {
	backend: MemoryBackendId;
	/** Durable facts found in the text; empty when nothing qualifies or the backend cannot extract. */
	facts: string[];
	message?: string;
}

export interface MemoryFactSaveOptions {
	/** Stored on every inserted fact row, next to the session id, cwd and operation the host adds. */
	metadata?: Record<string, unknown>;
	signal?: AbortSignal;
}

export type MemoryFactVerdict = "new" | "same" | "updates";

export interface MemoryFactSaveEntry {
	fact: string;
	/** `new` inserted a row, `same` refreshed the stored row, `updates` inserted a row superseding `replacedId`. */
	verdict: MemoryFactVerdict;
	/** The inserted row, or the refreshed one for `same`. */
	id: string;
	/** The stored fact an `updates` fact superseded. */
	replacedId?: string;
}

export interface MemoryFactSaveResult {
	backend: MemoryBackendId;
	applied: MemoryFactSaveEntry[];
	message?: string;
}

export interface MemoryInvalidateOptions {
	/** The memory that replaces the invalidated one. */
	replacementId?: string;
}

export interface MemoryInvalidateResult {
	backend: MemoryBackendId;
	invalidated: boolean;
	message?: string;
}

export interface MemoryBackendOperationContext {
	agentDir: string;
	cwd: string;
	session?: AgentSession;
}

export interface MemoryRuntimeContext {
	status(): Promise<MemoryBackendStatus>;
	search(query: string, options?: MemoryBackendSearchOptions): Promise<MemoryBackendSearchResult>;
	save(input: string | MemoryBackendSaveInput): Promise<MemoryBackendSaveResult>;
	/**
	 * Extract durable facts from user-authored text with the host's memory model, extraction prompt and
	 * pasted-text filter. Stores nothing; `facts` is empty when nothing qualifies.
	 */
	extractFacts(text: string, options?: MemoryFactExtractionOptions): Promise<MemoryFactExtractionResult>;
	/**
	 * Store facts as durable fact rows (no re-extraction), reconciled against similar stored facts:
	 * `new` inserts, `same` refreshes the stored row, `updates` supersedes the old row so search skips it.
	 */
	saveFacts(facts: readonly string[], options?: MemoryFactSaveOptions): Promise<MemoryFactSaveResult>;
	/** Soft-invalidate a memory so search skips it, optionally pointing at its replacement. */
	invalidate(id: string, options?: MemoryInvalidateOptions): Promise<MemoryInvalidateResult>;
}

export interface MemoryBackendStartOptions {
	session: AgentSession;
	settings: Settings;
	modelRegistry: ModelRegistry;
	agentDir: string;
	taskDepth: number;
	parentHindsightSessionState?: HindsightSessionStateApi;
	parentMnemopiSessionState?: MnemopiSessionStateApi;
}

/** A successful recall, including an empty result, staged until user-turn delivery. */
export interface MemoryPromptPreparation {
	context?: string;
	/**
	 * Model-facing note delivered with this turn's user message, e.g. what changed in the
	 * memories a reused recall holds. Persisted in the transcript as a hidden custom message
	 * whose `details` carry the backend's bookkeeping, so both land only once delivered.
	 */
	notice?: { content: string; details: unknown };
	/** Commit synchronously after delivery validation; false rejects lost ownership without state writes. */
	commit(): boolean;
}

export interface MemoryBackend {
	readonly id: MemoryBackendId;

	/**
	 * Wire any background work or session subscriptions for this backend.
	 *
	 * Called once per agent session at startup. Implementations MUST be
	 * non-throwing: failures should be logged and swallowed so a misconfigured
	 * memory backend cannot break the agent loop.
	 */
	start(options: MemoryBackendStartOptions): void | Promise<void>;

	/**
	 * Markdown injected as the system-prompt append section.
	 * Returned on every prompt rebuild via `refreshBaseSystemPrompt()`.
	 * `cwd` is the session's project directory and selects project-scoped memory.
	 * `taskDepth` is the session's task recursion depth (0 or absent for a top-level
	 * session). The first rebuild runs before `start`, so a backend whose instructions
	 * differ for a subagent reads it here, not from its own session state.
	 * `sessionManager` is passed by the first rebuild, which runs before `session` exists, so a
	 * backend that records per-session state can resume it from the session file.
	 */
	buildDeveloperInstructions(
		agentDir: string,
		cwd: string,
		settings: Settings,
		session?: AgentSession,
		taskDepth?: number,
		sessionManager?: SessionManager,
	): Promise<string | undefined>;

	/** Wipe all persisted state for this backend (slash `/memory clear`). */
	clear(agentDir: string, cwd: string, session?: AgentSession): Promise<void>;

	/** Force consolidation/retain to happen now (slash `/memory enqueue`). */
	enqueue(agentDir: string, cwd: string, session?: AgentSession): Promise<void>;

	/** Structured state for UI, slash commands, and extensions. */
	status?(context: MemoryBackendOperationContext): Promise<MemoryBackendStatus>;

	/** Explicit user-facing semantic/lexical search. */
	search?(
		context: MemoryBackendOperationContext,
		query: string,
		options?: MemoryBackendSearchOptions,
	): Promise<MemoryBackendSearchResult>;

	/** Explicit user-facing save operation. */
	save?(context: MemoryBackendOperationContext, input: MemoryBackendSaveInput): Promise<MemoryBackendSaveResult>;

	/** Extract durable facts from user-authored text without storing them. */
	extractFacts?(
		context: MemoryBackendOperationContext,
		text: string,
		options?: MemoryFactExtractionOptions,
	): Promise<MemoryFactExtractionResult>;

	/** Store facts as durable fact rows, reconciled against similar stored facts. */
	saveFacts?(
		context: MemoryBackendOperationContext,
		facts: readonly string[],
		options?: MemoryFactSaveOptions,
	): Promise<MemoryFactSaveResult>;

	/** Soft-invalidate a memory by id. */
	invalidate?(
		context: MemoryBackendOperationContext,
		id: string,
		options?: MemoryInvalidateOptions,
	): Promise<MemoryInvalidateResult>;

	/** Render backend-specific memory statistics as markdown (`/memory stats`). */
	stats?(agentDir: string, cwd: string, session?: AgentSession): Promise<string | undefined>;

	/** Render backend-specific memory diagnostics as markdown (`/memory diagnose`). */
	diagnose?(agentDir: string, cwd: string, session?: AgentSession): Promise<string | undefined>;
	/** Render pending deltas awaiting consolidation (`/memory queue`). */
	queuePreview?(context: MemoryBackendOperationContext): Promise<string | undefined>;
	/**
	 * Optional hook to inject a backend-specific block into the current turn's
	 * system prompt before the agent starts generating.
	 *
	 * This is the only place a backend can affect the very first answer of a
	 * fresh session. Context is appended to the winning base prompt at delivery;
	 * commit publishes the cached snippet and first-turn consumption together.
	 * Return undefined when the turn should not count as the first one (ineligible or
	 * cancelled); a context-less preparation consumes the turn without changing the prompt.
	 */
	beforeAgentStartPrompt?(
		session: AgentSession,
		promptText: string,
		signal?: AbortSignal,
	): Promise<MemoryPromptPreparation | undefined>;

	/**
	 * Optional hook to splice extra context into a compaction summarization.
	 *
	 * Called from the compaction call site before the LLM summary is requested.
	 * Returning a string appends one entry to the compaction's `extraContext`
	 * list (which becomes part of the summarization prompt). Return `undefined`
	 * to inject nothing — the local backend takes this branch because its
	 * summary is already part of the system prompt. `signal` aborts when the
	 * compaction pass is cancelled or superseded.
	 */
	preCompactionContext?(
		messages: AgentMessage[],
		settings: Settings,
		session?: AgentSession,
		signal?: AbortSignal,
	): Promise<string | undefined>;

	/**
	 * Optional hook to apply live edits to this backend's own `<id>.*` settings
	 * (`changed` lists them) in a running top-level session. When omitted, the
	 * session re-applies the whole backend (`applyMemoryBackend`), which rebuilds
	 * its runtime state, memory tools, and prompt from the current settings.
	 */
	applySettings?(session: AgentSession, changed: readonly string[]): Promise<void>;
}
