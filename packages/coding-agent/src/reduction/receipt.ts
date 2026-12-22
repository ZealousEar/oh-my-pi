/**
 * Persisted shape of a reduction receipt (see `contract.ts`). A dependency-free
 * leaf: compaction journals and DOM-targeted packages name these types
 * without importing the reduction runtime.
 */
import type { DecisionProvenance } from "../judgment/provenance";

/** Ordered stages a reduction may run; each stage records its own row. */
export type ReductionStageKind = "native-minimizer" | "deterministic" | "semantic";

export interface ReductionStage {
	kind: ReductionStageKind;
	/** Stage-specific label: the native filter name, the deterministic rule set, or the judge label. */
	label: string;
	/** Tokens visible before and after this stage (session tokenizer). */
	tokensBefore: number;
	tokensAfter: number;
	durationMs: number;
	/** Set when the stage ran but changed nothing, or did not run. */
	skipped?: ReductionSkip;
}

export type ReductionSkipReason =
	| "below-threshold"
	| "no-useful-reduction"
	| "protected-format"
	| "standing-requirement"
	| "context-unavailable"
	| "facts-exceed-capacity"
	| "egress-disabled"
	| "judge-unavailable"
	| "judge-preserved"
	| "budget-exhausted"
	| "archive-failed"
	| "aborted"
	| "already-reduced";
export interface ReductionSkip {
	reason: ReductionSkipReason;
	detail?: string;
}

/** Where the reduced text came from and how the lossless original is addressed. */
export interface ReductionSource {
	kind: "bash-output" | "tool-result" | "block";
	/** Stable identity of the source: tool call id, or session entry id (+ block index). */
	identity: string;
	/** Observation revision when the source has one (e.g. a re-observed surface). */
	revision?: string;
	/** SHA-256 of the BASELINE model-visible text, before any reduction stage. */
	contentHash: string;
	/** Artifact already holding the lossless original when one existed (sink spill, native minimizer). */
	originalArtifactId?: string;
}

/** Character offsets into the baseline text; `end` exclusive. */
export interface ReductionSpan {
	start: number;
	end: number;
}

export interface OmittedSpan extends ReductionSpan {
	/** Why the span was omitted: a deterministic rule name or the judge's question id. */
	reason: string;
	/** Probability the judge assigned when the omission was semantic. */
	probability?: number;
}

export interface ReductionCost {
	calls: number;
	attempts: number;
	input: number;
	output: number;
	costUsd: number | "unknown";
	durationMs: number;
}

/** Complete record of one reduction, stored beside the reduced content. */
export interface ReductionReceipt {
	/** Contract version for persisted receipts. */
	version: 1;
	source: ReductionSource;
	stages: ReductionStage[];
	/** Tokens of the baseline model-visible text (everything the model would have seen, markers and footers included). */
	baselineTokens: number;
	/** Tokens of the visible text after every stage, recovery locator included. */
	visibleTokens: number;
	/** Spans kept verbatim because code protected them (never offered to a judge). */
	protectedSpans: ReductionSpan[];
	/** Spans kept verbatim after selection. */
	keptSpans: ReductionSpan[];
	omittedSpans: OmittedSpan[];
	/** Single native recovery locator for the lossless original, e.g. `local://12.log`. */
	recovery: { locator: string };
	/** Set when no stage changed the visible text; `stages` still record what ran. */
	skipped?: ReductionSkip;
	/** Every judgment attempt, failed and nested included. */
	decisions: DecisionProvenance[];
	cost: ReductionCost;
}
