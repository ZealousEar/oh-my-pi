import * as path from "node:path";
import {
	errorMessage,
	isCompiledBinary,
	isRecord,
	logger,
	postmortem,
	untilAborted,
	workerHostEntry,
} from "@oh-my-pi/pi-utils";
import type { Subprocess } from "bun";
import type { Browser, ConnectOptions } from "puppeteer-core";
import { ToolAbortError, ToolError } from "../tool-errors";
import { shortenPath } from "../../utils/render-utils";
import {
	buildSpawnArgs,
	findFreeCdpPort,
	findReusableCdp,
	gracefulKillTreeOnce,
	normalizeAppArgs,
	ownedChromiumProfile,
	probeCdpResponse,
	waitForCdp,
} from "./attach";
import { type CmuxKind, CmuxUnavailableError } from "./cmux/rpc";
import { CmuxSocketClient } from "./cmux/socket-client";
import {
	BROWSER_PROTOCOL_TIMEOUT_MS,
	browserConnection,
	closeLaunchedBrowser,
	connectPuppeteer,
	DEFAULT_VIEWPORT,
	launchHeadlessBrowser,
	loadPuppeteer,
	removeUserDataDir,
	seedOwnedProfilePreferences,
	type StealthState,
} from "./launch";
import type { SharedTargetScope } from "./orphan-registry";
import type { RelayKind } from "./relay/kind";
import { canRunRelayNativeHostLauncher, relayNativeHostLauncher } from "./relay/native-host-manifest";
import {
	LEGACY_RELAY_PROTOCOL,
	type RelayWaitOutcome,
	relayProtocolOf,
	relayUnavailableAt,
	requestRelayRestart,
	UPDATE_RELAY_EXTENSION,
	waitForRelayExtension,
} from "./relay/probe";
import { parseRelayRevision, RELAY_BINDING_OFF } from "./relay/protocol";
import { ensureSharedBrowser } from "./shared-daemon";
import type { TernKind } from "./tern/kind";
import { TernSocketClient } from "./tern/wire";
import type { UnitLease } from "./unit-lease";
import { WebKitHost } from "./webkit/host";
import type { WebKitKind } from "./webkit/kind";

export type PuppeteerBrowserKind =
	| {
			kind: "headless";
			headless: boolean;
			/** Process-local launch flag; shared browsers use the tab-scoped CDP override instead. */
			insecure?: boolean;
	  }
	| { kind: "spawned"; path: string; args?: string[] }
	| { kind: "connected"; cdpUrl: string }
	| RelayKind;

export type BrowserKind = PuppeteerBrowserKind | CmuxKind | TernKind | WebKitKind;

export type BrowserKindTag = BrowserKind["kind"];

interface BrowserHandleCommon {
	key: string;
	kind: BrowserKind;
	refCount: number;
}

export interface PuppeteerBrowserHandle extends BrowserHandleCommon {
	kind: PuppeteerBrowserKind;
	browser: Browser;
	/** Browser-level WebSocket endpoint tab workers attach through. */
	wsEndpoint: string;
	cdpUrl?: string;
	/** The browser's main process, which owns its windows on screen; unknown for connected endpoints and the relay. */
	pid?: number;
	/** OMP-owned TEMP Chromium profile removed on dispose. Only the labeled test/SDK fallback sets this. */
	userDataDir?: string;
	/** Daemon unit backing this handle; dispose disconnects instead of closing, kill routes to the daemon. */
	sharedDaemon?: { name: string; runtimeDir: string; profileDir: string; generation: string };
	/** Lease on the shared Chromium daemon unit this handle uses; released on dispose. */
	daemonLease?: UnitLease;
	/** Relay: extension-reported per-Chrome-run generation; undefined on a legacy relay. */
	generation?: string;
	subprocess?: Subprocess;
	stealth: StealthState;
}

export interface CmuxBrowserHandle extends BrowserHandleCommon {
	kind: CmuxKind;
	client: CmuxSocketClient;
	surface?: string;
}

/** A connection to the Tern daemon whose browser PiPs host this handle's tabs. */
export interface TernBrowserHandle extends BrowserHandleCommon {
	kind: TernKind;
	tern: TernSocketClient;
}

