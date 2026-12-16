/**
 * Idle-turn watchdog — best-effort recovery for the inter-turn park.
 *
 * Measured wedge class (six incidents, 2026-12-11 → 2026-12-12; see
 * docs/fix/qdiv0-port/decisions.md and jmfederico/pi-web#569): the last
 * transcript entry is a persisted `toolResult`, the last model request
 * answered 200 `finish_reason: tool_calls`, then zero model requests and
 * zero transcript writes for hours while pi reports the session as
 * streaming. The park sits between tool-result persistence and the next
 * model request, inside pi-core's extension-event chain (upstream pi#7336 /
 * pi#8662, closed unfixed) — NOT in the provider transport: the sidecar
 * shows sibling sessions streaming 200s at the same instants, and the
 * wedged session's next request was never even attempted.
 *
 * Why a timer and not event handlers: pi chains event handlers with awaits
 * (`Runner.emit` per extension, load order), so when a handler parks, every
 * later handler — ours included — never runs. A module-level `setInterval`
 * runs on the event loop regardless of the parked dispatch.
 *
 * Escalation ladder (each level once per silence window; the next event
 * resets it):
 *
 *   1. `abortAfter` (default 300 s) → `ctx.abort()`, fire-and-forget.
 *      `Agent.abort()` fires the abort controller synchronously before the
 *      hanging `await waitForIdle()`, so a signal-connected park unwinds.
 *      We NEVER await it: `AgentSession.abort()` awaits `waitForIdle()`,
 *      and that await is exactly what hangs. A throwing host abort is
 *      contained — recovery must never become the crash.
 *   2. `kickAfter` (default 600 s)  → a user-role kick through
 *      `pi.sendUserMessage(..., { deliverAs: "steer" })`, re-arming the loop
 *      when the run settled idle instead of finishing its continuation.
 *   3. `reportAfter` (default 900 s) → one console.warn + one bounded
 *      sidecar row (`qdiv0-watchdog.jsonl`, issue #77 sink) so incidents are
 *      attributable afterwards and pi-web#569's proposed host watchdog has
 *      operator-visible evidence.
 *
 * A tool execution in flight is NOT silence (issue #3): a `bash` sleep, a
 * gate, a suite or a build emits nothing between `tool_execution_start` and
 * its `tool_execution_end`, and the measured consequence of measuring it as
 * silence was a false `ctx.abort()` at 90 s of a healthy run
 * (`stopReason: "aborted"`, `durationMs: 1`, no provider request). The
 * watchdog therefore tracks the pending `toolCallId`s from the event
 * payloads and suspends the whole ladder while any tool is running; the
 * window restarts at the end event, so a real park after a long tool still
 * gets the full abort budget. A hung tool (start with no end) is outside
 * this module's contract: aborting it would destroy work the transcript has
 * not recorded, so the documented backstops are the operator and
 * `scripts/qdiv0-piweb-watchdog.mjs`, exactly like the unlock below.
 *
 * The default ladder sits above ordinary gate wall time (issue #3: 90 s was
 * below what healthy suites take) and below the host backstop's window.
 *
 * The guaranteed unlock (throwing the runtime away) stays with pi-web's
 * `closeActive` (`active.delete` happens before the hanging `abort()`);
 * scripts/qdiv0-piweb-watchdog.mjs calls that path from outside. This module
 * deliberately does NOT `process.exit()` — killing the session runtime from
 * the inside would drop in-flight work the transcript has not yet recorded.
 *
 * Configuration: `QDIV0_IDLE_WATCHDOG_MS` sets the silence window that arms
 * the ladder (0 disables the watchdog entirely); the level thresholds clamp
 * into it, so a tight window skips late levels instead of firing them hours
 * into a wedge. Run activity is bracketed by `agent_start` /
 * `agent_settled` (pi's own definition of busy; `agent_end` is NOT final).
 */

// ── Constants ────────────────────────────────────────────────────────────

