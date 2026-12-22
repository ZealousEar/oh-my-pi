/**
 * Model presets: named snapshots of the routing configuration — `modelRoles`,
 * `retry.fallbackChains`, `cycleOrder` and `defaultThinkingLevel` — saved whole
 * ({@link ModelPresetV1}) and switched to by name.
 *
 * Presets persist to the global config (`modelPresets.<name>`); a project config
 * may also define presets, which are listed and applied but never copied into
 * the global file.
 *
 * A session is on a preset by name, recorded in its session file
 * (`SessionModelPreset`): the preset's snapshot, as it is defined now, overrides
 * config, so a preset edit reaches the session while a switch in another session
 * does not. The snapshot is complete: a role it leaves out is unset, and its
 * fallback chains and cycle order replace config's. A role or `defaultThinkingLevel`
 * edit made while on it (the model hub, `/settings`, `cfg://`) stays the session's
 * own until `/modelpreset save` writes it back; a fallback chain or cycle order edit
 * stays the session's runtime override. With `modelRoleStorage: session` every
 * model hub role edit is the session's own this way, over config roles when it
 * is on no preset. `modelPreset` in config names the preset new sessions start
 * on; only global and project storage update it on switch.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { AUTO_THINKING, automaticThinkingLevel, parseConfiguredThinkingLevel } from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import { errorMessage, isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../session/agent-session";
import { cfgDefaultThinkingLevel, cfgRetryFallbackChains } from "../session/settings";
import { pickDefaultAvailableModel, resolveModelRoleValue, scopeAllowList } from "./model-resolver";
import {
	cfgCycleOrder,
	cfgModelPreset,
	cfgModelPresets,
	cfgModelRoles,
	cfgModelRoleStorage,
	type DefaultThinkingLevel,
	hasSessionModelPresetEdits,
	type ModelPresetV1,
	type SessionModelPreset,
} from "./model-settings";
import { modelRoleValueFromUnknown, type Settings, type SettingProvenance } from "./settings";

/** Preset names: a letter, then letters, digits, spaces, `-` or `_`. */
const PRESET_NAME_PATTERN = /^[a-zA-Z][\w -]*$/;

export function isValidModelPresetName(name: string): boolean {
	return PRESET_NAME_PATTERN.test(name);
}

type PresetLookup =
	| { kind: "found"; preset: ModelPresetV1 }
	| { kind: "missing" }
	| { kind: "invalid"; reason: string };

/**
 * Strictly parse `value` as a preset's default thinking level: a concrete thinking effort or the
 * `auto` sentinel. `inherit` and `off` are valid session selectors but not members of the
 * `defaultThinkingLevel` enum, so they are rejected alongside garbage.
 */
function parsePresetThinkingLevel(value: unknown): DefaultThinkingLevel | undefined {
	if (typeof value !== "string") return undefined;
	const parsed = parseConfiguredThinkingLevel(value);
	if (parsed === undefined) return undefined;
	if (parsed === AUTO_THINKING) return parsed;
	return THINKING_EFFORTS.find(effort => effort === parsed);
}

/**
 * Strictly parse arbitrary stored JSON into a {@link ModelPresetV1}.
 *
 * Malformed input is REJECTED rather than coerced into an (empty but applicable) preset: a bad
 * preset must never wipe the user's routing configuration. `version` must be exactly `1`;
 * `roles`, `fallbackChains`, `cycleOrder` and `defaultThinkingLevel` are all required and must be
 * well-typed. Role values may be a string or a string array (normalized via
 * {@link modelRoleValueFromUnknown}).
 */
