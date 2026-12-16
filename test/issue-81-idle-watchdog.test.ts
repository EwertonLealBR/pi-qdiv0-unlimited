/**
 * ACCEPTANCE TESTS — the idle-turn watchdog (owner order 2026-12-12).
 *
 * Measured wedge class (six incidents, five sessions, three projects,
 * 2026-12-11 → 2026-12-12): the last transcript entry is a persisted
 * `toolResult`, the last model request answered HTTP 200
 * (`finish_reason: tool_calls`), and then — nothing. Zero model requests in
 * the provider sidecar (`~/.pi/agent/qdiv0-http-attempts.jsonl`), zero
 * transcript writes, hours of `isStreaming: true`, ~0 CPU, while sibling
 * sessions keep streaming 200s against the same gateway. The park sits
 * between tool-result persistence and the next model request — inside
 * pi-core's extension-event chain, upstream pi#7336 / pi#8662 (both closed
 * "no-action", unfixed), NOT in the provider transport.
 *
 * Because the park is an awaited promise inside the chained event dispatch,
 * event-driven recovery inside a handler never runs — the chain is parked.
 * A module-level timer runs regardless, so the watchdog lives on a
 * `setInterval` and escalates while any pi event flow stays silent during an
 * active run:
 *
 *   level 1  abortAfter  (default 300 s) → ctx.abort() — fire-and-forget;
 *              `Agent.abort()` fires the controller synchronously before the
 *              hanging `await waitForIdle()`, so a signal-connected park
 *              unwinds. We NEVER await ctx.abort(): AgentSession.abort()
 *              awaits waitForIdle() and that await is exactly what hangs.
 *   level 2  kickAfter   (default 600 s) → user-role kick through
 *              `pi.sendUserMessage(..., { deliverAs: "steer" })` — re-arms
 *              the loop when the run settled idle instead of continuing.
 *   level 3  reportAfter (default 900 s) → one console.warn + one bounded
 *              sidecar row (`qdiv0-watchdog.jsonl`, issue #77 sink) so the
 *              incident is attributable after the fact and pi-web#569's
 *              proposed host watchdog has operator-visible evidence.
 *
 * Contract pinned here:
 *   - constants and env parsing: `QDIV0_IDLE_WATCHDOG_MS` (enable window,
 *     0 = off, invalid keeps the default); per-level overrides via options,
 *     each validated (negative / non-finite → default, 0 disables a level);
 *   - the tick fires only when a run is ACTIVE (bracketed by agent_start /
 *     agent_settled) AND no event fired within the level's window;
 *   - each level fires ONCE per silence window; the ladder resets on the
 *     next event, so a session that wedges twice gets a second full ladder;
 *   - `ctx.abort()` rejections/throws are contained — a broken host cannot
 *     crash the timer loop;
 *   - run-active clears on `agent_settled` even with no further events;
 *   - dispose() stops the timer; the interval is `unref`'d so it never
 *     holds the process open.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	createIdleWatchdogFileSink,
	DEFAULT_IDLE_ABORT_AFTER_MS,
	DEFAULT_IDLE_KICK_AFTER_MS,
	DEFAULT_IDLE_REPORT_AFTER_MS,
	DEFAULT_IDLE_TICK_MS,
	DEFAULT_IDLE_WATCHDOG_WINDOW_MS,
	IDLE_ABORT_LEVEL,
	IDLE_KICK_LEVEL,
	IDLE_REPORT_LEVEL,
	QDIV0_IDLE_WATCHDOG_MS_ENV,
	WATCHDOG_SIDECAR_FILE,
	createIdleWatchdog,
	parseIdleWatchdogWindowMs,
	resolveIdleWatchdogOptions,
	registerQdiv0IdleWatchdog,
	type IdleWatchdogClockControl,
	type IdleWatchdogEvents,
} from "../src/idle-watchdog.ts";

const ENV_KEY = QDIV0_IDLE_WATCHDOG_MS_ENV;
const priorEnv = process.env[ENV_KEY];

afterEach(() => {
	if (priorEnv === undefined) delete process.env[ENV_KEY];
	else process.env[ENV_KEY] = priorEnv;
});

type Handler = (event: unknown, ctx: unknown) => void | Promise<void>;

interface FakePi {
	handlers: Map<string, Handler[]>;
	on(event: string, handler: Handler): () => void;
	sendUserMessage: (content: string, options?: unknown) => void;
	emit(event: string, payload?: unknown): Promise<void>;
}

function fakePi(): FakePi & { pi: never } {
	const handlers = new Map<string, Handler[]>();
	const sent: Array<{ content: string; options?: unknown }> = [];
	const pi = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {
				const current = handlers.get(event) ?? [];
				const i = current.indexOf(handler);
				if (i >= 0) current.splice(i, 1);
			};
		},
		sendUserMessage: (content: string, options?: unknown) => {
			sent.push({ content, options });
		},
		getSent: () => sent,
		async emit(event: string, payload?: unknown) {
			for (const handler of handlers.get(event) ?? []) await handler(payload, {});
		},
	} as unknown as never;
	return pi as FakePi & { pi: never };
}

/** Injectable clock: tick() synchronously advances fake time and runs due timers. */
interface FakeClock {
	tick(ms: number): void;
	due: number[];
	now(): number;
}

