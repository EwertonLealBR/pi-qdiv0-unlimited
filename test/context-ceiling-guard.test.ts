/**
 * ACCEPTANCE TESTS — the context-ceiling guard (owner-diagnosed 2026-12-11).
 *
 * Measured wedge pair (sessions 01a2656b / 01a26223): a long-lived session grew
 * until its serialized request sat in the gateway's over-capacity zone. The
 * request was ~1.38 MB / ≈398k estimated tokens — inside the catalog's 1M
 * `contextWindow`, so pi never auto-compacts (its threshold key is
 * `contextTokens > contextWindow − reserveTokens`, keyed on the catalog
 * window) — and the gateway answered HTTP 503 with an HTML body (no JSON
 * `error_type`). With the owner's `retry.maxRetries: 200`, that 503 spun
 * pi-core's turn retry for hours: no fetch, no terminal error in the
 * transcript, `isStreaming: true` — the third measured wedged-session cause.
 *
 * Measured zone (live, cross-date):
 *   - ~240k estimated tokens → 200 (2026-12-09)
 *   - 281–303k REAL input tokens → 200 (2026-12-11, the still-working turns)
 *   - ~398k estimated tokens (1.35–1.38 MB) → 503 HTML ×2 (the wedged turns)
 * The measured failure edge sits right around 40% of the catalog window —
 * also the owner's named efficiency knee ("los modelos pierden eficiencia por
 * encima del 40%").
 *
 * The owner's order: keep `retry.maxRetries` untouched (pi must always be able
 * to continue after an error), auto-compact at 40% of capacity by default,
 * never above 60%, configurable, and never lose useful context. This guard is
 * the provider-side lever: a request estimated above the ceiling never reaches
 * the network — its error wording is recognized by pi-ai `isContextOverflow()`
 * (and rejected by `isRetryableAssistantError()`), so pi runs its own
 * compact-and-retry recovery: old turns are summarized, `keepRecentTokens`
 * preserves the recent context verbatim, and the compacted request retries.
 * Nothing about the request is mutated, trimmed or spilled by this guard —
 * context ownership stays with pi.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { AssistantMessage, ProviderStreams } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";

import {
	ContextCeilingError,
	DEFAULT_QDIV0_COMPACT_THRESHOLD_PCT,
	MAX_QDIV0_COMPACT_THRESHOLD_PCT,
	QDIV0_COMPACT_THRESHOLD_PCT_ENV,
	contextCeilingTokens,
	contextCeilingGuardErrorMessage,
	parseCompactThresholdPct,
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
 * its try block, before building the client), then at most one fetch. An
 * onPayload throw surfaces as the terminal error message — the same scripted
 * shape the size-guard suite drives.
 */
function scriptedApi(feed: Record<string, unknown>): {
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
		stream: (_model: unknown, _context: unknown, streamOptions: unknown) => {
			const result = run(streamOptions as Record<string, unknown>);
			return {
				[Symbol.asyncIterator]: async function* () {
					yield { type: "done", reason: "stop", message: await result };
				},
				result: () => result,
			} as never;
		},
		streamSimple: (_model: unknown, _context: unknown, streamOptions: unknown) =>
			({
				result: () => run(streamOptions as Record<string, unknown>),
			}) as never,
	} as unknown as ProviderStreams;
	return { api, payloadSeen: () => payloadSeen, fetchCount: () => fetchCount };
}

afterEach(() => {
	delete process.env[QDIV0_COMPACT_THRESHOLD_PCT_ENV];
});

