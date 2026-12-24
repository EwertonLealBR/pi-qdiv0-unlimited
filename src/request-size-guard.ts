/**
 * Request-size guard — the deterministic-503 fix (issue #79, owner-diagnosed
 * 2026-12-10).
 *
 * Root cause (measured against the live gateway with a repro script): QDivZero
 * answers oversized `/chat/completions` payloads with a deterministic HTTP 503
 * ("503 · Service unavailable | Valendra" HTML page) — 5.25 MB → 503 in ~5 s,
 * 1.5–4.5 MB → 200. pi-ai's `retryProviderRequest` retries every 5xx, and the
 * owner's settings amplify that (agent 200 × provider 50 × 5 s base delay), so
 * one too-big paste wedges the session on `isStreaming: true` for hours. The
 * sidecar corroborates it: real attempts with `payload_bytes` 6,080,189, two
 * 503s, no third attempt and no terminal record — the retry chain was still
 * spinning.
 *
 * The guard measures the fully serialized request payload — AFTER the strict
 * sanitizer and the platform-feature extensions, i.e. the exact bytes that
 * would hit the wire — and throws `RequestSizeLimitError` before the OpenAI
 * client is even constructed. The throw happens inside pi-ai's openai-
 * completions `try` block (`options?.onPayload?.(params, model)` runs before
 * `retryProviderRequest`), so the error becomes a terminal `error` event with
 * ZERO fetch calls and ZERO retries: the SDK is built with `maxRetries: 0` and
 * the error never enters the retry helper.
 *
 * The message wording is load-bearing: it must NOT match pi-ai's
 * `RETRYABLE_PROVIDER_ERROR_PATTERN` (no status codes, no "timed out", no
 * "unavailable", no "rate limit"…), nor the `retry delay` phrasing of
 * `validateServerRetryDelayMs`, nor any `isContextOverflow` pattern (pi would
 * enter compaction-retry instead of stopping). The verified-safe phrasing
 * names the actual failure — request bytes — and the actual remedy — compact
 * or truncate. Byte counts are contiguous digit runs (never a bare 5xx code)
 * and the spill path sanitizes every digit run of the session label, so no
 * filename segment can ever read as a retryable status.
 *
 * Spillover: when the oversize is dominated by ONE user text message, that
 * text is written verbatim to `<workspace>/.qdiv0/spill/<label>-<hash>.log`
 * (tmp fallback) BEFORE the throw, and the error carries both the path and the
 * pointer text that would replace the message — so the content is never lost
 * and can be consumed with ranged reads (`rg`, offset-limited `Read`). The
 * file name hashes the text (sha-256, 10 hex chars): a repeat turn spilling
 * the same message reuses the file instead of growing the disk. Spilling is
 * best-effort — a failed spill only drops the path from the error, which
 * still fails fast.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isObject } from "./value-utils.ts";
import type { ProviderStreams } from "@earendil-works/pi-ai";

/** Default request-size threshold: 4.5 MB, safely under the measured ~5 MB gateway limit. */
export const DEFAULT_QDIV0_MAX_REQUEST_BYTES = 4_500_000;

/** Env override read once per wrap, documented in the README. */
export const QDIV0_MAX_REQUEST_BYTES_ENV = "QDIV0_MAX_REQUEST_BYTES";

/** The error type recorded in evidence sidecars and error rows. */
export const REQUEST_SIZE_LIMIT_ERROR_TYPE = "request_size_limit";

/** Resolution order: explicit option → env (when finite and ≥ 0) → default. */

/**
 * The terminal, non-retryable error message. The phrasing is verified against
 * pi-ai 1.9.0's retry and overflow pattern lists (see the test suite): a
 * status-number prefix would be fatal — the retryable pattern matches bare
 * 5xx codes and pi-ai's `formatProviderError` prepends statuses — so the
 * message speaks of bytes, never of statuses.
 */
