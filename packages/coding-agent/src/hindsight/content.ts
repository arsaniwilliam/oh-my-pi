/**
 * Pure content utilities for the Hindsight backend.
 *
 * Ports the semantics of the upstream OpenCode plugin
 * (vectorize-io/hindsight @ hindsight-integrations/opencode/src/content.ts):
 *   - tag stripping for anti-feedback (a recalled <memories> block must
 *     never end up retained as a new memory)
 *   - recall query composition + truncation under character and token budgets
 *   - retention transcript framing
 */

import { countTokens, Encoding } from "@oh-my-pi/pi-natives";

export interface HindsightMessage {
	role: string;
	content: string;
	/** Original SessionEntry.timestamp; omitted when the source had none. */
	timestamp?: string;
}

export interface RecallResultLike {
	text: string;
	type?: string | null;
	mentioned_at?: string | null;
}

const MEMORIES_REGEX = /<memories>[\s\S]*?<\/memories>/g;
const LEGACY_HINDSIGHT_MEMORIES_REGEX = /<hindsight_memories>[\s\S]*?<\/hindsight_memories>/g;
const LEGACY_RELEVANT_MEMORIES_REGEX = /<relevant_memories>[\s\S]*?<\/relevant_memories>/g;
const MENTAL_MODELS_REGEX = /<mental_models>[\s\S]*?<\/mental_models>/g;

const RETENTION_PROTOCOL_MARKER_REGEX = /^\[(?:role:\s*[-_a-zA-Z0-9]+|[-_a-zA-Z0-9]+:end|timestamp:\s+.+)\]$/;
/**
 * Strip `<memories>`, `<mental_models>`, and legacy memory blocks.
 *
 * Both `<memories>` (per-turn recall) and `<mental_models>` (curated semantic
 * memory) are injected into the system prompt. If either leaks into the
 * retention transcript, every retain becomes a tighter feedback loop —
 * paraphrased memories feed the next consolidation, which feeds the next
 * mental-model refresh, which feeds the next retain. Always strip before
 * retaining.
 */
export function stripMemoryTags(content: string): string {
	return content
		.replace(MEMORIES_REGEX, "")
		.replace(MENTAL_MODELS_REGEX, "")
		.replace(LEGACY_HINDSIGHT_MEMORIES_REGEX, "")
		.replace(LEGACY_RELEVANT_MEMORIES_REGEX, "");
}

// At least one letter or digit means the message carries a token a retriever
// can actually match on. Punctuation/whitespace-only strings (e.g. the lone
// `.` some providers emit for tool-call-only or thinking-only assistant turns)
// are dropped before retain/recall touches them — see issue #1806.
const SUBSTANTIVE_CHAR_RE = /[\p{L}\p{N}]/u;

/**
 * True when `content` carries at least one letter or digit. Used by retain
 * and recall paths to drop placeholder assistant turns ("." / "..." / pure
 * whitespace) that would otherwise pollute the bank and waste tokens on
 * embeddings with no semantic content.
 */
export function hasSubstantiveContent(content: string): boolean {
	return SUBSTANTIVE_CHAR_RE.test(content);
}

/** Format recall results into a bullet list for context injection. */
export function formatMemories(results: RecallResultLike[]): string {
	if (results.length === 0) return "";
	return results
		.map(r => {
			const typeStr = r.type ? ` [${r.type}]` : "";
			const dateStr = r.mentioned_at ? ` (${r.mentioned_at})` : "";
			return `- ${r.text}${typeStr}${dateStr}`;
		})
		.join("\n\n");
}

/** Format current UTC time for the recall preamble. */
export function formatCurrentTime(now: Date = new Date()): string {
	const y = now.getUTCFullYear();
	const m = String(now.getUTCMonth() + 1).padStart(2, "0");
	const d = String(now.getUTCDate()).padStart(2, "0");
	const h = String(now.getUTCHours()).padStart(2, "0");
	const min = String(now.getUTCMinutes()).padStart(2, "0");
	return `${y}-${m}-${d} ${h}:${min}`;
}

/**
 * Slice messages to the last N turns, where a turn boundary is a user message.
 * Returns the trailing tail starting at the (N-th from the end) user message.
 */
export function sliceLastTurnsByUserBoundary(messages: HindsightMessage[], turns: number): HindsightMessage[] {
	if (messages.length === 0 || turns <= 0) return [];

	let userTurnsSeen = 0;
	let startIndex = -1;

	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "user") {
			userTurnsSeen += 1;
			if (userTurnsSeen >= turns) {
				startIndex = i;
				break;
			}
		}
	}

	return startIndex === -1 ? [...messages] : messages.slice(startIndex);
}

