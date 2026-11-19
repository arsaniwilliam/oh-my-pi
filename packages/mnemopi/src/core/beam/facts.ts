import type { Database } from "bun:sqlite";
import { logger } from "@oh-my-pi/pi-utils";
import { toUtcIso } from "../../util/datetime";
import { envFlag, envInt } from "../../util/env";
import { currentEmbeddingModel, embed, embeddingsDisabled, type Vector } from "../embeddings";
import { safeForLog } from "../extraction/diagnostics";
import reconcilePrompt from "../extraction/reconcile-prompt.md" with { type: "text" };
import { getHostLlmBackend } from "../llm-backends";
import {
	callConfiguredCompletion,
	callHostLlmText,
	callRemoteLlm,
	cleanOutput,
	configuredLlmWillHandleCall,
	llmAvailable,
} from "../local-llm";
import { cosineSimilarity } from "../vector-math";
import { invalidate, refreshFact, remember } from "./store";
import type { BeamMemoryState, Metadata } from "./types";

/**
 * Default fact-reconcile prompt: `{text}` is the candidate listing that a host receives as the
 * `memory-reconcile` task input. Sent as-is when no host overrides the instructions for that task.
 */
export const RECONCILE_PROMPT_TEMPLATE: string = reconcilePrompt;

/** An existing active fact row a new fact may restate or correct. */
export interface FactCandidate {
	readonly id: string;
	readonly content: string;
	/** Cosine similarity to the new fact; `1` for a normalized-text match. */
	readonly similarity: number;
}

/** A new fact with the existing fact rows close enough to reconcile against. */
export interface FactReconcileItem {
	readonly fact: string;
	readonly candidates: readonly FactCandidate[];
}

/** How a new fact relates to the stored facts: `id` always names one of its candidates. */
export type FactVerdict =
	| { readonly kind: "new" }
	| { readonly kind: "same"; readonly id: string }
	| { readonly kind: "updates"; readonly id: string };

export interface ReconciledFact {
	readonly fact: string;
	readonly verdict: FactVerdict;
}

interface WorkingVectorResult {
	readonly id: string;
	readonly sim: number;
}

interface WorkingVectorFilter {
	readonly sessionId?: string;
	readonly memoryType?: string;
	/** Only vectors stamped with this model are comparable to the query. */
	readonly model?: string;
}

interface ContestedFact {
	readonly index: number;
	/** Prompt number → candidate row id, for this fact's candidates only. */
	readonly candidates: ReadonlyMap<number, string>;
}

const NEW_FACT: FactVerdict = { kind: "new" };
/** `N: VERB M`, tolerating a missing `N:` (positional), `Fact N`, `[M]`, and markdown emphasis. */
const VERDICT_LINE = /^(?:fact\s*)?(?:(\d+)\s*[:.)-]\s*)?(NEW|SAME|UPDATES)\b(?:\s*\[?(\d+)\]?)?/i;
/** Cosine similarity a stored fact needs to be offered to the reconcile model. */
const FACT_CANDIDATE_MIN_SIMILARITY = 0.8;
/** Stored facts offered per new fact. */
const FACT_CANDIDATE_LIMIT = 3;
/** Source, importance, and `inferred` veracity (recall weight 0.7) of every inserted fact row. */
const FACT_SOURCE = "coding-agent-fact";
const FACT_IMPORTANCE = 0.7;

export interface ApplyFactsOptions {
	/** Stored on every inserted fact row (e.g. session, source, and turn provenance). */
	readonly metadata?: Metadata | null;
}

/** The row a reconciled fact ended up in, and the verdict actually applied. */
export interface AppliedFact {
	readonly fact: string;
	/** `same` whose row vanished since the candidate search is applied as `new`. */
	readonly verdict: FactVerdict;
	/** The inserted row (`new`, `updates`) or the refreshed one (`same`). */
	readonly id: string;
}

function normalizeFactText(text: string): string {
	return text
		.trim()
		.replace(/\s+/g, " ")
		.replace(/[.!?]+$/, "")
		.toLowerCase();
}

function decodeVector(raw: unknown): number[] | null {
	if (typeof raw !== "string") return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed) || parsed.length === 0) return null;
		// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
		const vector = new Array<number>(parsed.length);
		for (let i = 0; i < parsed.length; i += 1) {
			const value = Number(parsed[i]);
			if (!Number.isFinite(value)) return null;
			vector[i] = value;
		}
		return vector;
	} catch {
		return null;
	}
}

