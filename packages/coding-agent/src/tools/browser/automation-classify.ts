import {
	type AutomationAction,
	type AutomationTier,
	fingerprintAutomationCode,
	fingerprintAutomationValue,
} from "../automation-policy";
import type { BrowserParams } from "./actions";
import { originOf } from "./tab-protocol";

export const DEFAULT_TAB_NAME = "main";


/**
 * Policy tier of every allowlisted `call` helper (`tab.<method>`, frame and
 * `tab.id(n).<method>`). `read` never changes page state (observation,
 * status, buffers, recordings, exports); `navigate` moves or scrolls an owned
 * page; everything that enters input, changes page/network/storage state, or
 * touches the user's clipboard is `mutate`. Anything not listed here is a
 * mutation by default, and every `run`, `evaluate`, raw `page`/`browser` is
 * raw arbitrary access (`mutate` + `raw`).
 */
const CALL_TIERS: Record<string, AutomationTier> = {
	// Observation and status.
	url: "read",
	title: "read",
	observe: "read",
	ariaSnapshot: "read",
	a11y: "read",
	form: "read",
	screenshot: "read",
	diffScreenshot: "read",
	pdf: "read",
	extract: "read",
	text: "read",
	html: "read",
	value: "read",
	attr: "read",
	styles: "read",
	count: "read",
	box: "read",
	boundingBox: "read",
	isVisible: "read",
	isHidden: "read",
	isEnabled: "read",
	isChecked: "read",
	waitFor: "read",
	waitForSelector: "read",
	waitForText: "read",
	waitForUrl: "read",
	waitForDownload: "read",
	frames: "read",
	dialog: "read",
	pageDialogs: "read",
	downloads: "read",
	devices: "read",
	initScripts: "read",
	routes: "read",
	requests: "read",
	clearRequests: "read",
	console: "read",
	errors: "read",
	clearConsole: "read",
	metrics: "read",
	vitals: "read",
	cookies: "read",
	storage: "read",
	saveState: "read",
	recording: "read",
	recordStart: "read",
	recordStop: "read",
	recordRestart: "read",
	traceStart: "read",
	traceStop: "read",
	profileStart: "read",
	profileStop: "read",
	harStart: "read",
	harStop: "read",
	reactTree: "read",
	reactInspect: "read",
	reactRenders: "read",
	reactSuspense: "read",
	webmcpList: "read",
	webmcpEvents: "read",
	// Moving an owned page.
	goto: "navigate",
	back: "navigate",
	forward: "navigate",
	reload: "navigate",
	pushState: "navigate",
	scroll: "navigate",
	scrollIntoView: "navigate",
	wheel: "navigate",
	focus: "navigate",
	hover: "navigate",
	mouseMove: "navigate",
	highlight: "navigate",
	// Input, page/network/storage state, clipboard.
	click: "mutate",
	clickAt: "mutate",
	dblclick: "mutate",
	check: "mutate",
	uncheck: "mutate",
	type: "mutate",
	fill: "mutate",
	press: "mutate",
	keyDown: "mutate",
	keyUp: "mutate",
	mouseDown: "mutate",
	mouseUp: "mutate",
	select: "mutate",
	drag: "mutate",
	uploadFile: "mutate",
	fetchFile: "mutate",
	handleDialog: "mutate",
	setDialogs: "mutate",
	addInitScript: "mutate",
	removeInitScript: "mutate",
	allowedDomains: "mutate",
	route: "mutate",
	unroute: "mutate",
	request: "mutate",
	setCookies: "mutate",
	clearCookies: "mutate",
	setStorage: "mutate",
	clearStorage: "mutate",
	loadState: "mutate",
	emulate: "mutate",
	reactEnable: "mutate",
	webmcpInvoke: "mutate",
	clipboardRead: "mutate",
	clipboardWrite: "mutate",
	clipboardCopy: "mutate",
	clipboardPaste: "mutate",
};
/**
 * Value-bearing helpers: which arguments are the entered value(s). On the tab
 * (`tab.type(selector, text)`, `tab.press(key)`, `tab.select(selector, ...v)`,
 * `tab.uploadFile(selector, ...paths)`) the selector comes first except for
 * key/clipboard/state helpers; on an element handle (`tab.id(n).type(text)`)
 * values start at 0. Every value argument is fingerprinted (never logged) so
 * a changed value needs fresh approval.
 */
