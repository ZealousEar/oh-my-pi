/**
 * Dependency-free leaf types describing which judge answered. Kept free of
 * runtime imports so persisted-record types (compaction journals, reduction
 * receipts) can name them without pulling in the judgment engine.
 */
import type { Usage } from "@oh-my-pi/pi-catalog/types";

/** Which backend a judge-role candidate routes to: native System One decisions, on-device keywords, or a chat model. */
export type JudgeKind = "native" | "local" | "online";

/** Which judge answered and how trustworthy its probabilities are. */
export interface DecisionProvenance {
	/** Backend that answered (`native`, `local`, `online`); `unknown` when the call failed before any backend was identified. */
	backend: JudgeKind | "unknown";
	label: string;
	/** Transport/provider/model that actually answered. */
	api: string;
	provider: string;
	model: string;
	/** `native` probabilities from System One; `synthetic` one-hot from a chat keyword. */
	distribution: "native" | "synthetic";
	/** Set when an earlier candidate failed and the chain fell through to the one that answered. */
	fallback?: { from: string; reason?: string };
	/** Model the caller pinned for reproducibility, when one was configured. */
	pinnedModel?: string;
	usage: Usage;
	/** Monetary cost in USD when the transport prices tokens; `unknown` for unpriced native usage. */
	costUsd: number | "unknown";
	durationMs: number;
	/** 1-based logical call number within the owning loop; nested transport attempts share it. */
	attempt: number;
	/**
	 * Set when the attempt produced no answer (transport error, timeout, abort).
	 * `api`/`provider`/`model` then describe the judge that was asked, not a
	 * response, and `usage` is zero because none was reported.
	 */
	error?: string;
	/**
	 * Set on rows that describe one underlying transport attempt behind a
	 * logical call (a failed candidate before the chain moved on, a chat
	 * completion whose answer was rejected). The answering attempt is the row
	 * without it.
	 */
	nested?: true;
	/** Set on helper-model completions (text values) metered beside judgments; no distribution applies. */
	helper?: string;
}
