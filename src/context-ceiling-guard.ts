/**
 * Context-ceiling guard — the proactive half of the third wedged-session fix
 * (owner order 2026-12-11: "hay que aplicar el fix 2 ya").
 *
 * Root cause (measured against `~/.pi/agent/qdiv0-http-attempts.jsonl`, the
 * live transcripts of sessions 01a2656b and 01a26223, 2026-12-10/11): a
 * long-lived session grows until its serialized request sits in the gateway's
 * over-capacity zone. The wedged turns carried ~1.35–1.38 MB payloads
 * (≈398k estimated tokens at the chars/3.47 ratio) — inside the catalog's 1M
 * `contextWindow`, so pi's auto-compaction (`contextTokens > contextWindow −
 * reserveTokens`) never fired — and QDivZero answered HTTP 503 with an HTML
 * "503 · Service unavailable | Valendra" body: no JSON, no `error_type`. The
 * owner keeps `retry.maxRetries: 200` on purpose (pi must always be able to
 * continue after an error), so pi-core retried that turn with exponential
 * backoff for hours: no fetches, no terminal error, `isStreaming: true`.
 *
 * Measured zones (live, cross-date):
 *   - ~240k estimated tokens → 200 (2026-12-09 capacity probe)
 *   - 281k–303k REAL input tokens → 200 (the same sessions' working turns)
 *   - ~398k estimated tokens → 503 HTML, twice, minutes apart (the wedges)
 * The failure edge lands on the owner's named efficiency knee: "los modelos
 * pierden eficiencia por encima del 40%". 40% of the window is therefore the
 * default ceiling, 60% the hard maximum, and both are configurable.
 *
 * Contract:
 *   - The guard wraps `onPayload` — the hook pi-ai calls inside its try block
 *     after the strict sanitizer and platform extensions, before the OpenAI
 *     client is built. An above-ceiling estimate throws before any socket:
 *     zero fetches, zero retries, the error becomes the turn's terminal
 *     message.
 *   - The thrown message is wording-verified against pi-ai 1.9.0's pattern
 *     lists: it MUST match an `isContextOverflow` overflow pattern so pi-core
 *     skips its retryable-error path (`_isRetryableError` returns false for
 *     overflow) and instead runs its one compact-and-retry recovery — old
 *     turns summarized, `keepRecentTokens` recent context preserved verbatim,
 *     then the request retried. It must NOT match any
 *     `isRetryableAssistantError` pattern (no bare 5xx digits, no
 *     "unavailable", no "rate limit", no "timed out"): a message that reads as
 *     retryable would spin the very retry loop this guard exists to stop.
 *   - The payload object passes through UNCHANGED — the guard measures and
 *     throws, it never trims. Context ownership stays with pi: pi's
 *     compaction decides what is summarized and what is kept.
 *   - The ceiling is relative to the model's own `contextWindow`: a model
 *     without a window is passed through untouched (the guard never guesses
 *     metadata). `defaultContextWindow` covers wrapper chains that pass a
 *     windowless placeholder model.
 *   - Configuration: `QDIV0_COMPACT_THRESHOLD_PCT` env override, threshold
 *     clamped to [1, 60]; invalid values fall back to the default (a config
 *     error must never disable the protection silently, nor wedge startup).
 */

import { Buffer } from "node:buffer";
import type { ProviderStreams } from "@earendil-works/pi-ai";
import { ESTIMATED_CHARS_PER_TOKEN, memoizedRequestTokens } from "./context-overflow-classifier.ts";
import { isObject } from "./value-utils.ts";

/** Default ceiling: 40% of the model's context window (owner order 2026-12-11). */
export const DEFAULT_QDIV0_COMPACT_THRESHOLD_PCT = 40;

/** The hard maximum: 60% of the window, whatever configuration asks for. */
export const MAX_QDIV0_COMPACT_THRESHOLD_PCT = 60;

/** Env override read once per wrap, documented in the README. */
export const QDIV0_COMPACT_THRESHOLD_PCT_ENV = "QDIV0_COMPACT_THRESHOLD_PCT";

/** The sidecar `error_type` this guard's error maps to. */
export const CONTEXT_CEILING_ERROR_TYPE = "context_ceiling";

/** Resolution order: explicit option → env (when parseable) → default; clamped to the max. */
export function resolveCompactThresholdPct(options: { thresholdPct?: number } = {}): number {
	if (typeof options.thresholdPct === "number" && Number.isFinite(options.thresholdPct) && options.thresholdPct > 0) {
		return Math.min(Math.trunc(options.thresholdPct), MAX_QDIV0_COMPACT_THRESHOLD_PCT);
	}
	const raw = process.env[QDIV0_COMPACT_THRESHOLD_PCT_ENV];
	if (raw !== undefined && raw !== "") {
		const parsed = parseCompactThresholdPct(raw);
		if (parsed !== null) return parsed;
	}
	return DEFAULT_QDIV0_COMPACT_THRESHOLD_PCT;
}

/** Parse one threshold string: a positive number truncated to an integer, 1..60; else null. */
export function parseCompactThresholdPct(raw: string): number | null {
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed <= 0) return null;
	return Math.min(Math.trunc(parsed), MAX_QDIV0_COMPACT_THRESHOLD_PCT);
}