/** Mount the guard over a scripted api and read the terminal message. */
async function terminalOf(
	feed: Record<string, unknown>,
	model: { contextWindow?: number } | undefined,
	options: ContextCeilingGuardOptions = {},
): Promise<{
	terminal: AssistantMessage;
	fetchCount: number;
	payloadSeen: unknown;
}> {
	const { api, payloadSeen, fetchCount } = scriptedApi(feed);
	const guarded = withContextCeilingGuard(api, {
		defaultContextWindow: options.defaultContextWindow ?? WINDOW,
		...options,
	});
	const stream = guarded.stream(
		model as never,
		{} as never,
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
	test("default threshold is 40%, the measured efficiency knee and failure edge", () => {
		expect(DEFAULT_QDIV0_COMPACT_THRESHOLD_PCT).toBe(40);
	});

	test("the hard maximum is 60% — the owner's evidenced upper bound", () => {
		expect(MAX_QDIV0_COMPACT_THRESHOLD_PCT).toBe(60);
	});

	test("the env name is documented and stable", () => {
		expect(QDIV0_COMPACT_THRESHOLD_PCT_ENV).toBe("QDIV0_COMPACT_THRESHOLD_PCT");
	});
});

describe("parseCompactThresholdPct", () => {
	test("accepts integers in [1, 60]", () => {
		expect(parseCompactThresholdPct("1")).toBe(1);
		expect(parseCompactThresholdPct("40")).toBe(40);
		expect(parseCompactThresholdPct("60")).toBe(60);
	});

	test("accepts fractional values truncated to an integer, clamped to the max", () => {
		expect(parseCompactThresholdPct("45.7")).toBe(45);
		expect(parseCompactThresholdPct("99")).toBe(MAX_QDIV0_COMPACT_THRESHOLD_PCT);
	});

	test("rejects non-numbers, non-finite and non-positive values", () => {
		expect(parseCompactThresholdPct("abc")).toBe(null);
		expect(parseCompactThresholdPct("")).toBe(null);
		expect(parseCompactThresholdPct("0")).toBe(null);
		expect(parseCompactThresholdPct("-10")).toBe(null);
		expect(parseCompactThresholdPct("Infinity")).toBe(null);
		expect(parseCompactThresholdPct("NaN")).toBe(null);
	});
});

describe("resolveCompactThresholdPct", () => {
	test("explicit option wins; env next; default last", () => {
		expect(resolveCompactThresholdPct({ thresholdPct: 50 })).toBe(50);
		process.env[QDIV0_COMPACT_THRESHOLD_PCT_ENV] = "45";
		expect(resolveCompactThresholdPct({})).toBe(45);
		expect(resolveCompactThresholdPct({ thresholdPct: 50 })).toBe(50);
		delete process.env[QDIV0_COMPACT_THRESHOLD_PCT_ENV];
		expect(resolveCompactThresholdPct({})).toBe(DEFAULT_QDIV0_COMPACT_THRESHOLD_PCT);
	});

	test("an invalid env or option falls back instead of wedging config errors", () => {
		process.env[QDIV0_COMPACT_THRESHOLD_PCT_ENV] = "not-a-percent";
		expect(resolveCompactThresholdPct({})).toBe(DEFAULT_QDIV0_COMPACT_THRESHOLD_PCT);
		delete process.env[QDIV0_COMPACT_THRESHOLD_PCT_ENV];
		expect(resolveCompactThresholdPct({ thresholdPct: 133 as never })).toBe(MAX_QDIV0_COMPACT_THRESHOLD_PCT);
	});

	test("env values above 60% clamp to the hard maximum, never disable the guard", () => {
		process.env[QDIV0_COMPACT_THRESHOLD_PCT_ENV] = "200";
		expect(resolveCompactThresholdPct({})).toBe(MAX_QDIV0_COMPACT_THRESHOLD_PCT);
	});
});

describe("contextCeilingTokens", () => {
	test("40% of the 1M window is 400k tokens — the measured failure edge", () => {
		expect(contextCeilingTokens(WINDOW, 40)).toBe(400_000);
	});

	test("a zero or negative window yields null: the guard never fabricates a window", () => {
		expect(contextCeilingTokens(0, 40)).toBe(null);
		expect(contextCeilingTokens(Number.NaN, 40)).toBe(null);
		expect(contextCeilingTokens(-5, 40)).toBe(null);
	});
});