/** Silence window that arms the ladder; env override; 0 = off. */
export const DEFAULT_IDLE_WATCHDOG_WINDOW_MS = 900_000;
/** Level 1: abort the parked run after this much silence inside a run. */
export const DEFAULT_IDLE_ABORT_AFTER_MS = 300_000;
/** Level 2: send a steering kick after this much silence. */
export const DEFAULT_IDLE_KICK_AFTER_MS = 600_000;
/** Level 3: report (warn + sidecar row) after this much silence. */
export const DEFAULT_IDLE_REPORT_AFTER_MS = 900_000;
/** How often the timer samples silence. */
export const DEFAULT_IDLE_TICK_MS = 30_000;

/** Env override for the arming window. Documented in the README. */
export const QDIV0_IDLE_WATCHDOG_MS_ENV = "QDIV0_IDLE_WATCHDOG_MS";
/** Sidecar file (agent dir) for report-level rows. */
export const WATCHDOG_SIDECAR_FILE = "qdiv0-watchdog.jsonl";

/** Escalation level identifiers (sidecar `level` field). */
export const IDLE_ABORT_LEVEL = "abort";
export const IDLE_KICK_LEVEL = "kick";
export const IDLE_REPORT_LEVEL = "report";

/** The one kick content; deliberately neutral and self-describing. */
export const IDLE_KICK_MESSAGE =
	"[pi-qdiv0 watchdog] The turn went silent with no events for a long time. Continue where you left off.";

// ── Types ────────────────────────────────────────────────────────────────

/** Events that count as "the loop made progress". Any pi event qualifies. */
export type IdleWatchdogActivityEvent =
	| "before_agent_start"
	| "agent_start"
	| "turn_start"
	| "message_start"
	| "message_update"
	| "message_end"
	| "tool_call"
	| "tool_execution_start"
	| "tool_execution_update"
	| "tool_execution_end"
	| "tool_result"
	| "turn_end"
	| "agent_end"
	| "agent_before_settle"
	| "agent_settled"
	| "input"
	| "provider_stream_event";

import { PROVIDERS } from "./providers.ts";

const ACTIVITY_EVENTS: readonly IdleWatchdogActivityEvent[] = [
	"before_agent_start",
	"agent_start",
	"turn_start",
	"message_start",
	"message_update",
	"message_end",
	"tool_call",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
	"tool_result",
	"turn_end",
	"agent_end",
	"agent_before_settle",
	"agent_settled",
	"input",
	"provider_stream_event",
];

export interface IdleWatchdogEvents {
	/** Record one activity event; tool events carry their `toolCallId` payload. */
	record(event: IdleWatchdogActivityEvent, payload?: unknown): void;
	lastActivityAt: () => number;
	runActive: () => boolean;
	/** Tool call ids started and not yet ended (issue #3 gate). */
	pendingToolCalls: () => readonly string[];
	/**
	 * Provider-gate capture (D-3-07): the registration taps feed the latest
	 * event ctx's model provider; the gate consults it on every tick.
	 */
	setActiveProvider(capture: { present: boolean; provider: unknown } | undefined): void;
}

export interface IdleWatchdogSink {
	record(entry: unknown): void;
}

export interface ResolvedIdleWatchdogOptions {
	enabled: boolean;
	windowMs: number;
	abortAfterMs: number;
	kickAfterMs: number;
	reportAfterMs: number;
	tickMs: number;
}

export interface IdleWatchdogOptions {
	windowMs?: number;
	abortAfterMs?: number;
	kickAfterMs?: number;
	reportAfterMs?: number;
	tickMs?: number;
	/** Injectable clock. */
	now?: () => number;
	setIntervalImpl?: typeof setInterval;
	clearIntervalImpl?: typeof clearInterval;
	/** Evidence sink; defaults to the bounded agent-dir sidecar. */
	sink?: IdleWatchdogSink;
	warn?: (message: string) => void;
	/** Optional kick override; registration wires pi.sendUserMessage. */
	kick?: (content: string) => void;
	/** Optional abort override; registration wires the captured ctx. */
	abort?: () => void;
	/**
	 * Provider gate (D-3-07): resolves the session's current model. The
	 * default registration feeds it from the latest event ctx's `ctx.model`.
	 */
	activeModel?: () => { provider?: unknown } | undefined;
}