/** omp's own WebKit host process (started and stopped with the handle), whose web views are this handle's tabs. */
export interface WebKitBrowserHandle extends BrowserHandleCommon {
	kind: WebKitKind;
	webkit: WebKitHost;
}

export type BrowserHandle = PuppeteerBrowserHandle | CmuxBrowserHandle | TernBrowserHandle | WebKitBrowserHandle;

/**
 * Durable-ownership scope for a browser handle, or undefined when the handle is
 * not the machine-global daemon-supervised agent Chromium (the only browser whose targets
 * outlive their creating process and thus need cross-process orphan reaping).
 */
export function sharedTargetScopeOf(handle: BrowserHandle): SharedTargetScope | undefined {
	if (!("browser" in handle) || handle.kind.kind !== "headless" || !handle.sharedDaemon) return undefined;
	return { runtimeDir: handle.sharedDaemon.runtimeDir, daemonName: handle.sharedDaemon.name };
}

/** Controls bounded browser-handle teardown and identifies the owning resource in timeout diagnostics. */
export interface ReleaseBrowserOptions {
	kill: boolean;
	timeoutMs?: number;
	resource?: string;
	/** Session releasing the hold; a spawned app parked by its last release belongs to it (issue #15953). */
	ownerId?: string;
}

const browsers = new Map<string, BrowserHandle>();

/** Whether `subprocess` has ended; a signal-killed process (POSIX SIGTERM/SIGKILL) keeps a null `exitCode`. */
function hasExited(subprocess: Subprocess): boolean {
	return subprocess.exitCode !== null || (subprocess.signalCode ?? null) !== null;
}

/** An application omp spawned whose last tab closed without `kill`: still omp's to reattach to and to terminate. */
interface ParkedSpawnedApp {
	subprocess: Subprocess;
	cdpUrl: string;
	ownerId?: string;
}

/**
 * Spawned apps kept running after their last tab, by browser key. A later open of the same app adopts the entry (and
 * the duty to kill it) instead of borrowing it through CDP discovery; the owning session's dispose, `close({ all, kill
 * })`, or process exit terminates it. Without this the process outlived every session that could reap it.
 */
const parkedSpawnedApps = new Map<string, ParkedSpawnedApp>();
let cancelParkedAppsExitCleanup: (() => void) | undefined;

function parkSpawnedApp(key: string, app: ParkedSpawnedApp): void {
	const previous = parkedSpawnedApps.get(key);
	parkedSpawnedApps.set(key, app);
	// A replaced entry is a second launch of the same app: nothing could adopt it anymore.
	if (previous && previous.subprocess !== app.subprocess) void killSpawnedApp(previous);
	cancelParkedAppsExitCleanup ??= postmortem.register(
		"browser-spawned-apps",
		async () => {
			await killParkedSpawnedApps();
		},
		{
			exitOnly: true,
		},
	);
}

async function killSpawnedApp(app: ParkedSpawnedApp): Promise<void> {
	if (hasExited(app.subprocess)) return;
	await gracefulKillTreeOnce(app.subprocess.pid).catch(err => {
		logger.debug("Failed to kill spawned browser app", { pid: app.subprocess.pid, error: errorMessage(err) });
	});
}

/**
 * Terminate spawned apps parked after their last tab closed: those `ownerId` released, or all of them when omitted.
 * Returns how many were still running.
 */
export async function killParkedSpawnedApps(ownerId?: string): Promise<number> {
	const doomed: ParkedSpawnedApp[] = [];
	for (const [key, app] of parkedSpawnedApps) {
		if (ownerId !== undefined && app.ownerId !== ownerId) continue;
		parkedSpawnedApps.delete(key);
		if (!hasExited(app.subprocess)) doomed.push(app);
	}
	if (parkedSpawnedApps.size === 0) {
		cancelParkedAppsExitCleanup?.();
		cancelParkedAppsExitCleanup = undefined;
	}
	await Promise.all(doomed.map(killSpawnedApp));
	return doomed.length;
}

