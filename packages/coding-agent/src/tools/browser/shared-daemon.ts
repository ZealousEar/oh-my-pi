/**
 * Machine-global agent Chromium supervised by the omp daemon.
 *
 * Instead of every omp process launching (and sometimes orphaning) a private
 * Chromium, the headless browser kind attaches to ONE daemon-supervised Chrome
 * per machine — every channel (`omp`, `ompd`, `ompdev`), project, session and
 * subagent opens its own tabs in it. The unit lives in the daemon's global
 * scope (same identity regardless of `OMP_PROFILE`/project), and `open` is
 * find-or-start in the daemon, so concurrent acquisitions across processes and
 * channels converge on a single launch. Every attached omp process holds a
 * lease on the unit; the daemon stops Chrome shortly after the last lease is
 * released (or its connection closes), so Chrome never outlives omp, while a
 * daemon crash or upgrade keeps it.
 *
 * Durable logins come from the stable profile directory: the Chromium always
 * runs on `~/.omp/browser/agent-profile` (0700), never on a per-project or
 * throwaway `mkdtemp` profile, so the cookie store survives browser restarts.
 * That directory is agent-only — it is never the user's Chrome profile and
 * nothing is ever copied into it.
 *
 * Per-open process flags are intentionally absent: a running shared Chromium
 * cannot be relaunched for one tab, so invalid-certificate handling stays
 * page-scoped through CDP.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	acquireFileLock,
	errorMessage,
	type FileLockHandle,
	getBaseConfigRoot,
	getDaemonRuntimeDir,
	getGlobalDaemonRuntimeDir,
	logger,
	sanitizeText,
	withTimeout,
} from "@oh-my-pi/pi-utils";
import { daemonClient } from "../../daemon/client";
import type { UnitPolicy, UnitSnapshot } from "../../daemon/daemon-types";
import { type DaemonClient, GLOBAL_SCOPE, type OpenRequest, type OpenResult } from "../../daemon/protocol";
import { workerEnvFromParent } from "../../subprocess/worker-client";
import { ToolError, throwIfAborted } from "../tool-errors";
import { findProfileLockOwner, probeCdpStatus } from "./attach";
import { discardOwnedProfileSessions, resolveSharedBrowserLaunchSpec, seedOwnedProfilePreferences } from "./launch";
import type { SharedTargetScope } from "./orphan-registry";
import { describeUnit, isLiveUnit, type UnitIdentity, UnitLease } from "./unit-lease";

/** Chrome prints this on stderr once the CDP listener is up; the daemon's ready check captures the line. */
const READY_LOG_PATTERN = String.raw`DevTools listening on ws://\S+`;
const READY_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 1_500;
/**
 * How long a just-started Chrome may take to serve /json/version after printing its endpoint: the listener is up
 * before startup finishes (a cold first launch answers seconds later), so one silent probe is not a failure.
 */
const FRESH_ANSWER_WAIT_MS = 10_000;
const FRESH_ANSWER_RETRY_MS = 200;
/** Lines of Chrome's output a failed start reports. */
const OUTPUT_TAIL_LINES = 6;
/**
 * Chrome dies shortly after the last omp client on the machine lets go
 * (`hold: "leases"`). It runs in its own session with output to its unit log
 * (`survive: "detached"`), so a daemon crash or upgrade leaves it running: the
 * next daemon re-adopts it and stops it once no returning client retakes a
 * lease within the reconnect grace.
 */
const SHARED_BROWSER_POLICY: Partial<UnitPolicy> = {
	hold: "leases",
	idleMs: 3_000,
	onIdle: "stop",
	restart: "no",
	survive: "detached",
};
/** Longest one client holds the profile claim through a cold start (ready and answer waits plus IPC slack). */
const PROFILE_CLAIM_WAIT_MS = READY_TIMEOUT_MS + FRESH_ANSWER_WAIT_MS + 15_000;
const PROFILE_CLAIM_RETRY_MS = 100;
/** Grace given to Chrome to exit before the daemon kills it; matches `omp ps stop`. */
const STOP_TIMEOUT_MS = 5_000;
/** Hard bound on one post-cleanup reachability check (both probes and the stop), so its single-flight entry clears. */
const HEALTH_CHECK_BUDGET_MS = 15_000;
/**
 * Hard cap on one probe attempt: the probe's HTTP budget plus the connect window before it starts (`rawHttpGet` awaits
 * `Bun.connect` before its timer runs, so a stalled TCP connect would otherwise outlive the health budget).
 */