export function parseModelPreset(raw: unknown): { ok: true; preset: ModelPresetV1 } | { ok: false; error: string } {
	if (!isRecord(raw)) return { ok: false, error: "Preset is not an object." };
	if (raw.version !== 1) {
		return { ok: false, error: `Unsupported preset version ${JSON.stringify(raw.version)}; expected 1.` };
	}
	if (!isRecord(raw.roles)) return { ok: false, error: `Preset "roles" must be a role → selector record.` };
	const roles: Record<string, string> = {};
	for (const [role, value] of Object.entries(raw.roles)) {
		const normalized = modelRoleValueFromUnknown(value);
		if (normalized === undefined || normalized.length === 0) {
			return { ok: false, error: `Preset role "${role}" must be a model selector string (or string array).` };
		}
		roles[role] = normalized;
	}
	if (!isRecord(raw.fallbackChains)) {
		return { ok: false, error: `Preset "fallbackChains" must be a record of selector arrays.` };
	}
	const fallbackChains: Record<string, string[]> = {};
	for (const [key, value] of Object.entries(raw.fallbackChains)) {
		if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === "string")) {
			return { ok: false, error: `Preset fallback chain "${key}" must be an array of selector strings.` };
		}
		fallbackChains[key] = [...value];
	}
	const rawCycleOrder = raw.cycleOrder;
	if (!Array.isArray(rawCycleOrder) || !rawCycleOrder.every((entry): entry is string => typeof entry === "string")) {
		return { ok: false, error: `Preset "cycleOrder" must be an array of role ids.` };
	}
	const defaultThinkingLevel = parsePresetThinkingLevel(raw.defaultThinkingLevel);
	if (defaultThinkingLevel === undefined) {
		return {
			ok: false,
			error: `Preset "defaultThinkingLevel" ${JSON.stringify(raw.defaultThinkingLevel)} is not a thinking effort or "auto".`,
		};
	}
	return {
		ok: true,
		preset: { version: 1, roles, fallbackChains, cycleOrder: [...rawCycleOrder], defaultThinkingLevel },
	};
}

/** Look a preset up whole from the highest layer owning its name — same-name entries never merge. */
export function getModelPreset(settings: Settings, name: string): PresetLookup {
	const owned = settings.getOwnedModelPreset(name);
	if (!owned) return { kind: "missing" };
	const parsed = parseModelPreset(owned.entry);
	return parsed.ok ? { kind: "found", preset: parsed.preset } : { kind: "invalid", reason: parsed.error };
}

/** The preset a new session starts on: `modelPreset` from config, while that preset still exists. */
export function defaultSessionModelPreset(settings: Settings): SessionModelPreset | undefined {
	const name = cfgModelPreset.get(settings);
	return name !== undefined && settings.getOwnedModelPreset(name) ? { preset: name } : undefined;
}

/**
 * The preset a starting session goes on: `requested` (`--preset`), else the one its session file
 * `recorded` (`null`: it left its preset with `/modelpreset clear`), else the configured default.
 */
export function startupSessionModelPreset(
	settings: Settings,
	recorded: SessionModelPreset | null | undefined,
	requested: string | undefined,
): SessionModelPreset | undefined {
	if (requested !== undefined) return { preset: requested };
	if (recorded === null) return undefined;
	return recorded ?? defaultSessionModelPreset(settings);
}

/**
 * The session's preset while it decides roles: one that still exists, or one the session holds
 * edits on. A session on a deleted preset with no edits is on config `modelRoles` alone.
 */
export function sessionModelPresetInEffect(settings: Settings): SessionModelPreset | undefined {
	const current = settings.sessionModelPreset;
	if (!current) return undefined;
	return hasSessionModelPresetEdits(current) ||
		(current.preset !== undefined && settings.getOwnedModelPreset(current.preset))
		? current
		: undefined;
}

/**
 * The effective `defaultThinkingLevel` when the saved preset the session is on sets one: the
 * preset's, unless a `--config` overlay or runtime override above it sets another.
 */
export function sessionModelPresetThinkingLevel(settings: Settings): ConfiguredThinkingLevel | undefined {
	const current = settings.sessionModelPreset;
	if (!current) return undefined;
	if (
		current.defaultThinkingLevel === undefined &&
		(current.preset === undefined || getModelPreset(settings, current.preset).kind !== "found")
	) {
		return undefined;
	}
	return parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(settings));
}

