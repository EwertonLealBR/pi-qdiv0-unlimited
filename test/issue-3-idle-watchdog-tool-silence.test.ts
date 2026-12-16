/**
 * ACCEPTANCE TESTS — issue #3: a running tool is work in flight, not silence.
 *
 * The idle-turn watchdog (issue #81, later commit 8292cbb) escalates a silent
 * active run: abort at 90 s, steering kick at 180 s, report at 300 s. The
 * measured failure this suite pins: a long *healthy* tool (bash sleep 95–125 s
 * while watching a gate, a big suite, a local build) emits nothing between
 * `tool_execution_start` and its end, so the ladder read tool silence as a
 * wedge and aborted the live run — `stopReason: "aborted"`, `durationMs: 1`,
 * no provider request ever issued (issue #3 §Live evidence, 3/3 reproduced).
 *
 * Contract pinned here:
 *   - while any tool call is pending (`tool_execution_start` without its
 *     `tool_execution_end`), the ladder fires NOTHING: no abort, no kick, no
 *     sidecar row — a kick would inject a steer mid-tool and the report
 *     wording claims abort/kick already happened;
 *   - the silence window restarts at the end event, so a park that follows a
 *     long tool still gets the full abort budget;
 *   - every pending id needs its own end (parallel calls), an end for an
 *     unknown id removes nothing, and run boundaries (`agent_start`,
 *     `agent_settled`) clear the set so bookkeeping cannot wedge the dog;
 *   - `tool_execution_update` (streamed tool output) is progress;
 *   - the raised defaults (window 900 s, abort 300 s, kick 600 s, report
 *     900 s) stay ordered inside the arming window;
 *   - nothing else moves: the no-tool park still escalates abort → kick →
 *     report in one window, `QDIV0_IDLE_WATCHDOG_MS=0` still disables, a
 *     tight window still clamps every level (issue-81 suite).
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
	DEFAULT_IDLE_ABORT_AFTER_MS,
	DEFAULT_IDLE_KICK_AFTER_MS,
	DEFAULT_IDLE_REPORT_AFTER_MS,
	DEFAULT_IDLE_TICK_MS,
	DEFAULT_IDLE_WATCHDOG_WINDOW_MS,
	IDLE_ABORT_LEVEL,
	IDLE_KICK_LEVEL,
	IDLE_REPORT_LEVEL,
	QDIV0_IDLE_WATCHDOG_MS_ENV,
	createIdleWatchdog,
	registerQdiv0IdleWatchdog,
} from "../src/idle-watchdog.ts";

const ENV_KEY = QDIV0_IDLE_WATCHDOG_MS_ENV;
const priorEnv = process.env[ENV_KEY];

afterEach(() => {
	if (priorEnv === undefined) delete process.env[ENV_KEY];
	else process.env[ENV_KEY] = priorEnv;
});

type Handler = (event: unknown, ctx: unknown) => void | Promise<void>;

interface Harness {
	emit(event: string, payload?: unknown): Promise<void>;
	/** Advance the fake clock by `ticks` watchdog intervals. */
	advance(ticks: number): void;
	now(): number;
	aborts: number[];
	kicks: string[];
	rows: unknown[];
	pending(): readonly string[];
	fired(): string[];
}