/** Adopt the parked app for `key` when it still answers CDP; a dead or unreachable one is killed and dropped. */
async function adoptParkedSpawnedApp(
	kind: Extract<PuppeteerBrowserKind, { kind: "spawned" }>,
	key: string,
): Promise<PuppeteerBrowserHandle | undefined> {
	const parked = parkedSpawnedApps.get(key);
	if (!parked) return undefined;
	parkedSpawnedApps.delete(key);
	if (hasExited(parked.subprocess)) return undefined;
	try {
		const browser = await connectCdp({ browserURL: parked.cdpUrl });
		return puppeteerHandle(kind, browser, {
			cdpUrl: parked.cdpUrl,
			pid: parked.subprocess.pid,
			subprocess: parked.subprocess,
		});
	} catch (err) {
		logger.debug("Parked spawned app no longer answers CDP; relaunching", {
			cdpUrl: parked.cdpUrl,
			error: errorMessage(err),
		});
		await killSpawnedApp(parked);
		return undefined;
	}
}

/**
 * In-flight opens by browser key, so concurrent acquisitions share one launch instead of storming Chromium.
 * `settled` resolves once the open settles or its caller aborts, whichever comes first.
 */
const pendingOpens = new Map<string, { settled: Promise<void> }>();

export function browserKey(kind: BrowserKind): string {
	switch (kind.kind) {
		case "headless":
			return `headless:${kind.headless ? "1" : "0"}:${kind.insecure ? "tls" : ""}`;
		case "spawned":
			return `spawned:${JSON.stringify([kind.path, kind.args ?? []])}`;
		case "connected":
			return `connected:${kind.cdpUrl}`;
		case "relay":
			return kind.windowsInstance === undefined
				? `relay:${kind.cdpUrl}`
				: `relay-windows:${kind.cdpUrl}:${kind.windowsInstance}`;
		case "cmux":
			return `cmux:${kind.socketPath}`;
		case "tern":
			return `tern:${kind.socketPath}:${kind.pane}`;
		case "webkit":
			return `webkit:${kind.path}`;
	}
}

export interface AcquireBrowserOptions {
	cwd: string;
	viewport?: { width: number; height: number; deviceScaleFactor?: number };
	signal?: AbortSignal;
	/** Ask a relay served by an older omp to restart from the installed one. Default true. */
	restartRelay?: boolean;
}

function isConnected(handle: BrowserHandle): boolean {
	if ("client" in handle) return true;
	if ("tern" in handle) return handle.tern.connected;
	if ("webkit" in handle) return handle.webkit.client.connected;
	return handle.browser.connected;
}

export async function acquireBrowser(kind: BrowserKind, opts: AcquireBrowserOptions): Promise<BrowserHandle> {
	if (kind.kind === "spawned") kind = { ...kind, args: normalizeAppArgs(kind.path, kind.args, opts.cwd) };
	const key = browserKey(kind);
	for (;;) {
		const existing = browsers.get(key);
		if (existing) {
			if (isConnected(existing)) return existing;
			browsers.delete(key);
			await disposeBrowserHandle(existing, { kill: false });
			continue;
		}
		// The tool wrapper's `untilAborted` only rejects its outer promise on abort; without this check the open would
		// still fire and its result would land in `browsers` below.
		if (opts.signal?.aborted) throw new ToolAbortError("Browser open aborted");

		// Single-flight per key: N simultaneous opens would each launch a Chromium and leak all but the last.
		const pending = pendingOpens.get(key);
		if (pending) {
			await untilAborted(opts.signal, () => pending.settled);
			continue;
		}
		const open = openBrowserHandle(kind, opts);
		const settled = Promise.withResolvers<void>();
		const entry = { settled: settled.promise };
		// An open whose caller aborted stops being this key's single flight at once, so waiters start a fresh attempt
		// instead of waiting out a launch that may never return; only the registered entry is removed. A spawned app
		// keeps its key until its abandoned open is disposed: that kills the app a fresh attempt could otherwise adopt.
		const clearEntry = () => {
			opts.signal?.removeEventListener("abort", clearEntry);
			if (pendingOpens.get(key) === entry) pendingOpens.delete(key);
			settled.resolve();
		};
		if (kind.kind !== "spawned") opts.signal?.addEventListener("abort", clearEntry, { once: true });
		pendingOpens.set(key, entry);
		let handle: BrowserHandle;
		try {
			handle = await open;
		} catch (error) {
			clearEntry();
			throw error;
		}
		// The launch may resolve after the caller aborted; published, the handle would sit at refCount 0 forever and its
		// process survive to exit (issue #3963).
		if (opts.signal?.aborted) {
			await disposeBrowserHandle(handle, { kill: kind.kind === "spawned" }).catch(err => {
				logger.debug("Failed to dispose orphan browser after abort", { error: errorMessage(err) });
			});
			clearEntry();
			throw new ToolAbortError("Browser open aborted");
		}
		browsers.set(key, handle);
		clearEntry();
		return handle;
	}
}

