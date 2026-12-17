/**
 * Runs one subagent as an external Agent Client Protocol agent.
 *
 * omp is the ACP client: it spawns the agent's own unmodified binary, opens a
 * session, sends the assignment as one prompt turn, and returns the agent's
 * final message. The agent keeps its own model, system prompt, tools, login
 * and permission settings; omp contributes the brief and, over a loopback MCP
 * server, the parent session's tools. Everything the run could not carry over
 * from a native subagent is listed in the result's `stderr`.
 */
import path from "node:path";
import { isRecord, logger, prompt, VERSION } from "@oh-my-pi/pi-utils";
import {
	type Client,
	ClientSideConnection,
	type ContentBlock,
	type InitializeResponse,
	ndJsonStream,
	type NewSessionResponse,
	type SessionConfigOption,
	type SessionUpdate,
	type ToolCallUpdate,
} from "@oh-my-pi/pi-utils/acp";
import type { AgentProgress, SingleResult } from "../task-details";
import acpSubagentPromptTemplate from "../../prompts/system/acp-subagent-prompt.md" with { type: "text" };
import type { ToolSession } from "../../tools";
import type { ExecutorOptions } from "../executor";
import { cfgTaskMaxRuntimeMs } from "../settings";
import type { AcpAgentBackend } from "../types";
import { type AcpToolBridge, startAcpToolBridge } from "./tool-bridge";

/** How long a cancelled turn and an exiting process each get before the next, harder step. */
const SHUTDOWN_GRACE_MS = 3_000;
const STDERR_TAIL_CHARS = 4_000;
const PREVIEW_CHARS = 200;
const PROGRESS_INTERVAL_MS = 200;

type StopCause = "signal" | "timeout";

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

/** Folds the agent's session updates into task progress and the final answer. */
class AcpRunTracker {
	readonly progress: AgentProgress;
	#options: ExecutorOptions;
	#startedAt: number;
	/** Message text since the last tool call; the last non-empty one is the result. */
	#segment = "";
	#answer = "";
	#activeTools = new Map<string, { tool: string; args: string }>();
	#lastEmit = 0;

