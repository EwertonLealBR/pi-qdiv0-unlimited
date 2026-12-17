/**
 * ACCEPTANCE TESTS — the context-ceiling guard (owner order 2026-12-17).
 *
 * History: the guard shipped (owner order 2026-12-11, sessions 01a2656b /
 * 01a26223 wedges) as a default-on, 40%-of-window ceiling keyed on the
 * chars/3.47 payload estimate. In session 01a24d90 (2026-12-17) it compacted
 * at 26.8% REAL tokens (278k of 1M) because the estimator read 420k — the
 * owner then removed the default-on behavior: the guard must be OFF unless
 * configured, the percentage configurable, and the measurement REAL.
 *
 * Real-token measurement: every prior assistant message in the streamed
 * context carries the gateway-reported `usage` (the same numbers pi shows as
 * the context %). The guard keys the ceiling check on
 * `usage.input + usage.output + usage.cacheRead + usage.cacheWrite` of the
 * newest usage-bearing message, plus an estimate of only the trailing
 * messages after it (small by construction — they are the current turn). It
 * NEVER keys on the chars/3.47 whole-payload estimate, and when no real
 * usage exists in the context (fresh session, or a transcript the host
 * stripped usage from) the guard passes the request through rather than
 * guess.
 *
 * Contract:
 *   - Default OFF: `withContextCeilingGuard` installs a pass-through unless a
 *     positive threshold is configured; no default ceiling, silently active
 *     protection is exactly what the owner removed ("tenemos que quitar lo
 *     de auto compactar al 40%").
 *   - Configuration: explicit option → `QDIV0_COMPACT_THRESHOLD_PCT` env →
 *     default (disabled). A configured value is clamped to [1, 100];
 *     invalid values fall back to disabled (a config error must never
 *     disable... nor silently enable).
 *   - The thrown message is wording-verified against pi-ai's pattern lists:
 *     matches an `isContextOverflow` pattern so pi-core skips its retryable
 *     path and runs the one compact-and-retry recovery; matches nothing in
 *     `isRetryableAssistantError`.
 *   - The payload passes through UNCHANGED — the guard measures and throws,
 *     it never trims. Context ownership stays with pi.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { AssistantMessage, ProviderStreams } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";

import {
	ContextCeilingError,
	MAX_QDIV0_COMPACT_THRESHOLD_PCT,
	QDIV0_COMPACT_THRESHOLD_PCT_ENV,
	contextCeilingTokens,
	contextCeilingGuardErrorMessage,
	contextTokensFromUsage,
	parseCompactThresholdPct,
	realContextTokens,
	resolveCompactThresholdPct,
	withContextCeilingGuard,
	type ContextCeilingGuardOptions,
} from "../src/context-ceiling-guard.ts";

const WINDOW = 1_000_000;

/** The 503 error text the gateway's HTML page becomes after pi-ai formatting. */
const GATEWAY_503_HTML_MESSAGE = "QDivZero API error (503): 503 · Service unavailable | Valendra";

function baseTerminal(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		provider: "qdiv0",
		api: "openai-completions",
		model: "unlimited:z.ai/glm-5.3-flash",
		content: [],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
		...overrides,
	} as AssistantMessage;
}

