import type { Model } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { formatModelString } from "../config/model-resolver";
import acpModelMentionDescription from "../prompts/agents/acp-model-mention.md" with { type: "text" };
import modelMentionDescription from "../prompts/agents/model-mention.md" with { type: "text" };
import { MODEL_SPEED_TIERS, parseModelSpeed, supportedModelSpeeds } from "../config/service-tier";
import type { AcpModelCatalog } from "../task/acp/catalog";
import { getBundledAgent } from "../task/agents";
import type { AgentDefinition } from "../task/types";
import { parseEffort } from "../thinking/levels";
import {
	MODEL_MENTION_TAG_RE,
	mentionDispatchSelector,
	type ModelMention,
	type ModelMentionModifier,
	type ModelMentionModifiers,
	modelMentionDisplayName,
	modelMentionName,
	parseModelMentionModifier,
	withMentionModifiers,
} from "./model-mention-syntax";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";

/** Journal entry identifying a model the user authorized for delegation. */
export const MODEL_MENTION_ENTRY_TYPE = "model_mention";

/** The `m<N>` agents whose expanded mention tags appear in `text`. */
export function referencedModelAgents(text: string): Set<string> {
	return new Set(Array.from(text.matchAll(MODEL_MENTION_TAG_RE), match => match[1]!));
}

/** Replay valid branch entries, keeping the first occurrence of each agent and selector. */
export function readModelMentions(entries: readonly SessionEntry[]): ModelMention[] {
	const mentions: ModelMention[] = [];
	const agents = new Set<string>();
	const selectors = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== MODEL_MENTION_ENTRY_TYPE || !isRecord(entry.data)) continue;
		const { agent, selector, name, thinkingLevel, speed, acp } = entry.data;
		// Modifiers must be canonical spellings that the selector ends with.
		const effort = typeof thinkingLevel === "string" ? parseEffort(thinkingLevel) : undefined;
		const tier = typeof speed === "string" ? parseModelSpeed(speed) : undefined;
		if (
			typeof agent !== "string" ||
			!/^m\d+$/.test(agent) ||
			typeof selector !== "string" ||
			typeof name !== "string" ||
			effort !== thinkingLevel ||
			tier !== speed ||
			!selector.endsWith(withMentionModifiers("", { effort, speed: tier })) ||
			(acp !== undefined && (typeof acp !== "string" || !selector.startsWith(`${acp}/`)))
		)
			continue;
		if (agents.has(agent) || selectors.has(selector)) continue;
		agents.add(agent);
		selectors.add(selector);
		mentions.push({ agent, selector, name, thinkingLevel: effort, speed: tier, ...(acp ? { acp } : {}) });
	}
	return mentions;
}

/** A `^` selector resolved within the session picker's model scope. */
export type ResolvedModelMention = Omit<ModelMention, "agent">;

/** Session capabilities needed to authorize and persist model mentions. */
export interface ModelMentionHost {
	sessionManager: SessionManager;
	modelRegistry: ModelRegistry;
	scopedModels(): ReadonlyArray<Model>;
	/** User-authorized model agents inherited from the parent session. */
	inheritedAgents?: readonly AgentDefinition[];
	/** Models external ACP agents offer; a mention of one runs in that agent. */
	acpModels?: AcpModelCatalog;
}

/** Owns branch-local pseudonyms for models explicitly tagged by the user. */
export class ModelMentionRegistry {
	readonly #host: ModelMentionHost;
	readonly #inheritedAgents: readonly AgentDefinition[];
	#mentions: ModelMention[] = [];
	readonly #bySelector = new Map<string, ModelMention>();
	readonly #agents = new Set<string>();

	constructor(host: ModelMentionHost) {
		this.#host = host;
		this.#inheritedAgents = host.inheritedAgents ?? [];
	}

	/** Rebuild pseudonyms after resume, rewind, or a session switch. */
	syncFromBranch(): void {
		this.#mentions = readModelMentions(this.#host.sessionManager.getBranch());
		this.#bySelector.clear();
		this.#agents.clear();
		for (const agent of this.#inheritedAgents) {
			this.#agents.add(agent.name);
		}
		for (const mention of this.#mentions) {
			this.#bySelector.set(mention.selector, mention);
			this.#agents.add(mention.agent);
			// A resumed branch needs the agent definitions back before its tags can spawn.
			if (mention.acp) void this.#host.acpModels?.load();
		}
	}

	/** User-authorized model pseudonyms in first-mention order. */
	get mentions(): readonly ModelMention[] {
		return this.#mentions;
	}

