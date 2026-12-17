/**
 * The models external ACP agents offer, as `^` mention candidates.
 *
 * An ACP agent names its models only inside a session, so each agent is asked
 * once (a short-lived session with no prompt turn) and the answer is cached on
 * disk against the agent binary. The entries exist for mentions alone: they
 * are never registered as session models, since the agent runs its own loop.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { $which, getAgentCacheDir, isEnoent, isRecord, logger, VERSION } from "@oh-my-pi/pi-utils";
import { ClientSideConnection, ndJsonStream, type SessionConfigOption } from "@oh-my-pi/pi-utils/acp";
import { parseEffort } from "../../thinking/levels";
import type { AcpAgentBackend, AgentDefinition } from "../types";

const PROBE_TIMEOUT_MS = 30_000;
const CACHE_FILE = "acp-models.json";

/** One model an ACP agent advertises, with the thinking levels it accepts for that model. */
export interface AcpAdvertisedModel {
	id: string;
	name: string;
	efforts: string[];
}

/** Resolve the binary an `acp` block names, or `undefined` when it is not installed. */
export function resolveAcpExecutable(backend: AcpAgentBackend): string | undefined {
	return path.isAbsolute(backend.command) ? backend.command : ($which(backend.command) ?? undefined);
}

function selectValues(option: SessionConfigOption | undefined): Array<{ value: string; name: string }> {
	if (option?.type !== "select") return [];
	return option.options.map(entry => ({ value: entry.value, name: entry.name ?? entry.value }));
}

/**
 * Ask an ACP agent which models it offers. Thinking levels differ per model,
 * so each model is selected in turn and the levels read back.
 */