/**
 * Compose a recall query from the latest user prompt plus optional prior context.
 *
 * When `recallContextTurns <= 1` the query is just the trimmed latest prompt.
 * Otherwise we prepend a `Prior context:` block built from the trailing
 * `recallContextTurns` user-bounded turns (memory tags stripped, latest prompt
 * suppressed to avoid duplicating it inside the context block).
 */
export function composeRecallQuery(
	latestQuery: string,
	messages: HindsightMessage[],
	recallContextTurns: number,
): string {
	const latest = latestQuery.trim();
	if (recallContextTurns <= 1 || messages.length === 0) return latest;

	const contextual = sliceLastTurnsByUserBoundary(messages, recallContextTurns);
	let trailingUserIndex = -1;
	for (let i = contextual.length - 1; i >= 0; i--) {
		if (contextual[i].role === "user") {
			trailingUserIndex = i;
			break;
		}
	}

	const contextLines: string[] = [];
	for (let i = 0; i < contextual.length; i++) {
		const msg = contextual[i];
		const content = stripMemoryTags(msg.content).trim();
		if (!content || (msg.role === "assistant" && !hasSubstantiveContent(content))) continue;
		if (i === trailingUserIndex && content === latest) continue;
		const safeContent = content.replace(/\n(?=(?:user|assistant|system|tool): )/g, "\n  ");
		contextLines.push(`${msg.role}: ${safeContent}`);
	}

	if (contextLines.length === 0) return latest;
	return ["Prior context:", contextLines.join("\n"), latest].join("\n\n");
}

/** Hindsight's default recall query limit in `o200k_base` tokens; the server rejects a longer query with HTTP 400. */
export const HINDSIGHT_RECALL_MAX_QUERY_TOKENS = 500;

const countRecallTokens = (text: string): number => countTokens(text, Encoding.O200kBase);
const countRecallChars = (text: string): number => text.length;
const charPrefix = (text: string, limit: number): string => text.slice(0, limit);

/** Longest prefix of `text` within `maxTokens`, never ending on half a surrogate pair. */
function tokenPrefix(text: string, maxTokens: number): string {
	// Counts grow with length up to whole-word jitter, so bisect; `lo` always fits, `hi` never does.
	let lo = 0;
	let hi = text.length;
	while (hi - lo > 1) {
		const mid = (lo + hi) >>> 1;
		if (countRecallTokens(text.slice(0, mid)) <= maxTokens) lo = mid;
		else hi = mid;
	}
	const last = text.charCodeAt(lo - 1);
	return text.slice(0, last >= 0xd800 && last <= 0xdbff ? lo - 1 : lo);
}

/**
 * Truncate a composed recall query to `maxChars` characters and, when `maxTokens`
 * is given, to that many `o200k_base` tokens.
 */
export function truncateRecallQuery(query: string, latestQuery: string, maxChars: number, maxTokens?: number): string {
	const bounded =
		maxChars > 0 && query.length > maxChars
			? trimRecallQuery(query, latestQuery, maxChars, countRecallChars, charPrefix)
			: query;
	if (maxTokens === undefined || countRecallTokens(bounded) <= maxTokens) return bounded;
	return trimRecallQuery(bounded, latestQuery, maxTokens, countRecallTokens, tokenPrefix);
}

/**
 * Always preserves the latest user message. Drops oldest context lines first
 * and degrades gracefully when even the latest message exceeds the limit.
 */
function trimRecallQuery(
	query: string,
	latestQuery: string,
	limit: number,
	size: (text: string) => number,
	prefix: (text: string, limit: number) => string,
): string {
	const latest = latestQuery.trim();
	const latestOnly = size(latest) > limit ? prefix(latest, limit) : latest;

	if (!query.includes("Prior context:")) return latestOnly;

	const contextMarker = "Prior context:\n\n";
	const markerIndex = query.indexOf(contextMarker);
	if (markerIndex === -1) return latestOnly;

	const suffix = `\n\n${latest}`;
	const suffixIndex = query.lastIndexOf(suffix);
	if (suffixIndex === -1) return latestOnly;
	if (size(suffix) >= limit) return latestOnly;

	const contextBody = query.slice(markerIndex + contextMarker.length, suffixIndex);
	const contextEntries = contextBody.split(/\n(?=(?:user|assistant|system|tool): )/).filter(Boolean);

	const kept: string[] = [];
	for (let i = contextEntries.length - 1; i >= 0; i--) {
		kept.unshift(contextEntries[i]);
		const candidate = `${contextMarker}${kept.join("\n")}${suffix}`;
		if (size(candidate) > limit) {
			kept.shift();
			break;
		}
	}

	if (kept.length > 0) return `${contextMarker}${kept.join("\n")}${suffix}`;
	return latestOnly;
}

