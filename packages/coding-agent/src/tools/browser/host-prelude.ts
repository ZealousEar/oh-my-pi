import type { HostEvalPreludeDefinition } from "../../eval/preludes";
import type { ToolSession } from "../registry";
import type { BrowserRelayGuidance } from "./prelude-definition";
import type { BrowserKind } from "./registry";
import { isRelayOnly } from "./relay/kind";
import { selectBrowserKind } from "./select-kind";

/** Create the enabled-only browser host prelude for one tool session. */
export function createBrowserPrelude(session: ToolSession): HostEvalPreludeDefinition {
	// Eval-first-use boundary: source/declaration assets stay unloaded until a
	// JavaScript or Python kernel actually asks for its enabled preludes.
	const { createBrowserPreludeDefinition } = require("./prelude-definition") as typeof import("./prelude-definition");
	return createBrowserPreludeDefinition(session, {
		async invoke(parameters, context) {
			const { invokeBrowser } = await import("./actions");
			return invokeBrowser(session, parameters, context);
		},
		status(parameters, result) {
			const { describeBrowserCall } = require("./actions") as typeof import("./actions");
			return describeBrowserCall(parameters, result);
		},
		describeCall(parameters, cellTimeoutMs) {
			const { describeBrowserCallBudget } = require("./actions") as typeof import("./actions");
			return describeBrowserCallBudget(session, parameters, cellTimeoutMs);
		},
		// The documentation promises omp's own browser for an open without `app`; while
		// the relay takes that open, the prompt says so: the only browser in relay-only
		// mode, otherwise naming where `app: "auto"` goes instead.
		get relay(): BrowserRelayGuidance | undefined {
			return relayGuidanceOf(session);
		},
	});
}

/**
 * The relay guidance to render: `only` in relay-only mode, where `app: "auto"` goes while an open without `app`
 * takes the relay, else undefined. A relay the environment disabled makes that open fail
 * (`RELAY_DISABLED_MESSAGE`), so it has no fallback to name.
 */
function relayGuidanceOf(session: ToolSession): BrowserRelayGuidance | undefined {
	if (isRelayOnly()) return { mode: "only" };
	let defaultKind: BrowserKind;
	try {
		defaultKind = selectBrowserKind({ action: "open" }, session);
	} catch {
		return undefined;
	}
	if (defaultKind.kind !== "relay") return undefined;
	return { mode: "default", fallback: selectBrowserKind({ action: "open", app: "auto" }, session) };
}
