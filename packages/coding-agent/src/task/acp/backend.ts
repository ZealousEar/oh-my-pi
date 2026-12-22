/**
 * Runs one subagent as an external Agent Client Protocol agent.
 *
 * omp is the ACP client: it spawns the agent's own unmodified binary, opens a
 * session, sends the assignment as a prompt turn, and returns the agent's
 * final message. The process and session then stay up, and each message sent
 * to the agent is a further prompt turn on that session. The agent keeps its
 * own model, system prompt, tools, login and permission settings; omp
 * contributes the brief and, over a loopback MCP server, the parent session's
 * tools. Everything the run could not carry over from a native subagent is
 * listed in the result's `stderr`.
 */
import path from "node:path";
import { isRecord, logger, postmortem, prompt, VERSION } from "@oh-my-pi/pi-utils";
import {
	type Client,
	ClientSideConnection,
	type ContentBlock,
	type InitializeResponse,
	ndJsonStream,
	type NewSessionResponse,
	type PromptResponse,
	type SessionConfigOption,
	type SessionUpdate,
	type ToolCallUpdate,
} from "@oh-my-pi/pi-utils/acp";
import type { Subprocess } from "bun";
import type { AgentProgress, SingleResult } from "../task-details";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON, AsyncJobError } from "../../async/job-manager";
import { IrcBus } from "../../irc/bus";
import { type IrcMessage, OPERATOR_SENDER_ID } from "../../irc/irc-types";
import { TextTap } from "../../job-widgets/text-tap";
import { TOOLS_SOURCE_ID } from "../../job-widgets/types";
import acpSubagentFollowUpTemplate from "../../prompts/system/acp-subagent-follow-up.md" with { type: "text" };
import acpSubagentPromptTemplate from "../../prompts/system/acp-subagent-prompt.md" with { type: "text" };
import { type AgentRef, AgentRegistry, type AgentRegistryApi, type RegistryEvent } from "../../registry/agent-registry";
import type { ToolSession } from "../../tools";
import type { ExecutorOptions, SubagentToolResult, WakeJobUpdate } from "../executor";
import { formatTaskResultSummary } from "../result-summary";
import { cfgTaskAgentIdleTtlMs, cfgTaskMaxIdleAgents, cfgTaskMaxRuntimeMs } from "../settings";
import type { AcpAgentBackend } from "../types";
import {
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	type SubagentRunEnd,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../session-observer-registry";
import { appendToolResult, createTaskWidgetInputs, TOOLS_SOURCE_LABEL } from "../widget-inputs";
import { emitSubagentFrame } from "../../utils/event-bus";
import { type AcpToolBridge, startAcpToolBridge } from "./tool-bridge";
import { AcpTranscript } from "./transcript";

/** How long a cancelled turn and an exiting process each get before the next, harder step. */
const SHUTDOWN_GRACE_MS = 3_000;
const STDERR_TAIL_CHARS = 4_000;
const PREVIEW_CHARS = 200;
const PROGRESS_INTERVAL_MS = 200;

/** `signal` and `timeout` end one turn; `kill` and `shutdown` end the agent. */
type StopCause = "signal" | "timeout" | "kill" | "shutdown";

class AcpRunStopped extends Error {
	constructor(readonly stopCause: StopCause) {
		super(stopCause === "timeout" ? "Subagent runtime limit exceeded" : "Cancelled");
	}
}

function preview(value: unknown): string {
	if (value === undefined || value === null) return "";
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

function blockText(block: ContentBlock): string {
	return block.type === "text" ? block.text : "";
}

function toolResultText(update: ToolCallUpdate): string {
	const parts: string[] = [];
	for (const item of update.content ?? []) {
		if (item.type === "content") parts.push(blockText(item.content));
	}
	return parts.join("") || preview(update.rawOutput);
}

/** Folds the agent's session updates into the current turn's progress and final answer. */
class AcpRunTracker {
	readonly progress: AgentProgress;
	/** Where the current turn reports: the spawn's callbacks first, each follow-up turn's job after. */
	sink: {
		onProgress?: (progress: AgentProgress) => void;
		onToolResult?: (result: SubagentToolResult) => void;
	} = {};
	/** Kept across turns, once it is open. */
	transcript: AcpTranscript | undefined;
	readonly #publish: (progress: AgentProgress) => void;
	#startedAt = 0;
	/** Message text since the last tool call; the last non-empty one is the result. */
	#segment = "";
	#answer = "";
	#activeTools = new Map<string, { tool: string; args: string }>();
	#lastEmit = 0;

	/** `publish` gets every progress snapshot, whichever turn's sink takes it too. */
	constructor(options: ExecutorOptions, publish: (progress: AgentProgress) => void) {
		this.#publish = publish;
		this.progress = {
			index: options.index,
			id: options.id,
			agent: options.agent.name,
			agentSource: options.agent.source,
			status: "pending",
			task: options.task,
			...(options.assignment ? { assignment: options.assignment } : {}),
			...(options.description ? { description: options.description } : {}),
			recentTools: [],
			recentOutput: [],
			toolCount: 0,
			requests: 0,
			tokens: 0,
			cost: 0,
			durationMs: 0,
		};
	}

	get answer(): string {
		return (this.#segment.trim() || this.#answer).trim();
	}

	/** Start a turn: its counters, output and answer are its own; context size and cost carry on. */
	beginTurn(task: string, startedAt: number): void {
		this.#startedAt = startedAt;
		this.#segment = "";
		this.#answer = "";
		this.#activeTools.clear();
		const progress = this.progress;
		progress.status = "pending";
		progress.task = task;
		progress.recentTools = [];
		progress.recentOutput = [];
		progress.toolCount = 0;
		progress.requests = 0;
		progress.tokens = 0;
		progress.durationMs = 0;
		progress.currentTool = undefined;
		progress.currentToolArgs = undefined;
		progress.currentToolStartMs = undefined;
	}

	emit(status?: AgentProgress["status"]): void {
		if (status) this.progress.status = status;
		this.progress.durationMs = Date.now() - this.#startedAt;
		this.#lastEmit = Date.now();
		const snapshot: AgentProgress = {
			...this.progress,
			recentTools: this.progress.recentTools.slice(),
			recentOutput: this.progress.recentOutput.slice(),
		};
		this.sink.onProgress?.(snapshot);
		this.#publish(snapshot);
	}

	apply(update: SessionUpdate): void {
		switch (update.sessionUpdate) {
			case "agent_message_chunk": {
				const text = blockText(update.content);
				this.#segment += text;
				this.transcript?.text(text);
				this.progress.recentOutput = this.#segment.split("\n").filter(Boolean).slice(-8).reverse();
				if (Date.now() - this.#lastEmit >= PROGRESS_INTERVAL_MS) this.emit();
				return;
			}
			case "tool_call": {
				if (this.#segment.trim()) this.#answer = this.#segment;
				this.#segment = "";
				const tool = update.name ?? update.title;
				const args = preview(update.rawInput);
				this.#activeTools.set(update.toolCallId, { tool, args });
				this.transcript?.toolCall(update);
				this.progress.toolCount++;
				this.progress.currentTool = tool;
				this.progress.currentToolArgs = args;
				this.progress.currentToolStartMs = Date.now();
				this.emit();
				if (update.status === "completed" || update.status === "failed") this.#finishTool(update);
				return;
			}
			case "tool_call_update": {
				const active = this.#activeTools.get(update.toolCallId);
				if (active && update.rawInput !== undefined) active.args = preview(update.rawInput);
				if (update.status === "completed" || update.status === "failed") this.#finishTool(update);
				return;
			}
			case "usage_update": {
				this.progress.contextTokens = update.used;
				this.progress.contextWindow = update.size;
				if (update.cost?.currency === "USD") this.progress.cost = update.cost.amount;
				return;
			}
			default:
				return;
		}
	}

	#finishTool(update: ToolCallUpdate): void {
		const finished = this.#activeTools.get(update.toolCallId);
		if (!finished) return;
		this.#activeTools.delete(update.toolCallId);
		const isError = update.status === "failed";
		this.progress.recentTools.unshift({ tool: finished.tool, args: finished.args, isError, endMs: Date.now() });
		if (this.progress.recentTools.length > 5) this.progress.recentTools.pop();
		this.progress.currentTool = undefined;
		this.progress.currentToolArgs = undefined;
		this.progress.currentToolStartMs = undefined;
		const text = toolResultText(update);
		this.transcript?.toolResult(update.toolCallId, text, isError);
		this.sink.onToolResult?.({ tool: finished.tool, text, isError });
		this.emit();
	}
}

async function readTail(stream: ReadableStream<Uint8Array>, sink: { text: string }): Promise<void> {
	const decoder = new TextDecoder();
	for await (const chunk of stream) {
		sink.text = (sink.text + decoder.decode(chunk, { stream: true })).slice(-STDERR_TAIL_CHARS);
	}
}

/**
 * Apply the definition's `acp` settings to the session: the model first, since
 * the other options an agent offers can depend on it, then `acp.config`, then
 * the thinking level. A spawn's own `model`/`effort` win over `config`. An id
 * or value the agent does not advertise fails the run: silently keeping the
 * agent's default would report work from a model nobody asked for.
 */
async function applySessionConfig(
	connection: ClientSideConnection,
	sessionId: string,
	advertised: SessionConfigOption[],
	backend: AcpAgentBackend,
): Promise<SessionConfigOption[]> {
	let current = advertised;
	const set = async (option: SessionConfigOption | undefined, configId: string, value: string | boolean) => {
		if (!option) {
			const ids = current.map(entry => entry.id).join(", ") || "none";
			throw new Error(`The agent has no session option "${configId}" (available: ${ids})`);
		}
		if (option.type === "select" && !option.options.some(entry => entry.value === value)) {
			const values = option.options.map(entry => entry.value).join(", ");
			throw new Error(`Session option "${option.id}" does not accept "${value}" (available: ${values})`);
		}
		if (option.currentValue === value) return;
		current = (await connection.setSessionConfigOption({ sessionId, configId: option.id, value })).configOptions;
	};
	const inCategory = (category: string) => current.find(entry => entry.category === category);
	const config = { ...backend.config };
	const modelOption = inCategory("model");
	if (backend.model !== undefined) {
		await set(modelOption, "model", backend.model);
		if (modelOption) delete config[modelOption.id];
	} else if (modelOption && config[modelOption.id] !== undefined) {
		await set(modelOption, modelOption.id, config[modelOption.id]!);
		delete config[modelOption.id];
	}
	if (backend.effort !== undefined) {
		const effortOption = inCategory("thought_level");
		if (effortOption) delete config[effortOption.id];
	}
	for (const [configId, value] of Object.entries(config)) {
		await set(
			current.find(entry => entry.id === configId),
			configId,
			value,
		);
	}
	if (backend.effort !== undefined) await set(inCategory("thought_level"), "thought_level", backend.effort);
	return current;
}

/** Every agent that still holds a process, a queued turn or a resumable session. */
const LIVE = new Set<AcpSubagent>();
let exitHookInstalled = false;

/** Shut down every external ACP agent this process still holds; resolves once their processes are gone. */
export async function shutdownAcpSubagents(): Promise<void> {
	await Promise.all([...LIVE].map(agent => agent.close("omp shut it down")));
}

interface AcpLink {
	child: Subprocess<"pipe", "pipe", "pipe">;
	connection: ClientSideConnection;
	bridge: AcpToolBridge | undefined;
	exited: boolean;
}

interface TurnOutcome {
	usage?: PromptResponse["usage"];
	exitCode: number;
	error?: string;
	aborted?: StopCause;
}

/**
 * One external agent across its turns. The first turn is the spawn's own run;
 * later ones start from a message and settle as `task` jobs of the parent.
 *
 * - `running`: a turn is in flight (or about to be); messages queue for the next one.
 * - `idle`: process and session are kept; a message starts a turn.
 * - `asleep`: the process was shut down but the agent can resume the session; a message restarts it.
 * - `closed`: gone for good; a message fails with the reason.
 */
class AcpSubagent {
	readonly #backend: AcpAgentBackend;
	readonly #executable: string;
	readonly #options: ExecutorOptions;
	readonly #session: ToolSession;
	readonly #id: string;
	readonly #commandLine: string;
	/** Where the agent works: the isolated checkout of an isolated run, else the caller's cwd. */
	readonly #cwd: string;
	/**
	 * Whether messages can start further turns. An isolated run takes one turn: its
	 * checkout is captured, merged and removed as soon as the run settles.
	 */
	readonly #keepAlive: boolean;
	/** Where the transcript goes; null for a parent session that is not saved. */
	readonly #sessionFile: string | null;
	readonly #registry: AgentRegistryApi;
	readonly #tracker: AcpRunTracker;
	readonly #notes: string[] = [];
	readonly #stderrTail = { text: "" };
	readonly #queue: IrcMessage[] = [];
	readonly #detach: Array<() => void> = [];
	readonly #parentGeneration: number | undefined;
	#phase: "running" | "idle" | "asleep" | "closed" = "running";
	#closedReason = "";
	#closing: Promise<void> | undefined;
	#ref: AgentRef | undefined;
	#link: AcpLink | undefined;
	#sessionId: string | undefined;
	#agentInfo: InitializeResponse["agentInfo"];
	#configOptions: SessionConfigOption[] = [];
	#lentTools: string[] | undefined;
	#resume: "resume" | "load" | undefined;
	/** A loaded session replays its history as updates; none of it belongs to a turn. */
	#replaying = false;
	#toolAbort = new AbortController();
	#stopTurn: ((cause: StopCause | Error) => void) | undefined;
	#turnSettled: Promise<void> = Promise.resolve();
	#idleTimer: NodeJS.Timeout | undefined;
	#idleSince = 0;
	#outputPath: string | undefined;
	#totals = { tokens: 0, requests: 0, tools: 0, activeMs: 0 };
	/** Turns started so far. */
	#turns = 0;

	constructor(args: { backend: AcpAgentBackend; executable: string; options: ExecutorOptions; session: ToolSession }) {
		this.#backend = args.backend;
		this.#executable = args.executable;
		this.#options = args.options;
		this.#session = args.session;
		this.#id = args.options.id;
		this.#commandLine = [args.backend.command, ...args.backend.args].join(" ");
		this.#cwd = args.options.worktree ?? args.options.cwd;
		this.#keepAlive = args.options.keepAlive !== false && args.options.worktree === undefined;
		this.#registry = args.session.agentRegistry ?? AgentRegistry.global();
		this.#sessionFile =
			args.options.sessionFile && args.options.artifactsDir
				? path.join(args.options.artifactsDir, `${args.options.id}.jsonl`)
				: null;
		this.#tracker = new AcpRunTracker(args.options, progress => this.#publishProgress(progress));
		const parentId = args.options.parentAgentId;
		this.#parentGeneration = parentId ? this.#registry.get(parentId)?.generation : undefined;
	}

	/** Run the spawn's assignment as the first turn. */
	async start(): Promise<SingleResult> {
		const options = this.#options;
		const backend = this.#backend;
		if (options.signal?.aborted) {
			this.#phase = "closed";
			const result = this.#result({ exitCode: 1, aborted: "signal" }, Date.now());
			result.abortReason = "Cancelled before start";
			return result;
		}
		if (this.#blocked(backend.model, backend.effort)) {
			this.#phase = "closed";
			return this.#result(
				{ exitCode: 1, error: `Agent policy blocks ${backend.model}:${backend.effort}` },
				Date.now(),
			);
		}
		// An isolated run is listed while it works, and its transcript stays readable afterwards.
		if ((this.#keepAlive || options.worktree !== undefined) && !this.#register()) {
			this.#phase = "closed";
			return this.#result({ exitCode: 1, error: `Agent id "${this.#id}" is already in use` }, Date.now());
		}
		LIVE.add(this);
		if (!exitHookInstalled) {
			exitHookInstalled = true;
			postmortem.register("acp-subagents", () => shutdownAcpSubagents(), { exitOnly: true });
		}
		this.#tracker.sink = { onProgress: options.onProgress, onToolResult: options.onToolResult };
		return this.#turn({
			task: options.task,
			signal: options.signal,
			render: () => {
				const model = this.#configOptions.find(option => option.category === "model")?.currentValue;
				const modelPrompt = typeof model === "string" ? backend.prompts?.[model] : undefined;
				return prompt.render(acpSubagentPromptTemplate, {
					systemPrompt: [options.agent.systemPrompt.trim(), modelPrompt?.trim()].filter(Boolean).join("\n\n"),
					worktree: options.worktree,
					context: options.context,
					task: options.task,
				});
			},
		});
	}

	/**
	 * End the agent for good: cancel a running turn, close stdin, and kill the
	 * process if it outlives the grace. Later messages fail with `reason`.
	 */
	close(reason: string, options: { unregister?: boolean } = {}): Promise<void> {
		return this.#end(reason, options, true);
	}

	/** {@link close}; a turn that ends the agent itself passes `awaitTurn: false`, since it is that turn. */
	#end(reason: string, options: { unregister?: boolean }, awaitTurn: boolean): Promise<void> {
		this.#closing ??= (async () => {
			this.#phase = "closed";
			this.#closedReason = reason;
			clearTimeout(this.#idleTimer);
			if (awaitTurn) {
				this.#stopTurn?.("kill");
				await this.#turnSettled;
			}
			await this.#disconnect();
			await this.#tracker.transcript?.close(reason);
			this.#tracker.transcript = undefined;
			const ref = this.#ref;
			if (ref && this.#ownsRef()) {
				if (options.unregister) this.#registry.unregister(this.#id, ref);
				else if (ref.status !== "aborted") this.#registry.setStatus(this.#id, "parked", ref);
			}
			// The receiver stays for a ref that is still listed, so a late message gets the reason
			// instead of a revival error about a transcript this agent never had.
			if (!this.#ownsRef()) this.#release();
			LIVE.delete(this);
		})();
		return this.#closing;
	}

	#blocked(model: unknown, effort: unknown): boolean {
		return this.#backend.blockedEfforts?.some(pair => pair.model === model && pair.effort === effort) === true;
	}

	#ownsRef(): boolean {
		return this.#ref !== undefined && this.#registry.get(this.#id) === this.#ref;
	}

	#release(): void {
		for (const detach of this.#detach.splice(0)) detach();
	}

	/** List the agent in the registry and take its messages; false when the id is taken. */
	#register(): boolean {
		const options = this.#options;
		const ref = this.#registry.registerIfAvailable(
			{
				id: this.#id,
				displayName: this.#id,
				kind: "sub",
				parentId: options.parentAgentId,
				parentSessionKey: options.parentSessionKey,
				session: null,
				sessionFile: this.#sessionFile,
				sessionStorage: this.#sessionFile ? options.sessionStorage : undefined,
				status: "running",
				activity: options.description,
				history: { agent: options.agent.name },
				runsElsewhere: true,
			},
			null,
		);
		if (!ref) return false;
		const bus = IrcBus.global();
		try {
			this.#detach.push(bus.attachReceiver(this.#id, message => this.#receive(message)));
		} catch {
			this.#registry.unregister(this.#id, ref);
			return false;
		}
		this.#ref = ref;
		this.#detach.push(this.#registry.onChange(event => this.#onRegistryChange(event)));
		// Messages sent between the spawn and this point were held for the agent.
		if (this.#keepAlive) {
			for (let held = bus.take(this.#id); held; held = bus.take(this.#id)) this.#queue.push(held);
		}
		return true;
	}

	/** Whether this turn runs detached: a follow-up always does, the first one as it was spawned. */
	#detached(): boolean | undefined {
		return this.#turns > 1 ? true : this.#options.detached;
	}

	#publishProgress(progress: AgentProgress): void {
		const options = this.#options;
		const payload: SubagentProgressPayload = {
			index: options.index,
			agent: options.agent.name,
			agentSource: options.agent.source,
			task: progress.task,
			parentToolCallId: options.parentToolCallId,
			detached: this.#detached(),
			assignment: options.assignment,
			progress,
			sessionFile: this.#sessionFile ?? undefined,
		};
		emitSubagentFrame(options.eventBus, options.subagentEventBus, TASK_SUBAGENT_PROGRESS_CHANNEL, payload);
	}

	#publishLifecycle(status: SubagentLifecyclePayload["status"]): void {
		const options = this.#options;
		const payload: SubagentLifecyclePayload = {
			id: this.#id,
			agent: options.agent.name,
			agentSource: options.agent.source,
			description: options.description,
			status,
			sessionFile: this.#sessionFile ?? undefined,
			parentToolCallId: options.parentToolCallId,
			index: options.index,
			detached: this.#detached(),
		};
		emitSubagentFrame(options.eventBus, options.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload);
	}

	async #openTranscript(): Promise<void> {
		const options = this.#options;
		if (!this.#sessionFile || !options.sessionFile) return;
		this.#tracker.transcript = await AcpTranscript.open({
			file: this.#sessionFile,
			parentSession: options.sessionFile,
			storage: options.sessionStorage,
			cwd: this.#cwd,
			agent: options.agent.name,
			provider: path.basename(this.#backend.command),
		});
	}

	#onRegistryChange(event: RegistryEvent): void {
		if (this.#closing) return;
		const ref = this.#ref;
		if (!ref) return;
		if (event.ref.id === this.#id) {
			// A kill tombstones the ref (`aborted`) or removes it; a replacement means the id moved on.
			const gone = event.ref !== ref || event.type === "removed" || event.ref.status === "aborted";
			if (gone) void this.close("it was killed");
			return;
		}
		const parentId = this.#options.parentAgentId;
		if (parentId === undefined || event.ref.id !== parentId) return;
		const parentGone =
			event.type === "removed" ||
			event.ref.status === "aborted" ||
			(this.#parentGeneration !== undefined && event.ref.generation !== this.#parentGeneration);
		if (parentGone) void this.close("its parent session ended", { unregister: true });
	}

	/** The bus receiver: a throw reaches the sender as a failed delivery. */
	async #receive(message: IrcMessage): Promise<void> {
		if (message.broadcast) {
			throw new Error(`Agent "${this.#id}" is an external ACP agent and only takes direct messages.`);
		}
		switch (this.#phase) {
			case "closed":
				throw new Error(
					`Agent "${this.#id}" cannot take messages: ${this.#closedReason || "its external ACP process is gone"}. Spawn a new agent to continue.`,
				);
			case "running":
				if (!this.#keepAlive) {
					throw new Error(`Agent "${this.#id}" runs isolated: it takes one turn and no messages.`);
				}
				this.#queue.push(message);
				return;
			default:
				this.#startTurn([message]);
		}
	}

	/** Start a follow-up turn for `messages`; throws (phase unchanged) when its job cannot be registered. */
	#startTurn(messages: IrcMessage[]): void {
		const manager = this.#session.asyncJobManager;
		const ownerId = this.#options.parentAgentId;
		const id = this.#id;
		const previous = this.#phase;
		clearTimeout(this.#idleTimer);
		this.#phase = "running";
		const task = messages.map(message => message.body).join("\n\n");
		const run = async (signal: AbortSignal | undefined, viaJob: boolean): Promise<SingleResult> => {
			const result = await this.#turn({
				task,
				signal,
				render: () => prompt.render(acpSubagentFollowUpTemplate, { messages }),
			});
			await this.#relay(messages, result, viaJob ? ownerId : undefined);
			return result;
		};
		if (!manager || !ownerId) {
			this.#tracker.sink = {};
			if (this.#ref) this.#registry.setStatus(id, "running", this.#ref);
			void run(undefined, false).catch(error => {
				logger.warn("ACP follow-up turn failed", {
					id,
					error: error instanceof Error ? error.message : String(error),
				});
			});
			return;
		}
		const tools = new TextTap(TOOLS_SOURCE_ID, TOOLS_SOURCE_LABEL);
		const progress = this.#tracker.progress;
		const report = (jobId: string, state: WakeJobUpdate["state"], text: string): void => {
			try {
				this.#options.onWakeJob?.({ jobId, state, text, progress });
			} catch (error) {
				logger.warn("ACP follow-up job report failed", {
					id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		};
		try {
			manager.register(
				"task",
				id,
				async ({ jobId, signal, reportProgress }) => {
					const runningText = `Running background task ${id}...`;
					report(jobId, "running", runningText);
					this.#tracker.sink = {
						onProgress: snapshot => {
							void reportProgress(runningText, { progress: [snapshot] }).catch(() => {});
							report(jobId, "running", runningText);
						},
						onToolResult: result => appendToolResult(tools, result),
					};
					const result = await run(signal, true);
					const text = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });
					const failed = result.aborted === true || result.exitCode !== 0;
					report(jobId, failed ? "failed" : "completed", text);
					if (failed) throw new AsyncJobError(text);
					return { text, agentOutputPublished: result.outputPath !== undefined };
				},
				{
					id,
					agentId: id,
					ownerId,
					widgetInputs: createTaskWidgetInputs({ manager, agentId: id, tools: () => tools, progress }),
				},
			);
		} catch (error) {
			this.#phase = previous;
			if (previous === "idle") this.#armIdleTimer();
			throw error;
		}
		if (this.#ref) this.#registry.setStatus(id, "running", this.#ref);
	}

	/** Send a turn's answer to the peers that asked; `covered` already gets it as the turn's job result. */
	async #relay(messages: IrcMessage[], result: SingleResult, covered: string | undefined): Promise<void> {
		const recipients = new Set<string>();
		for (const message of messages) {
			if (message.wakeRelay || message.progress) continue;
			if (message.from !== OPERATOR_SENDER_ID && message.from !== covered) recipients.add(message.from);
		}
		if (recipients.size === 0) return;
		const failed = result.aborted === true || result.exitCode !== 0;
		const body = failed
			? `${this.#id} did not finish its turn: ${result.abortReason ?? result.error ?? "unknown error"}`
			: result.output;
		for (const to of recipients) {
			try {
				await IrcBus.global().send({ from: this.#id, to, body, wakeRelay: true });
			} catch (error) {
				logger.warn("ACP follow-up relay failed", {
					id: this.#id,
					to,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	/** One prompt turn, from (re)connect to the phase the agent is left in. */
	async #turn(turn: { task: string; signal: AbortSignal | undefined; render: () => string }): Promise<SingleResult> {
		const settled = Promise.withResolvers<void>();
		this.#turnSettled = settled.promise;
		const startedAt = Date.now();
		this.#turns++;
		this.#tracker.beginTurn(turn.task, startedAt);
		let status: SubagentRunEnd = "failed";
		this.#publishLifecycle("started");
		try {
			if (this.#turns === 1) await this.#openTranscript();
			this.#tracker.transcript?.user(turn.task);
			const outcome = await this.#exchange(turn);
			this.#tracker.transcript?.turnEnd({
				usage: outcome.usage,
				...(outcome.exitCode === 0 ? {} : { error: outcome.error ?? "The turn failed" }),
				aborted: outcome.aborted !== undefined,
			});
			this.#totals.tokens += this.#tracker.progress.tokens;
			this.#totals.requests += this.#tracker.progress.requests;
			this.#totals.tools += this.#tracker.progress.toolCount;
			this.#totals.activeMs += Date.now() - startedAt;
			await this.#afterExchange(outcome);
			const result = this.#result(outcome, startedAt);
			if (outcome.exitCode === 0 && this.#options.artifactsDir) {
				result.outputPath = path.join(this.#options.artifactsDir, `${this.#id}.md`);
				await Bun.write(result.outputPath, result.output);
				this.#outputPath = result.outputPath;
			}
			this.#recordHistory(result);
			status = outcome.aborted ? "aborted" : outcome.exitCode === 0 ? "completed" : "failed";
			this.#tracker.emit(status);
			return result;
		} finally {
			this.#publishLifecycle(status);
			settled.resolve();
			// Messages that arrived mid-turn become the next turn, once this one's result is on its way.
			if (this.#phase === "running" && !this.#closing) queueMicrotask(() => this.#drainQueue());
		}
	}

	#drainQueue(): void {
		if (this.#phase !== "running" || this.#closing) return;
		const messages = this.#queue.splice(0);
		if (messages.length === 0) {
			this.#goIdle();
			return;
		}
		// The previous turn has ended, so a failed start is retried from `idle` by the next message.
		this.#phase = "idle";
		try {
			this.#startTurn(messages);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			logger.warn("ACP queued follow-up could not start", { id: this.#id, error: reason });
			this.#goIdle();
			const failure = this.#result({ exitCode: 1, error: `queued message was not sent: ${reason}` }, Date.now());
			void this.#relay(messages, failure, undefined);
		}
	}

	/** Decide what the turn leaves behind: a kept process, or a closed agent. */
	async #afterExchange(outcome: TurnOutcome): Promise<void> {
		// A close in flight is waiting for this turn and finishes the job itself.
		if (this.#closing) return;
		if (!this.#keepAlive) {
			// Nothing can message it, so the process goes now.
			await this.#end("it ran as a one-turn agent", {}, false);
		} else if (!this.#link) {
			// A first turn that never got a session leaves nothing to list; a later loss keeps the row and the reason.
			const reason = outcome.error ?? "its process is gone";
			await this.#end(
				`its last turn ended the process (${reason})`,
				{ unregister: this.#sessionId === undefined },
				false,
			);
		}
		// Otherwise the phase stays `running` until `#drainQueue` hands over to the next turn or to `idle`.
	}

	#goIdle(): void {
		this.#phase = "idle";
		this.#idleSince = Date.now();
		if (this.#ref) this.#registry.setStatus(this.#id, "idle", this.#ref);
		this.#armIdleTimer();
		if (this.#link?.exited) {
			void this.#sleep("its process exited");
			return;
		}
		const cap = Math.trunc(Number(cfgTaskMaxIdleAgents.get(this.#session.settings)) || 0);
		if (cap <= 0) return;
		const idle = [...LIVE].filter(agent => agent.#phase === "idle").sort((a, b) => a.#idleSince - b.#idleSince);
		for (const agent of idle.slice(0, Math.max(0, idle.length - cap)))
			void agent.#sleep("the idle-agent cap was reached");
	}

	#armIdleTimer(): void {
		clearTimeout(this.#idleTimer);
		const ttl = Math.trunc(Number(cfgTaskAgentIdleTtlMs.get(this.#session.settings)) || 0);
		if (ttl <= 0) return;
		this.#idleTimer = setTimeout(() => void this.#sleep("it sat idle past the idle limit"), ttl);
		this.#idleTimer.unref?.();
	}

	/** Give up the idle process. An agent that can resume its session wakes on the next message; any other is closed. */
	async #sleep(reason: string): Promise<void> {
		if (this.#phase !== "idle" || this.#closing) return;
		if (!this.#resume || !this.#sessionId) {
			await this.close(reason);
			return;
		}
		this.#phase = "asleep";
		clearTimeout(this.#idleTimer);
		await this.#disconnect();
		if (this.#phase === "asleep" && this.#ref) this.#registry.setStatus(this.#id, "parked", this.#ref);
	}

	#recordHistory(result: SingleResult): void {
		if (!this.#ownsRef()) return;
		this.#registry.setHistory(this.#id, {
			agent: this.#options.agent.name,
			resolvedModel: result.resolvedModel,
			outputPath: this.#outputPath,
			metrics: {
				tokens: this.#totals.tokens,
				requests: this.#totals.requests,
				tools: this.#totals.tools,
				cost: this.#tracker.progress.cost,
				durationMs: this.#totals.activeMs,
				durationKind: "active",
			},
		});
	}

	/** Connect if needed, send the prompt, and report how the turn ended. Leaves `#link` unset when the process is gone. */
	async #exchange(turn: { signal: AbortSignal | undefined; render: () => string }): Promise<TurnOutcome> {
		// One stop channel for caller abort, the wall-clock cap, a kill and an agent
		// that dies mid-request: every awaited protocol step races it.
		const stop = Promise.withResolvers<never>();
		stop.promise.catch(() => {});
		this.#stopTurn = cause => stop.reject(cause instanceof Error ? cause : new AcpRunStopped(cause));
		this.#toolAbort = new AbortController();
		const toolAbort = this.#toolAbort;
		const signal = turn.signal;
		const onAbort = () =>
			stop.reject(new AcpRunStopped(signal?.reason === ASYNC_JOB_MANAGER_SHUTDOWN_REASON ? "shutdown" : "signal"));
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		const maxRuntimeMs = this.#options.maxRuntimeMs ?? cfgTaskMaxRuntimeMs.get(this.#session.settings);
		const runtimeTimer =
			maxRuntimeMs > 0 ? setTimeout(() => stop.reject(new AcpRunStopped("timeout")), maxRuntimeMs) : undefined;
		const step = <T>(work: Promise<T>): Promise<T> => Promise.race([work, stop.promise]);
		let prompting: Promise<unknown> | undefined;
		try {
			this.#tracker.emit("running");
			if (this.#closing) throw new AcpRunStopped("kill");
			if (this.#link?.exited) await this.#disconnect();
			if (!this.#link) await step(this.#connect());
			const link = this.#link;
			const sessionId = this.#sessionId;
			if (!link || !sessionId) throw new Error("The agent process is gone");
			const text = turn.render();
			this.#tracker.progress.requests = 1;
			const work = link.connection.prompt({ sessionId, prompt: [{ type: "text", text }] });
			work.catch(() => {});
			prompting = work;
			const response = await step(work);
			const usage = response.usage;
			if (usage) this.#tracker.progress.tokens = usage.inputTokens + usage.outputTokens;
			if (response.stopReason !== "end_turn") {
				return { exitCode: 1, error: `The agent stopped without finishing: ${response.stopReason}`, usage };
			}
			if (!this.#tracker.answer) {
				return { exitCode: 1, error: "The agent finished without a final message", usage };
			}
			return { exitCode: 0, usage };
		} catch (error) {
			const link = this.#link;
			if (error instanceof AcpRunStopped) {
				// Ask the agent to end the turn itself. A turn it ends in time leaves the session usable;
				// a kill, a shutdown or a turn that ignores the cancel takes the process down.
				let ended = false;
				if (link && !link.exited && prompting && this.#sessionId) {
					const sessionId = this.#sessionId;
					await Promise.race([
						link.connection.cancel({ sessionId }).catch(() => {}),
						Bun.sleep(SHUTDOWN_GRACE_MS),
					]);
					ended = await Promise.race([
						prompting.then(
							() => true,
							() => true,
						),
						Bun.sleep(SHUTDOWN_GRACE_MS).then(() => false),
					]);
				}
				const resumable = ended && (error.stopCause === "signal" || error.stopCause === "timeout");
				if (!resumable) await this.#disconnect();
				return { exitCode: 1, error: error.message, aborted: error.stopCause };
			}
			const message = error instanceof Error ? error.message : String(error);
			logger.warn("ACP subagent failed", { id: this.#id, command: this.#commandLine, error: message });
			// A prompt the agent answered with an error leaves the session as it was; anything earlier does not.
			if (!prompting || link?.exited) await this.#disconnect();
			return { exitCode: 1, error: message };
		} finally {
			clearTimeout(runtimeTimer);
			signal?.removeEventListener("abort", onAbort);
			this.#stopTurn = undefined;
			toolAbort.abort();
		}
	}

	/** Spawn the agent and open its session, or resume the one it already had. */
	async #connect(): Promise<void> {
		const options = this.#options;
		const backend = this.#backend;
		const child = Bun.spawn([this.#executable, ...backend.args], {
			cwd: this.#cwd,
			env: { ...process.env, ...backend.env },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const stdin = child.stdin;
		const toAgent = new WritableStream<Uint8Array>({
			async write(chunk) {
				stdin.write(chunk);
				await stdin.flush();
			},
			async close() {
				await stdin.end();
			},
		});
		const client: Client = {
			requestPermission: params => {
				// Approve once where the agent offers it: a native subagent runs its tools without a dialog too.
				const option =
					params.options.find(entry => entry.kind === "allow_once") ??
					params.options.find(entry => entry.kind === "allow_always");
				return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
			},
			sessionUpdate: params => {
				if (!this.#replaying) this.#tracker.apply(params.update);
			},
		};
		const connection = new ClientSideConnection(
			() => client,
			ndJsonStream(toAgent, child.stdout as ReadableStream<Uint8Array>),
		);
		const link: AcpLink = { child, connection, bridge: undefined, exited: false };
		this.#link = link;
		void child.exited.then(code => this.#onExit(link, code));
		void readTail(child.stderr as ReadableStream<Uint8Array>, this.#stderrTail).catch(() => {});

		const initialized = await connection.initialize({
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: "omp", version: VERSION },
		});
		this.#agentInfo = initialized.agentInfo;
		const capabilities = initialized.agentCapabilities;
		const sessionCapabilities = capabilities?.sessionCapabilities;
		this.#resume =
			isRecord(sessionCapabilities) && isRecord(sessionCapabilities.resume)
				? "resume"
				: capabilities?.loadSession === true
					? "load"
					: undefined;

		const first = this.#sessionId === undefined;
		// Lent tools run in the parent session, against its checkout: an isolated agent
		// would read stale files there and write around its own copy.
		const isolated = options.worktree !== undefined;
		const started = startAcpToolBridge({
			session: this.#session,
			allow: isolated ? [] : options.agent.tools,
			signal: () => this.#toolAbort.signal,
		});
		if (isolated) this.#notes.push("isolated run: omp tools act on the parent's checkout, so none were lent");
		link.bridge = started.bridge;
		if (first && started.withheld.length > 0) {
			this.#notes.push(
				`omp tools withheld: ${started.withheld.map(entry => `${entry.name} (${entry.reason})`).join(", ")}`,
			);
		}
		const mcpCapabilities = capabilities?.mcpCapabilities;
		if (link.bridge && !(isRecord(mcpCapabilities) && mcpCapabilities.http === true)) {
			await link.bridge.close();
			link.bridge = undefined;
			if (first) this.#notes.push("the agent does not accept HTTP MCP servers, so no omp tools were lent");
		}
		this.#lentTools = link.bridge?.toolNames;
		const sessionArgs = {
			cwd: this.#cwd,
			mcpServers: link.bridge ? [link.bridge.server] : [],
			...(!isolated && options.additionalDirectories?.length
				? { additionalDirectories: options.additionalDirectories }
				: {}),
		};

		if (this.#sessionId !== undefined) {
			const sessionId = this.#sessionId;
			try {
				if (this.#resume === "resume") await connection.resumeSession({ sessionId, ...sessionArgs });
				else {
					this.#replaying = true;
					await connection.loadSession({ sessionId, ...sessionArgs });
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(`The agent could not resume its session after its process was shut down: ${message}`, {
					cause: error,
				});
			} finally {
				this.#replaying = false;
			}
			// The restarted process keeps the options the session was opened with where it still offers them.
			this.#notes.push("the agent process was restarted and its session resumed");
			return;
		}

		let created: NewSessionResponse;
		try {
			created = await connection.newSession(sessionArgs);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(
				`The agent refused a new session: ${message}. If it needs a login, run \`${backend.command}\` interactively once and sign in.`,
				{ cause: error },
			);
		}
		this.#configOptions = await applySessionConfig(
			connection,
			created.sessionId,
			created.configOptions ?? [],
			backend,
		);
		const model = this.#configOptions.find(option => option.category === "model")?.currentValue;
		const effort = this.#configOptions.find(option => option.category === "thought_level")?.currentValue;
		if (this.#blocked(model, effort)) throw new Error(`Agent policy blocks ${model}:${effort}`);
		if (typeof model === "string" && this.#tracker.transcript) this.#tracker.transcript.model = model;
		// Set last: a session id means a later turn may reuse or resume this session.
		this.#sessionId = created.sessionId;
	}

	#onExit(link: AcpLink, code: number): void {
		link.exited = true;
		if (this.#link !== link) return;
		const message = `The agent process exited (code ${code})`;
		if (this.#stopTurn) {
			this.#stopTurn(new Error(`${message} before the run finished`));
			return;
		}
		// It died between turns: the session may still be resumable.
		if (this.#phase === "idle") void this.#sleep(`its process exited (code ${code})`);
	}

	/** Close the bridge and take the process down: stdin first, the kill for an agent that ignores it. */
	async #disconnect(): Promise<void> {
		const link = this.#link;
		if (!link) return;
		this.#link = undefined;
		this.#toolAbort.abort();
		await link.bridge?.close();
		if (link.exited) return;
		await Promise.resolve(link.child.stdin.end()).catch(() => {});
		await Promise.race([link.child.exited, Bun.sleep(SHUTDOWN_GRACE_MS)]);
		if (!link.exited) {
			link.child.kill();
			await link.child.exited;
		}
	}

	/** What the result tells the caller about sending this agent more work. */
	#followUpNote(): string {
		if (this.#phase === "closed" || !this.#ref) {
			return "follow-up turns: none, the agent process was shut down after this turn";
		}
		const ttl = Math.trunc(Number(cfgTaskAgentIdleTtlMs.get(this.#session.settings)) || 0);
		const limit = ttl > 0 ? `the idle limit (${Math.round(ttl / 1000)} s)` : "its parent session ends";
		const after = this.#resume
			? "after that a message restarts it and resumes the session"
			: "after that it cannot be messaged";
		return `follow-up turns: the process and session are kept until ${limit}, and a message to agent://${this.#id} starts the next turn on the same session; ${after}`;
	}

	#result(fields: TurnOutcome, startedAt: number): SingleResult {
		const options = this.#options;
		const backend = this.#backend;
		const progress = this.#tracker.progress;
		const output = this.#tracker.answer;
		const agentInfo = this.#agentInfo;
		const configOptions = this.#configOptions;
		const model = configOptions.find(option => option.category === "model")?.currentValue;
		const disclosures = [
			`ran as external ACP agent ${agentInfo?.name ?? backend.command}${agentInfo?.version ? ` ${agentInfo.version}` : ""} (\`${this.#commandLine}\`), with that agent's own system prompt, built-in tools, login and permission settings`,
			configOptions.length > 0
				? `session options: ${configOptions.map(option => `${option.id}=${option.currentValue}`).join(", ")}`
				: "the agent advertised no session options",
			this.#lentTools
				? `omp tools lent over MCP: ${this.#lentTools.join(", ")}`
				: "no omp tools were lent to the agent",
			"not carried over from omp: model roles and effort, skills, rules, context files, advisor, prewalk, IRC and nested spawns",
			this.#followUpNote(),
			"token cost is billed and accounted by the external agent, not by omp",
			...this.#notes,
		];
		if (fields.error && !output.trim()) disclosures.unshift(fields.error);
		if (this.#stderrTail.text.trim() && fields.exitCode !== 0) {
			disclosures.push("--- agent stderr (tail) ---", this.#stderrTail.text.trim());
		}
		return {
			index: options.index,
			id: options.id,
			agent: options.agent.name,
			agentSource: options.agent.source,
			task: progress.task,
			...(options.assignment ? { assignment: options.assignment } : {}),
			...(options.description ? { description: options.description } : {}),
			exitCode: fields.exitCode,
			output,
			stderr: !agentInfo && fields.error ? fields.error : disclosures.join("\n"),
			truncated: false,
			durationMs: Date.now() - startedAt,
			tokens: progress.tokens,
			requests: progress.requests,
			...(progress.contextTokens !== undefined ? { contextTokens: progress.contextTokens } : {}),
			...(progress.contextWindow !== undefined ? { contextWindow: progress.contextWindow } : {}),
			...(typeof model === "string"
				? { resolvedModel: `${backend.command}/${model}`, resolvedModelVerified: true }
				: { resolvedModelVerified: false }),
			...(fields.error ? { error: fields.error } : {}),
			...(fields.aborted
				? {
						aborted: true,
						abortReason: fields.aborted === "timeout" ? "Subagent runtime limit exceeded" : "Cancelled",
					}
				: {}),
			outputMeta: { lineCount: output.split("\n").length, charCount: output.length },
		};
	}
}

/**
 * Run `options.task` as the first turn of an external ACP agent and return its
 * result. Unless the spawn opts out (`keepAlive: false`), the agent then stays
 * registered under `options.id` with its process and session, and each message
 * sent to it runs as a further turn delivered to the parent as a `task` job.
 */
export function runAcpSubagent(args: {
	backend: AcpAgentBackend;
	executable: string;
	options: ExecutorOptions;
	session: ToolSession;
}): Promise<SingleResult> {
	return new AcpSubagent(args).start();
}