/** The ceiling in tokens for a window, or null when the window is unusable. */
export function contextCeilingTokens(contextWindow: number | undefined, thresholdPct: number): number | null {
	if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return null;
	return Math.floor((contextWindow * thresholdPct) / 100);
}

/**
 * The terminal, overflow-worded error message. The phrasing is verified
 * against pi-ai 1.9.0's lists (see the test suite): it matches the LiteLLM
 * overflow pattern pi-ai and pi-core key compaction on, and matches nothing in
 * the retryable pattern list — pi must compact, never blind-retry.
 */
export function contextCeilingGuardErrorMessage(estimatedTokens: number, ceilingTokens: number): string {
	return (
		`Requested token count exceeds the model's maximum context length of ${ceilingTokens} tokens ` +
		`(estimated ${Math.ceil(estimatedTokens)} input tokens — over the request ceiling this provider enforces ` +
		`at the configured compaction threshold, because the gateway rejects requests this size). ` +
		"Compact the conversation to recover older turns and retry; recent context is preserved verbatim."
	);
}

/** True when a terminal error message is this package's ceiling signal. */
export function isContextCeilingMessage(message: string | undefined | null): boolean {
	return typeof message === "string" && message.includes(CONTEXT_CEILING_MARKER);
}

/** The marker every ceiling error message carries (the sidecar recognizer). */
const CONTEXT_CEILING_MARKER = "over the request ceiling this provider enforces";
export class ContextCeilingError extends Error {
	readonly estimatedTokens: number;
	readonly ceilingTokens: number;
	/** The sidecar `error_type` this error maps to. */
	readonly errorType = CONTEXT_CEILING_ERROR_TYPE;

	constructor(estimatedTokens: number, ceilingTokens: number) {
		super(contextCeilingGuardErrorMessage(estimatedTokens, ceilingTokens));
		this.name = "ContextCeilingError";
		this.estimatedTokens = estimatedTokens;
		this.ceilingTokens = ceilingTokens;
	}
}

export interface ContextCeilingGuardOptions {
	/** Ceiling percentage of the context window. Default 40, clamped to at most 60. */
	thresholdPct?: number;
	/**
	 * Window used when the streamed model object carries none (wrapper-chain
	 * placeholder). A real model's window always wins; without either, the
	 * guard passes requests through rather than guess.
	 */
	defaultContextWindow?: number;
}

/**
 * Read the effective context window: the streamed model's own finite positive
 * value, else the wrapper-chain default. Without either the guard passes
 * requests through rather than guess metadata.
 */
function effectiveContextWindow(model: unknown, defaultContextWindow: number | undefined): number | undefined {
	if (isObject(model)) {
		const window = (model as { contextWindow?: unknown }).contextWindow;
		if (typeof window === "number" && Number.isFinite(window) && window > 0) return window;
	}
	if (typeof defaultContextWindow === "number" && Number.isFinite(defaultContextWindow) && defaultContextWindow > 0) {
		return defaultContextWindow;
	}
	return undefined;
}

/**
 * Install the ceiling guard on an api. The guard wraps `onPayload` — the same
 * tap the strict sanitizer, platform features and request-size guard use — so
 * an above-ceiling request never reaches `retryProviderRequest`, never opens a
 * socket and never enters any retry loop. The caller's own `onPayload` is
 * preserved and chained AFTER the guard's measurement; the measured payload
 * object is passed through UNCHANGED.
 */
export function withContextCeilingGuard(
	api: ProviderStreams,
	options: ContextCeilingGuardOptions = {},
): ProviderStreams {
	const thresholdPct = resolveCompactThresholdPct(options);
	const defaultContextWindow = options.defaultContextWindow;

	const guardPayload = <TOpts extends object | undefined>(streamOptions: TOpts, model: unknown): TOpts => {
		const opts = { ...((streamOptions ?? {}) as Record<string, unknown>) };
		const userOnPayload = opts.onPayload;
		opts.onPayload = (payload: unknown, streamModel: unknown): unknown => {
			const window =
				effectiveContextWindow(streamModel, undefined) ?? effectiveContextWindow(model, defaultContextWindow);
			const ceiling = contextCeilingTokens(window, thresholdPct);
			if (ceiling !== null) {
				const estimated = memoizedRequestTokens(payload as never);
				if (Number.isFinite(estimated) && estimated > ceiling) {
					throw new ContextCeilingError(estimated, ceiling);
				}
			}
			if (typeof userOnPayload === "function") {
				return (userOnPayload as (p: unknown, m: unknown) => unknown)(payload, streamModel);
			}
			return payload;
		};
		return opts as TOpts;
	};

	return {
		...api,
		stream: (model, context, streamOptions) => api.stream(model, context, guardPayload(streamOptions, model)),
		streamSimple: (model, context, streamOptions) =>
			api.streamSimple(model, context, guardPayload(streamOptions, model)),
	};
}

/** chars-per-token ratio re-exported for docs/tests (single source stays the estimator). */
export const CONTEXT_CEILING_CHARS_PER_TOKEN = ESTIMATED_CHARS_PER_TOKEN;