/**
 * Whether two session model presets put a session on the same roles and thinking level; `null`
 * (recorded as left) and undefined (none) both mean no preset.
 */
export function sameSessionModelPreset(
	a: SessionModelPreset | null | undefined,
	b: SessionModelPreset | null | undefined,
): boolean {
	if (!a || !b) return !a && !b;
	if (a.preset !== b.preset || a.defaultThinkingLevel !== b.defaultThinkingLevel) return false;

	const aRoles = a.roles;
	const bRoles = b.roles;
	if (aRoles === undefined || bRoles === undefined) return aRoles === bRoles;
	const roles = Object.keys(aRoles);
	return roles.length === Object.keys(bRoles).length && roles.every(role => aRoles[role] === bRoles[role]);
}

/**
 * Apply a model hub role edit to the session alone: `role` becomes `value` (unset when undefined,
 * even where the preset or config assigns it) over the session's preset, or over config roles when
 * it is on none, replacing a launch-flag override of the role. The edit is recorded in the session
 * file, so a resume keeps it, until `/modelpreset save` writes it back.
 */
export function editSessionModelRole(
	settings: Settings,
	session: Pick<AgentSession, "setModelPreset">,
	role: string,
	value: string | undefined,
): void {
	const current = sessionModelPresetInEffect(settings);
	settings.clearModelRoleOverride(role);
	session.setModelPreset({ ...current, roles: { ...current?.roles, [role]: value ?? null } });
}

/** Saved preset names, sorted; names a `--config`/runtime `null` tombstone hides are left out. */
export function getModelPresetNames(settings: Settings): string[] {
	return Object.keys(cfgModelPresets.get(settings))
		.filter(name => settings.getOwnedModelPreset(name) !== undefined)
		.sort((a, b) => a.localeCompare(b));
}

/** The saved preset the session is on without role edits of its own; undefined when on none, edited, or gone. */
export function findActiveModelPreset(settings: Settings): string | undefined {
	const current = settings.sessionModelPreset;
	if (current?.preset === undefined || hasSessionModelPresetEdits(current)) return undefined;
	return getModelPreset(settings, current.preset).kind === "found" ? current.preset : undefined;
}

/**
 * Save `name` in the global config, overwriting a preset of the same name. A session on a preset
 * saves that preset's roles under its own role edits (an unset role is dropped) and its
 * `defaultThinkingLevel`, with the fallback chains and cycle order the session now has; a session
 * on none saves its effective routing. Only this entry is written, so presets defined by a
 * project config are never copied globally.
 *
 * @throws Error when `name` is not a valid preset name.
 */
export function saveModelPreset(settings: Settings, name: string): ModelPresetV1 {
	if (!isValidModelPresetName(name)) {
		throw new Error(`Invalid preset name "${name}": use a letter, then letters, digits, space, - or _`);
	}
	const preset = sessionModelPresetToSave(settings);
	cfgModelPresets.setEntry(settings, name, preset);
	return preset;
}

/**
 * `/modelpreset save`: {@link saveModelPreset}, then put the session on the saved preset. While a
 * layer above global config still defines `name`, the session keeps its roles, edits included,
 * rather than going onto that other preset.
 *
 * @throws Error when `name` is not a valid preset name.
 */
export function saveSessionModelPreset(
	settings: Settings,
	session: Pick<AgentSession, "setModelPreset">,
	name: string,
): { message: string; shadowed: boolean } {
	saveModelPreset(settings, name);
	const outcome = modelPresetSaveOutcome(settings, name);
	if (!outcome.shadowed) session.setModelPreset({ preset: name });
	return outcome;
}

