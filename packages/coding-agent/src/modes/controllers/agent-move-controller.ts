import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type AgentContext, type AgentMessage, TERMINAL_TOOL_RESULT_ABORT_REASON } from "@oh-my-pi/pi-agent-core";
import { errorMessage } from "@oh-my-pi/pi-utils";
import type { SessionMoveOutcome } from "../../extensibility/extensions/types";
import type { AgentSession } from "../../session/agent-session";

/** What the controller reads from interactive mode. */
export interface AgentMoveHost {
	readonly session: AgentSession;
	readonly vibeModeEnabled: boolean;
}

interface PendingMove {
	readonly cwd: string;
	/** The loop's live context, from the latest model call since the request: its tail says where the loop stands. */
	context: AgentContext | undefined;
	/** This controller ended the run at its stop boundary. */
	cut: boolean;
	/** The move itself has started; later loop ends no longer concern it. */
	started: boolean;
	settle(outcome: SessionMoveOutcome): void;
}

const failed = (error: string): SessionMoveOutcome => ({ status: "failed", error });

/**
 * Whether the loop stands at a stop boundary: the model's latest answer called no tools, so the run would end
 * here but for queued input. A dequeue after a tool batch has a tool result last instead.
 */
function atStopBoundary(context: AgentContext | undefined): boolean {
	const last = context?.messages.at(-1);
	return (
		last?.role === "assistant" &&
		(last.stopReason === "stop" || last.stopReason === "length") &&
		last.stopDetails?.type !== "pause_turn" &&
		!last.content.some(block => block.type === "toolCall")
	);
}

/**
 * The move an agent asks for mid-turn (`ExtensionContext.requestSessionMove`): `/move <cwd>` without its prompts,
 * applied once that turn ends and before anything starts the next one.
 *
 * Steers and follow-ups queued while the turn ran would start the next turn inside the same run, in the old
 * directory: the agent loop takes them at its stop boundary. So when the loop is about to dequeue them there, the
 * run is ended instead and they stay queued. Queue drains and IRC wake turns hold from the request until the move
 * settles; loop iterations and goal continuations hold while {@link pending} is true. A run that ends aborted
 * (Esc, a session switch) cancels the move.
 */
export class AgentMoveController {
	readonly #host: AgentMoveHost;
	readonly #move: (cwd: string) => Promise<boolean>;
	#pending: PendingMove | undefined;
	#shownErrors: string[] | undefined;

	/** `move` relocates to an existing directory like `/move`, true once the session lives there. */
	constructor(host: AgentMoveHost, move: (cwd: string) => Promise<boolean>) {
		this.#host = host;
		this.#move = move;
	}

	/** A requested move has not settled yet. */
	get pending(): boolean {
		return this.#pending !== undefined;
	}

	/** An error the UI showed; while a move runs it is collected for that move's failure. */
	noteError(message: string): void {
		this.#shownErrors?.push(message);
	}

	/** Queue the move to the absolute directory `cwd` for the end of the running turn, or run it now when idle. */
	request(cwd: string): Promise<SessionMoveOutcome> {
		if (!path.isAbsolute(cwd)) return Promise.resolve(failed(`${cwd} is not an absolute path`));
		if (this.#pending) return Promise.resolve(failed(`a move to ${this.#pending.cwd} is already queued`));
		const session = this.#host.session;
		const agent = session.agent;
		const outcome = Promise.withResolvers<SessionMoveOutcome>();
		const drainHold = Promise.withResolvers<void>();
		const pending: PendingMove = {
			cwd: path.resolve(cwd),
			context: undefined,
			cut: false,
			started: false,
			settle: result => {
				if (this.#pending !== pending) return;
				this.#pending = undefined;
				for (const detach of detachers) detach();
				outcome.resolve(result);
				drainHold.resolve();
			},
		};
		const detachers = [
			agent.addBeforeModelCallHook((_signal, context) => {
				pending.context = context;
			}),
			agent.addBeforeQueuedMessageDequeueHook(() => {
				if (pending.cut || !atStopBoundary(pending.context)) return;
				pending.cut = true;
				agent.abort(TERMINAL_TOOL_RESULT_ABORT_REASON);
			}),
			agent.subscribe(event => {
				if (event.type === "agent_end") this.#loopEnded(pending, event.messages);
			}),
		];
		this.#pending = pending;
		void session.withQueueDrainPaused(() => drainHold.promise);
		if (!session.isStreaming) void this.#run(pending);
		return outcome.promise;
	}

	#loopEnded(pending: PendingMove, messages: AgentMessage[]): void {
		if (pending.started) return;
		const answer = messages.findLast(message => message.role === "assistant");
		if (!pending.cut && answer?.role === "assistant" && answer.stopReason === "aborted") {
			pending.settle({ status: "cancelled" });
			return;
		}
		void this.#run(pending);
	}

	async #run(pending: PendingMove): Promise<void> {
		pending.started = true;
		let outcome: SessionMoveOutcome;
		try {
			await this.#host.session.waitForIdle();
			outcome = await this.#relocate(pending.cwd);
		} catch (error) {
			outcome = failed(errorMessage(error));
		}
		pending.settle(outcome);
	}

	async #relocate(cwd: string): Promise<SessionMoveOutcome> {
		const fromCwd = this.#host.session.sessionManager.getCwd();
		if (path.resolve(fromCwd) === cwd) return failed(`the session already runs in ${cwd}`);
		let isDirectory: boolean;
		try {
			isDirectory = (await fs.stat(cwd)).isDirectory();
		} catch {
			isDirectory = false;
		}
		if (!isDirectory) return failed(`${cwd} is not an existing directory`);
		if (this.#host.vibeModeEnabled) return failed("vibe mode is on; exit it first");
		const errors: string[] = [];
		this.#shownErrors = errors;
		try {
			if (await this.#move(cwd)) return { status: "moved", fromCwd, cwd };
		} finally {
			this.#shownErrors = undefined;
		}
		return failed(errors.join("\n") || `the session did not move to ${cwd}`);
	}
}
