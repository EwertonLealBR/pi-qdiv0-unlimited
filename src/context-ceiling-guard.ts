/**
 * Context-ceiling guard — config-gated, real-token measured (owner order
 * 2026-12-17: "podemos tenerlo pero no activo por defecto y el % debe ser
 * configurable, además tiene que usar el % real, no estimarlo").
 *
 * History: the guard shipped on 2026-12-11 as a default-on, 40%-of-window
 * ceiling keyed on the chars/3.47 payload estimate (the 01a2656b / 01a26223
 * 503-HTML wedges). In session 01a24d90 (2026-12-17) it auto-compacted a
 * session sitting at 26.8% REAL tokens: the estimator read 420k where the
 * gateway-reported context was 278k. The owner removed the default-on
 * behavior; the measured 503 wedge case stays covered reactively by
 * `src/context-overflow-classifier.ts` (the capacity-503 branch).
 *
 * Contract:
 *   - OFF by default: `withContextCeilingGuard` installs a pure pass-through
 *     until a positive threshold is configured. Silent default-on protection
 *     is exactly what the owner removed.
 *   - Configuration: explicit option → `QDIV0_COMPACT_THRESHOLD_PCT` env →
 *     disabled. Configured values clamp to [1, 100]; an invalid value falls
 *     back to disabled — a config error must never silently enable, nor
 *     wedge startup.
 *   - REAL tokens: the measurement is the gateway-reported usage of the
 *     newest usage-bearing assistant message in the streamed context (the
 *     same numbers pi renders as the context percentage), plus an estimate
 *     of only the trailing messages after it — the current turn, small by
 *     construction. The chars/3.47 whole-payload estimate never decides.
 *     Without a real usage in the context the guard passes through rather
 *     than guess.
 *   - An above-ceiling request throws before any socket: zero fetches, zero
 *     retries. The thrown message matches an `isContextOverflow` pattern so
 *     pi-core skips its retryable-error path and runs its one
 *     compact-and-retry recovery — old turns summarized, recent context
 *     preserved verbatim — and matches nothing in
 *     `isRetryableAssistantError` (no bare 5xx digits, no "unavailable", no
 *     "rate limit", no "timed out").
 *   - The payload passes through UNCHANGED — the guard measures and throws,
 *     it never trims. Context ownership stays with pi.
 *   - The ceiling is relative to the model's own `contextWindow`: a model
 *     without a window is passed through untouched (the guard never guesses
 *     metadata). `defaultContextWindow` covers wrapper chains that pass a
 *     windowless placeholder model.
 */

import type { AssistantMessage, ProviderStreams } from "@earendil-works/pi-ai";
import { isObject } from "./value-utils.ts";

/** The hard maximum: the whole window, whatever configuration asks for. */
export const MAX_QDIV0_COMPACT_THRESHOLD_PCT = 100;

/** Env override read once per wrap, documented in the README. */
export const QDIV0_COMPACT_THRESHOLD_PCT_ENV = "QDIV0_COMPACT_THRESHOLD_PCT";

/** The sidecar `error_type` this guard's error maps to. */
export const CONTEXT_CEILING_ERROR_TYPE = "context_ceiling";

/** There is no default ceiling: the guard is off until configured (owner order 2026-12-17). */
export const DEFAULT_QDIV0_COMPACT_THRESHOLD_PCT = null;

/**
 * Resolution order: explicit option → env (when parseable) → disabled.
 * A positive option or env clamps to [1, 100]; anything else disables the
 * guard rather than guessing. An explicit `thresholdPct: 0` is a deliberate
 * disable that outranks the env — it never falls through.
 */
export function resolveCompactThresholdPct(options: { thresholdPct?: number } = {}): number | null {
	if (typeof options.thresholdPct === "number" && Number.isFinite(options.thresholdPct)) {
		if (options.thresholdPct <= 0) return DEFAULT_QDIV0_COMPACT_THRESHOLD_PCT;
		return Math.min(Math.trunc(options.thresholdPct), MAX_QDIV0_COMPACT_THRESHOLD_PCT);
	}
	const raw = process.env[QDIV0_COMPACT_THRESHOLD_PCT_ENV];
	if (raw !== undefined && raw !== "") {
		const parsed = parseCompactThresholdPct(raw);
		if (parsed !== null) return parsed;
	}
	return DEFAULT_QDIV0_COMPACT_THRESHOLD_PCT;
}

/** Parse one threshold string: a positive number truncated to an integer, 1..100; else null (disabled). */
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

/** An estimated trailing-message token count, for callers that want the breakdown. */
export interface RealContextTokenDetail {
	realTokens: number;
	trailingTokens: number;
}

/** Rough trailing-message size: text/thinking/tool-call chars at 4 chars/token (pi's own estimateTokens ratio). */
function estimateTrailingTokens(message: unknown): number {
	if (!isObject(message)) return 0;
	const m = message as {
		role?: unknown;
		content?: unknown;
		toolCall?: unknown;
		toolName?: unknown;
		arguments?: unknown;
	};
	let chars = 0;
	if (typeof m.content === "string") {
		chars = m.content.length;
	} else if (Array.isArray(m.content)) {
		for (const block of m.content) {
			if (!isObject(block)) continue;
			const b = block as { type?: unknown; text?: unknown; thinking?: unknown; arguments?: unknown; name?: unknown };
			if (typeof b.text === "string") chars += b.text.length;
			if (typeof b.thinking === "string") chars += b.thinking.length;
			if (typeof b.name === "string") chars += b.name.length;
			if (b.arguments !== undefined) {
				try {
					chars += JSON.stringify(b.arguments)?.length ?? 0;
				} catch {
					// non-serializable arguments contribute nothing to the estimate
				}
			}
		}
	}
	if (typeof m.role === "string" && m.role === "toolResult") {
		chars += typeof m.toolName === "string" ? m.toolName.length : 0;
	}
	return Math.ceil(chars / 4);
}