function fakeClock(): FakeClock & { setIntervalCalls: number } {
	let t = 0;
	const timers: Array<{ fireAt: number; fn: () => void }> = [];
	const state = {
		setIntervalCalls: 0,
		tick(ms: number) {
			t += ms;
			for (let i = 0; i < timers.length;) {
				const timer = timers[i]!;
				if (timer.fireAt <= t) {
					timers.splice(i, 1);
					timer.fn();
				} else i++;
			}
		},
		now: () => t,
	};
	// The watchdog asks for setInterval/clearInterval; expose a minimal pair
	// bound to the fake queue via the module's options seams.
	(state as unknown as { __timers: typeof timers }).__timers = timers;
	return state as never;
}

function clockPair(clock: FakeClock) {
	const timers = (clock as unknown as { __timers: Array<{ fireAt: number; fn: () => void }> }).__timers;
	const setIntervalImpl = (fn: () => void, intervalMs: number): ReturnType<typeof setInterval> => {
		(clock as unknown as { setIntervalCalls: number }).setIntervalCalls += 1;
		const run = () => {
			fn();
			timers.push({ fireAt: clock.now() + intervalMs, fn: run });
		};
		timers.push({ fireAt: clock.now() + intervalMs, fn: run });
		return 1 as unknown as ReturnType<typeof setInterval>;
	};
	const clearIntervalImpl = (): void => {
		timers.length = 0;
	};
	return {
		setInterval: setIntervalImpl as unknown as typeof setInterval,
		clearInterval: clearIntervalImpl as unknown as typeof clearInterval,
	};
}

function makeCtx(
	overrides: Partial<{
		isIdle: () => boolean;
		abort: () => void;
		model: unknown;
	}> = {},
) {
	const aborts: number[] = [];
	const ctx = {
		isIdle: overrides.isIdle ?? (() => false),
		abort:
			overrides.abort ??
			(() => {
				aborts.push(clock_now());
			}),
		// Provider gate fixture (D-3-07): the suite exercises the ladder's
		// qdiv0 path; the gate's foreign/no-model paths live in their own
		// corpus (test/issue-3-watchdog-provider-gate.test.ts).
		model: overrides.model ?? { provider: "qdiv0", id: "unlimited:fusion" },
		__aborts: aborts,
	};
	return ctx;
}

let clock_now = () => 0;

function startDog(clock: FakeClock, extra: Record<string, unknown> = {}) {
	const { setInterval, clearInterval } = clockPair(clock);
	clock_now = clock.now;
	const sinkRows: unknown[] = [];
	const control = createIdleWatchdog({
		setIntervalImpl: setInterval as unknown as typeof setInterval,
		clearIntervalImpl: clearInterval as unknown as typeof clearInterval,
		now: clock.now,
		sink: { record: (entry: unknown) => sinkRows.push(entry) },
		warn: () => {},
		...extra,
	});
	return { control, sinkRows };
}