export function normalizeConnectedCdpUrl(rawCdpUrl: string): string {
	const cdpUrl = rawCdpUrl.replace(/\/+$/, "");
	if (/^wss?:\/\//i.test(cdpUrl)) {
		throw new ToolError(
			"browser app CDP URL must be the HTTP CDP discovery endpoint (for example http://127.0.0.1:9222), not a ws:// browser websocket URL.",
		);
	}
	return cdpUrl;
}

/** Connect puppeteer to a CDP endpoint with omp's protocol timeout and no viewport override. */
async function connectCdp(endpoint: Pick<ConnectOptions, "browserURL" | "browserWSEndpoint">): Promise<Browser> {
	return await connectPuppeteer(await loadPuppeteer(), {
		...endpoint,
		defaultViewport: null,
		protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
	});
}

/** Refusal of a relay below the protocol `OMP_BROWSER_RELAY_REQUIRE_PROTOCOL` demands, naming how to replace it. */
function relayProtocolTooOldMessage(cdpUrl: string, found: number, required: number): string {
	return `omp browser relay at ${cdpUrl} is a legacy/stock relay (protocol ${found}); this omp requires protocol ${required}. Run \`omp browser-relay install\` with this omp and reload the omp extension in Chrome, then retry.`;
}

function puppeteerHandle(
	kind: PuppeteerBrowserKind,
	browser: Browser,
	fields: Partial<PuppeteerBrowserHandle> = {},
): PuppeteerBrowserHandle {
	return {
		key: browserKey(kind),
		kind,
		browser,
		refCount: 0,
		stealth: { browserSession: null, override: null },
		...fields,
		wsEndpoint: fields.wsEndpoint ?? browser.wsEndpoint(),
	};
}

/** Why a relay that is not ready cannot be used. */
const RELAY_FAILURES: Partial<Record<RelayWaitOutcome, (cdpUrl: string) => string>> = {
	unreachable: cdpUrl =>
		`Nothing serves the omp browser relay at ${cdpUrl}: Chrome is not running with the omp extension. Open Chrome; if the extension is loaded, run \`omp browser-relay install\` to register its native host.`,
	"no-extension": cdpUrl =>
		`The omp browser relay at ${cdpUrl} is up, but its browser never said hello. Reload the omp extension in Chrome.`,
};

/** Why a relay that answered but is stale cannot be used; checked after the protocol requirement. */
const RELAY_OUTDATED_FAILURES: Partial<Record<RelayWaitOutcome, (cdpUrl: string) => string>> = {
	"outdated-relay": cdpUrl =>
		`The browser relay at ${cdpUrl} comes from an older omp. Run \`omp browser-relay install\` with this omp, then reload the omp extension in Chrome.`,
	"outdated-extension": () => `The omp extension is out of date. ${UPDATE_RELAY_EXTENSION}`,
};