	constructor(options: ExecutorOptions, startedAt: number) {
		this.#options = options;
		this.#startedAt = startedAt;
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

	emit(status?: AgentProgress["status"]): void {
		if (status) this.progress.status = status;
		this.progress.durationMs = Date.now() - this.#startedAt;
		this.#lastEmit = Date.now();
		this.#options.onProgress?.({
			...this.progress,
			recentTools: this.progress.recentTools.slice(),
			recentOutput: this.progress.recentOutput.slice(),
		});
	}

	apply(update: SessionUpdate): void {
		switch (update.sessionUpdate) {
			case "agent_message_chunk": {
				this.#segment += blockText(update.content);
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
		this.#options.onToolResult?.({ tool: finished.tool, text: toolResultText(update), isError });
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

export async function runAcpSubagent(args: {
	backend: AcpAgentBackend;
	executable: string;
	options: ExecutorOptions;
	session: ToolSession;
}): Promise<SingleResult> {
	const { backend, executable, options, session } = args;
	const startedAt = Date.now();
	const tracker = new AcpRunTracker(options, startedAt);
	const commandLine = [backend.command, ...backend.args].join(" ");
	const notes: string[] = [];
	const stderrTail = { text: "" };
	let agentInfo: InitializeResponse["agentInfo"];
	let configOptions: SessionConfigOption[] = [];
	let bridge: AcpToolBridge | undefined;
	let usageTokens = 0;

	const buildResult = (fields: { exitCode: number; error?: string; aborted?: StopCause }): SingleResult => {
		const output = tracker.answer;
		const model = configOptions.find(option => option.category === "model")?.currentValue;
		const disclosures = [
			`ran as external ACP agent ${agentInfo?.name ?? backend.command}${agentInfo?.version ? ` ${agentInfo.version}` : ""} (\`${commandLine}\`), with that agent's own system prompt, built-in tools, login and permission settings`,
			configOptions.length > 0
				? `session options: ${configOptions.map(option => `${option.id}=${option.currentValue}`).join(", ")}`
				: "the agent advertised no session options",
			bridge ? `omp tools lent over MCP: ${bridge.toolNames.join(", ")}` : "no omp tools were lent to the agent",
			"not carried over from omp: model roles and effort, skills, rules, context files, advisor, prewalk, IRC, nested spawns and follow-up turns",
			"token cost is billed and accounted by the external agent, not by omp",
			...notes,
		];
		if (fields.error && !output.trim()) disclosures.unshift(fields.error);
		if (stderrTail.text.trim() && fields.exitCode !== 0) {
			disclosures.push("--- agent stderr (tail) ---", stderrTail.text.trim());
		}
		return {
			index: options.index,
			id: options.id,
			agent: options.agent.name,
			agentSource: options.agent.source,
			task: options.task,
			...(options.assignment ? { assignment: options.assignment } : {}),
			...(options.description ? { description: options.description } : {}),
			exitCode: fields.exitCode,
			output,
			stderr: !agentInfo && fields.error ? fields.error : disclosures.join("\n"),
			truncated: false,
			durationMs: Date.now() - startedAt,
			tokens: usageTokens,
			requests: tracker.progress.requests,
			...(tracker.progress.contextTokens !== undefined ? { contextTokens: tracker.progress.contextTokens } : {}),
			...(tracker.progress.contextWindow !== undefined ? { contextWindow: tracker.progress.contextWindow } : {}),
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
	};

	if (options.signal?.aborted) {
		const result = buildResult({ exitCode: 1, aborted: "signal" });
		result.abortReason = "Cancelled before start";
		return result;
	}

	const blocked = (model: unknown, effort: unknown) =>
		backend.blockedEfforts?.some(pair => pair.model === model && pair.effort === effort);
	if (blocked(backend.model, backend.effort)) {
		return buildResult({ exitCode: 1, error: `Agent policy blocks ${backend.model}:${backend.effort}` });
	}

	// One stop channel for caller abort, the wall-clock cap and an agent that
	// dies mid-request: every awaited protocol step races it.
	const stop = Promise.withResolvers<never>();
	stop.promise.catch(() => {});
	const toolAbort = new AbortController();
	const onAbort = () => stop.reject(new AcpRunStopped("signal"));
	options.signal?.addEventListener("abort", onAbort, { once: true });
	const maxRuntimeMs = options.maxRuntimeMs ?? cfgTaskMaxRuntimeMs.get(session.settings);
	const runtimeTimer =
		maxRuntimeMs > 0 ? setTimeout(() => stop.reject(new AcpRunStopped("timeout")), maxRuntimeMs) : undefined;
	const step = <T>(work: Promise<T>): Promise<T> => Promise.race([work, stop.promise]);

	const child = Bun.spawn([executable, ...backend.args], {
		cwd: options.cwd,
		env: { ...process.env, ...backend.env },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	let exited = false;
	void child.exited.then(code => {
		exited = true;
		stop.reject(new Error(`The agent process exited (code ${code}) before the run finished`));
	});
	void readTail(child.stderr as ReadableStream<Uint8Array>, stderrTail).catch(() => {});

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
		sessionUpdate: params => tracker.apply(params.update),
	};
	const connection = new ClientSideConnection(
		() => client,
		ndJsonStream(toAgent, child.stdout as ReadableStream<Uint8Array>),
	);

	let sessionId: string | undefined;
	try {
		tracker.emit("running");
		const initialized = await step(
			connection.initialize({
				protocolVersion: 1,
				clientCapabilities: {},
				clientInfo: { name: "omp", version: VERSION },
			}),
		);
		agentInfo = initialized.agentInfo;

		const started = startAcpToolBridge({ session, allow: options.agent.tools, signal: toolAbort.signal });
		bridge = started.bridge;
		if (started.withheld.length > 0) {
			notes.push(
				`omp tools withheld: ${started.withheld.map(entry => `${entry.name} (${entry.reason})`).join(", ")}`,
			);
		}
		const mcpCapabilities = initialized.agentCapabilities?.mcpCapabilities;
		if (bridge && !(isRecord(mcpCapabilities) && mcpCapabilities.http === true)) {
			await bridge.close();
			bridge = undefined;
			notes.push("the agent does not accept HTTP MCP servers, so no omp tools were lent");
		}

		let created: NewSessionResponse;
		try {
			created = await step(
				connection.newSession({
					cwd: options.cwd,
					mcpServers: bridge ? [bridge.server] : [],
					...(options.additionalDirectories?.length
						? { additionalDirectories: options.additionalDirectories }
						: {}),
				}),
			);
		} catch (error) {
			if (error instanceof AcpRunStopped) throw error;
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(
				`The agent refused a new session: ${message}. If it needs a login, run \`${backend.command}\` interactively once and sign in.`,
				{ cause: error },
			);
		}
		sessionId = created.sessionId;
		configOptions = await step(applySessionConfig(connection, sessionId, created.configOptions ?? [], backend));

		const model = configOptions.find(option => option.category === "model")?.currentValue;
		const effort = configOptions.find(option => option.category === "thought_level")?.currentValue;
		if (blocked(model, effort)) throw new Error(`Agent policy blocks ${model}:${effort}`);
		const modelPrompt = typeof model === "string" ? backend.prompts?.[model] : undefined;
		const text = prompt.render(acpSubagentPromptTemplate, {
			systemPrompt: [options.agent.systemPrompt.trim(), modelPrompt?.trim()].filter(Boolean).join("\n\n"),
			context: options.context,
			task: options.task,
		});
		tracker.progress.requests = 1;
		const response = await step(connection.prompt({ sessionId, prompt: [{ type: "text", text }] }));
		if (response.usage) usageTokens = response.usage.inputTokens + response.usage.outputTokens;
		tracker.progress.tokens = usageTokens;

		const output = tracker.answer;
		if (response.stopReason !== "end_turn") {
			tracker.emit("failed");
			return buildResult({ exitCode: 1, error: `The agent stopped without finishing: ${response.stopReason}` });
		}
		if (!output) {
			tracker.emit("failed");
			return buildResult({ exitCode: 1, error: "The agent finished without a final message" });
		}
		const result = buildResult({ exitCode: 0 });
		if (options.artifactsDir) {
			result.outputPath = path.join(options.artifactsDir, `${options.id}.md`);
			await Bun.write(result.outputPath, output);
		}
		tracker.emit("completed");
		return result;
	} catch (error) {
		if (error instanceof AcpRunStopped) {
			// Ask the agent to end the turn itself before the process is taken down.
			if (sessionId && !exited) {
				await Promise.race([connection.cancel({ sessionId }).catch(() => {}), Bun.sleep(SHUTDOWN_GRACE_MS)]);
			}
			tracker.emit("aborted");
			return buildResult({ exitCode: 1, error: error.message, aborted: error.stopCause });
		}
		const message = error instanceof Error ? error.message : String(error);
		logger.warn("ACP subagent failed", { id: options.id, command: commandLine, error: message });
		tracker.emit("failed");
		return buildResult({ exitCode: 1, error: message });
	} finally {
		clearTimeout(runtimeTimer);
		options.signal?.removeEventListener("abort", onAbort);
		toolAbort.abort();
		await bridge?.close();
		if (!exited) {
			// Closing stdin is the protocol's shutdown signal; the kill covers an agent that ignores it.
			await Promise.resolve(stdin.end()).catch(() => {});
			await Promise.race([child.exited, Bun.sleep(SHUTDOWN_GRACE_MS)]);
			if (!exited) child.kill();
		}
	}
}