export function requestSizeLimitErrorMessage(
	payloadBytes: number,
	limitBytes: number,
	spill?: SpillResult | null,
): string {
	const base =
		`request ${REQUEST_SIZE_LIMIT_MARKER} (${payloadBytes} bytes > ${limitBytes}). ` +
		"Compact or truncate the request; blind retries always fail at this size.";
	if (!spill) return base;
	return (
		`request ${REQUEST_SIZE_LIMIT_MARKER} (${payloadBytes} bytes > ${limitBytes}). ` +
		`The largest user message (${spill.bytes} bytes) was preserved at ${spill.path} — ` +
		"read it in ranges when its content matters. " +
		"Compact or truncate the request; blind retries always fail at this size."
	);
}

/** True when a terminal error message is this package's size-limit signal. */
export function isRequestSizeLimitMessage(message: string | undefined | null): boolean {
	return typeof message === "string" && message.includes(REQUEST_SIZE_LIMIT_MARKER);
}

/** Thrown before any network I/O; terminal by wording (see the module header). */
export class RequestSizeLimitError extends Error {
	readonly payloadBytes: number;
	readonly limitBytes: number;
	/** The sidecar `error_type` this error maps to. */
	readonly errorType = REQUEST_SIZE_LIMIT_ERROR_TYPE;
	/** Spill path when the dominant user message was preserved, null otherwise. */
	readonly spillPath: string | null;
	/** The pointer text that replaces the spilled message in a recovered request. */
	readonly pointerMessage: string | null;

	constructor(payloadBytes: number, limitBytes: number, spill?: SpillResult | null) {
		super(requestSizeLimitErrorMessage(payloadBytes, limitBytes, spill));
		this.name = "RequestSizeLimitError";
		this.payloadBytes = payloadBytes;
		this.limitBytes = limitBytes;
		this.spillPath = spill?.path ?? null;
		this.pointerMessage = spill?.pointerMessage ?? null;
	}
}

/** The marker every size-limit error message carries (the sidecar recognizer). */
const REQUEST_SIZE_LIMIT_MARKER = "exceeds QDivZero gateway limit";

/**
 * The text marker left in place of every pruned tool-result image (see
 * `pruneToolResultMedia`). Byte-light (no digit run that could read as a 5xx
 * status) and self-explanatory to the model reading the trimmed history.
 */
export const WITHOUT_MEDIA_LIMIT_MARKER =
	"[image removed from this tool result: the media was already delivered in the turn that read it and the request size limit requires pruning old media from history]";
export function resolveMaxRequestBytes(options: { maxBytes?: number } = {}): number {
	if (options.maxBytes !== undefined) return options.maxBytes;
	const raw = process.env[QDIV0_MAX_REQUEST_BYTES_ENV];
	if (raw !== undefined && raw !== "") {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed >= 0) return parsed;
	}
	return DEFAULT_QDIV0_MAX_REQUEST_BYTES;
}

/** The utf8 byte length of the serialized payload, or null when unserializable. */
function measurePayloadBytes(payload: unknown): number | null {
	try {
		return Buffer.byteLength(JSON.stringify(payload) ?? "", "utf8");
	} catch {
		return null;
	}
}

/**
 * Where spill files live by default: `<workspace>/.qdiv0/spill/` (the owner's
 * prescribed location; process.cwd() is pi's workspace for extensions). A dir
 * that cannot be created falls back to the OS temp dir at spill time.
 */
export function defaultSpillDir(): string {
	return join(process.cwd(), ".qdiv0", "spill");
}

export interface SpillResult {
	/** Absolute file path, null when the spill could not be written. */
	path: string | null;
	/** Byte size of the preserved text. */
	bytes: number;
	/** The pointer text that replaces the message (names the path when spilled). */
	pointerMessage: string;
}

/**
 * Session-id label for a spill file name. Every digit run of 3+ digits is
 * collapsed to "n": a label segment like "-503-" would otherwise surface in
 * the error message and match pi-ai's bare-5xx retryable pattern. Timestamps
 * and hashes stay untouched (contiguous runs can never read as a status).
 */