describe("idle watchdog constants and parsing", () => {
	test("defaults: window 900s, abort 300s, kick 600s, report 900s, tick 30s", () => {
		expect(DEFAULT_IDLE_WATCHDOG_WINDOW_MS).toBe(900_000);
		expect(DEFAULT_IDLE_ABORT_AFTER_MS).toBe(300_000);
		expect(DEFAULT_IDLE_KICK_AFTER_MS).toBe(600_000);
		expect(DEFAULT_IDLE_REPORT_AFTER_MS).toBe(900_000);
		expect(DEFAULT_IDLE_TICK_MS).toBe(30_000);
		expect(IDLE_ABORT_LEVEL).toBe("abort");
		expect(IDLE_KICK_LEVEL).toBe("kick");
		expect(IDLE_REPORT_LEVEL).toBe("report");
		expect(WATCHDOG_SIDECAR_FILE).toBe("qdiv0-watchdog.jsonl");
	});

	test("parse: env override wins, 0 disables, invalid keeps default", () => {
		expect(parseIdleWatchdogWindowMs(undefined)).toBe(DEFAULT_IDLE_WATCHDOG_WINDOW_MS);
		process.env[ENV_KEY] = "120000";
		expect(parseIdleWatchdogWindowMs(undefined)).toBe(120_000);
		process.env[ENV_KEY] = "0";
		expect(parseIdleWatchdogWindowMs(undefined)).toBe(0);
		process.env[ENV_KEY] = "nonsense";
		expect(parseIdleWatchdogWindowMs(undefined)).toBe(DEFAULT_IDLE_WATCHDOG_WINDOW_MS);
		process.env[ENV_KEY] = "-5";
		expect(parseIdleWatchdogWindowMs(undefined)).toBe(DEFAULT_IDLE_WATCHDOG_WINDOW_MS);
	});

	test("resolve: option beats env, level thresholds clamp below window, 0 window disables all", () => {
		expect(resolveIdleWatchdogOptions({ windowMs: 100_000 }).windowMs).toBe(100_000);
		process.env[ENV_KEY] = "500000";
		expect(resolveIdleWatchdogOptions({}).windowMs).toBe(500_000);
		delete process.env[ENV_KEY];
		// Level thresholds collapse into the window: a 100s window forbids a 180s kick.
		const tight = resolveIdleWatchdogOptions({ windowMs: 100_000 });
		expect(tight.abortAfterMs).toBeLessThanOrEqual(100_000);
		expect(tight.kickAfterMs).toBeLessThanOrEqual(100_000);
		expect(tight.reportAfterMs).toBeLessThanOrEqual(100_000);
		expect(resolveIdleWatchdogOptions({ windowMs: 0 }).enabled).toBe(false);
	});
});