const VALUE_ARG_START: Record<string, { tab: number; element: number }> = {
	type: { tab: 1, element: 0 },
	fill: { tab: 1, element: 0 },
	select: { tab: 1, element: 0 },
	uploadFile: { tab: 1, element: 0 },
	press: { tab: 0, element: 0 },
	keyDown: { tab: 0, element: 0 },
	keyUp: { tab: 0, element: 0 },
	clipboardWrite: { tab: 0, element: 0 },
	setCookies: { tab: 0, element: 0 },
	setStorage: { tab: 0, element: 0 },
	loadState: { tab: 0, element: 0 },
};

/** Stable, non-secret fingerprint of every entered value in argument order; undefined when none. */
function fingerprintCallValues(method: string, args: readonly unknown[], onElement: boolean): string | undefined {
	const start = VALUE_ARG_START[method];
	if (!start) return undefined;
	const values = args.slice(onElement ? start.element : start.tab);
	if (values.length === 0) return undefined;
	return fingerprintAutomationValue(JSON.stringify(values));
}

/**
 * Build the policy descriptor for a `run`/`call` dispatch. A call chain is
 * classified by its terminal helper; `evaluate` anywhere in the chain is raw.
 * `run` (code or fn) is always raw: the policy never inspects code content,
 * but every raw action carries `codeFingerprint` — the sha256 prefix of the
 * EXACT rendered source handed to the worker (`code`, i.e. the code string,
 * `renderFunctionRun(fn, args)` or `renderTabCall(chain)`), so a user grant
 * can bind raw access to that source and nothing else.
 */
export function classifyBrowserDispatch(
	params: Pick<BrowserParams, "action" | "chain" | "name">,
	pageUrl: string | undefined,
	code: string,
	tab: { ownsTarget: boolean; invocationId?: string },
): AutomationAction {
	const target = originOf(pageUrl);
	const name = params.name ?? DEFAULT_TAB_NAME;
	const codeFingerprint = fingerprintAutomationCode(code);
	const identity = { ownsTarget: tab.ownsTarget, ...(tab.invocationId ? { invocationId: tab.invocationId } : {}) };
	const where = `tab ${JSON.stringify(name)}${tab.ownsTarget ? "" : " (adopted user tab)"}`;
	if (params.action !== "call") {
		return {
			surface: "browser",
			tier: "mutate",
			action: "browser.tab.run",
			target,
			consequential: false,
			raw: true,
			summary: `arbitrary code in ${where} (tab.run)`,
			codeFingerprint,
			...identity,
		};
	}
	const chain = params.chain ?? [];
	const terminal = chain[chain.length - 1];
	const method = terminal?.method ?? "";
	if (!terminal || chain.some(step => step.method === "evaluate")) {
		return {
			surface: "browser",
			tier: "mutate",
			action: "browser.tab.evaluate",
			target,
			consequential: false,
			raw: true,
			summary: `raw page evaluation in ${where}`,
			codeFingerprint,
			...identity,
		};
	}
	const tier = CALL_TIERS[method] ?? "mutate";
	const valueFingerprint = fingerprintCallValues(method, terminal.args, chain.length === 2);
	const navigateTarget =
		method === "goto" && typeof terminal.args[0] === "string" ? originOf(terminal.args[0]) : target;
	return {
		surface: "browser",
		tier,
		action: `browser.tab.${method}`,
		target: navigateTarget,
		consequential: false,
		raw: false,
		summary: `${method} on ${where} at ${navigateTarget}`,
		...(valueFingerprint !== undefined ? { valueFingerprint } : {}),
		...identity,
	};
}