function spillLabel(sessionId: string | undefined): string {
	const raw = sessionId && sessionId.trim().length > 0 ? sessionId.trim() : "session";
	const sanitized = raw
		.slice(0, 80)
		.replace(/[^\w.-]/g, "_")
		.replace(/[0-9]{3,}/g, "n");
	return sanitized.length > 0 ? sanitized : "session";
}

/**
 * Oversize spill for one user message (issue #79): write the text verbatim and
 * return the pointer that replaces it in a recovered request. Never throws —
 * a failed spill downgrades to a pointer without a path, and the turn still
 * fails fast with the size error. The file name hashes the text, so a repeat
 * spill of the same content reuses the existing file (flag "wx" + EEXIST
 * reuse) instead of rewriting megabytes every turn.
 */
export function spillOversizeUserMessage(
	text: string,
	sessionId: string | undefined,
	dir: string = defaultSpillDir(),
): SpillResult {
	const bytes = Buffer.byteLength(text, "utf8");
	const hash = createHash("sha256").update(text).digest("hex").slice(0, 10);
	let path: string | null = null;
	try {
		mkdirSync(dir, { recursive: true });
		path = join(dir, `${spillLabel(sessionId)}-${hash}.log`);
		try {
			writeFileSync(path, text, { encoding: "utf8", flag: "wx" });
		} catch {
			// EEXIST with the same content hash is a reuse, not a failure; anything
			// else (or a missing file after the throw) downgrades to no path.
			if (!existsSync(path)) path = null;
		}
	} catch {
		path = null;
	}
	const pointerMessage =
		path === null
			? `[oversized message removed: ${bytes} bytes; the text could not be spilled to disk. ` +
				"Compact or truncate the request; the QDivZero gateway limit is fixed.]"
			: `[oversized message truncated from the request: ${bytes} bytes; the full text was preserved at ${path}. ` +
				"Read it in ranges (rg / offset-limited reads) when the content matters; " +
				"this request must stay under the QDivZero gateway limit.]";
	return { path, bytes, pointerMessage };
}

/**
 * The largest user TEXT message of the payload, when it dominates the oversize
 * (its bytes alone are at least half the limit) — the only case where spilling
 * one message plausibly explains the size and preserving it verbatim is worth
 * a file. Returns null for payloads whose oversize comes from many messages,
 * system content or tool schemas: there the error message is the remedy.
 */
function findDominantUserText(payload: unknown, limitBytes: number): { text: string } | null {
	if (!isObject(payload)) return null;
	const messages = payload.messages;
	if (!Array.isArray(messages)) return null;
	let dominant: string | null = null;
	for (const message of messages) {
		if (!isObject(message) || message.role !== "user") continue;
		const content = message.content;
		if (typeof content !== "string") continue;
		if (content.length > (dominant?.length ?? 0)) dominant = content;
	}
	if (dominant === null) return null;
	if (Buffer.byteLength(dominant, "utf8") < limitBytes / 2) return null;
	return { text: dominant };
}

/**
 * The payload with every `image_url` content part of every `tool` role message
 * replaced by the pruning marker text, rebuilt into a fresh object (the input
 * is never mutated — pi reuses its context between turns). Returns the
 * original reference untouched when nothing was pruned.
 *
 * Only `tool` messages lose media. The measured wedge (PI WEB sessions
 * 01a2a8d1/01a2a8b0, 2026-12-24) is generated media the model already read as
 * a tool result; a user-attached image is direct user content and survives.
 * Double mapping — the pi shape (`content[]` with `type:"image"`) AND the
 * OpenAI wire shape (`type:"image_url"`) — because the guard sits after
 * pi-ai's translation on the real chain but sees both in tests.
 */