export interface RetentionTranscript {
	transcript: string | null;
	messageCount: number;
}

/**
 * Format messages into a retention transcript using `[role: ...]` markers.
 *
 * - When `retainFullWindow` is true, all messages are included (used when the
 *   caller pre-sliced the window itself).
 * - Otherwise, only the last user turn (last user message → end) is retained.
 *
 * Messages are tag-stripped before framing to break the recall→retain loop.
 * Returns `{ transcript: null }` when nothing meaningful survives.
 */
function formatRetentionMessage(msg: HindsightMessage, includeTimestamps = false): string | null {
	const content = stripMemoryTags(msg.content).trim();
	if (!hasSubstantiveContent(content)) return null;
	const header = `[role: ${msg.role}]`;
	const timestamp = includeTimestamps ? msg.timestamp?.trim() : undefined;
	const stamped = timestamp ? `${header}\n[timestamp: ${timestamp}]` : header;
	return `${stamped}\n${content}\n[${msg.role}:end]`;
}

function formatRetentionMessages(messages: HindsightMessage[], includeTimestamps = false): RetentionTranscript {
	const parts: string[] = [];
	for (const msg of messages) {
		const formatted = formatRetentionMessage(msg, includeTimestamps);
		if (formatted) parts.push(formatted);
	}

	if (parts.length === 0) return { transcript: null, messageCount: 0 };

	const transcript = parts.join("\n\n");
	if (transcript.trim().length < 10) return { transcript: null, messageCount: 0 };

	return { transcript, messageCount: parts.length };
}

function formatEmbeddableRetentionMessages(messages: HindsightMessage[]): RetentionTranscript {
	const parts: string[] = [];
	for (const msg of messages) {
		const content = stripRetentionProtocolMarkers(stripMemoryTags(msg.content)).trim();
		if (!hasSubstantiveContent(content)) continue;
		parts.push(content);
	}

	if (parts.length === 0) return { transcript: null, messageCount: 0 };

	const transcript = parts.join("\n\n");
	if (transcript.trim().length < 10) return { transcript: null, messageCount: 0 };

	return { transcript, messageCount: parts.length };
}