export interface IdleWatchdogClockControl {
	/** True while a run is active (agent_start seen, agent_settled not). */
	runActive: () => boolean;
	/** Levels fired for the current silence window, in order. */
	firedLevels: () => string[];
	/** Tool call ids started and not yet ended. */
	pendingToolCalls: () => readonly string[];
}

export interface RegisteredIdleWatchdog {
	dispose(): void;
}

// ── Parsing / resolution ─────────────────────────────────────────────────

function parseNonNegative(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw === "") return fallback;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0) return fallback;
	return parsed;
}

/** Read the arming window from env with the documented default. */
export function parseIdleWatchdogWindowMs(envValue?: string): number {
	return parseNonNegative(envValue ?? process.env[QDIV0_IDLE_WATCHDOG_MS_ENV], DEFAULT_IDLE_WATCHDOG_WINDOW_MS);
}

/**
 * Resolve the ladder configuration. A level threshold above the window is
 * clamped into it (a tight window skips late levels — firing a kick three
 * hours into a wedge is pointless), never negative, and 0 disables that
 * level. `windowMs: 0` disables the watchdog outright.
 */
export function resolveIdleWatchdogOptions(options: IdleWatchdogOptions = {}): ResolvedIdleWatchdogOptions {
	const windowMs = options.windowMs ?? parseIdleWatchdogWindowMs();
	if (windowMs === 0) {
		return {
			enabled: false,
			windowMs: 0,
			abortAfterMs: 0,
			kickAfterMs: 0,
			reportAfterMs: 0,
			tickMs: DEFAULT_IDLE_TICK_MS,
		};
	}
	const clamp = (value: number | undefined, fallback: number) => {
		const raw = value ?? fallback;
		if (!Number.isFinite(raw) || raw <= 0) return fallback;
		return Math.min(raw, windowMs);
	};
	return {
		enabled: true,
		windowMs,
		abortAfterMs: clamp(options.abortAfterMs, DEFAULT_IDLE_ABORT_AFTER_MS),
		kickAfterMs: clamp(options.kickAfterMs, DEFAULT_IDLE_KICK_AFTER_MS),
		reportAfterMs: clamp(options.reportAfterMs, DEFAULT_IDLE_REPORT_AFTER_MS),
		tickMs: clamp(options.tickMs, DEFAULT_IDLE_TICK_MS),
	};
}

// ── Sidecar ──────────────────────────────────────────────────────────────

/** Issue #77 bounded sink over `qdiv0-watchdog.jsonl`; never throws. */
export function createIdleWatchdogFileSink(filePath?: string): IdleWatchdogSink {
	const { join } = require("node:path") as typeof import("node:path");
	const { getAgentDir } = require("../node_modules/@earendil-works/pi-coding-agent/dist/index.js") as {
		getAgentDir(): string;
	};
	const { createBoundedJsonlSink } = require("./jsonl-sink.ts") as {
		createBoundedJsonlSink: (options: {
			resolvePath: () => string;
			maxLines: number;
			warn: (error: unknown) => void;
		}) => IdleWatchdogSink;
	};
	return createBoundedJsonlSink({
		resolvePath: () => filePath ?? join(getAgentDir(), WATCHDOG_SIDECAR_FILE),
		maxLines: 5000,
		warn: (error) =>
			console.warn(
				`[pi-qdiv0-unlimited] could not persist watchdog evidence (${error instanceof Error ? error.message : String(error)}); recovery continues.`,
			),
	});
}

// ── Core watchdog ────────────────────────────────────────────────────────

interface LadderState {
	/** Silence start: the last observed activity timestamp. */
	lastActivityAt: number;
	/** True between agent_start and agent_settled. */
	active: boolean;
	/** Levels already fired for this window. */
	fired: string[];
	/** Tool calls in flight: a start without its matching end. */
	pendingToolCalls: Set<string>;
	/**
	 * Provider gate capture (D-3-07): the latest event ctx's model provider.
	 * `undefined` = no model observed yet (historical behaviour); otherwise
	 * `{ present, provider }` where `present: false` means a model object
	 * without a provider field (conservatively foreign).
	 */
	activeProvider: { present: boolean; provider: unknown } | undefined;
}