export async function probeAcpModels(backend: AcpAgentBackend, executable: string): Promise<AcpAdvertisedModel[]> {
	const child = Bun.spawn([executable, ...backend.args], {
		// A neutral directory: the probe is not work in the user's project.
		cwd: os.tmpdir(),
		env: { ...process.env, ...backend.env },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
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
	const connection = new ClientSideConnection(
		() => ({
			requestPermission: () => ({ outcome: { outcome: "cancelled" } }),
			sessionUpdate: () => {},
		}),
		ndJsonStream(toAgent, child.stdout as ReadableStream<Uint8Array>),
	);
	const stop = Promise.withResolvers<never>();
	stop.promise.catch(() => {});
	const timer = setTimeout(() => stop.reject(new Error("timed out")), PROBE_TIMEOUT_MS);
	void child.exited.then(code => stop.reject(new Error(`exited with code ${code}`)));
	const step = <T>(work: Promise<T>): Promise<T> => Promise.race([work, stop.promise]);
	try {
		await step(
			connection.initialize({
				protocolVersion: 1,
				clientCapabilities: {},
				clientInfo: { name: "omp", version: VERSION },
			}),
		);
		const created = await step(connection.newSession({ cwd: os.tmpdir(), mcpServers: [] }));
		let options = created.configOptions ?? [];
		const modelOption = options.find(option => option.category === "model");
		const models: AcpAdvertisedModel[] = [];
		for (const { value, name } of selectValues(modelOption)) {
			if (modelOption && options.find(option => option.id === modelOption.id)?.currentValue !== value) {
				options = (
					await step(
						connection.setSessionConfigOption({
							sessionId: created.sessionId,
							configId: modelOption.id,
							value,
						}),
					)
				).configOptions;
			}
			const efforts = selectValues(options.find(option => option.category === "thought_level"));
			models.push({ id: value, name, efforts: efforts.map(entry => entry.value) });
		}
		return models;
	} finally {
		clearTimeout(timer);
		await Promise.resolve(stdin.end()).catch(() => {});
		await Promise.race([child.exited, Bun.sleep(1_000)]);
		child.kill();
	}
}

function isAdvertisedModel(value: unknown): value is AcpAdvertisedModel {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		typeof value.name === "string" &&
		Array.isArray(value.efforts) &&
		value.efforts.every(entry => typeof entry === "string")
	);
}

async function readCache(file: string): Promise<Record<string, AcpAdvertisedModel[]>> {
	try {
		const data: unknown = await Bun.file(file).json();
		if (!isRecord(data)) return {};
		const cache: Record<string, AcpAdvertisedModel[]> = {};
		for (const [key, entry] of Object.entries(data)) {
			if (Array.isArray(entry) && entry.every(isAdvertisedModel)) cache[key] = entry;
		}
		return cache;
	} catch (error) {
		if (!isEnoent(error)) logger.warn("ACP model cache is unreadable", { file, error: String(error) });
		return {};
	}
}

/** API tag of mention candidates: no provider transport serves it, so one can never be streamed. */
const ACP_MENTION_API = "acp-agent";

/** A mention candidate: `provider` is the agent's name, `id` the agent's model value. */
function mentionModel(agent: AgentDefinition, advertised: AcpAdvertisedModel): Model {
	const efforts = advertised.efforts
		.map(parseEffort)
		.filter(
			(effort): effort is Effort =>
				effort !== undefined &&
				!agent.acp?.blockedEfforts?.some(pair => pair.model === advertised.id && pair.effort === effort),
		);
	return buildModel({
		id: advertised.id,
		name: advertised.name,
		api: ACP_MENTION_API,
		provider: agent.name,
		baseUrl: "",
		reasoning: efforts.length > 0,
		thinking: efforts.length > 0 ? { mode: "effort", efforts } : undefined,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		// The agent bills its own subscription; omp sees no token price.
		pricingStatus: "included",
		contextWindow: 0,
		maxTokens: 0,
	});
}

export interface AcpModelCatalogHost {
	/** The agent definitions in reach of the session. */
	agents(): Promise<readonly AgentDefinition[]>;
	/** Where probe results are cached; defaults to the agent cache directory. */
	cacheFile?: string;
}

/** Session-scoped view of the ACP agents in reach and the models they advertise. */
export class AcpModelCatalog {
	readonly #host: AcpModelCatalogHost;
	readonly #cacheFile: string;
	#agents = new Map<string, AgentDefinition>();
	#keys = new Map<string, { key: string; executable: string }>();
	#advertised = new Map<string, AcpAdvertisedModel[]>();
	#failed = new Set<string>();
	#models: readonly Model[] = [];
	#owners = new Map<Model, AgentDefinition>();
	#loading?: Promise<void>;
	#probing?: Promise<void>;
	#loaded = false;

	constructor(host: AcpModelCatalogHost) {
		this.#host = host;
		this.#cacheFile = host.cacheFile ?? path.join(getAgentCacheDir(), CACHE_FILE);
	}

	/** Mention candidates; the array keeps its identity until the set changes. */
	get models(): readonly Model[] {
		return this.#models;
	}

	/** The ACP agent that offers `model`, or `undefined` for a model of the session's own. */
	ownerOf(model: Model): AgentDefinition | undefined {
		return this.#owners.get(model);
	}

	/** A discovered ACP agent by name. */
	agent(name: string): AgentDefinition | undefined {
		return this.#agents.get(name);
	}

	/** Find the ACP agents in reach and read their cached model lists. Starts no agent. */
	load(): Promise<void> {
		this.#loading ??= this.#load().catch(error => {
			logger.warn("ACP agent discovery failed", { error: String(error) });
		});
		return this.#loading;
	}

	/**
	 * Ask every agent whose models are still unknown. Returns the pass to wait
	 * for, or `undefined` when nothing is left to ask.
	 */
	probe(): Promise<void> | undefined {
		if (this.#probing) return this.#probing;
		if (this.#loaded && this.#pending().length === 0) return undefined;
		this.#probing = this.load()
			.then(() => this.#probePending())
			.finally(() => {
				this.#probing = undefined;
			});
		return this.#probing;
	}

	#pending(): string[] {
		return [...this.#keys.keys()].filter(name => !this.#advertised.has(name) && !this.#failed.has(name));
	}

	async #probePending(): Promise<void> {
		const pending = this.#pending();
		if (pending.length === 0) return;
		await Promise.all(
			pending.map(async name => {
				const backend = this.#agents.get(name)?.acp;
				const target = this.#keys.get(name);
				if (!backend || !target) return;
				try {
					const models = await probeAcpModels(backend, target.executable);
					this.#advertised.set(name, models);
					const cache = await readCache(this.#cacheFile);
					cache[target.key] = models;
					await Bun.write(this.#cacheFile, JSON.stringify(cache));
				} catch (error) {
					// One failed probe per session: a logged-out agent must not respawn on every keystroke.
					this.#failed.add(name);
					logger.warn("ACP agent did not list its models", { agent: name, error: String(error) });
				}
			}),
		);
		this.#rebuild();
	}

	async #load(): Promise<void> {
		const agents = await this.#host.agents();
		const cache = await readCache(this.#cacheFile);
		for (const agent of agents) {
			if (!agent.acp || this.#agents.has(agent.name)) continue;
			this.#agents.set(agent.name, agent);
			const executable = resolveAcpExecutable(agent.acp);
			if (!executable) continue;
			// A replaced binary may offer other models: its size and mtime are part of the key.
			const stat = await fs.stat(executable).catch(() => undefined);
			if (!stat) continue;
			const key = JSON.stringify([executable, stat.size, stat.mtimeMs, agent.acp.args, agent.acp.env ?? {}]);
			this.#keys.set(agent.name, { key, executable });
			const cached = cache[key];
			if (cached) this.#advertised.set(agent.name, cached);
		}
		this.#loaded = true;
		this.#rebuild();
	}

	#rebuild(): void {
		const models: Model[] = [];
		const owners = new Map<Model, AgentDefinition>();
		for (const [name, advertised] of this.#advertised) {
			const agent = this.#agents.get(name);
			if (!agent) continue;
			for (const entry of advertised) {
				const model = mentionModel(agent, entry);
				models.push(model);
				owners.set(model, agent);
			}
		}
		this.#models = models;
		this.#owners = owners;
	}
}
