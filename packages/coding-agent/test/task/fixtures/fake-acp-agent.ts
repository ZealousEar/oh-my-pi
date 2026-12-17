/**
 * Minimal ACP agent for the external-agent backend tests. The prompt text picks
 * the script: `lookup` narrates, calls the lent `vault_lookup` tool over MCP and
 * answers; `hang` starts a tool call and waits for `session/cancel`; `report`
 * answers with the session's model, thinking level and the prompt it was given.
 * The thinking levels on offer depend on the selected model, as real agents' do.
 */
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
const cancelled = Promise.withResolvers<void>();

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
				agentCapabilities: { mcpCapabilities: { http: true } },
				agentInfo: { name: "Fake Agent", version: "0.0.1" },
			}),
			newSession: params => {
				mcp = params.mcpServers[0];
				return { sessionId: "s1", configOptions: config };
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