/**
 * The context share pi itself reports: `totalTokens` when the provider sent
 * one, else `input + output + cacheRead + cacheWrite` (pi-core's
 * `calculateContextTokens` shape). 0 when unusable.
 */
export function contextTokensFromUsage(
	usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number } | undefined,
): number {
	if (!isObject(usage)) return 0;
	const u = usage as {
		input?: unknown;
		output?: unknown;
		cacheRead?: unknown;
		cacheWrite?: unknown;
		totalTokens?: unknown;
	};
	const total = typeof u.totalTokens === "number" ? u.totalTokens : undefined;
	if (typeof total === "number" && Number.isFinite(total) && total > 0) return total;
	const sum = [u.input, u.output, u.cacheRead, u.cacheWrite].reduce(
		(acc: number, v) => acc + (typeof v === "number" && Number.isFinite(v) ? v : 0),
		0,
	);
	return sum > 0 ? sum : 0;
}

/**
 * REAL context tokens for the streamed context: the usage of the NEWEST
 * usage-bearing assistant message (zero-usage terminals — errored turns — do
 * not shadow an earlier real reading), plus an estimate of only the trailing
 * messages after it. Returns null when no message carries a positive usage:
 * the guard never fabricates a number.
 */
export function realContextTokens(context: { messages?: unknown } | undefined): number | null;
export function realContextTokens(
	context: { messages?: unknown } | undefined,
	options: { detail: true },
): RealContextTokenDetail | null;
export function realContextTokens(
	context: { messages?: unknown } | undefined,
	options?: { detail?: boolean },
): number | RealContextTokenDetail | null {
	const messages =
		isObject(context) && Array.isArray((context as { messages?: unknown }).messages)
			? (context as { messages: unknown[] }).messages
			: [];
	let realTokens: number | null = null;
	let trailingIndex = messages.length;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!isObject(message) || (message as { role?: unknown }).role !== "assistant") continue;
		const usage = (message as { usage?: unknown }).usage;
		const tokens = contextTokensFromUsage(usage as never);
		if (tokens > 0) {
			realTokens = tokens;
			trailingIndex = i;
			break;
		}
	}
	const detail = options?.detail === true;
	if (realTokens === null) return detail ? null : null;
	let trailingTokens = 0;
	for (let i = trailingIndex + 1; i < messages.length; i++) {
		trailingTokens += estimateTrailingTokens(messages[i]);
	}
	const total = realTokens + trailingTokens;
	return detail ? { realTokens, trailingTokens } : total;
}

/**
 * The terminal, overflow-worded error message. The phrasing is verified
 * against pi-ai's pattern lists (see the test suite): it matches the
 * overflow pattern pi-ai and pi-core key compaction on, and matches nothing
 * in the retryable pattern list — pi must compact, never blind-retry.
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
	/** Ceiling percentage of the context window. Default: disabled (null). */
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
 * Install the ceiling guard on an api. Without a configured threshold the
 * returned wrapper is a pure pass-through (the owner's 2026-12-17 order:
 * the guard exists, but is never on by default). When configured, the guard
 * wraps `onPayload` — the same tap the strict sanitizer, platform features
 * and request-size guard use — so an above-ceiling request never reaches
 * `retryProviderRequest`, never opens a socket and never enters any retry
 * loop. The measured token count is the REAL gateway-reported usage of the
 * streamed context's newest usage-bearing turn plus trailing messages, never
 * the chars/3.47 whole-payload estimate. The caller's own `onPayload` is
 * preserved and chained AFTER the guard's measurement; the payload and the
 * context pass through UNCHANGED.
 */
export function withContextCeilingGuard(
	api: ProviderStreams,
	options: ContextCeilingGuardOptions = {},
): ProviderStreams {
	const thresholdPct = resolveCompactThresholdPct(options);
	const defaultContextWindow = options.defaultContextWindow;

	// OFF by default: a pure pass-through, by construction indistinguishable
	// from the unguarded api.
	if (thresholdPct === null) {
		return api;
	}

	const guardPayload = <TOpts extends object | undefined>(
		streamOptions: TOpts,
		model: unknown,
		context: unknown,
	): TOpts => {
		const opts = { ...((streamOptions ?? {}) as Record<string, unknown>) };
		const userOnPayload = opts.onPayload;
		opts.onPayload = (payload: unknown, streamModel: unknown): unknown => {
			const window =
				effectiveContextWindow(streamModel, undefined) ?? effectiveContextWindow(model, defaultContextWindow);
			const ceiling = contextCeilingTokens(window, thresholdPct);
			if (ceiling !== null) {
				const realTokens = realContextTokens(context as { messages?: unknown });
				if (realTokens !== null && realTokens > ceiling) {
					throw new ContextCeilingError(realTokens, ceiling);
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
		stream: (model, context, streamOptions) => api.stream(model, context, guardPayload(streamOptions, model, context)),
		streamSimple: (model, context, streamOptions) =>
			api.streamSimple(model, context, guardPayload(streamOptions, model, context)),
	};
}
