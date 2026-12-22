import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { createAcpItemMerger } from "@oh-my-pi/pi-coding-agent/autocomplete/model-mention";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ModelMentionRegistry } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AcpModelCatalog } from "@oh-my-pi/pi-coding-agent/task/acp/catalog";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { TempDir } from "@oh-my-pi/pi-utils";

const FAKE_AGENT = path.join(import.meta.dir, "fixtures", "fake-acp-agent.ts");

describe("ACP agent models as ^ mentions", () => {
	let dir: TempDir;
	let auth: AuthStorage;
	let registry: ModelRegistry;

	const ext: AgentDefinition = {
		name: "ext",
		description: "external",
		systemPrompt: "Be brief.",
		tools: ["read"],
		source: "user",
		acp: { command: process.execPath, args: [FAKE_AGENT], config: { model: "fast" } },
	};
	const native: AgentDefinition = { name: "plain", description: "native", systemPrompt: "", source: "user" };

	const catalog = () =>
		new AcpModelCatalog({
			agents: async () => [native, ext],
			cacheFile: dir.join("acp-models.json"),
		});
	const mentions = (acpModels: AcpModelCatalog, sessionManager = SessionManager.inMemory()) => {
		const mentionRegistry = new ModelMentionRegistry({
			sessionManager,
			modelRegistry: registry,
			scopedModels: () => [],
			acpModels,
		});
		mentionRegistry.syncFromBranch();
		return mentionRegistry;
	};

	beforeEach(async () => {
		dir = TempDir.createSync("omp-acp-mentions-");
		auth = await AuthStorage.create(":memory:");
		registry = new ModelRegistry(auth, "/nonexistent/acp-mentions/models.yml");
		vi.spyOn(registry, "getAvailable").mockReturnValue([]);
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		auth.close();
		await dir.remove();
	});

	it("lists each advertised model with the levels that model accepts, and tags run in the agent", async () => {
		const acp = catalog();
		const registryBefore = mentions(acp);
		// Nothing is known until the agent has been asked.
		expect(registryBefore.resolve("ext/slow")).toBeUndefined();

		await acp.probe();

		expect(createAcpItemMerger(acp)([]).map(item => item.selector)).toEqual(["ext/fast", "ext/slow"]);
		expect(acp.probe()).toBeUndefined();

		const tagged = mentions(acp);
		// `xhigh` is offered on `slow` only, and the agent offers no speeds.
		expect(tagged.resolve("ext/fast:xhigh")).toBeUndefined();
		expect(tagged.resolve("ext/slow:fast")).toBeUndefined();
		const mention = tagged.register("ext/slow:xhigh");
		expect(mention).toMatchObject({ agent: "m1", selector: "ext/slow:xhigh", name: "Slow · xhigh", acp: "ext" });

		const [agent] = tagged.sessionAgents();
		expect(agent).toMatchObject({
			name: "m1",
			systemPrompt: "Be brief.",
			tools: ["read"],
			acp: { command: process.execPath, config: { model: "fast" }, model: "slow", effort: "xhigh" },
		});
	});

	it("hides blocked levels but keeps explicit tags routed to the enforcing backend", async () => {
		const blockedEfforts = [{ model: "slow", effort: "low" }];
		const acp = new AcpModelCatalog({
			agents: async () => [{ ...ext, acp: { ...ext.acp!, blockedEfforts } }],
			cacheFile: dir.join("acp-models.json"),
		});
		await acp.probe();
		expect(acp.models.map(model => getSupportedEfforts(model))).toEqual([[Effort.Low], [Effort.High, Effort.XHigh]]);
		const tagged = mentions(acp);
		tagged.register("ext/slow:low");
		expect(tagged.sessionAgents()[0]?.acp).toMatchObject({ model: "slow", effort: "low", blockedEfforts });
	});

	it("answers from the disk cache without starting the agent, and restores tags on a resumed branch", async () => {
		const sessionManager = SessionManager.inMemory();
		const first = catalog();
		await first.probe();
		mentions(first, sessionManager).register("ext/slow");

		// `load` starts no agent: these models can only come from the first catalog's cache file.
		const cached = catalog();
		const resumed = mentions(cached, sessionManager);
		expect(resumed.sessionAgents()).toEqual([]);
		await cached.load();

		expect(cached.models.map(model => `${model.provider}/${model.id}`)).toEqual(["ext/fast", "ext/slow"]);
		expect(resumed.sessionAgents().map(agent => [agent.name, agent.acp?.model, agent.acp?.effort])).toEqual([
			["m1", "slow", undefined],
		]);
	});
});
