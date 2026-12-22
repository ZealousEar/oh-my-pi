/**
 * The transcript omp keeps for an external ACP agent, built from its session
 * updates: `<id>.jsonl` in the parent session's folder, where a native
 * subagent's is. `history://`, the Agent Hub and readers outside omp that watch
 * that folder see the agent work, and a scan after a restart finds it.
 */
import type { AssistantMessage, StopReason, TextContent, ToolCall, Usage } from "@oh-my-pi/pi-ai";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { ToolCall as AcpToolCall, Usage as AcpUsage } from "@oh-my-pi/pi-utils/acp";
import { EXTENSION_AGENT_ENTRY } from "../../registry/persisted-agents";
import { SESSION_EXIT_CUSTOM_TYPE, type SessionExitData } from "../../session/exit-diagnostics";
import { SessionManager } from "../../session/session-manager";
import type { SessionStorage } from "../../session/session-storage";
import { truncateMiddle } from "../../tools/streaming-output";

/** What one tool result keeps in the transcript; the agent's own harness holds the rest. */
const TOOL_RESULT_BYTES = 32 * 1024;

export interface AcpTranscriptOptions {
	file: string;
	parentSession: string;
	storage: SessionStorage | undefined;
	cwd: string;
	/** Agent definition name. */
	agent: string;
	/** Harness the agent runs in, such as `agy`. */
	provider: string;
}

export class AcpTranscript {
	/** The agent's model, once its session options are known. */
	model = "default";
	readonly #manager: SessionManager;
	readonly #provider: string;
	/** Names of the tool calls that have no result yet, by call id. */
	readonly #open = new Map<string, string>();
	#text = "";

	private constructor(manager: SessionManager, provider: string) {
		this.#manager = manager;
		this.#provider = provider;
	}

	/** Open the transcript; undefined (logged) when it cannot be written, which must not stop the run. */
	static async open(options: AcpTranscriptOptions): Promise<AcpTranscript | undefined> {
		try {
			const manager = await SessionManager.open(options.file, undefined, options.storage, {
				initialCwd: options.cwd,
				parentSession: options.parentSession,
				forkTrigger: "task",
				suppressBreadcrumb: true,
			});
			// Marks an agent without a local session, so a later scan does not offer to revive one.
			manager.appendCustomEntry(EXTENSION_AGENT_ENTRY, { agent: options.agent });
			// Written lazily until the first assistant message otherwise; readers watch the file from the start.
			await manager.ensureOnDisk();
			return new AcpTranscript(manager, options.provider);
		} catch (error) {
			logger.warn("ACP subagent transcript could not be opened", { file: options.file, error: String(error) });
			return undefined;
		}
	}

	user(text: string): void {
		this.#manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	}

	/** Message text; it is written with the tool call or turn end that follows it. */
	text(chunk: string): void {
		this.#text += chunk;
	}

	toolCall(call: AcpToolCall): void {
		// Prefixed: a bare `read` or `edit` would be drawn by omp's own tool of that name, whose arguments differ.
		const name = `${this.#provider}_${call.name ?? call.kind ?? "tool"}`;
		this.#open.set(call.toolCallId, name);
		this.#assistant("toolUse", {
			type: "toolCall",
			id: call.toolCallId,
			name,
			arguments: { title: call.title, ...(isRecord(call.rawInput) ? call.rawInput : {}) },
		});
	}

	toolResult(toolCallId: string, text: string, isError: boolean): void {
		const toolName = this.#open.get(toolCallId);
		if (toolName === undefined) return;
		this.#open.delete(toolCallId);
		this.#manager.appendMessage({
			role: "toolResult",
			toolCallId,
			toolName,
			content: [{ type: "text", text: truncateMiddle(text, { maxBytes: TOOL_RESULT_BYTES }).content }],
			isError,
			timestamp: Date.now(),
		});
	}

	/**
	 * Write what is left of the turn. A turn that did not complete also leaves the exit
	 * record of a native subagent: readers of the file must not take it for still working.
	 */
	turnEnd(end: { usage?: AcpUsage | null; error?: string; aborted?: boolean }): void {
		for (const id of this.#open.keys()) this.toolResult(id, end.error ?? "", end.error !== undefined);
		if (end.error === undefined) {
			this.#assistant("stop", undefined, end.usage);
			return;
		}
		this.#assistant(end.aborted ? "aborted" : "error", undefined, end.usage, end.error);
		this.#exit(end.error, end.aborted ? "signal" : "fatal");
	}

	/** Record that the agent is gone and close the file. Never rejects. */
	async close(reason: string): Promise<void> {
		try {
			this.#exit(reason, "normal");
			await this.#manager.close();
		} catch (error) {
			logger.warn("ACP subagent transcript close failed", { reason, error: String(error) });
		}
	}

	#exit(reason: string, kind: SessionExitData["kind"]): void {
		const data: SessionExitData = { reason, kind, recordedAt: new Date().toISOString() };
		this.#manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, data);
	}

	#assistant(stopReason: StopReason, call?: ToolCall, used?: AcpUsage | null, errorMessage?: string): void {
		const content: (TextContent | ToolCall)[] = [];
		if (this.#text.trim()) content.push({ type: "text", text: this.#text });
		this.#text = "";
		if (call) content.push(call);
		const input = used?.inputTokens ?? 0;
		const output = used?.outputTokens ?? 0;
		const usage: Usage = {
			input,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input + output,
			// The external agent bills it; omp has no price for it.
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const message: AssistantMessage = {
			role: "assistant",
			content,
			api: "acp",
			provider: this.#provider,
			model: this.model,
			usage,
			stopReason,
			...(errorMessage !== undefined ? { errorMessage } : {}),
			timestamp: Date.now(),
		};
		this.#manager.appendMessage(message);
	}
}
