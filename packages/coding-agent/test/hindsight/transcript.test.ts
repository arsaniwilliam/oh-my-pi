import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { prepareUserRetentionTranscript } from "@oh-my-pi/pi-coding-agent/hindsight/content";
import { countUserTurns, extractMessages } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { stripImagesFromMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

it("countUserTurns recounts a user message after its images are stripped in place", () => {
	const message: AgentMessage = {
		role: "user",
		content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
		timestamp: 0,
	};
	const entries: SessionMessageEntry[] = [
		{ type: "message", id: "m1", parentId: null, timestamp: new Date(0).toISOString(), message },
	];
	const userCount = () => extractMessages(entries).filter(m => m.role === "user").length;
	expect(countUserTurns(entries)).toBe(userCount());
	expect(stripImagesFromMessage(message)).toBe(1);
	expect(userCount()).toBe(1);
	expect(countUserTurns(entries)).toBe(1);
});

describe("retention input for extraction", () => {
	it("drops a long fenced block and a stack-trace run but keeps the prose around them", () => {
		const fenced = ["```ts", ...Array.from({ length: 12 }, (_, i) => `const value${i} = compute(${i});`), "```"];
		const trace = [
			"TypeError: Cannot read properties of undefined (reading 'id')",
			"    at lookup (/srv/app/src/users.ts:42:13)",
			"    at handle (/srv/app/src/router.ts:88:5)",
			"    at Layer.run (/srv/app/node_modules/express/lib/layer.js:95:5)",
			"    at next (/srv/app/node_modules/express/lib/route.js:149:13)",
			"    at dispatch (/srv/app/node_modules/express/lib/route.js:119:3)",
			"    at process (node:internal/process/task_queues:105:5)",
		];
		const diff = [
			"diff --git a/boards/package.yaml b/boards/package.yaml",
			"--- a/boards/package.yaml",
			"+++ b/boards/package.yaml",
			"@@ -37,10 +37,10 @@ library:",
			"     - lens",
			"-    - memory",
			"+    - ram",
		];
		const text = [
			"I prefer pnpm over npm in this repo.",
			...fenced,
			"The staging API lives at api.staging.internal:8443.",
			...trace,
			"Please keep commit messages in imperative mood.",
			...diff,
			"Pin rms-auth to the sha from the last release.",
		].join("\n");

		const { transcript } = prepareUserRetentionTranscript([{ role: "user", content: text }]);

		expect(transcript).toContain("I prefer pnpm over npm in this repo.");
		expect(transcript).toContain("The staging API lives at api.staging.internal:8443.");
		expect(transcript).toContain("Please keep commit messages in imperative mood.");
		expect(transcript).not.toContain("compute(");
		expect(transcript).not.toContain("at dispatch");
		expect(transcript).not.toContain("+    - ram");
		expect(transcript).toContain("Pin rms-auth to the sha from the last release.");
	});

	it("keeps short fenced snippets the user typed", () => {
		const text = "Use this command:\n```sh\nbun test --bail\n```\nafter every change.";
		const { transcript } = prepareUserRetentionTranscript([{ role: "user", content: text }]);
		expect(transcript).toContain("bun test --bail");
	});
});