/** Capture the current EFFECTIVE routing configuration as a {@link ModelPresetV1}. */
export function captureModelPreset(settings: Settings): ModelPresetV1 {
	const fallbackChains: Record<string, string[]> = {};
	for (const [key, chain] of Object.entries(cfgRetryFallbackChains.get(settings))) {
		if (Array.isArray(chain))
			fallbackChains[key] = chain.filter((entry): entry is string => typeof entry === "string");
	}
	const roles: Record<string, string> = {};
	for (const [role, value] of Object.entries(settings.getModelRoles())) {
		if (value) roles[role] = value;
	}
	return {
		version: 1,
		roles,
		fallbackChains,
		cycleOrder: [...cfgCycleOrder.get(settings)],
		defaultThinkingLevel: cfgDefaultThinkingLevel.get(settings),
	};
}

function sessionModelPresetToSave(settings: Settings): ModelPresetV1 {
	const effective = captureModelPreset(settings);
	const current = sessionModelPresetInEffect(settings);
	if (current?.preset === undefined) return effective;
	const lookup = getModelPreset(settings, current.preset);
	if (lookup.kind !== "found") return effective;
	// Roles and thinking level are the preset's under the session's own edits, so a launch flag
	// (`--smol`) or `--config` overlay never lands in a saved preset.
	const roles: Record<string, string> = { ...lookup.preset.roles };
	for (const [role, value] of Object.entries(current.roles ?? {})) {
		if (value === null) delete roles[role];
		else roles[role] = value;
	}
	return {
		...effective,
		roles,
		defaultThinkingLevel: current.defaultThinkingLevel ?? lookup.preset.defaultThinkingLevel,
	};
}

/** One-line row summary of a saved preset: its default selector, its role count, or why it is malformed. */
export function describeModelPreset(settings: Settings, name: string): string {
	const lookup = getModelPreset(settings, name);
	if (lookup.kind === "missing") return "missing";
	if (lookup.kind === "invalid") return `malformed: ${lookup.reason}`;
	const { roles } = lookup.preset;
	if (typeof roles.default === "string") return `default → ${roles.default}`;
	const count = Object.keys(roles).length;
	return `${count} role${count === 1 ? "" : "s"}`;
}

export type ModelPresetDeleteResult = "deleted" | "missing" | "project";

/**
 * Delete `name` from the global config. A preset only a project (or `--config`)
 * file defines is reported as `project`: it has to be removed from that file.
 * The same applies when another layer defines the same name: the global entry is
 * removed but the preset keeps listing, so `project` is reported instead of a
 * false `deleted`. Deleting the preset new sessions start on clears `modelPreset`,
 * so a later preset of the same name is not picked up unasked.
 */
export function deleteModelPreset(settings: Settings, name: string): ModelPresetDeleteResult {
	const global = settings.getGlobalSettings().modelPresets;
	if (isRecord(global) && Object.hasOwn(global, name)) {
		cfgModelPresets.setEntry(settings, name, undefined);
		if (settings.getOwnedModelPreset(name)) return "project";
		if (settings.getGlobalSettings().modelPreset === name) cfgModelPreset.unset(settings);
		return "deleted";
	}
	return settings.getOwnedModelPreset(name) ? "project" : "missing";
}

/**
 * Layer above global config that still defines preset `name`, if any — so a
 * global save can warn that the just-saved entry is shadowed and won't apply.
 */
export function modelPresetShadowOwner(
	settings: Settings,
	name: string,
): "runtime" | "overlay" | "project" | undefined {
	const owned = settings.getOwnedModelPreset(name);
	return owned && owned.source !== "global" ? owned.source : undefined;
}

const SOURCE_LABELS: Record<SettingProvenance, string> = {
	env: "environment",
	runtime: "command line",
	overlay: "--config file",
	project: "project config",
	global: "global config",
	default: "default",
};

/** Distinguish a routine save from one that won't take effect because a higher layer still wins. */
export function modelPresetSaveOutcome(settings: Settings, name: string): { message: string; shadowed: boolean } {
	const owner = modelPresetShadowOwner(settings, name);
	if (owner === undefined) return { message: `Saved model preset "${name}"`, shadowed: false };
	return {
		message: `Saved model preset "${name}" to the global config, but the ${SOURCE_LABELS[owner]} still defines a preset of the same name, which takes precedence`,
		shadowed: true,
	};
}

