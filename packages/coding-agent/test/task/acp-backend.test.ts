import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { parseAgentFields } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { runAcpSubagent } from "@oh-my-pi/pi-coding-agent/task/acp/backend";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const FAKE_AGENT = path.join(import.meta.dir, "fixtures", "fake-acp-agent.ts");

describe("external ACP agent backend", () => {
	let dir: string;
	let vaultCalls: unknown[];

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-backend-"));
		vaultCalls = [];
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	function run(task: string, extra: { config?: Record<string, string>; options?: Partial<ExecutorOptions> } = {}) {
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
		} as unknown as ToolSession;
		return runAcpSubagent({
			backend: {
				command: process.execPath,
				args: [FAKE_AGENT],
				env: { FAKE_ACP_CANCEL_MARK: path.join(dir, "cancelled") },
				...(extra.config ? { config: extra.config } : {}),
			},
			executable: process.execPath,
			session,
			options: {
				cwd: dir,
				agent: { name: "ext", description: "external", systemPrompt: "", source: "user" },
				task,
				index: 0,
				id: "Ext",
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
});

describe("agent `acp` frontmatter", () => {
	it("defaults args and rejects a malformed block rather than loading a native agent", () => {
		const base = { name: "ext", description: "external" };

		expect(parseAgentFields({ ...base, acp: { command: " agy " } })?.acp).toEqual({ command: "agy", args: [] });
		expect(parseAgentFields({ ...base, acp: { args: ["acp"] } })).toBeNull();
		expect(parseAgentFields({ ...base, acp: { command: "agy", config: { model: 3 } } })).toBeNull();
	});
});
