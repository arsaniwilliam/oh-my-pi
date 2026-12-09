/**
 * Contract: a move the agent asks for mid-turn (`ctx.requestSessionMove`) lands once that turn ends, before input
 * queued during the turn starts the next one; a failed move reports why; an interrupted turn cancels it; hosts other
 * than the interactive TUI do not offer it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import type { MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import type { SessionMoveOutcome } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentMoveController } from "@oh-my-pi/pi-coding-agent/modes/controllers/agent-move-controller";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { createExtensionSession, createTestSession, disposeTestSessions, harnessDir } from "../../helpers/t-agent-session-7";

afterEach(disposeTestSessions);

function lastUserText(context: Context): string | undefined {
	const message = context.messages.findLast(entry => entry.role === "user");
	if (message?.role !== "user") return undefined;
	if (typeof message.content === "string") return message.content;
	return message.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

/**
 * A session in `source` whose first answer calls `move_session`; the tool asks the controller to move to `target`
 * and runs `duringTool` (a follow-up the user queues, the directory going away). `move` stands in for `/move`.
 */
async function setup(options: {
	finalAnswer: MockHandler;
	duringTool?: (target: string) => Promise<void>;
	move?: (controller: AgentMoveController, cwd: string) => Promise<boolean>;
}) {
	const source = harnessDir().join("source");
	const target = harnessDir().join("target");
	await fs.mkdir(source, { recursive: true });
	await fs.mkdir(target, { recursive: true });
	const moves: string[] = [];
	const followUpTurn = Promise.withResolvers<{ moves: string[]; prompt: string | undefined }>();
	let outcome: Promise<SessionMoveOutcome> | undefined;
	const tool: AgentTool = {
		name: "move_session",
		label: "Move session",
		description: "Move the session",
		parameters: type({}),
		execute: async () => {
			outcome = controller.request(target);
			await options.duringTool?.(target);
			return { content: [{ type: "text", text: "Move queued." }], details: undefined };
		},
	};
	const { session } = createTestSession({
		sessionManager: SessionManager.inMemory(source),
		tools: [tool],
		responses: [
			{ content: [{ type: "toolCall", name: "move_session", arguments: {} }] },
			options.finalAnswer,
			context => {
				followUpTurn.resolve({ moves: [...moves], prompt: lastUserText(context) });
				return { content: ["On it."] };
			},
		],
	});
	const controller = new AgentMoveController({ session, vibeModeEnabled: false }, async cwd => {
		moves.push(cwd);
		return options.move ? options.move(controller, cwd) : true;
	});
	const outcomeOf = (): Promise<SessionMoveOutcome> => {
		if (!outcome) throw new Error("move_session never ran");
		return outcome;
	};
	return { session, controller, source, target, moves, followUpTurn: followUpTurn.promise, outcomeOf };
}

describe("AgentMoveController", () => {
	it("moves once the turn ends, before a follow-up queued during that turn starts the next one", async () => {
		const h = await setup({
			finalAnswer: { content: ["Ending my turn."] },
			duringTool: async () => {
				await h.session.followUp("after the move");
			},
		});
		await h.session.prompt("move there");

		expect(await h.outcomeOf()).toEqual({ status: "moved", fromCwd: h.source, cwd: h.target });
		// The follow-up's turn starts only after the move, and it carries the follow-up.
		expect(await h.followUpTurn).toEqual({ moves: [h.target], prompt: "after the move" });
		expect(h.controller.pending).toBe(false);
	});

	it("reports the error a refused move showed, then lets the queued follow-up run", async () => {
		const h = await setup({
			finalAnswer: { content: ["Ending my turn."] },
			duringTool: async () => {
				await h.session.followUp("after the move");
			},
			move: async controller => {
				controller.noteError("Move failed: destination session directory is read-only");
				return false;
			},
		});
		await h.session.prompt("move there");

		expect(await h.outcomeOf()).toEqual({
			status: "failed",
			error: "Move failed: destination session directory is read-only",
		});
		expect(await h.followUpTurn).toEqual({ moves: [h.target], prompt: "after the move" });
	});

	it("fails without moving when the directory is gone by the end of the turn", async () => {
		const h = await setup({
			finalAnswer: { content: ["Ending my turn."] },
			duringTool: target => fs.rm(target, { recursive: true }),
		});
		await h.session.prompt("move there");

		expect(await h.outcomeOf()).toEqual({ status: "failed", error: `${h.target} is not an existing directory` });
		expect(h.moves).toEqual([]);
	});

	it("cancels the move when the user interrupts the turn that asked for it", async () => {
		const answering = Promise.withResolvers<void>();
		const h = await setup({
			finalAnswer: () => {
				answering.resolve();
				return { content: ["Ending my turn."], delayMs: 60_000 };
			},
		});
		const prompt = h.session.prompt("move there");
		await answering.promise;
		await h.session.abort({ reason: USER_INTERRUPT_LABEL });
		await prompt;

		expect(await h.outcomeOf()).toEqual({ status: "cancelled" });
		expect(h.moves).toEqual([]);
		expect(h.controller.pending).toBe(false);
	});

	it("is not offered to extensions outside the interactive TUI", async () => {
		let offered: boolean | undefined;
		const { session } = await createExtensionSession(pi => {
			pi.on("session_start", (_event, ctx) => {
				offered = ctx.requestSessionMove !== undefined;
			});
		});
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });

		expect(offered).toBe(false);
	});
});