/** Serialize default-role mutations with the model hub's assign/unassign paths. */
let modelRoleMutationTail: Promise<void> = Promise.resolve();
export async function acquireModelRoleMutation(): Promise<() => void> {
	const previous = modelRoleMutationTail;
	const { promise, resolve } = Promise.withResolvers<void>();
	modelRoleMutationTail = previous.then(() => promise);
	await previous;
	return resolve;
}

export type ModelPresetSwitchResult =
	| { kind: "switched"; model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined }
	| { kind: "missing" }
	| { kind: "invalid"; reason: string }
	/** Nothing changed: the preset's default model cannot be used right now. */
	| { kind: "unavailable"; reason: string }
	/** The session is on the preset (or on none), but the live model could not be switched. */
	| { kind: "failed"; reason: string };

export type ModelPresetSession = Pick<
	AgentSession,
	| "setModelPreset"
	| "setModel"
	| "setThinkingLevel"
	| "getAvailableModels"
	| "scopedModels"
	| "scopedModelsFromSettings"
	| "refreshScopedModels"
	| "modelRegistry"
>;

/**
 * Models a role assignment may resolve to: an explicit session scope (`--models`), else the `enabledModels`
 * allowlist with role aliases read through `roleLookup`, else every available model. A scope derived from
 * `enabledModels` is skipped because a role change can outdate it.
 */
export function roleModelCandidates(
	session: Pick<ModelPresetSession, "getAvailableModels" | "scopedModels" | "scopedModelsFromSettings">,
	roleLookup?: ModelRoleLookup,
): Model[] {
	if (!session.scopedModelsFromSettings && session.scopedModels.length > 0) {
		return scopeAllowList(session.scopedModels);
	}
	return session.getAvailableModels(roleLookup);
}

/** First authed model for a preset with no `default`, mirroring startup's automatic pick. */
function pickAutomaticDefault(session: ModelPresetSession, candidates: Model[]): Model | undefined {
	return pickDefaultAvailableModel(
		candidates.filter(candidate => session.modelRegistry.hasConfiguredAuth(candidate)),
		provider => session.modelRegistry.hasConcreteAuth(provider),
	);
}

/**
 * Resolve the default model and thinking selector of `preview`, the settings as the switch leaves
 * them. Without an explicit `:level` on the selector, their `defaultThinkingLevel` applies: the
 * preset's own when it sets one.
 */
function resolvePresetDefault(
	session: ModelPresetSession,
	candidates: Model[],
	settings: Settings,
	preview: Settings,
): { model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined } | string {
	const options = { settings, roleLookup: preview };
	const fallbackLevel = parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(preview));
	const roleValue = preview.getModelRole("default");
	if (!roleValue) {
		const model = pickAutomaticDefault(session, candidates);
		return model
			? { model, thinkingLevel: automaticThinkingLevel(model, fallbackLevel) }
			: "no model with configured credentials is available";
	}
	const resolved = resolveModelRoleValue(roleValue, candidates, options);
	if (!resolved.model) return `default model \`${roleValue}\` is not available`;
	if (!session.modelRegistry.hasConfiguredAuth(resolved.model)) {
		return `no credentials for ${resolved.model.provider}/${resolved.model.id}`;
	}
	return {
		model: resolved.model,
		thinkingLevel: resolved.explicitThinkingLevel
			? resolved.thinkingLevel
			: automaticThinkingLevel(resolved.model, fallbackLevel),
	};
}

/**
 * Switch the session to preset `name`: record it as the session's preset (dropping
 * `--model`/`--smol` role overrides and the session's own edits), then switch the live
 * model and thinking level. `clear` leaves the preset for config roles alone.
 *
 * The default is checked against the scope the switched roles yield before anything
 * changes. A live switch that still fails afterwards is reported as `failed`, never as
 * a completed switch.
 */
export async function applyModelPreset(
	settings: Settings,
	session: ModelPresetSession,
	name: string | undefined,
): Promise<ModelPresetSwitchResult> {
	const release = await acquireModelRoleMutation();
	try {
		return await applyModelPresetLocked(settings, session, name);
	} finally {
		release();
	}
}