	/**
	 * Resolve `provider/id[:level][:speed]` (modifiers in either order) within the session picker's
	 * model scope. Exact ids win: some contain colons (`qwen3:8b`) or end in a level name
	 * (`glm-4.7:max`). Levels and speeds the model cannot run stay unresolved.
	 */
	resolve(selector: string): ResolvedModelMention | undefined {
		const scoped = this.#host.scopedModels();
		const acp = this.#host.acpModels;
		const own = scoped.length > 0 ? scoped : this.#host.modelRegistry.getAvailable();
		// The session's own models come first, so an agent named like a provider never shadows one.
		const models = acp && acp.models.length > 0 ? [...own, ...acp.models] : own;
		const named = (id: string) => models.find(model => formatModelString(model) === id);
		const owner = (model: Model) => {
			const agent = acp?.ownerOf(model)?.name;
			return agent ? { acp: agent } : {};
		};
		const exact = named(selector);
		if (exact) return { selector, name: modelMentionDisplayName(exact), ...owner(exact) };
		// Peel at most one effort and one speed segment, in either order, until the rest names a model.
		const modifiers: ModelMentionModifiers = {};
		let base = selector;
		let peeled: ModelMentionModifier["kind"] | undefined;
		for (let round = 0; round < 2; round++) {
			const colon = base.lastIndexOf(":");
			if (colon <= 0) return undefined;
			const modifier = parseModelMentionModifier(base.slice(colon + 1));
			if (!modifier || modifier.kind === peeled) return undefined;
			peeled = modifier.kind;
			if (modifier.kind === "effort") modifiers.effort = modifier.effort;
			else modifiers.speed = modifier.speed;
			base = base.slice(0, colon);
			const model = named(base);
			if (!model) continue;
			const { effort, speed } = modifiers;
			if (effort && !getSupportedEfforts(model).includes(effort)) {
				// Keep a manually typed blocked tag bound to the ACP agent. Dispatch returns the
				// policy error; leaving it as plain text could send the task to a different agent.
				const blocked = acp?.ownerOf(model)?.acp?.blockedEfforts;
				if (!blocked?.some(pair => pair.model === model.id && pair.effort === effort)) return undefined;
			}
			// An external agent has no speed option, whatever lineage its model id suggests.
			if (speed && (acp?.ownerOf(model) || !supportedModelSpeeds(model).includes(speed))) return undefined;
			// A spelling whose canonical or dispatched selector is another model's id (`:ma` beside a
			// literal `…:max`) stays unresolved: the tag would name or run that other model.
			const canonical = withMentionModifiers(base, modifiers);
			const dispatch = withMentionModifiers(base, { effort });
			const isOtherModel = (id: string) =>
				id !== base &&
				(models.some(candidate => formatModelString(candidate) === id) ||
					(scoped.length > 0 &&
						this.#host.modelRegistry.getAvailable().some(candidate => formatModelString(candidate) === id)));
			if (isOtherModel(canonical) || isOtherModel(dispatch)) return undefined;
			return {
				selector: canonical,
				name: modelMentionName(modelMentionDisplayName(model), modifiers),
				...(effort ? { thinkingLevel: effort } : {}),
				...(speed ? { speed } : {}),
				...owner(model),
			};
		}
		return undefined;
	}

	/** Authorize a model selector explicitly introduced by the user. */
	register(selector: string): ModelMention | undefined {
		const match = this.#bySelector.get(selector) ?? this.resolve(selector);
		return match && this.#registerResolved(match);
	}

	#registerResolved(match: ResolvedModelMention): ModelMention {
		const existing = this.#bySelector.get(match.selector);
		if (existing) return existing;
		let next = 1;
		while (this.#agents.has(`m${next}`)) next++;
		const mention = { agent: `m${next}`, ...match };
		this.#host.sessionManager.appendCustomEntry(MODEL_MENTION_ENTRY_TYPE, mention);
		this.#mentions.push(mention);
		this.#bySelector.set(mention.selector, mention);
		this.#agents.add(mention.agent);
		return mention;
	}

	/** Expose inherited and session-tagged models as general-purpose task agents. */
	sessionAgents(): AgentDefinition[] {
		const task = getBundledAgent("task");
		if (!task) throw new Error("Bundled task agent is unavailable");
		const inheritedNames = new Set(this.#inheritedAgents.map(agent => agent.name));
		return [
			...this.#inheritedAgents,
			...this.#mentions
				.filter(mention => !inheritedNames.has(mention.agent))
				.flatMap((mention): AgentDefinition[] => {
					const description = prompt.render(mention.acp ? acpModelMentionDescription : modelMentionDescription, {
						name: mention.name,
						selector: mention.selector,
						effort: mention.thinkingLevel,
						speed: mention.speed,
					});
					if (mention.acp) {
						const agent = this.#host.acpModels?.agent(mention.acp);
						if (!agent?.acp) return [];
						const suffix = withMentionModifiers("", { effort: mention.thinkingLevel });
						const model = mention.selector.slice(mention.acp.length + 1, mention.selector.length - suffix.length);
						return [
							{
								...agent,
								name: mention.agent,
								description,
								acp: { ...agent.acp, model, effort: mention.thinkingLevel },
								filePath: undefined,
							},
						];
					}
					return [
						{
							...task,
							name: mention.agent,
							description,
							model: [mentionDispatchSelector(mention)],
							thinkingLevel: mention.thinkingLevel ?? task.thinkingLevel,
							serviceTier: mention.speed && MODEL_SPEED_TIERS[mention.speed],
							filePath: undefined,
						},
					];
				}),
		];
	}
}