function workingMemoryVecSearch(
	db: Database,
	queryEmbedding: Vector,
	k = 20,
	now: Date = new Date(),
	filter: WorkingVectorFilter = {},
): WorkingVectorResult[] {
	const maxHits = Math.max(0, Math.trunc(k));
	if (queryEmbedding.length === 0 || maxHits === 0) return [];
	try {
		const limit = process.env.MNEMOPI_BEAM_MODE ? 500_000 : 50_000;
		const clauses: string[] = [];
		const params: string[] = [];
		if (filter.sessionId !== undefined) {
			clauses.push("AND wm.session_id = ?");
			params.push(filter.sessionId);
		}
		if (filter.memoryType !== undefined) {
			clauses.push("AND wm.memory_type = ?");
			params.push(filter.memoryType);
		}
		if (filter.model !== undefined) {
			clauses.push("AND me.model IS ?");
			params.push(filter.model);
		}
		const rows = db
			.query(`
				SELECT wm.id, me.embedding_json
				FROM memory_embeddings me
				JOIN working_memory wm ON me.memory_id = wm.id
				WHERE wm.superseded_by IS NULL
				  AND (wm.valid_until IS NULL OR wm.valid_until > ?)
				  ${clauses.join(" ")}
				LIMIT ?
			`)
			.all(now.toISOString(), ...params, limit) as { id: string; embedding_json: unknown }[];
		const hits: WorkingVectorResult[] = [];
		for (const row of rows) {
			const vector = decodeVector(row.embedding_json);
			if (vector === null) continue;
			const sim = cosineSimilarity(queryEmbedding, vector);
			if (Number.isFinite(sim)) hits.push({ id: String(row.id), sim });
		}
		hits.sort((a, b) => b.sim - a.sim);
		return hits.slice(0, maxHits);
	} catch {
		return [];
	}
}

async function embedFacts(facts: readonly string[]): Promise<(Vector | null)[] | null> {
	if (embeddingsDisabled()) return null;
	try {
		const matrix = await embed(facts);
		if (matrix === null || matrix.length !== facts.length) return null;
		// A provider may refuse single inputs (`null`); that fact then has no vector, like a missing one.
		return matrix;
	} catch {
		return null;
	}
}

/**
 * For each new fact, the active `memory_type = 'fact'` rows of this session it may restate
 * or correct: up to three with cosine similarity >= 0.80, best first. Rows with the same
 * normalized text always qualify (similarity `1`), which is the whole search when embeddings
 * are disabled or fail.
 */
export async function findFactCandidates(
	beam: BeamMemoryState,
	facts: readonly string[],
): Promise<FactReconcileItem[]> {
	const now = new Date();
	const rows = beam.db
		.query(
			`SELECT id, content FROM working_memory
			 WHERE session_id = ? AND memory_type = 'fact'
			   AND superseded_by IS NULL AND (valid_until IS NULL OR valid_until > ?)`,
		)
		.all(beam.sessionId, toUtcIso(now)) as { id: string; content: string }[];
	if (rows.length === 0 || facts.length === 0) return facts.map(fact => ({ fact, candidates: [] }));

	const contentById = new Map<string, string>();
	const idsByText = new Map<string, string[]>();
	for (const row of rows) {
		contentById.set(row.id, row.content);
		const key = normalizeFactText(row.content);
		const ids = idsByText.get(key);
		if (ids === undefined) idsByText.set(key, [row.id]);
		else ids.push(row.id);
	}

	const vectors = await embedFacts(facts);
	const model = vectors === null ? undefined : currentEmbeddingModel();
	return facts.map((fact, index) => {
		const similarity = new Map<string, number>();
		for (const id of idsByText.get(normalizeFactText(fact)) ?? []) similarity.set(id, 1);
		const vector = vectors?.[index];
		if (vector != null) {
			const hits = workingMemoryVecSearch(beam.db, vector, FACT_CANDIDATE_LIMIT, now, {
				sessionId: beam.sessionId,
				memoryType: "fact",
				model,
			});
			for (const hit of hits) {
				if (hit.sim >= FACT_CANDIDATE_MIN_SIMILARITY && !similarity.has(hit.id)) similarity.set(hit.id, hit.sim);
			}
		}
		const candidates: FactCandidate[] = [];
		for (const [id, score] of similarity) {
			const content = contentById.get(id);
			if (content !== undefined) candidates.push({ id, content, similarity: score });
		}
		candidates.sort((a, b) => b.similarity - a.similarity);
		return { fact, candidates: candidates.slice(0, FACT_CANDIDATE_LIMIT) };
	});
}

/**
 * Write reconciled facts. `new` inserts a fact row; `same` refreshes the named row's timestamp
 * and importance; `updates` inserts the new row, then soft-invalidates the named one with
 * `superseded_by` = the new id. Blank facts are skipped.
 */