const PROBE_ATTEMPT_CAP_MS = PROBE_TIMEOUT_MS + 1_500;
/** Marker for a probe the cap abandoned, as opposed to a probe that failed on its own terms. */
const PROBE_STALLED = "Shared browser probe did not settle";
/**
 * Profile-independent runtime service of the agent browser (like the relay's
 * `browser-relay`): its durable target-ownership registry lives under
 * `getGlobalDaemonRuntimeDir(AGENT_BROWSER_RUNTIME_SERVICE)`.
 */
export const AGENT_BROWSER_RUNTIME_SERVICE = "browser-agent";

/** Daemon-supervised browser endpoint one omp process attached to. */
export interface SharedBrowserEndpoint {
	wsEndpoint: string;
	/** The daemon-launched Chrome's process, which owns its windows on screen. */
	pid?: number;
	/** Unit key (`omp.browser.headless`/`omp.browser.headed`). */
	daemonName: string;
	/** Machine-global runtime directory the durable ownership registry lives beside. */
	runtimeDir: string;
	/** Chromium profile directory the unit runs on. */
	profileDir: string;
	/** Per-launch browser identity (the ws endpoint GUID); target ids are only meaningful within it. */
	generation: string;
	/** Keeps Chrome alive while this process uses it; release on dispose. */
	lease: UnitLease;
}

/**
 * The one stable agent-browser profile directory: `~/.omp/browser/agent-profile`.
 * Derived from the profile-independent config root so every channel resolves
 * the same path. `override` exists for tests, which must never touch the real
 * profile.
 */
export function agentBrowserProfileDir(override?: string): string {
	return override ?? path.join(getBaseConfigRoot(), "browser", "agent-profile");
}

/** Machine-global runtime directory of the agent browser (its target-ownership registry lives here). */
export function agentBrowserRuntimeDir(): string {
	return getGlobalDaemonRuntimeDir(AGENT_BROWSER_RUNTIME_SERVICE);
}