describe("contextCeilingGuardErrorMessage", () => {
	test("the wording is an overflow pi compacts on, and never a retryable error", () => {
		const message = contextCeilingGuardErrorMessage(401_000, 400_000);
		const probe = baseTerminal({ stopReason: "error", errorMessage: message });
		expect(isContextOverflow(probe, WINDOW)).toBe(true);
		expect(isRetryableAssistantError(probe)).toBe(false);
		expect(message).toContain("estimated");
		expect(message).toContain("compact");
	});

	test("no bare 5xx code, no unavailable/rate-limit wording — pi-ai's retryable patterns stay unmatched", () => {
		const message = contextCeilingGuardErrorMessage(401_000, 400_000);
		expect(message).not.toMatch(/(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])/i);
		expect(message).not.toMatch(/unavailable|rate.?limit|too many requests/i);
	});
});

describe("ContextCeilingError", () => {
	test("carries the structured estimate the evidence layer records", () => {
		const error = new ContextCeilingError(401_000, 400_000);
		expect(error.estimatedTokens).toBe(401_000);
		expect(error.ceilingTokens).toBe(400_000);
		expect(error.errorType).toBe("context_ceiling");
		expect(error.name).toBe("ContextCeilingError");
	});
});

describe("withContextCeilingGuard", () => {
	test("a request estimated above the ceiling fails fast as a context overflow — zero fetches", async () => {
		const { terminal, fetchCount } = await terminalOf(payloadOfEstimatedTokens(400_500), { contextWindow: WINDOW });
		expect(terminal.stopReason).toBe("error");
		expect(isContextOverflow(terminal, WINDOW)).toBe(true);
		expect(isRetryableAssistantError(terminal)).toBe(false);
		expect(fetchCount).toBe(0);
	});

	test("the measured working zone stays untouched: ~303k tokens (below 40% of 1M) ships", async () => {
		const { terminal, fetchCount } = await terminalOf(payloadOfEstimatedTokens(303_000), { contextWindow: WINDOW });
		expect(terminal.stopReason).toBe("stop");
		expect(fetchCount).toBe(1);
	});

	test("the ceiling follows the model's own context window, not a global constant", async () => {
		const small = { contextWindow: 262_144 };
		const blocked = await terminalOf(payloadOfEstimatedTokens(105_000), small);
		expect(blocked.terminal.stopReason).toBe("error");
		expect(isContextOverflow(blocked.terminal, 262_144)).toBe(true);

		const shipped = await terminalOf(payloadOfEstimatedTokens(100_000), small);
		expect(shipped.terminal.stopReason).toBe("stop");
	});

	test("a model without a window is passed through — the guard never guesses metadata", async () => {
		const { terminal } = await terminalOf(payloadOfEstimatedTokens(900_000), undefined as never, {
			defaultContextWindow: undefined,
		});
		expect(terminal.stopReason).toBe("stop");
	});

	test("threshold 60 (the hard max) widens the shipped zone accordingly", async () => {
		const options: ContextCeilingGuardOptions = { thresholdPct: 60 };
		const shipped = await terminalOf(payloadOfEstimatedTokens(599_000), { contextWindow: WINDOW }, options);
		expect(shipped.terminal.stopReason).toBe("stop");
		const blocked = await terminalOf(payloadOfEstimatedTokens(600_500), { contextWindow: WINDOW }, options);
		expect(blocked.terminal.stopReason).toBe("error");
		expect(isContextOverflow(blocked.terminal, WINDOW)).toBe(true);
	});

	test("the env override drives the widened ceiling without touching the factory", async () => {
		process.env[QDIV0_COMPACT_THRESHOLD_PCT_ENV] = "60";
		const { terminal } = await terminalOf(payloadOfEstimatedTokens(599_000), {
			contextWindow: WINDOW,
		});
		expect(terminal.stopReason).toBe("stop");
	});

	test("the payload is never mutated — context ownership stays with pi", async () => {
		const feed = payloadOfEstimatedTokens(400_500);
		feed.observed = "marker";
		const snapshot = structuredClone(feed);
		const { payloadSeen } = await terminalOf(feed, { contextWindow: WINDOW });
		// The guard measured the payload and threw; the object itself arrives
		// at the (absent) network layer unchanged.
		expect(payloadSeen).toBe("marker");
		expect(feed).toEqual(snapshot);
	});
});