async function openRelayHandle(kind: RelayKind, opts: AcquireBrowserOptions): Promise<PuppeteerBrowserHandle> {
	if (!kind.cdpUrl) {
		// Discovery found no live relay, which omp cannot tell apart from Chrome being closed, the extension missing or
		// its native host failing; every repair stays listed. A launcher that cannot run is the one cause omp can see.
		const launcher = relayNativeHostLauncher();
		const noLauncher = (await canRunRelayNativeHostLauncher(launcher))
			? ""
			: `, and no runnable native host launcher at ${shortenPath(launcher)}`;
		throw new ToolError(
			`No omp browser relay found: omp has no relay endpoint to use${noLauncher}. Chrome may be closed, the omp extension not loaded, or its native host unregistered or failing to start. Open Chrome if it is closed. If it is open with the omp extension, run \`omp browser-relay install --no-chrome\` to register its native host without restarting Chrome, then reload the extension. Without the extension, \`omp browser-relay install\` sets the relay up and tries to load it into Chrome, which can restart Chrome. Or configure browser.relayUrl.`,
		);
	}
	const cdpUrl = normalizeConnectedCdpUrl(kind.cdpUrl);
	// The omp extension's native host serves the relay while Chrome runs; nothing here starts it.
	const { windowsInstance } = kind;
	let outcome = await waitForRelayExtension(cdpUrl, opts.signal, { windowsInstance });
	if (windowsInstance !== undefined && outcome !== "ready") {
		const reason =
			outcome === "unreachable"
				? "the verified Windows relay did not answer from WSL"
				: outcome === "no-extension"
					? "the Windows relay has not heard from Chrome"
					: "the Windows relay or Chrome extension is incompatible";
		throw new ToolError(`Cannot connect to the Windows omp browser relay at ${cdpUrl}: ${reason}.`);
	}
	// A host from an older omp keeps serving across upgrades. Restart an incompatible one from the installed omp,
	// and a compatible older one only while no CDP client uses it; an older one that stays is still usable.
	if ((outcome === "outdated-relay" || outcome === "idle-older-relay") && opts.restartRelay !== false) {
		const idleOnly = outcome === "idle-older-relay";
		if (await requestRelayRestart(cdpUrl, { idleOnly, signal: opts.signal }))
			outcome = await waitForRelayExtension(cdpUrl, opts.signal, { restarted: true });
	}
	const failure = RELAY_FAILURES[outcome];
	if (failure) throw new ToolError(failure(cdpUrl));
	if (outcome === "profile-unbound" || outcome === "profile-mismatch" || outcome === "profile-invalid") {
		// The relay refused the Chrome profile that dialed: its 503 names the install and the fix.
		const refusal = await relayUnavailableAt(cdpUrl, opts.signal);
		throw new ToolError(
			`omp browser relay at ${cdpUrl}: ${refusal?.error || `the relay refused the connected Chrome profile (${outcome})`}`,
		);
	}
	// The relay reports the extension's per-Chrome-run generation (`OMP-Browser-Generation`); it scopes durable
	// relay tab records so a tab id recycled by a Chrome restart can never match an old record. The protocol is
	// derived from this same answer (the last one before puppeteer connects) so a relay swapped in after the wait
	// cannot slip under the requirement. The binding proof follows below, over the adopted connection itself.
	const version = await probeCdpResponse(`${cdpUrl}/json/version`, { timeoutMs: 2_000, signal: opts.signal });
	if (kind.requireProtocol !== undefined) {
		const found = relayProtocolOf(version) ?? LEGACY_RELAY_PROTOCOL;
		if (found < kind.requireProtocol) {
			throw new ToolError(relayProtocolTooOldMessage(cdpUrl, found, kind.requireProtocol));
		}
	}
	let generation: string | undefined;
	let expectedFingerprint: string | undefined;
	// A relay that runs without a binding (a side-panel relay, a test relay) advertises none.
	let expectedBinding: string = RELAY_BINDING_OFF;
	try {
		const parsed: unknown = version ? JSON.parse(version.body) : undefined;
		if (isRecord(parsed)) {
			if (typeof parsed["OMP-Browser-Generation"] === "string") generation = parsed["OMP-Browser-Generation"];
			if (typeof parsed["OMP-Profile-Binding"] === "string") expectedBinding = parsed["OMP-Profile-Binding"];
			if (typeof parsed["OMP-Profile-Fingerprint"] === "string") {
				expectedFingerprint = parsed["OMP-Profile-Fingerprint"];
			}
		}
	} catch {
		// Legacy relay (18.1.10): no generation; relay tab records stay unprovable and are never reaped.
	}
	// After the protocol requirement: a stock relay fails on the requirement it
	// cannot meet, not on a capability it never advertised.
	const outdated = RELAY_OUTDATED_FAILURES[outcome];
	if (outdated) throw new ToolError(outdated(cdpUrl));
	const browser = await connectCdp(
		windowsInstance === undefined
			? { browserURL: cdpUrl }
			: { browserWSEndpoint: `ws://${new URL(cdpUrl).host}/cdp` },
	);
	if (kind.requireProtocol !== undefined) {
		// The proof that counts is bound to THIS connection: puppeteer's own
		// discovery lookup and websocket may have reached a different process
		// than the probes above. Only a protocol-2 relay stamps `revision`, and
		// it must name the binding state, and when bound the install, the pre-connect answer did.
		let revision: unknown;
		try {
			revision = (await browserConnection(browser).send("Browser.getVersion")).revision;
		} catch (err) {
			await browser.disconnect().catch(() => undefined);
			throw new ToolError(
				`omp browser relay at ${cdpUrl} did not answer Browser.getVersion over the adopted connection: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		const proven = parseRelayRevision(revision);
		if (proven === null || proven.protocol < kind.requireProtocol) {
			await browser.disconnect().catch(() => undefined);
			throw new ToolError(
				relayProtocolTooOldMessage(cdpUrl, proven?.protocol ?? LEGACY_RELAY_PROTOCOL, kind.requireProtocol),
			);
		}
		const mismatch =
			proven.binding !== expectedBinding
				? `it is ${proven.binding || "unbound"}, not ${expectedBinding}`
				: proven.binding === "bound" && proven.fingerprint !== expectedFingerprint
					? `it serves Chrome profile install ${proven.fingerprint || "(none)"}, not ${expectedFingerprint ?? "(none)"}`
					: null;
		if (mismatch) {
			await browser.disconnect().catch(() => undefined);
			throw new ToolError(
				`omp browser relay at ${cdpUrl}: the relay puppeteer connected to is not the one that answered /json/version — ${mismatch}. Another relay took the port between the check and the connection; retry, and quit the browser serving the stray relay.`,
			);
		}
	}
	return puppeteerHandle(kind, browser, { cdpUrl, generation });
}

async function openSpawnedHandle(
	kind: Extract<PuppeteerBrowserKind, { kind: "spawned" }>,
	opts: AcquireBrowserOptions,
): Promise<PuppeteerBrowserHandle> {
	const exe = kind.path;
	if (!path.isAbsolute(exe)) {
		throw new ToolError(
			`app must be an absolute executable path (got ${JSON.stringify(exe)}). Pass the binary inside Foo.app/Contents/MacOS/, not the .app bundle.`,
		);
	}
	const adopted = await adoptParkedSpawnedApp(kind, browserKey(kind));
	if (adopted) return adopted;
	const appArgs = kind.args ?? [];
	const reused = await findReusableCdp(exe, { signal: opts.signal, appArgs });
	let cdpUrl: string;
	let pid: number;
	let subprocess: Subprocess | undefined;
	if (reused) {
		logger.debug("Reusing existing CDP endpoint for attach", { exe, pid: reused.pid, cdpUrl: reused.cdpUrl });
		({ cdpUrl, pid } = reused);
	} else {
		const port = await findFreeCdpPort();
		const launchArgs = [...buildSpawnArgs(exe, appArgs), `--remote-debugging-port=${port}`];
		const owned = ownedChromiumProfile(exe, appArgs);
		if (owned !== null) await seedOwnedProfilePreferences(owned);
		const child = Bun.spawn([exe, ...launchArgs], {
			cwd: opts.cwd,
			stdout: "ignore",
			stderr: "ignore",
			stdin: "ignore",
		});
		child.unref();
		subprocess = child;
		pid = child.pid;
		cdpUrl = `http://127.0.0.1:${port}`;
		try {
			await waitForCdp(cdpUrl, 30_000, opts.signal);
		} catch (err) {
			await gracefulKillTreeOnce(child.pid).catch(() => undefined);
			if (err instanceof ToolAbortError || (err instanceof Error && err.name === "AbortError")) throw err;
			throw new ToolError(`Failed to attach to ${path.basename(exe)} on ${cdpUrl}: ${(err as Error).message}`);
		}
	}
	let browser: Browser;
	try {
		browser = await connectCdp({ browserURL: cdpUrl });
	} catch (err) {
		if (subprocess) await gracefulKillTreeOnce(subprocess.pid);
		throw new ToolError(`Connected to ${cdpUrl} but puppeteer.connect failed: ${(err as Error).message}`);
	}
	return puppeteerHandle(kind, browser, { cdpUrl, pid, subprocess });
}

async function openBrowserHandle(kind: BrowserKind, opts: AcquireBrowserOptions): Promise<BrowserHandle> {
	const key = browserKey(kind);
	switch (kind.kind) {
		case "cmux": {
			const client = new CmuxSocketClient({ socketPath: kind.socketPath, password: kind.password });
			await client.connect().catch((error: unknown) => {
				if (error instanceof ToolError && !(error instanceof ToolAbortError)) {
					throw new CmuxUnavailableError(error.message);
				}
				throw error;
			});
			return { key, kind, client, surface: kind.surface, refCount: 0 };
		}
		case "tern": {
			const tern = new TernSocketClient({ socketPath: kind.socketPath });
			await tern.connect();
			return { key, kind, tern, refCount: 0 };
		}
		case "webkit":
			return { key, kind, webkit: await WebKitHost.launch(kind.path, kind.viewer, opts.signal), refCount: 0 };
		case "headless": {
			// Every real omp process (session, subagent, worker — anything with a CLI worker host) MUST use the
			// machine-global daemon-supervised Chromium on the stable agent profile: per-process launches produced
			// launch storms, orphaned process trees and throwaway profiles whose logins evaporated. That path fails
			// closed (`openSharedHeadlessHandle` throws) rather than creating a temp profile.
			if (isCompiledBinary() || workerHostEntry() !== null) return await openSharedHeadlessHandle(kind, opts);
			// TEST/SDK-ONLY FALLBACK: hosts without a CLI worker entry (bun test, SDK embedding) cannot start the omp
			// daemon. They get a process-local Chromium on a temp profile deleted on dispose; never reachable from a
			// CLI-hosted run.
			logger.warn(
				"browser: process-local Chromium with a THROWAWAY profile (test/SDK host without a worker entry)",
				{
					headless: kind.headless,
				},
			);
			const { browser, wsEndpoint, userDataDir } = await launchHeadlessBrowser({
				headless: kind.headless,
				viewport: opts.viewport,
				insecure: kind.insecure,
			});
			return puppeteerHandle(kind, browser, { wsEndpoint, pid: browser.process()?.pid, userDataDir });
		}
		case "connected": {
			const cdpUrl = normalizeConnectedCdpUrl(kind.cdpUrl);
			await waitForCdp(cdpUrl, 5_000, opts.signal);
			return puppeteerHandle(kind, await connectCdp({ browserURL: cdpUrl }), { cdpUrl });
		}
		case "relay":
			return await openRelayHandle(kind, opts);
		case "spawned":
			return await openSpawnedHandle(kind, opts);
	}
}

export function holdBrowser(handle: BrowserHandle): void {
	handle.refCount++;
}

export async function releaseBrowser(handle: BrowserHandle, opts: ReleaseBrowserOptions): Promise<void> {
	handle.refCount = Math.max(0, handle.refCount - 1);
	if (handle.refCount > 0) return;
	// Only evict if the registry still points at THIS handle: `acquireBrowser` may have replaced a disconnected one.
	if (browsers.get(handle.key) === handle) browsers.delete(handle.key);
	await disposeBrowserHandle(handle, opts);
}

function disconnect(handle: PuppeteerBrowserHandle, which: string): void {
	if (!handle.browser.connected) return;
	try {
		handle.browser.disconnect();
	} catch (err) {
		logger.debug(`Failed to disconnect from ${which} browser`, { error: (err as Error).message });
	}
}

async function disposeBrowserHandle(handle: BrowserHandle, opts: ReleaseBrowserOptions): Promise<void> {
	if ("client" in handle) return handle.client.close();
	if ("tern" in handle) return handle.tern.close();
	// The WebKit host is omp's own process whoever asked: it stops with its last tab, `kill` or not.
	if ("webkit" in handle) return await handle.webkit.close();
	const kind = handle.kind.kind;
	if (kind === "headless" && handle.sharedDaemon) {
		// The daemon owns the Chromium; drop only our CDP connection and lease (stopping the unit would tear down every
		// other session's tabs). It dies after the project's last lease, when unreachable after a failed tab cleanup
		// (`stopSharedBrowserIfUnreachable`), or on an explicit stop (`write proc://<name>/kill`).
		disconnect(handle, "shared");
		await handle.daemonLease?.release();
		return;
	}
	if (kind === "headless") {
		if (handle.browser.connected) {
			await closeLaunchedBrowser({ browser: handle.browser, userDataDir: handle.userDataDir });
		}
		// OMP owns the profile directory (our explicit --user-data-dir disables puppeteer's cleanup); tolerant of the
		// Windows lock-held window (issue #7058).
		if (handle.userDataDir) await removeUserDataDir(handle.userDataDir);
		return;
	}
	// Connected and relay browsers belong to the user: drop our CDP link, never kill.
	if (kind === "connected" || kind === "relay") {
		disconnect(handle, "remote");
		await handle.daemonLease?.release();
		return;
	}
	disconnect(handle, "spawned");
	// A discovered CDP PID is borrowed, not ours to kill on close or abort.
	const { subprocess, cdpUrl } = handle;
	if (!subprocess || hasExited(subprocess)) return;
	if (opts.kill) {
		await gracefulKillTreeOnce(subprocess.pid);
		return;
	}
	// Left running for reattach, but still omp's: its session's end or process exit terminates it (issue #15953).
	if (cdpUrl) parkSpawnedApp(handle.key, { subprocess, cdpUrl, ownerId: opts.ownerId });
	else await gracefulKillTreeOnce(subprocess.pid);
}

/**
 * Attach to the machine-global daemon-supervised agent Chromium. Failures
 * surface as `ToolError` — a CLI-host process never silently falls back to a
 * private Chromium, so a broken daemon cannot quietly recreate per-process
 * launch storms or throwaway profiles.
 */
async function openSharedHeadlessHandle(
	kind: Extract<PuppeteerBrowserKind, { kind: "headless" }>,
	opts: AcquireBrowserOptions,
): Promise<PuppeteerBrowserHandle> {
	const vp = opts.viewport ?? DEFAULT_VIEWPORT;
	let lease: UnitLease | undefined;
	try {
		const shared = await ensureSharedBrowser({
			headless: kind.headless,
			viewport: vp,
			signal: opts.signal,
		});
		lease = shared.lease;
		const browser = await connectPuppeteer(await loadPuppeteer(), {
			browserWSEndpoint: shared.wsEndpoint,
			defaultViewport: kind.headless
				? {
						width: vp.width,
						height: vp.height,
						deviceScaleFactor: vp.deviceScaleFactor ?? DEFAULT_VIEWPORT.deviceScaleFactor,
					}
				: null,
			protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
		});
		// Targets left behind by omp processes that died without teardown are
		// swept by the tab supervisor on the first tab acquisition for this
		// handle (issue #10022) — it knows the page-level protections and the
		// browser generation; the registry only hands out the connection.
		return puppeteerHandle(kind, browser, {
			wsEndpoint: shared.wsEndpoint,
			pid: shared.pid,
			sharedDaemon: {
				name: shared.daemonName,
				runtimeDir: shared.runtimeDir,
				profileDir: shared.profileDir,
				generation: shared.generation,
			},
			daemonLease: shared.lease,
		});
	} catch (err) {
		await lease?.release();
		if (err instanceof ToolAbortError || err instanceof ToolError) throw err;
		if (opts.signal?.aborted) throw new ToolAbortError("Browser open aborted");
		throw new ToolError(`Agent browser attach failed: ${errorMessage(err)}`);
	}
}

/** Test-only accessor for the module-global browsers map. */
export function getBrowsersMapForTest(): ReadonlyMap<string, BrowserHandle> {
	return browsers;
}
