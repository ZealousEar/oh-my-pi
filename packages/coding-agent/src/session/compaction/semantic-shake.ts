/**
 * Semantic shake compaction driver (`semantic-shake`).
 *
 * Like `shake`, purely in place and recoverable, but the tool results to elide
 * are chosen by a bounded judgment (`selectShakeRegions` in
 * `../../reduction/semantic-shake`) instead of the progressive score ladder.
 * Does not read the main model's warm prompt prefix (`requiresWarmPrefix: false`).
 *
 * This module is the pure planning layer: it turns the regions the selection
 * cleared into a {@link ProgressiveShakePlan} that `applyShakeRegions` and the
 * recovery-artifact writer consume exactly like a progressive plan.
 */

import type { Tokenizer } from "@oh-my-pi/pi-agent-core";
import type {
	ProgressiveShakeItem,
	ProgressiveShakePlan,
	ToolResultShakeRegion,
} from "@oh-my-pi/pi-agent-core/compaction";
import { shakePlaceholder } from "@oh-my-pi/pi-utils/shake-text";

/**
 * Plan eliding exactly `regions` (the tool results an answered judgment cleared) behind
 * recoverable placeholders. Nothing else is touched.
 */
export function planSemanticShake(
	regions: readonly ToolResultShakeRegion[],
	tokenizer: Tokenizer,
	artifactId: string | undefined,
): ProgressiveShakePlan {
	let tokensBefore = 0;
	let tokensAfter = 0;
	const items: ProgressiveShakeItem[] = regions.map((region, index) => {
		const regionNumber = index + 1;
		const replacement = shakePlaceholder(region.tokens, regionNumber, artifactId);
		const replacementTokens = tokenizer.countTokens(replacement);
		tokensBefore += region.tokens;
		tokensAfter += replacementTokens;
		return { region, level: "elide", regionNumber, score: 0, replacement, replacementTokens };
	});
	return {
		items,
		artifactRegions: [...regions],
		tokensBefore,
		tokensAfter,
		tokensFreed: Math.max(0, tokensBefore - tokensAfter),
		toolResultsCompacted: 0,
		toolResultsDropped: items.length,
		blocksCompacted: 0,
		blocksDropped: 0,
		proseCompacted: 0,
		proseDropped: 0,
		thinkingBlocksDropped: 0,
		stageReached: items.length === 0 ? 0 : 3,
	};
}