function harness(): Harness {
	let t = 0;
	const timers: Array<{ fireAt: number; fn: () => void }> = [];
	const handlers = new Map<string, Handler[]>();

	const pi = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {
				const current = handlers.get(event) ?? [];
				const index = current.indexOf(handler);
				if (index >= 0) current.splice(index, 1);
			};
		},
		sendUserMessage(content: string) {
			kicks.push(content);
		},
	};

	const aborts: number[] = [];
	const kicks: string[] = [];
	const rows: unknown[] = [];

	const setIntervalImpl = ((fn: () => void, intervalMs: number) => {
		const run = () => {
			fn();
			timers.push({ fireAt: t + intervalMs, fn: run });
		};
		timers.push({ fireAt: t + intervalMs, fn: run });
		return 1 as unknown as ReturnType<typeof setInterval>;
	}) as unknown as typeof setInterval;
	const clearIntervalImpl = (() => {
		timers.length = 0;
	}) as unknown as typeof clearInterval;

	const registered = registerQdiv0IdleWatchdog(pi as never, {
		now: () => t,
		setIntervalImpl,
		clearIntervalImpl,
		sink: { record: (entry: unknown) => rows.push(entry) },
		warn: () => {},
		ctxOverride: {
			abort: () => aborts.push(t),
			isIdle: () => false,
			model: { provider: "qdiv0", id: "unlimited:fusion" },
		},
	});
	if (registered === undefined) throw new Error("watchdog did not register");

	return {
		async emit(event: string, payload?: unknown) {
			for (const handler of handlers.get(event) ?? []) await handler(payload, {});
		},
		advance(ticks: number) {
			for (let i = 0; i < ticks; i++) {
				t += DEFAULT_IDLE_TICK_MS;
				for (let index = 0; index < timers.length;) {
					const timer = timers[index]!;
					if (timer.fireAt <= t) {
						timers.splice(index, 1);
						timer.fn();
					} else index++;
				}
			}
		},
		now: () => t,
		aborts,
		kicks,
		rows,
		pending: () => registered.pendingToolCalls(),
		fired: () => registered.firedLevels(),
	};
}

const TOOL_START = (toolCallId: string) => ({
	toolCallId,
	toolName: "bash",
	args: { command: "sleep 110" },
});
const TOOL_END = (toolCallId: string) => ({
	toolCallId,
	toolName: "bash",
	result: {},
	isError: false,
});

describe("issue #3 — defaults stay ordered above ordinary gate wall time", () => {
	test("window 900 s, abort 300 s, kick 600 s, report 900 s, tick 30 s", () => {
		expect(DEFAULT_IDLE_WATCHDOG_WINDOW_MS).toBe(900_000);
		expect(DEFAULT_IDLE_ABORT_AFTER_MS).toBe(300_000);
		expect(DEFAULT_IDLE_KICK_AFTER_MS).toBe(600_000);
		expect(DEFAULT_IDLE_REPORT_AFTER_MS).toBe(900_000);
		expect(DEFAULT_IDLE_TICK_MS).toBe(30_000);
		expect(DEFAULT_IDLE_ABORT_AFTER_MS).toBeGreaterThanOrEqual(300_000);
		expect(DEFAULT_IDLE_WATCHDOG_WINDOW_MS).toBeGreaterThanOrEqual(DEFAULT_IDLE_ABORT_AFTER_MS);
		expect(DEFAULT_IDLE_KICK_AFTER_MS).toBeGreaterThan(DEFAULT_IDLE_ABORT_AFTER_MS);
		expect(DEFAULT_IDLE_REPORT_AFTER_MS).toBeGreaterThanOrEqual(DEFAULT_IDLE_KICK_AFTER_MS);
		expect(DEFAULT_IDLE_REPORT_AFTER_MS).toBeLessThanOrEqual(DEFAULT_IDLE_WATCHDOG_WINDOW_MS);
	});
});

