/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { DEFAULT_ELEVENLABS_VOICE_ID } from "@oh-my-pi/pi-ai/speech";
import { register } from "../config/registry";
import type { Settings } from "../config/settings";
import {
	DEFAULT_TTS_SPEED,
	DEFAULT_TTS_VOICE,
	TTS_LOCAL_VOICE_OPTIONS,
	TTS_LOCAL_VOICE_VALUES,
	TTS_SPEED_OPTIONS,
} from "./models";

export const cfgTtsLocalVoice = register({
	id: "tts.localVoice",
	type: "enum",
	values: TTS_LOCAL_VOICE_VALUES,
	default: DEFAULT_TTS_VOICE,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Local TTS Voice",
		description: "Phonon voice used by the local TTS backend (American/British, female/male)",
		options: TTS_LOCAL_VOICE_OPTIONS,
	},
});

export const cfgTtsLocalSpeed = register({
	id: "tts.localSpeed",
	type: "number",
	default: DEFAULT_TTS_SPEED,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Local TTS Speed",
		description: "Speaking rate of the local TTS backend (tts tool, omp say). 1 = normal; clamped to 0.8–1.3",
		options: TTS_SPEED_OPTIONS,
	},
});

export const cfgSpeechEnabled = register({
	id: "speech.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Speech Vocalization",
		description: "Speak the assistant's output aloud through the speakers as it streams",
	},
});

export const cfgSpeechCloud = register({
	id: "speech.cloud",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Cloud Speech Vocalization",
		description:
			"Vocalize through the configured cloud speech models (openai-speech/xai-tts/xiaomi-tts) in modelRoles.speech and its fallbacks, sending each spoken segment to that endpoint. Off keeps vocalization on local Phonon",
	},
});

export const cfgSpeechMode = register({
	id: "speech.mode",
	type: "enum",
	values: ["all", "assistant", "yield"] as const,
	default: "assistant",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Speech Vocalization Mode",
		description:
			"What to speak: all = assistant messages + thinking; assistant = messages only; yield = only the final message at turn end",
		options: [
			{ value: "all", label: "All (messages + thinking)" },
			{ value: "assistant", label: "Assistant messages" },
			{ value: "yield", label: "Final message only" },
		],
	},
});

export const cfgSpeechEnhanced = register({
	id: "speech.enhanced",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Enhanced Speech Rewriting",
		description:
			"Rewrite assistant output into natural spoken prose with the tiny/smol model before synthesis (describes code, drops links and markdown). Falls back to mechanical cleanup on failure",
	},
});

export const cfgSpeechVoice = register({
	id: "speech.voice",
	type: "enum",
	values: TTS_LOCAL_VOICE_VALUES,
	default: DEFAULT_TTS_VOICE,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Speech Vocalization Voice",
		description: "Phonon voice used when speaking the assistant's output aloud",
		options: TTS_LOCAL_VOICE_OPTIONS,
	},
});

export const cfgSpeechElevenLabsVoice = register({
	id: "speech.elevenlabsVoice",
	type: "string",
	default: DEFAULT_ELEVENLABS_VOICE_ID,
	ui: {
		tab: "providers",
		group: "Services",
		label: "ElevenLabs Voice ID",
		description:
			"ElevenLabs voice ID used for read-aloud and the tts tool when the speech role selects an elevenlabs model that has no voice of its own",
	},
});

/** Voice the fork's per-API setting supplies for a speech model with no voice of its own; `undefined` leaves the transport default. */
export function speechSettingVoice(model: Model<Api>, settingsInstance: Settings): string | undefined {
	if (model.voice !== undefined) return undefined;
	return model.api === "elevenlabs-tts" ? cfgSpeechElevenLabsVoice.get(settingsInstance) : undefined;
}

export const cfgSpeechSpeed = register({
	id: "speech.speed",
	type: "number",
	default: DEFAULT_TTS_SPEED,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Speech Vocalization Speed",
		description: "Speaking rate when reading the assistant's output aloud. 1 = normal; clamped to 0.8–1.3",
		options: TTS_SPEED_OPTIONS,
	},
});
