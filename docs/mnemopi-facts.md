# Mnemopi Fact Rows and Extension API

## Extension API (`ctx.memory`)

`ctx.memory` exposes the configured memory backend to extensions. `status()`, `search(query, options?)` and `save(input)` work on any backend that supports them; the fact members below are implemented by the Mnemopi backend. Every method returns a result with `backend` and an optional `message`, and never throws for an unsupported backend (Hindsight, local, off): `facts` / `applied` come back empty, `invalidated` is `false`, and `message` says why. Subagent contexts read and write the parent session's banks, while `relevant: true` uses the calling session's own judge role and usage journal. `saveFacts` writes to the retain bank.

- `search(query, { limit?, signal?, excludeIds?, relevant? })` — `excludeIds` drops those memory ids before ranking and judging. `relevant: true` runs the candidates through the session's relevance judge (the `judge` model role, the same path automatic recall uses, bounded by the same 10 s deadline) before `limit` applies. The result's `relevance` is `"applied"`, `"unavailable"` (`mnemopi.recallRelevance` is `off`, or `auto` without a native judge; items are returned unfiltered), or `"failed"` (the judge errored or timed out; no items).
- `extractFacts(text, { signal? })` → `{ backend, facts: string[], message? }` — extracts durable facts from user-authored text with the memory model, the extraction prompt and the pasted-text filter (long code blocks, logs and diffs are dropped before the model sees them). Nothing is stored; `facts` is empty when nothing qualifies.
- `saveFacts(facts, { metadata?, signal? })` → `{ backend, applied: { fact, verdict, id, replacedId? }[], message? }` — stores facts as durable fact rows without re-extracting them, after one memory-model call compares them with similar stored facts: `"new"` inserts a row, `"same"` refreshes the stored row (`id`) without adding one, `"updates"` inserts a row and supersedes the stored one (`replacedId`), so later searches return only the new value. Rows carry `metadata` plus `session_id`, `cwd` and `operation: "memory.saveFacts"`.
- `invalidate(id, { replacementId? })` → `{ backend, invalidated, message? }` — soft-invalidates a memory so search skips it, as `memory_edit invalidate` does. Read-only fact-table projections and unknown ids return `invalidated: false`.

The result and option types are exported from `@oh-my-pi/pi-coding-agent/memory-backend` (`MemoryRuntimeContext`, `MemoryBackendSearchOptions`, `MemoryFactSaveResult`, …).

```ts
export default function (pi: ExtensionAPI) {
  pi.on("agent_end", async (_event, ctx) => {
    const text = lastUserText(ctx); // your own helper
    const { facts } = (await ctx.memory?.extractFacts(text)) ?? { facts: [] };
    if (facts.length === 0) return;
    const { applied } = (await ctx.memory?.saveFacts(facts, { metadata: { source: "my-extension" } })) ?? { applied: [] };
    for (const entry of applied) {
      if (entry.verdict === "updates") ctx.ui.notify(`Replaced: ${entry.fact}`, "info");
    }
  });
}
```

## Backend notes: fact rows, extraction, and reconciliation

Fact extraction turns retained text into short, self-contained fact lines stored as working-memory rows with `memory_type = 'fact'`. Unlike ordinary working rows, fact rows are durable: they are exempt from the working-memory TTL and count cap and from sleep consolidation. A per-session cap, `factLimit` (package default `2000`, not a coding-agent setting), soft-invalidates the oldest never-recalled fact rows when exceeded; rows just written are never evicted.

- **Typed text only.** Retention extracts facts from what the user typed. Text the user pasted into a prompt is kept in the transcript but not used for extraction; a message keeps its typed text separately for this purpose.
- **Pasted-text filter.** Before the memory model sees user text, fenced code blocks longer than 10 lines and runs of 5 or more log, stack-trace, diff, or table lines are removed; surrounding prose stays.
- **Extraction prompt.** The `memory-extraction` completion uses `memory-extraction-system.md` as its system prompt and the filtered text as the user turn. It keeps preferences, instructions, decisions, corrections and stable facts, drops progress, status and one-off requests, and answers `NO_FACTS` when nothing qualifies.
- **Reconciliation.** `Mnemopi.findFactCandidates`, `reconcileFacts` (completion task `memory-reconcile`) and `applyReconciledFacts` store a new fact against similar stored facts (cosine similarity at least 0.80, or identical normalized text): `NEW` inserts, `SAME` refreshes the stored row, `UPDATES` inserts the new row and supersedes the old one so recall skips it. A fact without candidates is `NEW` without a model call; no model or an unusable reply also yields `NEW`.