function usageOf(totalTokens: number) {
	return {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** A context whose newest usage-bearing turn reports the given REAL tokens, plus small trailing messages. */
function contextWithRealTokens(
	realTokens: number,
	trailingMessages = 0,
): {
	messages: unknown[];
} {
	const messages: unknown[] = [];
	// A handful of older turns; only the newest assistant usage matters.
	if (trailingMessages >= 1) {
		messages.push({ role: "user", content: "earlier question" });
		messages.push(baseTerminal({ usage: usageOf(Math.round(realTokens / 2)) }));
		messages.push({ role: "user", content: "next question" });
	}
	messages.push(baseTerminal({ usage: usageOf(realTokens) }));
	for (let i = 0; i < trailingMessages; i++) {
		messages.push({ role: "user", content: "trailing ".repeat(40) });
	}
	return { messages };
}

/** A payload whose serialized size round-trips to the given estimated tokens at chars/3.47. */
function payloadOfEstimatedTokens(tokens: number): Record<string, unknown> {
	const text = "x".repeat(Math.round(tokens * 3.47));
	return {
		model: "m",
		stream: true,
		messages: [{ role: "user", content: text }],
	};
}

/**
 * A fake openai-completions api: onPayload once (the hook pi-ai calls inside
 * its try block, before building the client), then at most one fetch. The
 * scripted context is passed separately — withContextCeilingGuard reads real
 * usage from `context.messages`, not from the wire payload.
 */
function scriptedApi(
	feed: Record<string, unknown>,
	context: unknown,
): {
	api: ProviderStreams;
	payloadSeen: () => unknown;
	fetchCount: () => number;
} {
	let fetchCount = 0;
	let payloadSeen: unknown;
	const run = async (streamOptions: Record<string, unknown> | undefined): Promise<AssistantMessage> => {
		const onPayload = streamOptions?.onPayload as ((p: unknown, m: unknown) => unknown) | undefined;
		const fetchImpl = streamOptions?.fetch as typeof fetch | undefined;
		try {
			if (onPayload) {
				payloadSeen = (feed as { observed?: unknown }).observed ?? feed;
				await onPayload(feed, { id: "m" });
			}
			const response = await fetchImpl!("https://api.qdiv0.com/v1/chat/completions", { method: "POST", body: "{}" });
			fetchCount += 1;
			if (response.status >= 400) throw new Error(GATEWAY_503_HTML_MESSAGE);
			return baseTerminal({
				responseId: "chatcmpl-ok",
				content: [{ type: "text", text: "ok" } as never],
			});
		} catch (error) {
			return baseTerminal({
				stopReason: "error",
				errorMessage: error instanceof Error ? error.message : String(error),
			});
		}
	};
	const api = {
		stream: (_model: unknown, ctx: unknown, streamOptions: unknown) => {
			const result = run(streamOptions as Record<string, unknown>);
			return {
				[Symbol.asyncIterator]: async function* () {
					yield { type: "done", reason: "stop", message: await result };
				},
				result: () => result,
			} as never;
		},
		streamSimple: (_model: unknown, ctx: unknown, streamOptions: unknown) => {
			void ctx;
			return {
				result: () => run(streamOptions as Record<string, unknown>),
			} as never;
		},
	} as unknown as ProviderStreams;
	// The guard must receive the scripted context on both entrypoints.
	(api as { __ctx?: unknown }).__ctx = context;
	return { api, payloadSeen: () => payloadSeen, fetchCount: () => fetchCount };
}

afterEach(() => {
	delete process.env[QDIV0_COMPACT_THRESHOLD_PCT_ENV];
});

/** Mount the guard over a scripted api; the scripted context rides through the wrapper. */
async function terminalOf(
	feed: Record<string, unknown>,
	model: { contextWindow?: number } | undefined,
	options: ContextCeilingGuardOptions = {},
	context: unknown = undefined,
): Promise<{
	terminal: AssistantMessage;
	fetchCount: number;
	payloadSeen: unknown;
}> {
	const { api, payloadSeen, fetchCount } = scriptedApi(feed, context);
	const guarded = withContextCeilingGuard(api, {
		defaultContextWindow: options.defaultContextWindow ?? WINDOW,
		...options,
	});
	const stream = guarded.stream(
		model as never,
		context as never,
		{
			fetch: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
		} as never,
	);
	return {
		terminal: await (stream as unknown as { result: () => Promise<AssistantMessage> }).result(),
		fetchCount: fetchCount(),
		payloadSeen: payloadSeen(),
	};
}

// ── the contract ─────────────────────────────────────────────────────────

describe("context-ceiling constants", () => {
	test("the guard is OFF by default — no default ceiling, no silent auto-compaction", () => {
		expect(resolveCompactThresholdPct({})).toBeNull();
		expect(resolveCompactThresholdPct()).toBeNull();
	});

	test("the hard maximum is 100% of the window — configured shares may reach the catalog window", () => {
		expect(MAX_QDIV0_COMPACT_THRESHOLD_PCT).toBe(100);
	});

	test("the env name is documented and stable", () => {
		expect(QDIV0_COMPACT_THRESHOLD_PCT_ENV).toBe("QDIV0_COMPACT_THRESHOLD_PCT");
	});
});

describe("parseCompactThresholdPct", () => {
	test("accepts integers in [1, 100]", () => {
		expect(parseCompactThresholdPct("1")).toBe(1);
		expect(parseCompactThresholdPct("60")).toBe(60);
		expect(parseCompactThresholdPct("100")).toBe(100);
	});

	test("accepts fractional values truncated to an integer", () => {
		expect(parseCompactThresholdPct("45.7")).toBe(45);
	});
	test("clamps to the hard maximum", () => {
		expect(parseCompactThresholdPct("140")).toBe(MAX_QDIV0_COMPACT_THRESHOLD_PCT);
	});

	test("rejects non-numbers, non-finite and non-positive values", () => {
		expect(parseCompactThresholdPct("abc")).toBeNull();
		expect(parseCompactThresholdPct("0")).toBeNull();
		expect(parseCompactThresholdPct("-5")).toBeNull();
		expect(parseCompactThresholdPct("")).toBeNull();
		expect(parseCompactThresholdPct("")).toBeNull();
		expect(parseCompactThresholdPct("")).toBeNull();
	});

	test("an invalid env or option falls back to DISABLED instead of wedging config errors", () => {
		process.env[QDIV0_COMPACT_THRESHOLD_PCT_ENV] = "abc";
		expect(resolveCompactThresholdPct()).toBeNull();
		expect(resolveCompactThresholdPct({ thresholdPct: -3 })).toBeNull();
	});

	test("env values clamp to the maximum, never disable the configured guard", () => {
		process.env[QDIV0_COMPACT_THRESHOLD_PCT_ENV] = "500";
		expect(resolveCompactThresholdPct()).toBe(MAX_QDIV0_COMPACT_THRESHOLD_PCT);
	});

	test("explicit option wins; env next; disabled default last", () => {
		process.env[QDIV0_COMPACT_THRESHOLD_PCT_ENV] = "70";
		expect(resolveCompactThresholdPct({ thresholdPct: 55 })).toBe(55);
		expect(resolveCompactThresholdPct()).toBe(70);
		expect(resolveCompactThresholdPct({ thresholdPct: 0 })).toBeNull(); // explicit 0 disables outright, never falls through to env
	});
});

describe("contextCeilingTokens", () => {
	test("a configured share of the window is the ceiling", () => {
		expect(contextCeilingTokens(1_000_000, 60)).toBe(600_000);
		expect(contextCeilingTokens(262_144, 80)).toBe(209_715);
	});

	test("a zero or negative window yields null: the guard never fabricates a window", () => {
		expect(contextCeilingTokens(undefined, 60)).toBeNull();
		expect(contextCeilingTokens(0, 60)).toBeNull();
		expect(contextCeilingTokens(-1, 60)).toBeNull();
	});
});

describe("real-token measurement", () => {
	test("realContextTokens reads the NEWEST usage-bearing assistant message", () => {
		const ctx = contextWithRealTokens(278_000);
		expect(realContextTokens(ctx as never)).toBe(278_000);
	});

	test("trailing messages after the newest usage are estimated and added", () => {
		const ctx = contextWithRealTokens(278_000, 2);
		const detail = realContextTokens(ctx, { detail: true });
		expect(detail).not.toBeNull();
		const trailingTokens = detail === null ? 0 : detail.trailingTokens;
		expect(trailingTokens).toBeGreaterThan(0);
		expect(realContextTokens(ctx)).toBe(278_000 + trailingTokens);
	});

	test("a context without any usage-bearing message returns null — the guard never guesses", () => {
		const ctx = { messages: [{ role: "user", content: "hello" }] };
		expect(realContextTokens(ctx as never)).toBeNull();
	});

	test("a zero-usage terminal (an errored turn) does not shadow an earlier real usage", () => {
		const ctx = {
			messages: [baseTerminal({ usage: usageOf(200_000) }), baseTerminal()],
		};
		expect(realContextTokens(ctx as never)).toBe(200_000);
	});

	test("contextTokensFromUsage follows pi's own calculateContextTokens shape", () => {
		expect(contextTokensFromUsage({ input: 100, output: 20, cacheRead: 900, cacheWrite: 5 })).toBe(1025);
		expect(contextTokensFromUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 777 })).toBe(777);
	});
});

