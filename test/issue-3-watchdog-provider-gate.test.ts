/**
 * RED corpus — the watchdog must only intercede on sessions whose current
 * model belongs to this package's provider (owner directive, 2026-12-13:
 * limit intercession to sessions with qdiv0 models).
 *
 * The gate: pi 1.10.0's event context carries `ctx.model` (pinned types,
 * extensions/types.d.ts:253) and pi-ai's `Model` carries `model.provider`
 * (types.d.ts:675). The ladder resolves the active provider on every tick
 * and fires only when it is one of this package's registered provider ids.
 * When the host does NOT report a model (`ctx.model` undefined, or a ctx
 * without the field — pi <= 1.9 hosts, narrow test doubles), the historical
 * behaviour is preserved: the ladder fires, because on those hosts this
 * package's watchdog is still the recovery path the operator relies on.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { createIdleWatchdog, registerQdiv0IdleWatchdog } from "../src/idle-watchdog.ts";
import { PROVIDERS } from "../src/providers.ts";

const ENV_KEY = "QDIV0_IDLE_WATCHDOG_MS";
const priorEnv = process.env[ENV_KEY];

afterEach(() => {
	if (priorEnv === undefined) delete process.env[ENV_KEY];
	else process.env[ENV_KEY] = priorEnv;
});

type Handler = (event: unknown, ctx: unknown) => void | Promise<void>;

interface FakePi {
	on(event: string, handler: Handler): () => void;
	sendUserMessage(content: string, options?: unknown): void;
	emit(event: string, payload?: unknown, ctx?: unknown): Promise<void>;
	sent(): Array<{ content: string; options?: unknown }>;
}

function fakePi(): FakePi {
	const handlers = new Map<string, Handler[]>();
	const sent: Array<{ content: string; options?: unknown }> = [];
	return {
		on(event, handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {
				const current = handlers.get(event) ?? [];
				const i = current.indexOf(handler);
				if (i >= 0) current.splice(i, 1);
			};
		},
		sendUserMessage(content, options) {
			sent.push({ content, options });
		},
		sent: () => sent,
		async emit(event, payload, ctx) {
			for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
		},
	};
}

interface FakeClock {
	now(): number;
	tick(ms: number): void;
}

/** Tick-sized stepping clock: `tick(ms)` advances in 30 s slices, firing due timers. */
function fakeClock(): FakeClock & {
	timers: Array<{ fireAt: number; period: number; fn: () => void }>;
} {
	let t = 0;
	const timers: Array<{ fireAt: number; period: number; fn: () => void }> = [];
	const clock = {
		timers,
		now: () => t,
		tick(ms: number) {
			const end = t + ms;
			while (t < end) {
				t += 30_000;
				for (const timer of timers) {
					while (t >= timer.fireAt) {
						timer.fireAt += timer.period;
						timer.fn();
					}
				}
			}
		},
	};
	return clock;
}

function startDog(clock: ReturnType<typeof fakeClock>) {
	const rows: unknown[] = [];
	const dog = createIdleWatchdog({
		now: () => clock.now(),
		setIntervalImpl: ((fn: () => void, period: number) => {
			clock.timers.push({ fireAt: clock.now() + period, period, fn });
			return clock.timers.length - 1;
		}) as never,
		clearIntervalImpl: (() => {}) as never,
		sink: {
			record: (entry: unknown) => {
				rows.push(entry);
			},
		} as never,
	});
	return { dog, rows };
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
		abort: overrides.abort ?? (() => aborts.push(1)),
		model: overrides.model,
	};
	return { ctx, aborts };
}