describe("issue #3 — a pending tool call suspends the ladder", () => {
	test("long tool call: 120 s of tool silence fires nothing, then the window restarts at the end", async () => {
		const h = harness();
		await h.emit("agent_start");
		await h.emit("tool_execution_start", TOOL_START("call-1"));

		h.advance(4); // 120 s of silence while bash sleeps — the issue's reproducer
		expect(h.aborts).toEqual([]);
		expect(h.kicks).toEqual([]);
		expect(h.rows).toEqual([]);
		expect(h.fired()).toEqual([]);
		expect(h.pending()).toEqual(["call-1"]);

		const endedAt = h.now();
		await h.emit("tool_execution_end", TOOL_END("call-1"));
		expect(h.pending()).toEqual([]);

		// The park after the tool gets a fresh budget measured from the end.
		h.advance(9); // end + 270 s
		expect(h.aborts).toEqual([]);
		h.advance(1); // end + 300 s
		expect(h.aborts).toEqual([endedAt + DEFAULT_IDLE_ABORT_AFTER_MS]);
		expect(h.fired()).toEqual([IDLE_ABORT_LEVEL]);
	});

	test("parallel tool calls: one end among two pending ids does not resume the ladder", async () => {
		const h = harness();
		await h.emit("agent_start");
		await h.emit("tool_execution_start", TOOL_START("call-a"));
		await h.emit("tool_execution_start", TOOL_START("call-b"));

		h.advance(4);
		expect(h.aborts).toEqual([]);

		await h.emit("tool_execution_end", TOOL_END("call-a"));
		h.advance(4);
		expect(h.aborts).toEqual([]);
		expect(h.pending()).toEqual(["call-b"]);

		await h.emit("tool_execution_end", TOOL_END("call-b"));
		expect(h.pending()).toEqual([]);
		h.advance(10);
		expect(h.aborts.length).toBe(1);
	});

	test("bookkeeping: a ghost end removes nothing, run boundaries clear the set", async () => {
		const h = harness();
		await h.emit("agent_start");
		await h.emit("tool_execution_start", TOOL_START("call-1"));
		await h.emit("tool_execution_end", TOOL_END("never-started"));
		expect(h.pending()).toEqual(["call-1"]);
		h.advance(4);
		expect(h.aborts).toEqual([]);

		// A missed end cannot wedge the dog: the settle clears the set.
		await h.emit("agent_settled");
		expect(h.pending()).toEqual([]);
		h.advance(4);
		expect(h.aborts).toEqual([]);

		// The next run starts clean and still escalates at the budget.
		await h.emit("agent_start");
		h.advance(10);
		expect(h.aborts.length).toBe(1);
	});

	test("tool_execution_update is progress: it refreshes the activity timestamp", async () => {
		let t = 0;
		const handlers = new Map<string, Handler[]>();
		const pi = {
			on(event: string, handler: Handler) {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
				return () => {};
			},
			sendUserMessage: () => {},
		};
		const dog = createIdleWatchdog({
			now: () => t,
			setIntervalImpl: (() => 1) as unknown as typeof setInterval,
			clearIntervalImpl: (() => {}) as unknown as typeof clearInterval,
			sink: { record: () => {} },
			warn: () => {},
		});
		const direct = registerQdiv0IdleWatchdog(pi as never, {
			watchdog: dog as never,
			ctxOverride: { abort: () => {}, isIdle: () => false },
		});
		expect(direct).toBeDefined();
		// A streamed tool update rides the same taps as every other activity.
		t = 30_000;
		for (const handler of handlers.get("tool_execution_update") ?? []) {
			await handler(
				{
					toolCallId: "call-1",
					toolName: "bash",
					partialResult: "still running",
				},
				{},
			);
		}
		expect(dog.events.lastActivityAt()).toBe(t);
		direct?.dispose();
	});

	test("the pending set is observable for diagnostics through the registered surface", async () => {
		const h = harness();
		await h.emit("agent_start");
		expect(h.pending()).toEqual([]);
		await h.emit("tool_execution_start", TOOL_START("call-1"));
		expect(h.pending()).toEqual(["call-1"]);
		await h.emit("tool_execution_end", TOOL_END("call-1"));
		expect(h.pending()).toEqual([]);
	});
});

describe("issue #3 — the inter-turn park still escalates", () => {
	test("no pending tool: abort → kick → report inside one silence window", async () => {
		const h = harness();
		await h.emit("agent_start");

		h.advance(10);
		expect(h.fired()).toEqual([IDLE_ABORT_LEVEL]);
		h.advance(10);
		expect(h.fired()).toEqual([IDLE_ABORT_LEVEL, IDLE_KICK_LEVEL]);
		expect(h.kicks.length).toBe(1);
		h.advance(10);
		expect(h.fired()).toEqual([IDLE_ABORT_LEVEL, IDLE_KICK_LEVEL, IDLE_REPORT_LEVEL]);
		expect(h.rows.length).toBe(1);
		expect((h.rows[0] as { level: string }).level).toBe(IDLE_REPORT_LEVEL);
	});
});