export function pruneToolResultMedia(payload: unknown): unknown {
	if (!isObject(payload) || !Array.isArray(payload.messages)) return payload;
	let changed = false;
	const messages = payload.messages.map((message: unknown) => {
		if (!isObject(message) || (message as { role?: unknown }).role !== "tool") return message;
		const content = (message as { content?: unknown }).content;
		let parts: Array<Record<string, unknown>> | null = null;
		if (Array.isArray(content)) {
			parts = content.map((part: unknown) => {
				if (!isObject(part)) return part as Record<string, unknown>;
				const type = (part as { type?: unknown }).type;
				if (type === "image" || type === "image_url") {
					changed = true;
					return { type: "text", text: WITHOUT_MEDIA_LIMIT_MARKER };
				}
				return part as Record<string, unknown>;
			});
		}
		return changed && parts ? { ...(message as Record<string, unknown>), content: parts } : message;
	});
	return changed ? { ...(payload as Record<string, unknown>), messages } : payload;
}

/**
 * Install the size guard on an api. The guard wraps `onPayload` — the hook
 * pi-ai calls with the final request params right before `retryProviderRequest`
 * — so an oversize request never reaches the OpenAI client, never opens a
 * socket, and never enters the retry loop.
 *
 * The caller's own `onPayload` is preserved and chained AFTER the guard: the
 * guard measures what the caller is about to send. An oversize throw skips the
 * caller's hook by design — there is nothing left to send. The measured
 * payload object is passed through UNCHANGED (never re-serialized), so key
 * order and reference identity survive for the rest of the chain.
 *
 * The session id for spill names rides the stream options' own `sessionId`
 * (pi-ai forwards it for cache routing); an explicit option overrides it.
 */
export function withRequestSizeGuard(
	api: ProviderStreams,
	options: { maxBytes?: number; sessionId?: string; spillDir?: string } = {},
): ProviderStreams {
	const limitBytes = resolveMaxRequestBytes(options);
	const spillDir = options.spillDir ?? defaultSpillDir();
	const guardPayload = <TOptions extends object | undefined>(streamOptions: TOptions): TOptions => {
		const opts = { ...((streamOptions ?? {}) as Record<string, unknown>) };
		const sessionId =
			options.sessionId ??
			(typeof opts.sessionId === "string" && opts.sessionId.length > 0 ? opts.sessionId : undefined);
		const userOnPayload = opts.onPayload;
		opts.onPayload = async (payload: unknown, model: unknown) => {
			let working = payload;
			const measured = measurePayloadBytes(working);
			if (measured !== null && measured > limitBytes) {
				// First remedy BEFORE any spill or terminal throw: prune tool-result
				// media (images the model already received and answered) and
				// re-measure. The smallest `tool` message rides along: the overflow
				// is the media pile, not the text the model reads.
				const pruned = pruneToolResultMedia(working);
				if (pruned !== working) {
					const prunedBytes = measurePayloadBytes(pruned);
					if (prunedBytes !== null && prunedBytes <= limitBytes) {
						working = pruned;
						if (typeof userOnPayload === "function") {
							return (userOnPayload as (p: unknown, m: unknown) => unknown)(working, model);
						}
						return working;
					}
					working = pruned;
				}
			}
			const measuredFinal = measurePayloadBytes(working);
			if (measuredFinal !== null && measuredFinal > limitBytes) {
				const dominant = findDominantUserText(working, limitBytes);
				const spill = dominant ? spillOversizeUserMessage(dominant.text, sessionId, spillDir) : null;
				throw new RequestSizeLimitError(measuredFinal, limitBytes, spill);
			}
			if (typeof userOnPayload === "function") {
				return (userOnPayload as (p: unknown, m: unknown) => unknown)(working, model);
			}
			return working;
		};
		return opts as TOptions;
	};

	return {
		...api,
		stream: (model, context, streamOptions) => api.stream(model, context, guardPayload(streamOptions)),
		streamSimple: (model, context, streamOptions) => api.streamSimple(model, context, guardPayload(streamOptions)),
	};
}