describe("the wording", () => {
	test("the wording is an overflow pi compacts on, and never a retryable error", () => {
		const message = contextCeilingGuardErrorMessage(420_000, 400_000);
		const probe = baseTerminal({ stopReason: "error", errorMessage: message });
		expect(isContextOverflow(probe, WINDOW)).toBe(true);
		expect(isRetryableAssistantError(probe)).toBe(false);
	});

	test("no bare 5xx code, no unavailable/rate-limit wording — pi-ai's retryable patterns stay unmatched", () => {
		const message = contextCeilingGuardErrorMessage(420_000, 400_000);
		expect(message).not.toMatch(/50[03]/);
		expect(message).not.toMatch(/unavailable|rate limit|timed out/i);
	});

	test("carries the structured real-token count, not the char-estimate", () => {
		const message = contextCeilingGuardErrorMessage(300_000, 250_000);
		expect(message).toContain("estimated 300000 input tokens");
		expect(message).not.toContain("3.47");
	});
});

describe("guard behavior (real tokens, off by default)", () => {
	test("with no threshold configured, everything ships — even payloads the old estimate would block", async () => {
		const huge = payloadOfEstimatedTokens(900_000);
		const { terminal, fetchCount } = await terminalOf(huge, { contextWindow: WINDOW });
		expect(terminal.stopReason).toBe("stop");
		expect(fetchCount).toBe(1);
	});

	test("a configured 80% ceiling blocks a request whose REAL tokens exceed it — zero fetches", async () => {
		const ctx = contextWithRealTokens(850_000);
		const { terminal, fetchCount } = await terminalOf(
			payloadOfEstimatedTokens(850_000),
			{ contextWindow: WINDOW },
			{ thresholdPct: 80 },
			ctx,
		);
		expect(terminal.stopReason).toBe("error");
		expect(isContextOverflow(terminal, WINDOW)).toBe(true);
		expect(fetchCount).toBe(0);
	});

	test("a configured 80% ceiling ships a request whose REAL tokens sit below it — the 01a24d90 case (278k real, old estimate 420k)", async () => {
		const ctx = contextWithRealTokens(278_454);
		const { terminal, fetchCount } = await terminalOf(
			payloadOfEstimatedTokens(420_349), // the chars/3.47 estimate that compacted the session
			{ contextWindow: WINDOW },
			{ thresholdPct: 80 },
			ctx,
		);
		expect(terminal.stopReason).toBe("stop");
		expect(fetchCount).toBe(1);
	});

	test("real tokens decide even when the char-estimate disagrees in the other direction", async () => {
		const ctx = contextWithRealTokens(900_000);
		const { terminal, fetchCount } = await terminalOf(
			payloadOfEstimatedTokens(300_000), // estimate below the ceiling, real usage above it
			{ contextWindow: WINDOW },
			{ thresholdPct: 80 },
			ctx,
		);
		expect(terminal.stopReason).toBe("error");
		expect(fetchCount).toBe(0);
	});

	test("no real usage in the context → the guard passes through rather than estimate", async () => {
		const ctx = { messages: [{ role: "user", content: "first turn ever" }] };
		const { terminal, fetchCount } = await terminalOf(
			payloadOfEstimatedTokens(900_000),
			{ contextWindow: WINDOW },
			{ thresholdPct: 50 },
			ctx,
		);
		expect(terminal.stopReason).toBe("stop");
		expect(fetchCount).toBe(1);
	});

	test("the ceiling follows the model's own context window, not a global constant", async () => {
		const small = { contextWindow: 262_144 };
		const ctx = contextWithRealTokens(220_000);
		const blocked = await terminalOf(payloadOfEstimatedTokens(220_000), small, { thresholdPct: 80 }, ctx);
		expect(blocked.terminal.stopReason).toBe("error");
		expect(isContextOverflow(blocked.terminal, 262_144)).toBe(true);

		const shippedCtx = contextWithRealTokens(200_000);
		const shipped = await terminalOf(payloadOfEstimatedTokens(200_000), small, { thresholdPct: 80 }, shippedCtx);
		expect(shipped.terminal.stopReason).toBe("stop");
	});

	test("a model without a window is passed through — the guard never guesses metadata", async () => {
		const ctx = contextWithRealTokens(900_000);
		const { terminal } = await terminalOf(
			payloadOfEstimatedTokens(900_000),
			undefined as never,
			{
				thresholdPct: 50,
				defaultContextWindow: undefined,
			},
			ctx,
		);
		expect(terminal.stopReason).toBe("stop");
	});

	test("the env override arms the guard without touching the factory", async () => {
		process.env[QDIV0_COMPACT_THRESHOLD_PCT_ENV] = "60";
		const ctx = contextWithRealTokens(650_000);
		const { terminal, fetchCount } = await terminalOf(
			payloadOfEstimatedTokens(650_000),
			{ contextWindow: WINDOW },
			{},
			ctx,
		);
		expect(terminal.stopReason).toBe("error");
		expect(isContextOverflow(terminal, WINDOW)).toBe(true);
		expect(fetchCount).toBe(0);
	});

	test("the payload and context are never mutated — context ownership stays with pi", async () => {
		const feed = payloadOfEstimatedTokens(500);
		feed.observed = "marker";
		const snapshot = structuredClone(feed);
		const ctx = contextWithRealTokens(500_000);
		const ctxSnapshot = structuredClone(ctx);
		const { payloadSeen } = await terminalOf(feed, { contextWindow: WINDOW }, { thresholdPct: 40 }, ctx);
		expect(payloadSeen).toBe("marker");
		expect(feed).toEqual(snapshot);
		expect(ctx).toEqual(ctxSnapshot);
	});

	test("ContextCeilingError carries the real-token estimate the evidence layer records", () => {
		const error = new ContextCeilingError(850_000, 800_000);
		expect(error.estimatedTokens).toBe(850_000);
		expect(error.ceilingTokens).toBe(800_000);
		expect(error.errorType).toBe("context_ceiling");
	});
});