/** Remove retention framing lines from a stored coding-agent episode transcript. */
export function stripRetentionProtocolMarkers(content: string): string {
	return content
		.split(/\r?\n/)
		.filter(line => !RETENTION_PROTOCOL_MARKER_REGEX.test(line.trim()))
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export function prepareRetentionTranscript(
	messages: HindsightMessage[],
	retainFullWindow = false,
	options?: { includeTimestamps?: boolean },
): RetentionTranscript {
	if (messages.length === 0) return { transcript: null, messageCount: 0 };

	let targetMessages: HindsightMessage[];
	if (retainFullWindow) {
		targetMessages = messages;
	} else {
		let lastUserIdx = -1;
		for (let i = messages.length - 1; i >= 0; i--) {
			if (messages[i].role === "user") {
				lastUserIdx = i;
				break;
			}
		}
		if (lastUserIdx === -1) return { transcript: null, messageCount: 0 };
		targetMessages = messages.slice(lastUserIdx);
	}

	return formatRetentionMessages(targetMessages, options?.includeTimestamps === true);
}

/** Format all retention messages without protocol markers for embedding, FTS, and recall display. */
export function prepareEmbeddableRetentionTranscript(messages: HindsightMessage[]): RetentionTranscript {
	return formatEmbeddableRetentionMessages(messages);
}

/** Fenced code blocks with more inner lines than this are pasted material, not typed prose. */
const PASTED_FENCE_MAX_LINES = 10;
/** Consecutive log/stack-trace-looking lines at or above this count are pasted output. */
const PASTED_LOG_RUN_MIN_LINES = 5;

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;
const LOG_LINE_PATTERNS: readonly RegExp[] = [
	/^\s*\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/, // 2026-11-19 10:15:03 ...
	/^\s*\[?\d{2}:\d{2}:\d{2}[\].,\s]/, // 10:15:03.123 ...
	/^\s*\[?(?:TRACE|DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR|FATAL|CRITICAL)\]?[:\s]/, // log levels
	/^\s*at\s+\S.*(?:\(.*:\d+(?::\d+)?\)|:\d+:\d+)\s*$/, // JS/Java stack frame
	/^\s*File ".*", line \d+/, // Python stack frame
	/^\s*Traceback \(most recent call last\):/,
	/^\s*(?:\.{0,2}\/|[A-Za-z]:\\)?[\w@.\-/\\]+\.\w+:\d+(?::\d+)?(?:[:\s]|$)/, // path:line[:col]
	/^\s*[{[].*"[^"]+"\s*:.*[}\]],?\s*$/, // one-line JSON
	/^\s*(?:\S+@\S+:\S*[$#]|[$❯]|>>>)\s+\S/, // shell prompt
	/^\s*\|.*\|\s*$/, // markdown table row
];
const DIFF_HUNK_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;
const DIFF_HEADER_RE = /^(?:diff --git |index [0-9a-f]+\.\.[0-9a-f]+|--- |\+\+\+ )/;
const DIFF_BODY_RE = /^[ +\-\\@]/;

/**
 * Remove pasted material from user text before memory extraction: fenced code
 * blocks longer than 10 lines, and runs of 5+ lines that look like logs, stack
 * traces or diffs (timestamps, `at fn (file:line)`, `path:line`, JSON lines,
 * shell prompts, diff hunks, table rows). Blank lines inside a run do not break
 * it. Surrounding prose is kept.
 */
export function stripPastedText(text: string): string {
	const lines = text.split(/\r?\n/);
	const unfenced: string[] = [];

	// Long fenced blocks go; an unclosed fence runs to the end of the text.
	for (let i = 0; i < lines.length; i++) {
		const open = FENCE_OPEN_RE.exec(lines[i]);
		if (!open) {
			unfenced.push(lines[i]);
			continue;
		}
		const marker = open[1];
		let close = i + 1;
		while (close < lines.length) {
			const candidate = lines[close].trim();
			if (candidate.startsWith(marker) && !/[^`~]/.test(candidate)) break;
			close++;
		}
		if (close - i - 1 > PASTED_FENCE_MAX_LINES) {
			i = close;
			continue;
		}
		const end = Math.min(close, lines.length - 1);
		for (let j = i; j <= end; j++) unfenced.push(lines[j]);
		i = end;
	}

	const dropped = Array.from({ length: unfenced.length }, () => false);

	// Unified-diff hunks go, with their `diff --git` / `---` / `+++` header lines.
	for (let i = 0; i < unfenced.length; i++) {
		if (!DIFF_HUNK_RE.test(unfenced[i])) continue;
		let first = i;
		while (first > 0 && DIFF_HEADER_RE.test(unfenced[first - 1])) first--;
		let last = i;
		while (last + 1 < unfenced.length && DIFF_BODY_RE.test(unfenced[last + 1])) last++;
		dropped.fill(true, first, last + 1);
		i = last;
	}

	// Runs of log-looking lines go; blank lines bridge a run without counting.
	let runStart = -1;
	let runEnd = -1;
	let runLines = 0;
	for (let i = 0; i <= unfenced.length; i++) {
		const line = unfenced[i];
		if (line !== undefined && LOG_LINE_PATTERNS.some(pattern => pattern.test(line))) {
			if (runStart === -1) runStart = i;
			runEnd = i;
			runLines++;
			continue;
		}
		if (line !== undefined && line.trim() === "" && runStart !== -1) continue;
		if (runLines >= PASTED_LOG_RUN_MIN_LINES) dropped.fill(true, runStart, runEnd + 1);
		runStart = -1;
		runLines = 0;
	}

	return unfenced
		.filter((_, i) => !dropped[i])
		.join("\n")
		.replace(/\n{3,}/g, "\n\n");
}

/**
 * Format only user-authored messages for memory fact/entity extraction.
 * Pasted blocks and logs are stripped first so they never reach the extractor.
 */
export function prepareUserRetentionTranscript(messages: HindsightMessage[]): RetentionTranscript {
	return formatRetentionMessages(
		messages
			.filter(message => message.role === "user")
			.map(message => ({ ...message, content: stripPastedText(message.content) })),
	);
}