/** The `toolCallId` a tool event carries, when it carries one. */
function toolCallIdOf(payload: unknown): string | undefined {
	if (typeof payload !== "object" || payload === null) return undefined;
	const id = (payload as { toolCallId?: unknown }).toolCallId;
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

/**
 * The provider-gate capture from an event ctx (D-3-07): `{ present: true,
 * provider }` when ctx carries a model with a provider field; `{ present:
 * false }` when the ctx carries a model object without one; `undefined` when
 * the ctx carries no model (older pi / narrow doubles → historical
 * behaviour).
 */
function providerOfCtx(ctx: unknown): { present: boolean; provider: unknown } | undefined {
	if (typeof ctx !== "object" || ctx === null) return undefined;
	if (!("model" in ctx)) return undefined;
	const model = (ctx as { model?: unknown }).model;
	if (model === undefined || model === null) return undefined;
	if (typeof model !== "object") return { present: false, provider: undefined };
	const provider = (model as { provider?: unknown }).provider;
	return typeof provider === "string" ? { present: true, provider } : { present: false, provider: undefined };
}

export interface RunningIdleWatchdog {
	/** Observable ladder state (tests / host diagnostics). */
	control: IdleWatchdogClockControl;
	/** Run-active + fired-levels, mirroring `control` for convenience. */
	runActive(): boolean;
	firedLevels(): string[];
	/** Tool call ids in flight, mirroring `control`. */
	pendingToolCalls(): readonly string[];
	/** Activity sink the registration wires its taps into. */
	events: IdleWatchdogEvents;
	/** Registration seams: the escalation hooks the host supplies. */
	setAbortHook(hook: () => void): void;
	setKickHook(hook: (content: string) => void): void;
	/** Registration seam: the host-is-idle gate sampled on every tick. */
	setIdleGate(gate: () => boolean): void;
	/** True when the interval timer is unref'd (bun/node). */
	timerUnrefd: boolean;
	/** True after dispose() — ticks become no-ops. */
	timerStopped: boolean;
	/** Stop the timer and drop every listener. */
	dispose(): void;
}

/**
 * Create the watchdog without registering it on pi (timer + ladder only).
 * `tick()` runs one sample; tests drive it through the injected interval.
 */
export function createIdleWatchdog(options: IdleWatchdogOptions = {}): RunningIdleWatchdog & {
	tick(): void;
	events: IdleWatchdogEvents;
} {
	const now = options.now ?? Date.now;
	const config = resolveIdleWatchdogOptions(options);
	const sink = options.sink ?? createIdleWatchdogFileSink();
	const warn = options.warn ?? ((message: string) => console.warn(message));

	const state: LadderState = {
		lastActivityAt: now(),
		active: false,
		fired: [],
		pendingToolCalls: new Set(),
		activeProvider: undefined,
	};

	/**
	 * Provider gate (D-3-07): true when the ladder may fire. A model reported
	 * by the host must carry one of this package's registered provider ids;
	 * a model without a provider field is conservatively treated as foreign.
	 * No model reported at all → historical behaviour (fail-open).
	 */
	const providerGateOpen = (): boolean => {
		const model = options.activeModel?.();
		const captured = state.activeProvider;
		if (captured !== undefined) {
			if (!captured.present) return false;
			return PROVIDERS.some((p) => p.id === captured.provider);
		}
		if (model !== undefined) {
			if (typeof model !== "object" || model === null) return false;
			const provider = (model as { provider?: unknown }).provider;
			if (typeof provider !== "string") return false;
			return PROVIDERS.some((p) => p.id === provider);
		}
		return true;
	};

	const events: IdleWatchdogEvents = {
		record(event, payload) {
			const previous = state.lastActivityAt;
			state.lastActivityAt = now();
			if (event === "agent_start") {
				state.active = true;
				// A fresh run cannot inherit a stale in-flight tool.
				state.pendingToolCalls.clear();
			}
			if (event === "agent_settled") {
				state.active = false;
				state.fired.length = 0;
				// A missed end must never wedge the ladder.
				state.pendingToolCalls.clear();
			}
			const toolCallId = toolCallIdOf(payload);
			if (toolCallId !== undefined) {
				if (event === "tool_execution_start") state.pendingToolCalls.add(toolCallId);
				else if (event === "tool_execution_end") state.pendingToolCalls.delete(toolCallId);
			}
			// Any event ends the current silence window.
			if (now() !== previous) state.fired.length = 0;
		},
		lastActivityAt: () => state.lastActivityAt,
		runActive: () => state.active,
		pendingToolCalls: () => [...state.pendingToolCalls],
		setActiveProvider(capture) {
			state.activeProvider = capture;
		},
	};

	const fire = (level: string): boolean => {
		if (state.fired.includes(level)) return false;
		state.fired.push(level);
		return true;
	};

	let idleGate: (() => boolean) | undefined;

	const tick = (): void => {
		if (!config.enabled || timerStopped) return;
		if (!state.active) return;
		if (idleGate !== undefined) {
			let idle = false;
			try {
				idle = idleGate();
			} catch {
				idle = false;
			}
			if (idle) {
				// The host says the agent is idle: whatever the ladder thinks,
				// the run settled — end the silence window instead of firing.
				state.active = false;
				state.fired.length = 0;
				return;
			}
		}
		// A tool executing right now is work in flight, not a wedge (issue #3):
		// no level fires while any start still lacks its end. The end event
		// itself refreshes the clock, so the next window starts there.
		if (state.pendingToolCalls.size > 0) return;
		// Provider gate (D-3-07): this package must not intercede on sessions
		// whose current model belongs to another provider. A model reported by
		// the host (or a provider-less model) outside this package's registry
		// suspends the ladder; no model at all keeps the historical behaviour.
		if (!providerGateOpen()) return;
		const silenceMs = now() - state.lastActivityAt;
		const timeline: Array<[string, number]> = [
			[IDLE_ABORT_LEVEL, config.abortAfterMs],
			[IDLE_KICK_LEVEL, config.kickAfterMs],
			[IDLE_REPORT_LEVEL, config.reportAfterMs],
		];
		for (const [level, threshold] of timeline) {
			if (threshold <= 0) continue;
			if (silenceMs < threshold) break;
			if (fire(level)) escalate(level, silenceMs);
		}
	};

	const escalate = (level: string, silenceMs: number): void => {
		if (level === IDLE_ABORT_LEVEL) {
			const ctx = capturedCtx ?? (options.abort as (() => void) | undefined);
			try {
				ctx?.();
			} catch (error) {
				// A throwing host abort must never crash the timer loop.
				warn(`[pi-qdiv0-unlimited] watchdog abort failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			return;
		}
		if (level === IDLE_KICK_LEVEL) {
			try {
				const kick = capturedKick ?? options.kick;
				kick?.(IDLE_KICK_MESSAGE);
			} catch (error) {
				warn(`[pi-qdiv0-unlimited] watchdog kick failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			return;
		}
		// report: sidecar row + one warning, the operator-visible signal.
		try {
			sink.record({
				ts: new Date(now()).toISOString(),
				level,
				silenceMs,
				active: state.active,
			});
		} catch {
			// The sink already contains its own first-failure warning.
		}
		try {
			warn(
				`[pi-qdiv0-unlimited] idle watchdog: the turn has been silent for ${Math.round(silenceMs / 1000)}s during an active run ` +
					"(abort and kick already attempted). See " +
					WATCHDOG_SIDECAR_FILE +
					" and jmfederico/pi-web#569.",
			);
		} catch {
			// Never crash on reporting.
		}
	};

	const unsubs: Array<() => void> = [];
	let capturedCtx: (() => void) | undefined;
	let capturedKick: ((content: string) => void) | undefined;
	let interval: ReturnType<typeof setInterval> | undefined;
	let intervalUnrefd = false;
	let timerStopped = false;

	const setIntervalImpl = options.setIntervalImpl ?? setInterval;
	const clearIntervalImpl = options.clearIntervalImpl ?? clearInterval;
	if (config.enabled) {
		// Every activity event also refreshes the captured abort hook: handlers
		// receive ctx, and ctx.abort() is the live host binding.
		interval = setIntervalImpl(tick, config.tickMs);
		intervalUnrefd = true;
		// Bun exposes unref on the returned timer; a plain process must not be
		// held open by the watchdog.
		const timer = interval as unknown as { unref?: () => unknown };
		try {
			timer.unref?.();
		} catch {
			// Environments without unref keep a held timer — documented.
			intervalUnrefd = false;
		}
	}

	const stop = (): void => {
		if (timerStopped) return;
		timerStopped = true;
		if (interval !== undefined) clearIntervalImpl(interval);
		interval = undefined;
		for (const unsub of unsubs.splice(0)) unsub();
	};

	return {
		tick,
		events,
		runActive: () => state.active,
		firedLevels: () => [...state.fired],
		pendingToolCalls: () => [...state.pendingToolCalls],
		control: {
			runActive: () => state.active,
			firedLevels: () => [...state.fired],
			pendingToolCalls: () => [...state.pendingToolCalls],
		},
		/** Test/registration seam: the abort hook the ladder calls. */
		setAbortHook: (hook: () => void) => {
			capturedCtx = hook;
		},
		/** Test/registration seam: the kick hook the ladder calls. */
		setKickHook: (hook: (content: string) => void) => {
			capturedKick = hook;
		},
		/** Registration seam: the host-is-idle gate sampled on every tick. */
		setIdleGate: (gate: () => boolean) => {
			idleGate = gate;
		},
		/** Test/registration seam: expose whether the timer is unref'd. */
		get timerUnrefd() {
			return intervalUnrefd;
		},
		get timerStopped() {
			return timerStopped;
		},
		dispose: stop,
	} as RunningIdleWatchdog & {
		tick(): void;
		events: IdleWatchdogEvents;
		setAbortHook(hook: () => void): void;
		timerUnrefd: boolean;
		timerStopped: boolean;
	};
}

// ── Registration ─────────────────────────────────────────────────────────

function isHandlerCtx(value: unknown): value is { abort: () => void } {
	return typeof value === "object" && value !== null && typeof (value as { abort?: unknown }).abort === "function";
}

function isIdleCtx(value: unknown): value is { isIdle: () => boolean } {
	return typeof value === "object" && value !== null && typeof (value as { isIdle?: unknown }).isIdle === "function";
}

/**
 * Register the watchdog on a pi extension API: wire the activity taps, one
 * interval, and the escalation hooks (`pi.sendUserMessage` for the kick).
 * `watchdog` (the test seam; historically named `clockControl`) injects an
 * already-created running instance — the taps then feed THAT instance's
 * events and the returned surface mirrors it. Returns undefined when
 * disabled (`QDIV0_IDLE_WATCHDOG_MS=0` or `options.windowMs: 0`).
 */
export function registerQdiv0IdleWatchdog(
	pi: {
		on(event: string, handler: (event: unknown, ctx: unknown) => void | Promise<void>): () => void;
		sendUserMessage(content: string, options?: { deliverAs?: string }): void;
	},
	options: IdleWatchdogOptions & {
		/** Test seam: a ctx with abort() (and optionally isIdle()) instead of the captured event ctx. */
		ctxOverride?: {
			abort: () => void;
			isIdle?: () => boolean;
			model?: unknown;
		};
		/** Test seam: an already-running watchdog instance to wire taps into. */
		watchdog?: RunningIdleWatchdog & {
			setAbortHook(hook: () => void): void;
			setKickHook(hook: (content: string) => void): void;
			timerUnrefd: boolean;
			timerStopped: boolean;
		};
		/** Legacy seam name kept for the test corpus. */
		clockControl?: RunningIdleWatchdog & {
			setAbortHook(hook: () => void): void;
			setKickHook(hook: (content: string) => void): void;
			timerUnrefd: boolean;
			timerStopped: boolean;
		};
	} = {},
):
	| (RegisteredIdleWatchdog & {
			runActive(): boolean;
			firedLevels(): string[];
			pendingToolCalls(): readonly string[];
			timerUnrefd: boolean;
			timerStopped: boolean;
	  })
	| undefined {
	const resolved = resolveIdleWatchdogOptions(options);
	if (!resolved.enabled) return undefined;

	// Defensive host surface: an older pi (or a narrow test double) may lack
	// the event API entirely; the watchdog is optional there, never fatal.
	if (typeof pi.on !== "function") return undefined;

	const dog = options.clockControl ?? options.watchdog;
	if (dog !== undefined) {
		// Wire the taps into the injected instance; the returned surface IS it.
		const unsubs: Array<() => void> = [];
		let lastCtx: { abort: () => void } | undefined;
		let lastIdle = () => false;
		for (const event of ACTIVITY_EVENTS) {
			unsubs.push(
				pi.on(event, (payload, ctx) => {
					if (isHandlerCtx(ctx)) lastCtx = ctx;
					if (isIdleCtx(ctx)) lastIdle = ctx.isIdle;
					const providerCapture = providerOfCtx(ctx);
					if (providerCapture !== undefined) dog.events.setActiveProvider(providerCapture);
					dog.events.record(event, payload);
					return undefined;
				}),
			);
		}
		dog.setIdleGate(() => {
			try {
				return lastIdle();
			} catch {
				return false;
			}
		});
		dog.setAbortHook(
			options.ctxOverride
				? () => options.ctxOverride?.abort()
				: () => {
						if (isHandlerCtx(lastCtx)) lastCtx.abort();
					},
		);
		const overrideIdle =
			options.ctxOverride && typeof (options.ctxOverride as { isIdle?: unknown }).isIdle === "function"
				? (options.ctxOverride as unknown as { isIdle: () => boolean }).isIdle
				: undefined;
		// The ctxOverride test seam also feeds the provider gate (D-3-07):
		// ctx.model absent → no capture (historical behaviour); present → the
		// same capture the production taps would deliver.
		const overrideProvider = options.ctxOverride !== undefined ? providerOfCtx(options.ctxOverride) : undefined;
		dog.events.setActiveProvider(overrideProvider);
		dog.setIdleGate(() => {
			if (overrideIdle !== undefined) {
				try {
					return overrideIdle();
				} catch {
					return false;
				}
			}
			try {
				return lastIdle();
			} catch {
				return false;
			}
		});
		dog.setKickHook((content: string) => {
			if (typeof pi.sendUserMessage === "function") pi.sendUserMessage(content, { deliverAs: "steer" });
		});
		return {
			dispose: () => {
				dog.dispose();
				for (const unsub of unsubs.splice(0)) unsub();
			},
			runActive: dog.control.runActive,
			firedLevels: dog.control.firedLevels,
			pendingToolCalls: dog.control.pendingToolCalls,
			get timerUnrefd() {
				return dog.timerUnrefd;
			},
			get timerStopped() {
				return dog.timerStopped;
			},
		};
	}

	// Production path: create the running watchdog, wire the taps and hooks.
	const watchdog = createIdleWatchdog(options);
	const { events, control } = watchdog;

	const kick = options.kick ?? ((content: string) => pi.sendUserMessage(content, { deliverAs: "steer" }));

	let lastCtx: { abort: () => void } | undefined;
	const abortHook = options.ctxOverride
		? () => options.ctxOverride?.abort()
		: () => {
				if (isHandlerCtx(lastCtx)) lastCtx.abort();
			};

	const unsubs: Array<() => void> = [];
	for (const event of ACTIVITY_EVENTS) {
		unsubs.push(
			pi.on(event, (payload, ctx) => {
				if (isHandlerCtx(ctx)) lastCtx = ctx;
				const providerCapture = providerOfCtx(ctx);
				if (providerCapture !== undefined) events.setActiveProvider(providerCapture);
				events.record(event, payload);
				return undefined;
			}),
		);
	}

	watchdog.setAbortHook(abortHook);
	watchdog.setKickHook(kick);

	return {
		dispose: () => {
			watchdog.dispose();
			for (const unsub of unsubs.splice(0)) unsub();
		},
		runActive: control.runActive,
		firedLevels: control.firedLevels,
		pendingToolCalls: control.pendingToolCalls,
		timerUnrefd: (watchdog as unknown as { timerUnrefd: boolean }).timerUnrefd,
		timerStopped: (watchdog as unknown as { timerStopped: boolean }).timerStopped,
	};
}