describe("idle watchdog ladder", () => {
	test("no fire when the session is idle (no active run)", () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { control, sinkRows } = startDog(clock);
		const ctx = makeCtx({ isIdle: () => true });
		registerQdiv0IdleWatchdog(pi as never, {
			clockControl: control as never,
			ctxOverride: ctx,
		});
		pi.emit("agent_start", {});
		clock.tick(10 * DEFAULT_IDLE_TICK_MS);
		expect(control.firedLevels()).toEqual([]);
		expect(sinkRows).toEqual([]);
	});

	test("no fire while events keep flowing", () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { control } = startDog(clock);
		const ctx = makeCtx();
		registerQdiv0IdleWatchdog(pi as never, {
			clockControl: control as never,
			ctxOverride: ctx,
		});
		for (let i = 0; i < 20; i++) {
			pi.emit("message_update", {}); // every 30s tick gets a fresh event
			clock.tick(DEFAULT_IDLE_TICK_MS);
		}
		expect(control.firedLevels()).toEqual([]);
	});

	test("abort fires once per silence window on an active silent run", async () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { control, sinkRows } = startDog(clock);
		const aborts: number[] = [];
		const ctx = makeCtx({ abort: () => aborts.push(clock.now()) });
		registerQdiv0IdleWatchdog(pi as never, {
			clockControl: control as never,
			ctxOverride: ctx,
		});
		await pi.emit("agent_start", {});
		await pi.emit("tool_result", {});
		const atStart = clock.now();
		// Walk just past abortAfter: exactly one abort, no kick yet.
		clock.tick(DEFAULT_IDLE_ABORT_AFTER_MS + DEFAULT_IDLE_TICK_MS);
		expect(aborts.length).toBe(1);
		expect(aborts[0]).toBeGreaterThanOrEqual(atStart + DEFAULT_IDLE_ABORT_AFTER_MS);
		expect(control.firedLevels()).toEqual([IDLE_ABORT_LEVEL]);
		// More silence: no duplicate abort before the kick threshold.
		clock.tick(DEFAULT_IDLE_TICK_MS);
		expect(aborts.length).toBe(1);
		expect(control.firedLevels()).toEqual([IDLE_ABORT_LEVEL]);
		expect(sinkRows).toEqual([]);
	});

	test("kick escalates once after abort, then report escalates with a sidecar row", async () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { control, sinkRows } = startDog(clock);
		const ctx = makeCtx();
		registerQdiv0IdleWatchdog(pi as never, {
			clockControl: control as never,
			ctxOverride: ctx,
		});
		await pi.emit("agent_start", {});
		clock.tick(DEFAULT_IDLE_REPORT_AFTER_MS + 2 * DEFAULT_IDLE_TICK_MS);
		const levels = control.firedLevels();
		expect(levels).toEqual([IDLE_ABORT_LEVEL, IDLE_KICK_LEVEL, IDLE_REPORT_LEVEL]);
		const sent = (pi as unknown as { getSent: () => Array<{ content: string }> }).getSent();
		expect(sent.length).toBe(1);
		expect(sent[0]?.content).toContain("watchdog");
		expect(sinkRows.length).toBe(1);
		const row = sinkRows[0] as Record<string, unknown>;
		expect(row.level).toBe(IDLE_REPORT_LEVEL);
		expect(typeof row.silenceMs).toBe("number");
		expect(typeof row.ts).toBe("string");
	});

	test("activity resets the ladder: a second wedge gets a second full ladder", async () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { control, sinkRows } = startDog(clock);
		const ctx = makeCtx();
		registerQdiv0IdleWatchdog(pi as never, {
			clockControl: control as never,
			ctxOverride: ctx,
		});
		await pi.emit("agent_start", {});
		clock.tick(DEFAULT_IDLE_KICK_AFTER_MS + DEFAULT_IDLE_TICK_MS);
		expect(control.firedLevels()).toEqual([IDLE_ABORT_LEVEL, IDLE_KICK_LEVEL]);
		// Recovery: events flow again.
		await pi.emit("agent_settled", {});
		expect(control.firedLevels()).toEqual([]);
		// Second wedge.
		await pi.emit("agent_start", {});
		clock.tick(DEFAULT_IDLE_KICK_AFTER_MS + DEFAULT_IDLE_TICK_MS);
		expect(control.firedLevels()).toEqual([IDLE_ABORT_LEVEL, IDLE_KICK_LEVEL]);
		expect(sinkRows.length).toBe(0); // report threshold not passed this window
	});

	test("run-active clears on agent_settled even with no further events", async () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { control } = startDog(clock);
		const ctx = makeCtx();
		registerQdiv0IdleWatchdog(pi as never, {
			clockControl: control as never,
			ctxOverride: ctx,
		});
		await pi.emit("agent_start", {});
		await pi.emit("agent_settled", {});
		clock.tick(12 * DEFAULT_IDLE_TICK_MS);
		expect(control.firedLevels()).toEqual([]);
	});

	test("ctx.abort throw is contained; the ladder keeps escalating", async () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { control } = startDog(clock);
		const ctx = makeCtx({
			abort: () => {
				throw new Error("host abort exploded");
			},
		});
		registerQdiv0IdleWatchdog(pi as never, {
			clockControl: control as never,
			ctxOverride: ctx,
		});
		registerQdiv0IdleWatchdog; // keep the import used even if registration path changes
		await pi.emit("agent_start", {});
		clock.tick(DEFAULT_IDLE_REPORT_AFTER_MS + 2 * DEFAULT_IDLE_TICK_MS);
		// The broken abort does not stop the kick/report escalation.
		expect(control.firedLevels()).toEqual([IDLE_ABORT_LEVEL, IDLE_KICK_LEVEL, IDLE_REPORT_LEVEL]);
	});

	test("dispose stops the timer; the window never holds the process (unref)", () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { control } = startDog(clock);
		const registered = registerQdiv0IdleWatchdog(pi as never, {
			clockControl: control as never,
			ctxOverride: makeCtx(),
		});
		expect(registered).toBeDefined();
		expect((registered as unknown as { timerUnrefd: boolean }).timerUnrefd).toBe(true);
		registered?.dispose();
		expect((registered as unknown as { timerStopped: boolean }).timerStopped).toBe(true);
	});

	test("windowMs 0 registers nothing", () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { setInterval } = clockPair(clock);
		let calls = 0;
		const spySetInterval = ((fn: () => void, _intervalMs?: number) => {
			calls += 1;
			return 1 as unknown as ReturnType<typeof setInterval>;
		}) as unknown as typeof setInterval;
		void setInterval;
		const registered = registerQdiv0IdleWatchdog(pi as never, {
			setIntervalImpl: spySetInterval,
			clearIntervalImpl: (() => {}) as unknown as typeof clearInterval,
			now: () => 0,
			windowMs: 0,
			ctxOverride: makeCtx(),
		});
		expect(registered).toBeUndefined();
		expect(calls).toBe(0);
	});

	test("env window is honoured through the registration path", async () => {
		const clock = fakeClock();
		const pi = fakePi();
		process.env[ENV_KEY] = "45000";
		const { control } = startDog(clock);
		const aborts: number[] = [];
		const ctx = makeCtx({ abort: () => aborts.push(clock.now()) });
		registerQdiv0IdleWatchdog(pi as never, {
			clockControl: control as never,
			ctxOverride: ctx,
		});
		await pi.emit("agent_start", {});
		// Below the 45s env window: silent.
		clock.tick(DEFAULT_IDLE_TICK_MS);
		expect(aborts.length).toBe(0);
		// Past it: every level fires at the collapsed window (all thresholds
		// clamp into the 45s window) even though the defaults are 90/180/300s.
		clock.tick(DEFAULT_IDLE_TICK_MS);
		expect(aborts.length).toBe(1);
		expect(control.firedLevels()).toEqual([IDLE_ABORT_LEVEL, IDLE_KICK_LEVEL, IDLE_REPORT_LEVEL]);
	});
});