describe("idle watchdog provider gate (qdiv0-only intercession)", () => {
	const FULL_LADDER_MS = 1_000_000;

	test("allowlist = this package's registered provider ids", () => {
		expect(PROVIDERS.map((p) => p.id)).toContain("qdiv0");
	});

	test("ctx.model.provider = qdiv0 → the park ladder still fires", async () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { dog, rows } = startDog(clock);
		const { ctx, aborts } = makeCtx({
			model: { provider: "qdiv0", id: "unlimited:fusion" },
		});
		registerQdiv0IdleWatchdog(pi as never, {
			watchdog: dog as never,
			ctxOverride: ctx as never,
		});
		await pi.emit("agent_start", {}, ctx);
		clock.tick(FULL_LADDER_MS);
		expect(dog.firedLevels()).toEqual(["abort", "kick", "report"]);
		expect(aborts.length).toBe(1);
		expect(rows.length).toBe(1);
	});

	test("ctx.model.provider = another provider → no level ever fires, no sidecar row", async () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { dog, rows } = startDog(clock);
		const { ctx, aborts } = makeCtx({
			model: { provider: "anthropic", id: "claude-x" },
		});
		registerQdiv0IdleWatchdog(pi as never, {
			watchdog: dog as never,
			ctxOverride: ctx as never,
		});
		await pi.emit("agent_start", {}, ctx);
		clock.tick(2 * FULL_LADDER_MS);
		expect(dog.firedLevels()).toEqual([]);
		expect(aborts).toEqual([]);
		expect(rows).toEqual([]);
	});

	test("ctx.model = undefined (pi <= 1.9 / narrow host) → historical behaviour: the ladder fires", async () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { dog, rows } = startDog(clock);
		const { ctx, aborts } = makeCtx({});
		registerQdiv0IdleWatchdog(pi as never, {
			watchdog: dog as never,
			ctxOverride: ctx as never,
		});
		await pi.emit("agent_start", {}, ctx);
		clock.tick(FULL_LADDER_MS);
		expect(dog.firedLevels()).toEqual(["abort", "kick", "report"]);
		expect(aborts.length).toBe(1);
		expect(rows.length).toBe(1);
	});

	test("ctx without a model field (older shape) → treated like no model: the ladder fires", async () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { dog, rows } = startDog(clock);
		const ctx = { isIdle: () => false, abort: () => {} };
		registerQdiv0IdleWatchdog(pi as never, {
			watchdog: dog as never,
			ctxOverride: ctx as never,
		});
		await pi.emit("agent_start", {}, ctx);
		clock.tick(FULL_LADDER_MS);
		expect(dog.firedLevels()).toEqual(["abort", "kick", "report"]);
		expect(rows.length).toBe(1);
	});

	test("model present but without a provider field → conservatively silent (unknown ≠ qdiv0)", async () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { dog, rows } = startDog(clock);
		const { ctx, aborts } = makeCtx({ model: { id: "orphan" } });
		registerQdiv0IdleWatchdog(pi as never, {
			watchdog: dog as never,
			ctxOverride: ctx as never,
		});
		await pi.emit("agent_start", {}, ctx);
		clock.tick(2 * FULL_LADDER_MS);
		expect(dog.firedLevels()).toEqual([]);
		expect(aborts).toEqual([]);
		expect(rows).toEqual([]);
	});

	test("mid-session model switch: the latest event ctx wins", async () => {
		const clock = fakeClock();
		const pi = fakePi();
		const { dog, rows } = startDog(clock);
		const qdiv0 = makeCtx({
			model: { provider: "qdiv0", id: "unlimited:fusion" },
		});
		registerQdiv0IdleWatchdog(pi as never, {
			watchdog: dog as never,
			ctxOverride: qdiv0.ctx as never,
		});
		await pi.emit("agent_start", {}, qdiv0.ctx);
		clock.tick(30_000); // window opens, nothing fired yet
		// The user switches the session to a foreign provider: the next event
		// carries a ctx whose model is not ours.
		const foreign = makeCtx({ model: { provider: "openai", id: "gpt-x" } });
		await pi.emit("message_end", {}, foreign.ctx);
		clock.tick(2 * FULL_LADDER_MS);
		expect(dog.firedLevels()).toEqual([]);
		expect(qdiv0.aborts).toEqual([]);
		expect(rows).toEqual([]);
		// ...and switching back re-arms the ladder on the next window.
		const back = makeCtx({
			model: { provider: "qdiv0", id: "unlimited:qwen4-35b" },
		});
		await pi.emit("message_update", {}, back.ctx);
		clock.tick(FULL_LADDER_MS);
		expect(dog.firedLevels()).toEqual(["abort", "kick", "report"]);
		expect(rows.length).toBe(1);
	});
});
