import { afterEach, expect, it } from "bun:test";
import { type Api, clearCustomApis, type Model, type ModelSpec, registerCustomApi } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { prepareUserRetentionTranscript } from "@oh-my-pi/pi-coding-agent/hindsight/content";
import { extractMessages } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

afterEach(() => {
	clearCustomApis();
});

it("retains what the user typed, not the prompt-template body, for memory extraction", async () => {
	using tempDir = TempDir.createSync("@pi-typed-text-retention-");
	const api = "test-typed-text-retention";
	registerCustomApi(api, () => {
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			const message = createAssistantMessage("ok");
			stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: message });
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	});
	const model = buildModel({
		id: "typed-text-retention",
		name: "Typed text retention",
		api,
		provider: "managed-primary",
		baseUrl: "http://127.0.0.1:8080/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	} as ModelSpec<Api>) as Model<Api>;
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	authStorage.keys.setRuntime(model.provider, "test-key");
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	const { session } = await createAgentSession({
		cwd: tempDir.path(),
		agentDir: tempDir.path(),
		sessionManager: SessionManager.inMemory(tempDir.path()),
		authStorage,
		modelRegistry,
		settings: Settings.isolated({ "compaction.enabled": false }),
		model,
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [
			{
				name: "audit",
				description: "Audit a file",
				content: "AUDIT-TEMPLATE-BODY: check every function in $1 for unchecked errors.",
				source: "(test)",
			},
		],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		taskDepth: 1,
		agentId: "SubAgent",
	});
	try {
		await session.prompt("/audit src/parser.ts");

		const userMessage = session.messages.find(message => message.role === "user");
		expect(JSON.stringify(userMessage?.content)).toContain("AUDIT-TEMPLATE-BODY");

		const retained = extractMessages(session.sessionManager.getEntries()).filter(message => message.role === "user");
		expect(retained.map(message => message.content)).toEqual(["/audit src/parser.ts"]);
		const { transcript } = prepareUserRetentionTranscript(retained);
		expect(transcript).toContain("/audit src/parser.ts");
		expect(transcript).not.toContain("AUDIT-TEMPLATE-BODY");
	} finally {
		await session.dispose();
		authStorage.close();
	}
});