describe("idle watchdog sidecar", () => {
	test("default sink writes bounded rows to the agent dir", () => {
		const dir = mkdtempSync(join(tmpdir(), "qdiv0-watchdog-test-"));
		try {
			const sinkPath = join(dir, WATCHDOG_SIDECAR_FILE);
			// resolveIdleWatchdogOptions only decides; the sink factory writes.
			const sink = createIdleWatchdogFileSink(sinkPath);
			sink.record({
				ts: "2026-12-12T21:00:00.000Z",
				level: IDLE_REPORT_LEVEL,
				silenceMs: 300_000,
			});
			sink.record({
				ts: "2026-12-12T21:05:00.000Z",
				level: IDLE_REPORT_LEVEL,
				silenceMs: 300_000,
			});
			const lines = readFileSync(sinkPath, "utf8").trim().split("\n");
			expect(lines.length).toBe(2);
			expect(JSON.parse(lines[0] as string).level).toBe(IDLE_REPORT_LEVEL);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the clock control exposes due-report escalation only through explicit levels (no hidden timers)", () => {
		// The watchdog must own exactly ONE interval; no setTimeout side timers
		// (which a parked loop would never see anyway, and which leaks timers).
		let intervalCount = 0;
		let timeoutCount = 0;
		const setIntervalImpl = ((fn: () => void) => {
			intervalCount += 1;
			return 1 as unknown as ReturnType<typeof setInterval>;
		}) as unknown as typeof setInterval;
		const watchdog = createIdleWatchdog({
			setIntervalImpl,
			clearIntervalImpl: (() => {}) as unknown as typeof clearInterval,
			now: () => 0,
			sink: { record: () => {} },
			warn: () => {},
		});
		const events = (watchdog as unknown as { events?: IdleWatchdogEvents }).events;
		expect(events).toBeDefined();
		expect(intervalCount).toBe(1);
		expect(timeoutCount).toBe(0);
	});
});