/** Browser generation token from a CDP ws endpoint (`ws://host/devtools/browser/<guid>`); the whole URL when unparseable. */
export function browserGenerationOf(wsEndpoint: string): string {
	const match = /\/devtools\/browser\/([^/?#]+)/.exec(wsEndpoint);
	return match?.[1] ?? wsEndpoint;
}

/** Stable unit key of the shared automation browser. */
export function sharedBrowserDaemonName(headless: boolean): string {
	return headless ? "omp.browser.headless" : "omp.browser.headed";
}

/** Daemon identity of the machine-global agent browser unit. */
export function sharedBrowserIdentity(name: string): UnitIdentity {
	return { kind: "proc", scope: GLOBAL_SCOPE, key: name };
}

/**
 * True for the shared browser units: the machine-global agent browser, and
 * project-scoped ones a stock omp sharing the daemon started.
 */
export function isSharedBrowserUnit(unit: UnitSnapshot): boolean {
	return (
		unit.kind === "proc" &&
		(unit.scope.kind === "global" || unit.scope.kind === "project") &&
		(unit.key === sharedBrowserDaemonName(true) || unit.key === sharedBrowserDaemonName(false))
	);
}

/** Profile a shared browser unit runs on: the stable agent profile, or a stock omp's per-project one. */
function sharedBrowserProfileDirOf(unit: UnitSnapshot): string {
	if (unit.scope.kind === "project") return path.join(getDaemonRuntimeDir(unit.scope.dir), `${unit.key}.profile`);
	return agentBrowserProfileDir();
}

function wsEndpointOf(unit: UnitSnapshot | undefined): string | undefined {
	return unit?.readyMatch?.match(/ws:\/\/\S+/)?.[0];
}

/** CDP liveness probe: the ws endpoint host must answer /json/version. */
async function probeEndpoint(wsEndpoint: string): Promise<boolean> {
	let host: string;
	try {
		host = new URL(wsEndpoint).host;
	} catch {
		return false;
	}
	const status = await probeCdpStatus(`http://${host}/json/version`, { timeoutMs: PROBE_TIMEOUT_MS });
	return status !== null && status >= 200 && status < 300;
}

/**
 * Ensure the machine-global agent Chromium is running and reachable, launching
 * it under the daemon when needed, and take a lease on it.
 *
 * Chromium reads Preferences only at startup and rewrites them from memory,
 * so only the client that launches it may prepare the profile, and only
 * before the launch. The profile claim makes adopt-or-start one decision per
 * profile: a racing client (any channel) describes after the winner's start
 * settled and adopts it. A live but unreachable Chrome (wedged, or readiness
 * never matched) is replaced once, on a freshly prepared profile.
 *
 * Throws a ToolError naming why the shared path is unavailable (no resolvable
 * Chromium, a daemon failure, Chrome exiting or never becoming reachable, the
 * profile held by another process), with the tail of Chrome's output; a
 * CLI-host process fails closed — it never falls back to a throwaway profile.
 */
export async function ensureSharedBrowser(opts: {
	headless: boolean;
	viewport?: { width: number; height: number };
	signal?: AbortSignal;
	/** Test seam: profile directory override. Production always uses {@link agentBrowserProfileDir}. */
	profileDir?: string;
}): Promise<SharedBrowserEndpoint> {
	const name = sharedBrowserDaemonName(opts.headless);
	const profileDir = agentBrowserProfileDir(opts.profileDir);
	const launch = await resolveSharedBrowserLaunchSpec({
		headless: opts.headless,
		userDataDir: profileDir,
		viewport: opts.viewport,
	});
	if (!launch) throw new ToolError("Shared browser daemon unavailable: no Chromium executable could be resolved");
	// Agent-only state: cookies for logged-in accounts live here, so keep it
	// owner-private. `chmod` covers a directory created earlier with a looser mode.
	await fs.mkdir(profileDir, { recursive: true, mode: 0o700 });
	await fs.chmod(profileDir, 0o700).catch(() => undefined);
	const client = await daemonClient();
	throwIfAborted(opts.signal);
	const identity = sharedBrowserIdentity(name);
	const request: OpenRequest = {
		...identity,
		label: opts.headless ? "Shared headless Chromium" : "Shared Chromium",
		proc: {
			application: launch.executablePath,
			args: launch.args,
			env: workerEnvFromParent(),
			cwd: profileDir,
			pty: false,
			ready: { log: READY_LOG_PATTERN, timeoutMs: READY_TIMEOUT_MS },
			window: !opts.headless,
		},
		policy: SHARED_BROWSER_POLICY,
	};
	const target: SharedBrowserTarget = { profileDir, executablePath: launch.executablePath };
	const claim = await claimProfile(profileDir, opts.signal);
	try {
		const existing = await describeUnit(client, identity, opts.signal);
		let reason: string | undefined;
		if (isLiveUnit(existing)) {
			const adopted = await openShared(client, request, target, false, opts.signal);
			if (!("reason" in adopted)) return adopted;
			reason = `the running Chrome (pid ${existing?.pids[0] ?? "?"}) was unusable (${adopted.reason}), so it was stopped`;
		}
		// Without the claim the profile cannot be prepared (an unprepared start restores the stale session).
		if (!claim) {
			throw new ToolError(
				`Shared browser daemon unavailable: ${reason ? `${reason}, and ` : ""}another omp process held the shared browser profile while starting Chrome. \`omp ps\` lists the ${name} unit.`,
			);
		}
		await seedOwnedProfilePreferences(profileDir);
		await discardOwnedProfileSessions(profileDir);
		const started = await openShared(client, request, target, reason !== undefined, opts.signal);
		if (!("reason" in started)) return started;
		// A live instance on the profile refuses the new Chrome, which exits 21 (profile in use). The daemon adopts
		// no Chromium it did not start, such as the one an older omp's broker runs.
		const holder = started.exited ? await findProfileLockOwner(profileDir) : null;
		if (holder) {
			throw new ToolError(
				`Shared browser daemon unavailable: ${reason ? `${reason}, and ` : ""}its profile ${profileDir} is held by ${holder.executable} (pid ${holder.owner.pid}), which the omp daemon does not manage: the shared browser of an older omp version, or another process. Close it, or end the older omp sessions, then retry.`,
			);
		}
		throw new ToolError(
			`Shared browser daemon unavailable: ${reason ? `${reason}; its replacement failed: ` : ""}${started.reason}. \`omp ps\` lists the ${name} unit.`,
		);
	} finally {
		claim?.release();
	}
}

/** What {@link openShared} needs beyond the open request to build an endpoint or a failure. */
interface SharedBrowserTarget {
	profileDir: string;
	executablePath: string;
}

/**
 * Open (adopt or start) the shared unit and probe it: the endpoint with a held lease, or why not (unit stopped)
 * and whether Chrome exited on its own.
 */
async function openShared(
	client: DaemonClient,
	request: OpenRequest,
	target: SharedBrowserTarget,
	replace: boolean,
	signal?: AbortSignal,
): Promise<SharedBrowserEndpoint | { reason: string; exited: boolean }> {
	const { executablePath } = target;
	let opened: OpenResult;
	try {
		opened = await client.open({ ...request, replace }, signal);
	} catch (error) {
		throwIfAborted(signal);
		const message = errorMessage(error);
		logger.debug("Shared browser open failed", { name: request.key, error: message });
		return { reason: `the daemon refused to start Chrome (${executablePath}): ${message}`, exited: false };
	}
	const lease = new UnitLease(client, request, opened);
	const unit = lease.unit;
	const wsEndpoint = wsEndpointOf(unit);
	let answers: boolean;
	try {
		answers = wsEndpoint !== undefined && (await endpointAnswers(client, unit, wsEndpoint, opened.created, signal));
	} catch (error) {
		// An abort mid-wait must not leave the lease holding the shared Chrome past its idle policy.
		await lease.release();
		throw error;
	}
	if (wsEndpoint && answers) {
		return {
			wsEndpoint,
			pid: unit.pids[0],
			daemonName: request.key,
			runtimeDir: agentBrowserRuntimeDir(),
			profileDir: target.profileDir,
			generation: browserGenerationOf(wsEndpoint),
			lease,
		};
	}
	await lease.release();
	// The open-time snapshot predates the probes; only a fresh one tells a Chrome that died from a silent one.
	const latest = (await describeUnit(client, unit.id, signal)) ?? unit;
	const exit = `${latest.exitCode === undefined ? "" : ` with code ${latest.exitCode}`}${latest.exitReason ? ` (${latest.exitReason})` : ""}`;
	const exited = !isLiveUnit(latest);
	const failure = exited
		? `Chrome (${executablePath}) exited${exit} ${wsEndpoint ? "after printing its DevTools endpoint" : "before it was ready"}`
		: !wsEndpoint
			? `Chrome (${executablePath}) printed no DevTools endpoint within ${READY_TIMEOUT_MS / 1000}s`
			: `Chrome (${executablePath}) did not answer on its DevTools endpoint${opened.created ? ` within ${FRESH_ANSWER_WAIT_MS / 1000}s` : ""}`;
	const tail = await outputTail(client, unit.id, signal);
	if (!exited) await stopUnit(client, unit, signal);
	return { reason: tail ? `${failure}; its last output: ${tail}` : failure, exited };
}

/**
 * Whether the unit's CDP endpoint answers. A Chrome this open just started gets {@link FRESH_ANSWER_WAIT_MS} while it
 * stays live; an adopted one has been serving since its own start, so one silent probe condemns it.
 */
async function endpointAnswers(
	client: DaemonClient,
	unit: UnitSnapshot,
	wsEndpoint: string,
	fresh: boolean,
	signal?: AbortSignal,
): Promise<boolean> {
	const deadline = Date.now() + (fresh ? FRESH_ANSWER_WAIT_MS : 0);
	while (!(await probeEndpoint(wsEndpoint))) {
		throwIfAborted(signal);
		if (Date.now() >= deadline || !isLiveUnit(await describeUnit(client, unit.id, signal))) return false;
		await Bun.sleep(FRESH_ANSWER_RETRY_MS);
	}
	return true;
}

/** Claim the shared profile; null when another client held it past the wait. */
async function claimProfile(userDataDir: string, signal?: AbortSignal): Promise<FileLockHandle | null> {
	try {
		return await acquireFileLock(userDataDir, {
			retries: Math.ceil(PROFILE_CLAIM_WAIT_MS / PROFILE_CLAIM_RETRY_MS),
			retryDelayMs: PROFILE_CLAIM_RETRY_MS,
			signal,
		});
	} catch (error) {
		throwIfAborted(signal);
		logger.warn("Shared browser profile stayed claimed", { userDataDir, error: errorMessage(error) });
		return null;
	}
}

/** Stop exactly this generation of the unit; the resulting snapshot, or undefined when the daemon refused. */
async function stopUnit(
	client: DaemonClient,
	unit: UnitSnapshot,
	signal?: AbortSignal,
): Promise<UnitSnapshot | undefined> {
	try {
		const request = { op: "stop", unit: unit.id, timeoutMs: STOP_TIMEOUT_MS, generation: unit.generation } as const;
		return (await client.request(request, signal)).unit;
	} catch (error) {
		throwIfAborted(signal);
		logger.debug("Shared browser stop failed", { name: unit.key, error: errorMessage(error) });
		return undefined;
	}
}

/**
 * Restart a shared browser for `omp ps`. The daemon's own restart would reopen every page the stopped process
 * had open, so this holds the profile claim, stops the unit, prepares the profile as for a cold start, then relaunches.
 */
export async function restartSharedBrowser(unit: UnitSnapshot, signal?: AbortSignal): Promise<UnitSnapshot> {
	if (!isSharedBrowserUnit(unit)) throw new Error(`${unit.key} is not a shared browser`);
	const userDataDir = sharedBrowserProfileDirOf(unit);
	const client = await daemonClient();
	const claim = await claimProfile(userDataDir, signal);
	if (!claim) throw new Error(`${unit.key} is being started by another omp process; try again shortly`);
	try {
		const stopped = (await client.request({ op: "stop", unit: unit.id, timeoutMs: STOP_TIMEOUT_MS }, signal)).unit;
		if (isLiveUnit(stopped)) {
			throw new Error(`${unit.key} is still ${stopped.state} after the stop; it was not restarted`);
		}
		await seedOwnedProfilePreferences(userDataDir);
		await discardOwnedProfileSessions(userDataDir);
		return (await client.request({ op: "restart", unit: unit.id }, signal)).unit;
	} finally {
		claim.release();
	}
}

/** The last lines Chrome printed under the daemon, one line; empty when the daemon has none to give. */
async function outputTail(client: DaemonClient, unitId: string, signal?: AbortSignal): Promise<string> {
	try {
		const result = await client.request(
			{ op: "logs", unit: unitId, lines: OUTPUT_TAIL_LINES, head: false, follow: false, timeoutMs: 1_000 },
			signal,
		);
		return sanitizeText(result.text)
			.split("\n")
			.map(line => line.trim())
			.filter(line => line.length > 0)
			.join(" | ");
	} catch {
		throwIfAborted(signal);
		return "";
	}
}

/** Seams for {@link stopSharedBrowserIfUnreachable}; the defaults hit the real daemon and CDP probe. */
export interface SharedBrowserHealthDeps {
	client?: DaemonClient;
	probe?: (wsEndpoint: string) => Promise<boolean>;
	signal?: AbortSignal;
	/** Override the per-attempt probe cap ({@link PROBE_ATTEMPT_CAP_MS}); slower values are only for tests. */
	probeCapMs?: number;
}

/** In-flight checks per shared browser unit, so the tabs of one failed sweep share one stop round. */
const reachabilityChecks = new Map<string, Promise<boolean>>();

/**
 * Stop the shared agent browser when its CDP endpoint has stopped answering.
 *
 * `ensureSharedBrowser` makes this decision only while attaching, so a Chromium
 * that wedges *after* a session attached kept its whole process tree — and
 * every target whose close timed out — alive until the last omp client
 * exited (a 9.1 GB, 44-process browser survived 19 h in the
 * 2026-09-27 incident). Cleanup failures re-run the same decision off the
 * acquire path: stop the unit, so the next attach launches a fresh Chromium
 * and the leaked targets die with the old one.
 *
 * The liveness probe gates the stop — twice in a row, because one slow answer
 * on a loaded machine is not a wedge and stopping the shared browser costs
 * every session on the machine its tabs — and the stop names the generation
 * that failed them, so a browser another session replaced meanwhile is never
 * stopped under its name. A unit that has not become ready is left to the
 * acquire path, which owns that race. Concurrent failed closes share one check.
 * Best-effort: never throws, and returns true only when the daemon confirmed the stop.
 */
export function stopSharedBrowserIfUnreachable(
	scope: SharedTargetScope,
	deps: SharedBrowserHealthDeps = {},
): Promise<boolean> {
	const key = `${scope.runtimeDir}\u0000${scope.daemonName}`;
	const inFlight = reachabilityChecks.get(key);
	if (inFlight) return inFlight;
	// The outer race guarantees the check (and its single-flight entry) settles even when an await underneath cannot
	// be bounded from here (a daemon socket connect, a TCP connect that never opens).
	const run = withTimeout(
		checkSharedBrowserReachable(scope, deps),
		HEALTH_CHECK_BUDGET_MS,
		"Shared browser reachability check exceeded its budget",
	).catch(() => false);
	reachabilityChecks.set(key, run);
	void run.finally(() => {
		if (reachabilityChecks.get(key) === run) reachabilityChecks.delete(key);
	});
	return run;
}

/** One reachability round. Resolves false for every non-destructive outcome; never rejects. */
async function checkSharedBrowserReachable(scope: SharedTargetScope, deps: SharedBrowserHealthDeps): Promise<boolean> {
	const signal = deps.signal ?? AbortSignal.timeout(HEALTH_CHECK_BUDGET_MS);
	const deadlineAt = Date.now() + HEALTH_CHECK_BUDGET_MS;
	try {
		const client = deps.client ?? (await daemonClient());
		const existing = await describeUnit(client, sharedBrowserIdentity(scope.daemonName), signal);
		if (!existing || !isLiveUnit(existing)) return false;
		const wsEndpoint = wsEndpointOf(existing);
		// No endpoint stamped yet: still starting; stopping would race a cross-process start the acquire path owns.
		if (!wsEndpoint) return false;
		const probe = deps.probe ?? probeEndpoint;
		/**
		 * `silent` when the endpoint did not answer 2xx in time (refused, stalled, non-2xx, slow, or capped): the
		 * sessions sharing it cannot drive it either. `answered` on a 2xx; `unknown` once the health budget is spent.
		 */
		async function probeAttempt(endpoint: string): Promise<"answered" | "silent" | "unknown"> {
			const capMs = Math.min(deps.probeCapMs ?? PROBE_ATTEMPT_CAP_MS, deadlineAt - Date.now());
			if (capMs <= 0) return "unknown";
			try {
				return (await withTimeout(probe(endpoint), capMs, PROBE_STALLED)) ? "answered" : "silent";
			} catch (error) {
				// Only the cap means "no answer"; a probe failing on its own terms is not evidence against the browser.
				if (error instanceof Error && error.message === PROBE_STALLED) return "silent";
				throw error;
			}
		}
		if ((await probeAttempt(wsEndpoint)) !== "silent") return false;
		if ((await probeAttempt(wsEndpoint)) !== "silent") return false;
		// The stop targets only the generation that failed the probes. `stopUnit` absorbs a refused stop, so only a
		// terminal snapshot proves it: reporting a stop that never happened would make the caller forget open targets.
		const stopped = await stopUnit(client, existing, signal);
		if (stopped?.state !== "exited" && stopped?.state !== "failed") {
			logger.debug("Shared browser stop was not confirmed", { daemon: scope.daemonName, state: stopped?.state });
			return false;
		}
		logger.warn("Stopped the shared agent browser after a cleanup failure", {
			daemon: scope.daemonName,
			runtimeDir: scope.runtimeDir,
			reason: "its CDP endpoint stopped answering",
		});
		return true;
	} catch (error) {
		logger.debug("Shared browser reachability check failed", {
			daemon: scope.daemonName,
			error: errorMessage(error),
		});
		return false;
	}
}
