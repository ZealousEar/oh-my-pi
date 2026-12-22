/**
 * Loopback MCP server that lends the parent session's tools to an external ACP
 * agent.
 *
 * The external agent keeps its own harness; MCP is the extension point it
 * supports for extra tools. Calls take the same path as the eval tool bridge
 * ({@link callSessionTool}), so argument validation and the session's
 * permission pipeline apply exactly as they do for a bridged eval call.
 */
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema } from "@oh-my-pi/pi-ai";
import { isRecord, VERSION } from "@oh-my-pi/pi-utils";
import type { McpServer } from "@oh-my-pi/pi-utils/acp";
import { callSessionTool } from "../../eval/js/tool-bridge";
import { isEvalBridgeToolCallable } from "../../eval/tool-bridge-policy";
import type { JsonRpcResponse } from "../../mcp/types";
import type { ToolSession } from "../../tools";

/** Name the external agent sees the bridge under. */
export const ACP_TOOL_BRIDGE_NAME = "omp";

/**
 * Tools bound to the parent's own conversation or kernel. A bridged call would
 * act on the parent (its todo list, its user dialog, its eval variables, its
 * spawn depth) instead of on the external agent's run.
 */
const PARENT_BOUND_TOOLS: Record<string, true> = {
	ask: true,
	eval: true,
	goal: true,
	task: true,
	todo: true,
	wait: true,
	yield: true,
};

const MCP_PROTOCOL_VERSION = "2025-06-18";

export interface AcpToolBridge {
	/** ACP `mcpServers` entry pointing the external agent at this bridge. */
	server: McpServer;
	/** Tools served, sorted. */
	toolNames: string[];
	/** Requested or session tools that are not served, with the reason. */
	withheld: Array<{ name: string; reason: string }>;
	close(): Promise<void>;
}

interface BridgeTool {
	tool: AgentTool;
	definition: { name: string; description: string; inputSchema: Record<string, unknown> };
}

function resolveBridgeTools(
	session: ToolSession,
	allow: string[] | undefined,
): { tools: Map<string, BridgeTool>; withheld: AcpToolBridge["withheld"] } {
	const tools = new Map<string, BridgeTool>();
	const withheld: AcpToolBridge["withheld"] = [];
	const authorized = new Set(session.getEvalBridgeToolNames?.() ?? []);
	for (const name of allow ?? authorized) {
		if (PARENT_BOUND_TOOLS[name]) {
			withheld.push({ name, reason: "acts on the parent session" });
			continue;
		}
		const tool = authorized.has(name) ? session.getToolForEvalBridge?.(name) : undefined;
		if (!tool) {
			withheld.push({ name, reason: "not available in the parent session" });
			continue;
		}
		if (!isEvalBridgeToolCallable(tool)) {
			withheld.push({ name, reason: "needs a direct tool call" });
			continue;
		}
		tools.set(tool.name, {
			tool,
			definition: { name: tool.name, description: tool.description, inputSchema: toolWireSchema(tool) },
		});
	}
	return { tools, withheld };
}

function rpcError(id: string | number | null, code: number, message: string): JsonRpcResponse {
	return { jsonrpc: "2.0", id: id ?? 0, error: { code, message } };
}

async function callTool(
	session: ToolSession,
	tools: Map<string, BridgeTool>,
	params: Record<string, unknown> | undefined,
	signal: AbortSignal,
): Promise<{ content: Array<Record<string, unknown>>; isError?: boolean }> {
	const name = typeof params?.name === "string" ? params.name : "";
	const entry = tools.get(name);
	if (!entry) return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
	try {
		const value = await callSessionTool(entry.tool.name, params?.arguments ?? {}, { session, signal });
		if (typeof value === "string") return { content: [{ type: "text", text: value }] };
		// A tool result is `{ text, images?, hasError? }`; the bridge's other value shapes
		// belong to eval-only helpers this server never lists, so anything else is passed as JSON.
		const record: Record<string, unknown> = isRecord(value) ? value : {};
		if (typeof record.text !== "string") return { content: [{ type: "text", text: JSON.stringify(value) }] };
		const content: Array<Record<string, unknown>> = [{ type: "text", text: record.text }];
		if (Array.isArray(record.images)) {
			for (const image of record.images) if (isRecord(image)) content.push({ type: "image", ...image });
		}
		return record.hasError === true ? { content, isError: true } : { content };
	} catch (error) {
		return {
			content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
			isError: true,
		};
	}
}

/**
 * Serve `allow` (default: every tool the session authorizes for bridged calls)
 * to an external agent. Returns `undefined` when no tool would be served, so
 * the agent is not handed an empty server.
 */
export function startAcpToolBridge(args: {
	session: ToolSession;
	allow: string[] | undefined;
	/** The abort signal of the turn a call arrives in: the server outlives a turn, a call does not. */
	signal: () => AbortSignal;
}): {
	bridge?: AcpToolBridge;
	withheld: AcpToolBridge["withheld"];
} {
	const { session, signal } = args;
	const { tools, withheld } = resolveBridgeTools(session, args.allow);
	if (tools.size === 0) return { withheld };

	const token = `${crypto.randomUUID()}${crypto.randomUUID()}`;
	const authorization = `Bearer ${token}`;
	const definitions = [...tools.values()].map(entry => entry.definition);

	const handle = async (message: unknown): Promise<JsonRpcResponse | undefined> => {
		if (!isRecord(message) || typeof message.method !== "string") return rpcError(null, -32600, "Invalid request");
		const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : undefined;
		// Notifications (`notifications/initialized`, cancellations) take no reply.
		if (id === undefined) return undefined;
		const params = isRecord(message.params) ? message.params : undefined;
		switch (message.method) {
			case "initialize":
				return {
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion:
							typeof params?.protocolVersion === "string" ? params.protocolVersion : MCP_PROTOCOL_VERSION,
						capabilities: { tools: {} },
						serverInfo: { name: ACP_TOOL_BRIDGE_NAME, version: VERSION },
					},
				};
			case "ping":
				return { jsonrpc: "2.0", id, result: {} };
			case "tools/list":
				return { jsonrpc: "2.0", id, result: { tools: definitions } };
			case "tools/call":
				return { jsonrpc: "2.0", id, result: await callTool(session, tools, params, signal()) };
			default:
				return rpcError(id, -32601, `Method not found: ${message.method}`);
		}
	};

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		// Tool calls run as long as the tool does; Bun's default 10 s idle cut would drop them.
		idleTimeout: 0,
		async fetch(request) {
			if (request.headers.get("authorization") !== authorization) return new Response(null, { status: 401 });
			// No server-initiated stream: every reply rides its own POST.
			if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
			let body: unknown;
			try {
				body = await request.json();
			} catch {
				return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 });
			}
			if (Array.isArray(body)) {
				const replies = (await Promise.all(body.map(handle))).filter(reply => reply !== undefined);
				return replies.length > 0 ? Response.json(replies) : new Response(null, { status: 202 });
			}
			const reply = await handle(body);
			return reply ? Response.json(reply) : new Response(null, { status: 202 });
		},
	});

	return {
		withheld,
		bridge: {
			server: {
				type: "http",
				name: ACP_TOOL_BRIDGE_NAME,
				url: `http://127.0.0.1:${server.port}/mcp`,
				headers: [{ name: "Authorization", value: authorization }],
			},
			toolNames: [...tools.keys()].sort(),
			withheld,
			close: () => server.stop(true),
		},
	};
}