async function applyModelPresetLocked(
	settings: Settings,
	session: ModelPresetSession,
	name: string | undefined,
): Promise<ModelPresetSwitchResult> {
	if (name !== undefined) {
		const lookup = getModelPreset(settings, name);
		if (lookup.kind !== "found") return lookup;
	}
	// Role aliases and the default resolve against the roles the switch leaves, not the current ones.
	const target = name === undefined ? undefined : { preset: name };
	const preview = settings.previewSessionModelPreset(target);
	const candidates = roleModelCandidates(session, preview);
	const live = resolvePresetDefault(session, candidates, settings, preview);
	if (typeof live === "string") return { kind: "unavailable", reason: live };

	// A switch drops the session's own routing edits: roles, chains and cycle order go back to the preset's.
	cfgModelRoles.clearOverride(settings);
	cfgRetryFallbackChains.clearOverride(settings);
	cfgCycleOrder.clearOverride(settings);
	session.setModelPreset(target);
	if (cfgModelRoleStorage.get(settings) !== "session") {
		if (name === undefined) cfgModelPreset.unset(settings);
		else cfgModelPreset.set(settings, name);
	}
	if (session.scopedModelsFromSettings) await session.refreshScopedModels();
	try {
		await session.setModel(live.model, "default", { persist: false });
	} catch (error) {
		return { kind: "failed", reason: errorMessage(error) };
	}
	// setModel re-applies the model's default or keeps the current level; the preset decides instead.
	// `:inherit` means "no explicit level": leave what setModel applied rather than clearing the session level.
	if (live.thinkingLevel !== undefined && live.thinkingLevel !== ThinkingLevel.Inherit) {
		session.setThinkingLevel(live.thinkingLevel);
	}
	return { kind: "switched", model: live.model, thinkingLevel: live.thinkingLevel };
}

/**
 * Warning for a session holding edits to its preset that were never saved back, for hosts to
 * show when they resume, fork or rewind it; undefined when the session holds none.
 */
export function unsavedModelPresetWarning(settings: Settings): string | undefined {
	const current = settings.sessionModelPreset;
	// Edits on no preset are the session's by design (`modelRoleStorage: session`), not a preset left unsaved.
	if (current?.preset === undefined || !hasSessionModelPresetEdits(current)) return undefined;
	// The name comes from a session file, which may hold any config key or be written elsewhere.
	const preset = sanitizeText(current.preset);
	return `Session is on unsaved edits to model preset "${preset}": /modelpreset save ${preset} keeps them, /modelpreset switch ${preset} drops them`;
}

/** Short summary of a switch outcome (`name` undefined: `/modelpreset clear`) for status lines and command output. */
export function formatModelPresetSwitch(name: string | undefined, result: ModelPresetSwitchResult): string {
	if (name === undefined) {
		switch (result.kind) {
			case "unavailable":
				return `Model preset not cleared: ${result.reason}`;
			case "failed":
				return `Session left its model preset, but the model was not switched: ${result.reason}`;
			case "switched": {
				const thinking = result.thinkingLevel ? ` · ${result.thinkingLevel}` : "";
				return `Left model preset; on config roles (${result.model.provider}/${result.model.id}${thinking})`;
			}
			default:
				return `Model preset not cleared`;
		}
	}
	switch (result.kind) {
		case "missing":
			return `Preset not found: ${name}`;
		case "invalid":
			return `Preset "${name}" is malformed: ${result.reason}`;
		case "unavailable":
			return `Preset "${name}" not applied: ${result.reason}`;
		case "failed":
			return `Session is on preset "${name}", but the model was not switched: ${result.reason}`;
		case "switched": {
			const thinking = result.thinkingLevel ? ` · ${result.thinkingLevel}` : "";
			return `Switched to preset "${name}" (${result.model.provider}/${result.model.id}${thinking})`;
		}
	}
}
