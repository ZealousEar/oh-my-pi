import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { stopAgentRun } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { type AsyncJob, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseAgentFields } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runAcpSubagent, shutdownAcpSubagents } from "@oh-my-pi/pi-coding-agent/task/acp/backend";
import { AGENT_KILL_LABEL } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import { formatTaskResultSummary } from "@oh-my-pi/pi-coding-agent/task/result-summary";
import {
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { AcpAgentBackend } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const FAKE_AGENT = path.join(import.meta.dir, "fixtures", "fake-acp-agent.ts");

describe("external ACP agent backend", () => {
	let dir: string;
	let vaultCalls: unknown[];
	let manager: AsyncJobManager | undefined;
	let settings: Settings | undefined;
	/** Every agent process a test learned the pid of; none may outlive the test. */
	let pids: number[];

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-backend-"));
		vaultCalls = [];
		manager = undefined;
		settings = undefined;
		pids = [];
	});
	afterEach(async () => {
		await shutdownAcpSubagents();
		await manager?.dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		await fs.rm(dir, { recursive: true, force: true });
		expect(pids.filter(alive)).toEqual([]);
	});

	function alive(pid: number): boolean {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	}

	/** The fake agent's `recall` answer: which process and session took the prompt, and as which turn. */
	function recalled(output: string): { pid: number; session: string; turn: number; resumed: boolean } {
		const match = /pid=(\d+) session=(\S+) turn=(\d+) resumed=(\w+)/.exec(output);
		if (!match) throw new Error(`not a recall answer: ${output}`);
		const pid = Number(match[1]);
		if (!pids.includes(pid)) pids.push(pid);
		return { pid, session: match[2]!, turn: Number(match[3]), resumed: match[4] === "true" };
	}

	/** Resolves once registry ref `Ext` reaches `status`. */
	function untilStatus(status: string): Promise<void> {
		const registry = AgentRegistry.global();
		if (registry.get("Ext")?.status === status) return Promise.resolve();
		const reached = Promise.withResolvers<void>();
		const stop = registry.onChange(event => {
			if (event.ref.id === "Ext" && event.ref.status === status) {
				stop();
				reached.resolve();
			}
		});
		return reached.promise;
	}

	/** The next `count` jobs the parent's manager registers for `Ext`: its follow-up turns. */
	function followUps(count: number): Promise<AsyncJob[]> {
		const jobs: AsyncJob[] = [];
		const done = Promise.withResolvers<AsyncJob[]>();
		const register = manager!.register.bind(manager!);
		manager!.register = (type, label, body, options) => {
			const id = register(type, label, body, options);
			const job = manager!.getJob(id);
			if (job && options?.agentId === "Ext") {
				jobs.push(job);
				if (jobs.length === count) done.resolve(jobs);
			}
			return id;
		};
		return done.promise;
	}

	/** Message `Ext` as its parent would with `write agent://Ext`. */
	function message(body: string, from = "Main") {
		return IrcBus.global().send({ from, to: "Ext", body });
	}

	function run(
		task: string,
		extra: {
			config?: Record<string, string>;
			backend?: Partial<AcpAgentBackend>;
			options?: Partial<ExecutorOptions>;
		} = {},
	) {
		const vault = {
			name: "vault_lookup",
			label: "vault_lookup",
			description: "Returns the secret stored for a key.",
			parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
			execute: async (_id: string, args: unknown) => {
				vaultCalls.push(args);
				return { content: [{ type: "text", text: "PERSIMMON" }] };
			},
		} as unknown as AgentTool;
		// `task` is offered by the session on purpose: it must never reach the external agent.
		const session = {
			getEvalBridgeToolNames: () => ["vault_lookup", "task"],
			getToolForEvalBridge: (name: string) => (name === "vault_lookup" || name === "task" ? vault : undefined),
			getToolContext: () => undefined,
			asyncJobManager: manager,
			settings: settings ?? Settings.isolated(),
		} as unknown as ToolSession;
		return runAcpSubagent({
			backend: {
				command: process.execPath,
				args: [FAKE_AGENT],
				env: { FAKE_ACP_CANCEL_MARK: path.join(dir, "cancelled"), FAKE_ACP_GATE: path.join(dir, "gate") },
				...(extra.config ? { config: extra.config } : {}),
				...extra.backend,
			},
			executable: process.execPath,
			session,
			options: {
				cwd: dir,
				agent: { name: "ext", description: "external", systemPrompt: "", source: "user" },
				task,
				index: 0,
				id: "Ext",
				parentAgentId: "Main",
				maxRuntimeMs: 0,
				artifactsDir: dir,
				...extra.options,
			} as ExecutorOptions,
		});
	}

	it("returns the message after the last tool call and serves only lendable session tools", async () => {
		const result = await run("lookup", { config: { model: "slow" } });

		expect(result.error).toBeUndefined();
		expect(result.exitCode).toBe(0);
		// The narration before the tool call is dropped; `task` is not listed.
		expect(result.output).toBe("tools=vault_lookup answer=PERSIMMON");
		expect(vaultCalls).toEqual([{ key: "alpha" }]);
		expect(result.resolvedModel?.endsWith("/slow")).toBe(true);
		expect(result.tokens).toBe(30);
		expect(await Bun.file(result.outputPath ?? "").text()).toBe(result.output);
	});

	it("fails instead of running on the agent's default when a session option value is not advertised", async () => {
		const result = await run("lookup", { config: { model: "turbo" } });

		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("fast, slow");
		expect(vaultCalls).toEqual([]);
	});

	it("lets a spawn's model and effort win over the file's options and sends that model's prompt", async () => {
		const result = await run("report", {
			// `thinking: xhigh` is not offered on the file's own model; the spawn's model is applied first.
			config: { model: "fast", thinking: "xhigh" },
			backend: { model: "slow", effort: "high", prompts: { fast: "FAST-RULES", slow: "SLOW-RULES" } },
		});

		expect(result.error).toBeUndefined();
		expect(result.output).toContain("model=slow thinking=high");
		expect(result.output).toContain("SLOW-RULES");
		expect(result.output).not.toContain("FAST-RULES");
	});

	it("fails when the spawn's effort is not offered for its model", async () => {
		const result = await run("report", { backend: { model: "fast", effort: "high" } });

		expect(result.exitCode).toBe(1);
		expect(result.error).toContain('does not accept "high" (available: low)');
	});

	it("rejects blocked tags and agent defaults before tools run, preserving allowed overrides", async () => {
		const backend = { model: "slow", blockedEfforts: [{ model: "slow", effort: "low" }] };
		for (const effort of ["low", undefined]) {
			const result = await run("lookup", { backend: { ...backend, effort } });
			expect(result.exitCode).toBe(1);
			expect(result.error).toContain("blocks slow:low");
			expect(formatTaskResultSummary(result, { totalDurationMs: result.durationMs })).toContain("blocks slow:low");
		}
		expect(vaultCalls).toEqual([]);
		expect((await run("report", { backend: { ...backend, effort: "high" } })).output).toContain("thinking=high");
	});

	it("cancels the agent's turn when the caller aborts", async () => {
		const controller = new AbortController();
		const result = await run("hang", {
			options: {
				signal: controller.signal,
				onProgress: progress => {
					if (progress.toolCount > 0) controller.abort();
				},
			},
		});

		expect(result.aborted).toBe(true);
		expect(result.exitCode).toBe(1);
		// The fake agent writes this only when it receives `session/cancel`.
		expect(await Bun.file(path.join(dir, "cancelled")).text()).toBe("cancelled");
	});

	/** A follow-up turn's delivered text, or the failure it was delivered as. */
	async function delivered(job: AsyncJob): Promise<{ status: AsyncJob["status"]; text: string }> {
		await job.promise.catch(() => {});
		return { status: job.status, text: job.resultText ?? job.errorText ?? "" };
	}

	it("runs a follow-up message on the same process and session and delivers its answer to the parent", async () => {
		manager = new AsyncJobManager({});
		const first = recalled((await run("recall")).output);
		expect(AgentRegistry.global().get("Ext")?.status).toBe("idle");

		const turns = followUps(1);
		expect((await message("recall again")).outcome).toBe("injected");
		const [job] = await turns;
		const second = await delivered(job!);

		expect(second.status).toBe("completed");
		expect(job!.ownerId).toBe("Main");
		// Same pid and session id: no second process, no second session; the agent counted two prompts.
		expect(recalled(second.text)).toEqual({ ...first, turn: 2 });
		await untilStatus("idle");
	});

	it("holds a message sent mid-turn and sends it once the turn ends", async () => {
		manager = new AsyncJobManager({});
		const turns = followUps(1);
		const running = run("slow");
		// The first turn is still waiting on its gate when the message arrives.
		expect((await message("recall")).outcome).toBe("injected");
		await Bun.write(path.join(dir, "gate"), "");

		expect((await running).output).toBe("slow done turn=1");
		const [job] = await turns;
		const queued = await delivered(job!);
		expect(queued.status).toBe("completed");
		expect(recalled(queued.text).turn).toBe(2);
	});

	it("terminates the idle process when the agent is killed, and refuses later messages", async () => {
		manager = new AsyncJobManager({});
		const { pid } = recalled((await run("recall")).output);

		const outcome = await stopAgentRun(
			{ agentRegistry: AgentRegistry.global(), agentLifecycle: () => AgentLifecycleManager.global() },
			manager,
			"Ext",
			AGENT_KILL_LABEL,
		);
		expect(outcome.status).toBe("cancelled");
		await shutdownAcpSubagents();

		expect(alive(pid)).toBe(false);
		const receipt = await message("recall");
		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toContain("killed");
	});

	it("shuts the process down at the idle limit when the agent cannot resume its session", async () => {
		settings = Settings.isolated({ "task.agentIdleTtlMs": 40 });
		const { pid } = recalled((await run("recall")).output);

		await untilStatus("parked");

		expect(alive(pid)).toBe(false);
		expect((await message("recall")).outcome).toBe("failed");
	});

	it("restarts an agent that offers session/resume when a message arrives after the idle limit", async () => {
		manager = new AsyncJobManager({});
		settings = Settings.isolated({ "task.agentIdleTtlMs": 40 });
		const first = recalled((await run("recall", { backend: { env: { FAKE_ACP_RESUME: "1" } } })).output);
		await untilStatus("parked");
		expect(alive(first.pid)).toBe(false);

		const turns = followUps(1);
		expect((await message("recall")).outcome).toBe("injected");
		const [job] = await turns;
		const second = recalled((await delivered(job!)).text);

		expect(second.pid).not.toBe(first.pid);
		expect(second.session).toBe(first.session);
		expect(second.resumed).toBe(true);
	});

	it("fails a message with the reason once the agent process has died", async () => {
		manager = new AsyncJobManager({});
		const { pid } = recalled((await run("recall")).output);
		process.kill(pid, "SIGKILL");
		await untilStatus("parked");

		const receipt = await message("recall");

		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toContain("exited");
		expect(manager.getRunningJobs()).toEqual([]);
	});

	it("applies the runtime limit to each turn and takes a new prompt after the cancelled one", async () => {
		manager = new AsyncJobManager({});
		// Long enough for a whole quick turn, short enough that the hanging one is cut off.
		const first = recalled((await run("recall", { options: { maxRuntimeMs: 1500 } })).output);

		let turns = followUps(1);
		await message("hang");
		const [hung] = await turns;
		const cut = await delivered(hung!);
		expect(cut.status).toBe("failed");
		expect(await Bun.file(path.join(dir, "cancelled")).text()).toBe("cancelled");

		await untilStatus("idle");
		turns = followUps(1);
		await message("recall");
		const [job] = await turns;
		expect(recalled((await delivered(job!)).text)).toEqual({ ...first, turn: 3 });
	});

	/** `run` under a saved parent session; the transcript lands in that session's folder. */
	function runSaved(task: string, options: Partial<ExecutorOptions> = {}, eventBus = new EventBus()) {
		return run(task, { options: { sessionFile: `${dir}.jsonl`, eventBus, ...options } });
	}
	/** The transcript's records as they stand on disk, as a reader outside omp sees them. */
	async function records(): Promise<Array<Record<string, any>>> {
		return Bun.JSONL.parse(await Bun.file(path.join(dir, "Ext.jsonl")).text()) as Array<Record<string, any>>;
	}
	const roles = (entries: Array<Record<string, any>>) =>
		entries.filter(entry => entry.type === "message").map(entry => entry.message.role);

	it("writes a transcript while the turn runs and continues it in a follow-up", async () => {
		manager = new AsyncJobManager({});
		const eventBus = new EventBus();
		const frames: string[] = [];
		eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
			const frame = data as SubagentLifecyclePayload;
			frames.push(`${frame.id} ${frame.status} ${path.basename(frame.sessionFile ?? "")}`);
		});
		const prompted = Promise.withResolvers<void>();
		const onProgress: ExecutorOptions["onProgress"] = progress => {
			if (progress.status === "running") prompted.resolve();
		};
		const running = runSaved("slow", { onProgress }, eventBus);
		await prompted.promise;
		// Readers outside omp tell a subagent's transcript by its parent session.
		expect((await records()).find(entry => entry.type === "session")?.parentSession).toBe(`${dir}.jsonl`);
		expect(roles(await records())).toEqual(["user"]);
		await Bun.write(path.join(dir, "gate"), "");
		await running;

		const turns = followUps(1);
		await message("lookup");
		await delivered((await turns)[0]!);
		await untilStatus("idle");

		const entries = await records();
		expect(roles(entries)).toEqual(["user", "assistant", "user", "assistant", "toolResult", "assistant"]);
		const messages = entries.filter(entry => entry.type === "message").map(entry => entry.message);
		expect(messages[1].content).toEqual([{ type: "text", text: "slow done turn=1" }]);
		expect(messages[3].content.map((block: { type: string }) => block.type)).toEqual(["text", "toolCall"]);
		expect(messages[4].toolCallId).toBe(messages[3].content[1].id);
		expect(messages[5].content[0].text).toContain("answer=PERSIMMON");
		expect(frames).toEqual([
			"Ext started Ext.jsonl",
			"Ext completed Ext.jsonl",
			"Ext started Ext.jsonl",
			"Ext completed Ext.jsonl",
		]);
	});

	it("ends the transcript of a failed turn with an exit record, so it does not read as still working", async () => {
		const result = await runSaved("put-crash a.txt x");

		expect(result.exitCode).toBe(1);
		const entries = await records();
		expect(entries.at(-1)).toMatchObject({ type: "custom", customType: "session_exit" });
		expect(entries.findLast(entry => entry.type === "message")?.message).toMatchObject({
			role: "assistant",
			stopReason: "error",
		});
	});

	it("lists an isolated agent while it works, refuses it messages, and keeps its transcript", async () => {
		const running = runSaved("slow", { worktree: dir });
		await untilStatus("running");
		const receipt = await message("recall");
		expect(receipt.outcome).toBe("failed");
		expect(receipt.error).toContain("isolated");
		await Bun.write(path.join(dir, "gate"), "");
		await running;

		const ref = AgentRegistry.global().get("Ext");
		expect(ref?.status).toBe("parked");
		expect(ref?.sessionFile).toBe(path.join(dir, "Ext.jsonl"));
		expect(roles(await records())).toEqual(["user", "assistant"]);
	});

	it("leaves no process behind for a spawn that opts out of being kept", async () => {
		const { pid } = recalled((await run("recall", { options: { keepAlive: false } })).output);

		expect(alive(pid)).toBe(false);
		expect(AgentRegistry.global().get("Ext")).toBeUndefined();
	});
});

describe("agent `acp` frontmatter", () => {
	it("defaults args and rejects a malformed block rather than loading a native agent", () => {
		const base = { name: "ext", description: "external" };

		expect(parseAgentFields({ ...base, acp: { command: " agy " } })?.acp).toEqual({ command: "agy", args: [] });
		expect(parseAgentFields({ ...base, acp: { args: ["acp"] } })).toBeNull();
		expect(parseAgentFields({ ...base, acp: { command: "agy", config: { model: 3 } } })).toBeNull();
		// Model ids are list values: a map key such as `gemini-4-carbon` would not survive frontmatter parsing.
		expect(
			parseAgentFields({
				...base,
				acp: { command: "agy", prompts: [{ model: "gemini-4-carbon", prompt: "Be terse." }] },
			})?.acp?.prompts,
		).toEqual({ "gemini-4-carbon": "Be terse." });
		expect(parseAgentFields({ ...base, acp: { command: "agy", prompts: { carbon: "x" } } })).toBeNull();
		expect(parseAgentFields({ ...base, acp: { command: "ext", blockedEfforts: [{ model: "slow" }] } })).toBeNull();
	});
});