export function applyReconciledFacts(
	beam: BeamMemoryState,
	reconciled: readonly ReconciledFact[],
	options: ApplyFactsOptions = {},
): AppliedFact[] {
	const applied: AppliedFact[] = [];
	for (const { fact: rawFact, verdict } of reconciled) {
		const fact = rawFact.trim();
		if (fact === "") continue;
		if (verdict.kind === "same" && refreshFact(beam, verdict.id, FACT_IMPORTANCE)) {
			applied.push({ fact, verdict, id: verdict.id });
			continue;
		}
		const id = remember(beam, fact, {
			source: FACT_SOURCE,
			memoryType: "fact",
			veracity: "inferred",
			importance: FACT_IMPORTANCE,
			embedText: fact,
			metadata: options.metadata ?? null,
			extract: false,
			extractEntities: false,
		});
		if (verdict.kind === "updates") {
			if (id !== verdict.id) invalidate(beam, verdict.id, id);
			applied.push({ fact, verdict, id });
			continue;
		}
		applied.push({ fact, verdict: { kind: "new" }, id });
	}
	return applied;
}

function buildReconcileInput(items: readonly FactReconcileItem[]): { input: string; contested: ContestedFact[] } {
	const blocks: string[] = [];
	const contested: ContestedFact[] = [];
	let candidateNumber = 0;
	items.forEach((item, index) => {
		if (item.candidates.length === 0) return;
		const lines = [`Fact ${contested.length + 1}: ${item.fact}`];
		const candidates = new Map<number, string>();
		for (const candidate of item.candidates) {
			candidateNumber++;
			candidates.set(candidateNumber, candidate.id);
			lines.push(`[${candidateNumber}] ${candidate.content}`);
		}
		contested.push({ index, candidates });
		blocks.push(lines.join("\n"));
	});
	return { input: blocks.join("\n\n"), contested };
}

/**
 * Map a reconcile reply onto the contested facts. A line names its fact by `N:` or, without
 * one, by position. Anything unparseable, missing, or naming a candidate outside that fact's
 * own list stays `NEW`, so a bad reply never drops or misattributes a fact.
 */
function parseReconcileReply(raw: string, contested: readonly ContestedFact[]): Map<number, FactVerdict> {
	const verdicts = new Map<number, FactVerdict>();
	let position = 0;
	for (const rawLine of raw.split("\n")) {
		const match = VERDICT_LINE.exec(rawLine.replace(/[*`]/g, "").replace(/^[\s>-]+/, ""));
		if (match === null) continue;
		const factNumber = match[1] === undefined ? position + 1 : Number(match[1]);
		position++;
		const fact = contested[factNumber - 1];
		if (fact === undefined || verdicts.has(fact.index)) continue;
		const verb = match[2]?.toUpperCase();
		const id = match[3] === undefined ? undefined : fact.candidates.get(Number(match[3]));
		if (verb === "SAME" && id !== undefined) verdicts.set(fact.index, { kind: "same", id });
		else if (verb === "UPDATES" && id !== undefined) verdicts.set(fact.index, { kind: "updates", id });
		else verdicts.set(fact.index, NEW_FACT);
	}
	return verdicts;
}

async function completeReconcile(prompt: string, input: string): Promise<string | null> {
	const maxTokens = envInt("MNEMOPI_LLM_MAX_TOKENS", 2048);
	if (configuredLlmWillHandleCall()) {
		return callConfiguredCompletion(prompt, 0, {
			maxTokens,
			task: { kind: "memory-reconcile", input },
		});
	}
	if (
		envFlag("MNEMOPI_LLM_ENABLED", true) &&
		envFlag("MNEMOPI_HOST_LLM_ENABLED", false) &&
		getHostLlmBackend() !== null
	) {
		return callHostLlmText(prompt, maxTokens, 0);
	}
	if (!llmAvailable()) return null;
	const raw = await callRemoteLlm(prompt, 0);
	return raw === null ? null : cleanOutput(raw);
}

/**
 * Decide per new fact whether it is `NEW`, restates a candidate (`SAME`), or corrects one
 * (`UPDATES`). Facts without candidates are `NEW` without a model call; the rest share one
 * completion (task kind `memory-reconcile`). No model, a failed call, or an unusable reply
 * leaves the affected facts `NEW`.
 */
export async function reconcileFacts(items: readonly FactReconcileItem[]): Promise<ReconciledFact[]> {
	const { input, contested } = buildReconcileInput(items);
	let verdicts = new Map<number, FactVerdict>();
	if (contested.length > 0) {
		try {
			const prompt = RECONCILE_PROMPT_TEMPLATE.split("{text}").join(input);
			const raw = await completeReconcile(prompt, input);
			if (raw !== null) verdicts = parseReconcileReply(raw, contested);
		} catch (error) {
			logger.debug("mnemopi: fact reconcile completion failed; storing facts as new", {
				error: safeForLog(error),
			});
		}
	}
	return items.map((item, index) => ({ fact: item.fact, verdict: verdicts.get(index) ?? NEW_FACT }));
}
