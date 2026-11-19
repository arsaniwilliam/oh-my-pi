import type { AgentSession } from "../session/agent-session";
import { resolveMemoryBackend } from "./resolve";
import type {
	MemoryBackendId,
	MemoryBackendOperationContext,
	MemoryBackendSaveInput,
	MemoryBackendSearchOptions,
	MemoryFactExtractionOptions,
	MemoryFactSaveOptions,
	MemoryInvalidateOptions,
	MemoryRuntimeContext,
} from "./types";
export function createMemoryRuntimeContext(context: MemoryBackendOperationContext): MemoryRuntimeContext {
	const settings = context.session?.settings;
	return {
		async status() {
			if (!settings) {
				return {
					backend: "off" as const,
					active: false,
					writable: false,
					searchable: false,
					message: "No active agent session.",
				};
			}
			const backend = await resolveMemoryBackend(settings);
			return backend.status
				? await backend.status(context)
				: {
						backend: backend.id,
						active: backend.id !== "off",
						writable: false,
						searchable: false,
						message: "This memory backend does not expose structured status.",
					};
		},
		async search(query: string, options?: MemoryBackendSearchOptions) {
			if (!settings) return unavailableSearch("off", query, "No active agent session.");
			const backend = await resolveMemoryBackend(settings);
			return backend.search
				? await backend.search(context, query, options)
				: unavailableSearch(backend.id, query, `Memory search is not available for the ${backend.id} backend.`);
		},
		async save(input: string | MemoryBackendSaveInput) {
			if (!settings) return unavailableSave("off", "No active agent session.");
			const backend = await resolveMemoryBackend(settings);
			const normalized = typeof input === "string" ? { content: input } : input;
			return backend.save
				? await backend.save(context, normalized)
				: unavailableSave(backend.id, `Memory save is not available for the ${backend.id} backend.`);
		},
		async extractFacts(text: string, options?: MemoryFactExtractionOptions) {
			if (!settings) return unavailableExtract("off", "No active agent session.");
			const backend = await resolveMemoryBackend(settings);
			return backend.extractFacts
				? await backend.extractFacts(context, text, options)
				: unavailableExtract(backend.id, `Fact extraction is not available for the ${backend.id} backend.`);
		},
		async saveFacts(facts: readonly string[], options?: MemoryFactSaveOptions) {
			if (!settings) return unavailableSaveFacts("off", "No active agent session.");
			const backend = await resolveMemoryBackend(settings);
			return backend.saveFacts
				? await backend.saveFacts(context, facts, options)
				: unavailableSaveFacts(backend.id, `Fact storage is not available for the ${backend.id} backend.`);
		},
		async invalidate(id: string, options?: MemoryInvalidateOptions) {
			if (!settings) return unavailableInvalidate("off", "No active agent session.");
			const backend = await resolveMemoryBackend(settings);
			return backend.invalidate
				? await backend.invalidate(context, id, options)
				: unavailableInvalidate(backend.id, `Memory invalidation is not available for the ${backend.id} backend.`);
		},
	};
}

export function createSessionMemoryRuntimeContext(
	session: AgentSession,
	agentDir: string,
	cwd: string,
): MemoryRuntimeContext {
	return createMemoryRuntimeContext({ agentDir, cwd, session });
}

function unavailableSearch(backend: MemoryBackendId, query: string, message: string) {
	return { backend, query, count: 0, items: [], message };
}

function unavailableSave(backend: MemoryBackendId, message: string) {
	return { backend, stored: 0, message };
}

function unavailableExtract(backend: MemoryBackendId, message: string) {
	return { backend, facts: [], message };
}

function unavailableSaveFacts(backend: MemoryBackendId, message: string) {
	return { backend, applied: [], message };
}

function unavailableInvalidate(backend: MemoryBackendId, message: string) {
	return { backend, invalidated: false, message };
}
