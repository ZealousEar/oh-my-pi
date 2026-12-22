/**
 * Minimal ACP agent for the external-agent backend tests. The prompt text picks
 * the script: `lookup` narrates, calls the lent `vault_lookup` tool over MCP and
 * answers; `hang` starts a tool call and waits for `session/cancel`; `report`
 * answers with the session's model, thinking level and the prompt it was given;
 * `recall` answers with the process id, the session id, the count of prompts
 * this session has taken and whether the session was resumed; `slow` answers
 * once the file `FAKE_ACP_GATE` exists; `put <file> <text>` writes the file in the
 * session's cwd and answers with its process id, that cwd and the MCP servers it
 * was offered, `put-crash` exits right after writing. `FAKE_ACP_RESUME` makes the agent offer
 * `session/resume`. The thinking levels on offer depend on the selected model,
 * as real agents' do.
 */
import * as fs from "node:fs";
import {
	type Agent,
	AgentSideConnection,
	type McpServer,
	ndJsonStream,
	type SessionConfigOption,
} from "@oh-my-pi/pi-utils/acp";

const stdout = Bun.stdout.writer();
const toClient = new WritableStream<Uint8Array>({
	async write(chunk) {
		stdout.write(chunk);
		await stdout.flush();
	},
});

let mcp: McpServer | undefined;
let cwd = "";
const config: SessionConfigOption[] = [
	{
		id: "model",
		name: "Model",
		category: "model",
		type: "select",
		currentValue: "fast",
		options: [
			{ value: "fast", name: "Fast" },
			{ value: "slow", name: "Slow" },
		],
	},
	{
		id: "thinking",
		name: "Thinking",
		category: "thought_level",
		type: "select",
		currentValue: "low",
		options: [{ value: "low", name: "Low" }],
	},
];
const LEVELS: Record<string, string[]> = { fast: ["low"], slow: ["low", "high", "xhigh"] };
/** The cancel of the prompt in flight: each prompt waits on its own. */
let cancelled = Promise.withResolvers<void>();
let turns = 0;
let resumed = false;

async function mcpCall(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
	if (mcp?.type !== "http") throw new Error("no HTTP MCP server was offered");
	const response = await fetch(mcp.url, {
		method: "POST",
		headers: { "content-type": "application/json", ...Object.fromEntries(mcp.headers.map(h => [h.name, h.value])) },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	const body = (await response.json()) as { result: Record<string, unknown> };
	return body.result;
}

new AgentSideConnection(
	(connection): Agent => {
		const say = (sessionId: string, text: string) =>
			connection.sessionUpdate({
				sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
			});
		return {
			initialize: () => ({
				protocolVersion: 1,
				agentCapabilities: {
					mcpCapabilities: { http: true },
					...(process.env.FAKE_ACP_RESUME ? { sessionCapabilities: { resume: {} } } : {}),
				},
				agentInfo: { name: "Fake Agent", version: "0.0.1" },
			}),
			newSession: params => {
				mcp = params.mcpServers[0];
				cwd = params.cwd;
				return { sessionId: "s1", configOptions: config };
			},
			resumeSession: params => {
				mcp = params.mcpServers?.[0];
				resumed = true;
				return {};
			},
			setSessionConfigOption: params => {
				const option = config.find(entry => entry.id === params.configId);
				if (option?.type === "select" && typeof params.value === "string") option.currentValue = params.value;
				const thinking = config[1];
				if (params.configId === "model" && thinking?.type === "select" && typeof params.value === "string") {
					thinking.options = (LEVELS[params.value] ?? []).map(value => ({ value, name: value }));
					thinking.currentValue = "low";
				}
				return { configOptions: config };
			},
			cancel: () => cancelled.resolve(),
			prompt: async params => {
				const { sessionId } = params;
				const text = params.prompt.map(block => (block.type === "text" ? block.text : "")).join("");
				cancelled = Promise.withResolvers<void>();
				turns++;
				const put = /\b(put|put-crash) (\S+) (\S+)/.exec(text);
				if (put) {
					fs.writeFileSync(`${cwd}/${put[2]}`, `${put[3]}\n`);
					if (put[1] === "put-crash") process.exit(3);
					await say(sessionId, JSON.stringify({ pid: process.pid, cwd, mcp: mcp?.name ?? null }));
					return { stopReason: "end_turn" };
				}
				if (text.includes("recall")) {
					await say(sessionId, `pid=${process.pid} session=${sessionId} turn=${turns} resumed=${resumed}`);
					return { stopReason: "end_turn", usage: { totalTokens: 7, inputTokens: 5, outputTokens: 2 } };
				}
				if (text.includes("slow")) {
					const gate = process.env.FAKE_ACP_GATE ?? "";
					while (!fs.existsSync(gate)) await Bun.sleep(5);
					await say(sessionId, `slow done turn=${turns}`);
					return { stopReason: "end_turn" };
				}
				if (text.includes("report")) {
					await say(sessionId, `model=${config[0]?.currentValue} thinking=${config[1]?.currentValue}\n${text}`);
					return { stopReason: "end_turn" };
				}
				await say(sessionId, "Looking it up.");
				await connection.sessionUpdate({
					sessionId,
					update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "vault", status: "in_progress" },
				});
				if (text.includes("hang")) {
					await cancelled.promise;
					await Bun.write(process.env.FAKE_ACP_CANCEL_MARK ?? "", "cancelled");
					return { stopReason: "cancelled" };
				}
				const listed = (await mcpCall("tools/list", {})) as { tools: Array<{ name: string }> };
				const called = (await mcpCall("tools/call", { name: "vault_lookup", arguments: { key: "alpha" } })) as {
					content: Array<{ text: string }>;
				};
				await connection.sessionUpdate({
					sessionId,
					update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" },
				});
				await say(sessionId, `tools=${listed.tools.map(tool => tool.name).join(",")} `);
				await say(sessionId, `answer=${called.content[0]?.text}`);
				return { stopReason: "end_turn", usage: { totalTokens: 30, inputTokens: 20, outputTokens: 10 } };
			},
		};
	},
	ndJsonStream(toClient, Bun.stdin.stream()),
);
