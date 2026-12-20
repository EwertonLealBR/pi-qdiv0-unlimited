/**
 * In-process admission layer (issue #6).
 * https://github.com/gtrabanco/pi-qdiv0-unlimited/issues/6
 *
 * The measured 429 bursts are not concurrency: 429s arrive after ~48–63 POSTs
 * in the previous 60 s (traffic peak 70/min), p50 in-flight = 0. The gateway
 * throttles per-minute per API key. This wrapper sits at the provider boundary
 * (inside the HTTP attempt tap, outside the over-context classifier) and owns
 * an exact 60 s sliding window per API-key fingerprint:
 *
 *   - `off` — true passthrough (no wait, no sidecar row);
 *   - `shadow` (default) — counts every POST, never waits, computes what a
 *     real queue would have waited, classifies every 429 (throttle vs quota)
 *     and records bounded evidence in `qdiv0-admission-shadow.jsonl`;
 *   - `enforce` — a bounded FIFO wait per key postpones a POST when the window
 *     is full; expiry throws `AdmissionTimeoutError` BEFORE any fetch (no
 *     gateway request spent, no fake 429). A real 429 still reaches the caller
 *     untouched and its measured `Retry-After` feeds the window.
 *
 * Contract: postpone, never hide. No hidden retries, no credential rotation,
 * no response rewriting. Every real wait is recorded as `admission_wait_ms`
 * on the #49 attempt record via a non-enumerable metadata symbol carried on
 * the fetch init. Unknown 429s are treated as throttle (the issue's default)
 * while the bounded gateway text is stored for calibration.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ProviderStreams } from "@earendil-works/pi-ai";
import { createBoundedJsonlSink } from "./jsonl-sink.ts";
import { loadQdiv0Config, type AdmissionFileConfig, type AdmissionMode } from "./qdiv0-config.ts";
import { QDIV0_API_KEY_ENV } from "./api-key.ts";
import { isObject } from "./value-utils.ts";

export const QDIV0_ADMISSION_MODE_ENV = "QDIV0_ADMISSION_MODE";
export const QDIV0_ADMISSION_RPM_ENV = "QDIV0_ADMISSION_RPM";
export const QDIV0_ADMISSION_MAX_WAIT_MS_ENV = "QDIV0_ADMISSION_MAX_WAIT_MS";
export const QDIV0_ADMISSION_MAX_QUEUED_ENV = "QDIV0_ADMISSION_MAX_QUEUED";

export const ADMISSION_MODE_VALUES: readonly AdmissionMode[] = ["off", "shadow", "enforce"];

/** Recommended default from the issue: zero request risk, data from day one. */
export const DEFAULT_ADMISSION_MODE: AdmissionMode = "shadow";
/** Provisional threshold named by the issue (~60 rpm); shadow calibrates the real one. */
export const DEFAULT_ADMISSION_RPM = 60;
export const DEFAULT_ADMISSION_MAX_WAIT_MS = 30_000;
export const DEFAULT_ADMISSION_MAX_QUEUED = 32;
export const DEFAULT_ADMISSION_WINDOW_MS = 60_000;

/** Sidecar file inside pi's agent dir. */
export const ADMISSION_SHADOW_FILE = "qdiv0-admission-shadow.jsonl";
export const ADMISSION_MAX_LINES = 20_000;

/** Bounded gateway-text read for calibration evidence. */
const RATE_LIMIT_BODY_MAX_BYTES = 8_192;
const RATE_LIMIT_BODY_READ_TIMEOUT_MS = 2_000;
const MESSAGE_EXCERPT_MAX_CHARS = 320;
/** Retry-After values above this are not the short per-minute throttle signal. */
const THROTTLE_RETRY_AFTER_MAX_MS = 120_000;

export interface ResolvedAdmissionConfig {
	mode: AdmissionMode;
	rpm: number;
	maxWaitMs: number;
	maxQueued: number;
}

export interface AdmissionResolveOptions {
	mode?: AdmissionMode;
	rpm?: number;
	maxWaitMs?: number;
	maxQueued?: number;
	/** Override config-file resolution (tests / embedders). */
	fileConfig?: AdmissionFileConfig | (() => AdmissionFileConfig | undefined);
}

export class AdmissionConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AdmissionConfigError";
	}
}

const ADMISSION_TIMEOUT_MARKER = "withheld by QDivZero admission";

/** Terminal, non-retryable wording (verified against pi-ai's retry/overflow patterns). */
export function admissionTimeoutMessage(
	reason: "max_wait" | "queue_full",
	waitedMs: number,
	maxWaitMs: number,
): string {
	const why = reason === "queue_full" ? "queue capacity" : "queue wait budget";
	return (
		`request ${ADMISSION_TIMEOUT_MARKER} before any network I/O ` +
		`(${why} spent: waited ${Math.max(0, Math.round(waitedMs))} ms, budget ${Math.max(0, Math.round(maxWaitMs))} ms). ` +
		"No gateway response exists for this turn."
	);
}

export function isAdmissionTimeoutMessage(message: string | undefined | null): boolean {
	return typeof message === "string" && message.includes(ADMISSION_TIMEOUT_MARKER);
}

export class AdmissionTimeoutError extends Error {
	readonly errorType = "admission_timeout";
	readonly reason: "max_wait" | "queue_full";
	readonly waitedMs: number;
	readonly maxWaitMs: number;

	constructor(reason: "max_wait" | "queue_full", waitedMs: number, maxWaitMs: number) {
		super(admissionTimeoutMessage(reason, waitedMs, maxWaitMs));
		this.name = "AdmissionTimeoutError";
		this.reason = reason;
		this.waitedMs = waitedMs;
		this.maxWaitMs = maxWaitMs;
	}
}

// ── Config resolution (fail-loud) ─────────────────────────────────────────

function parseMode(value: string, source: string): AdmissionMode {
	const normalized = value.trim().toLowerCase();
	if ((ADMISSION_MODE_VALUES as readonly string[]).includes(normalized)) return normalized as AdmissionMode;
	throw new AdmissionConfigError(
		`${source} must be one of ${ADMISSION_MODE_VALUES.join(" | ")} (got ${JSON.stringify(value)}).`,
	);
}

function parseIntValue(value: number | string, source: string, options: { allowZero: boolean }): number {
	const numeric = typeof value === "number" ? value : Number(value.trim());
	const valid =
		Number.isFinite(numeric) &&
		Number.isInteger(numeric) &&
		(options.allowZero ? numeric >= 0 : numeric > 0) &&
		(typeof value !== "string" || value.trim().length > 0);
	if (!valid) {
		const expectation = options.allowZero ? "a non-negative integer" : "a positive integer";
		throw new AdmissionConfigError(`${source} must be ${expectation} (got ${JSON.stringify(value)}).`);
	}
	return numeric;
}

function readAdmissionFileConfig(): AdmissionFileConfig | undefined {
	try {
		return loadQdiv0Config(process.cwd(), getAgentDir()).config?.admission;
	} catch {
		return undefined;
	}
}

/**
 * Resolve admission configuration with precedence explicit option > env > config
 * file > default. Invalid values are fail-loud: an env var or explicit option
 * that is present and malformed throws `AdmissionConfigError`, never falls
 * back silently.
 */
export function resolveAdmissionConfig(
	options: AdmissionResolveOptions = {},
	env: Record<string, string | undefined> = process.env,
	fileConfig: AdmissionFileConfig | undefined = readAdmissionFileConfig(),
): ResolvedAdmissionConfig {
	const file = fileConfig ?? {};
	const pickMode = (): AdmissionMode => {
		if (options.mode !== undefined) return parseMode(options.mode, "admission.mode");
		const raw = env[QDIV0_ADMISSION_MODE_ENV];
		if (raw !== undefined) return parseMode(raw, QDIV0_ADMISSION_MODE_ENV);
		if (file.mode !== undefined) return parseMode(file.mode, "admission.mode");
		return DEFAULT_ADMISSION_MODE;
	};
	const pickInt = (
		option: number | undefined,
		envName: string,
		fileValue: number | undefined,
		fallback: number,
		allowZero: boolean,
	): number => {
		if (option !== undefined) return parseIntValue(option, "admission option", { allowZero });
		const raw = env[envName];
		if (raw !== undefined) return parseIntValue(raw, envName, { allowZero });
		if (fileValue !== undefined) return parseIntValue(fileValue, "admission config", { allowZero });
		return fallback;
	};
	return {
		mode: pickMode(),
		rpm: pickInt(options.rpm, QDIV0_ADMISSION_RPM_ENV, file.rpm, DEFAULT_ADMISSION_RPM, false),
		maxWaitMs: pickInt(
			options.maxWaitMs,
			QDIV0_ADMISSION_MAX_WAIT_MS_ENV,
			file.maxWaitMs,
			DEFAULT_ADMISSION_MAX_WAIT_MS,
			true,
		),
		maxQueued: pickInt(
			options.maxQueued,
			QDIV0_ADMISSION_MAX_QUEUED_ENV,
			file.maxQueued,
			DEFAULT_ADMISSION_MAX_QUEUED,
			true,
		),
	};
}

// ── Key fingerprint ──────────────────────────────────────────────────────

/** Stable truncated SHA-256 of the API key; never stores or emits the key. */
export function fingerprintApiKey(apiKey: string | undefined | null): string {
	const material = typeof apiKey === "string" && apiKey.length > 0 ? apiKey : "anonymous";
	return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

function headerLookup(headers: unknown, wanted: string): string | null {
	if (!headers) return null;
	const wantedLower = wanted.toLowerCase();
	if (typeof Headers !== "undefined" && headers instanceof Headers) {
		const value = headers.get(wanted);
		return value !== null && value.length > 0 ? value : null;
	}
	if (Array.isArray(headers)) {
		for (const pair of headers) {
			if (!Array.isArray(pair) || pair.length < 2) continue;
			if (String(pair[0]).toLowerCase() === wantedLower) return String(pair[1]);
		}
		return null;
	}
	if (typeof headers === "object") {
		for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
			if (name.toLowerCase() !== wantedLower) continue;
			if (typeof value === "string" && value.length > 0) return value;
		}
	}
	return null;
}

function resolveApiKey(
	options: Record<string, unknown> | undefined,
	init: RequestInit | undefined,
): string | undefined {
	const fromOptions = typeof options?.apiKey === "string" && options.apiKey.length > 0 ? options.apiKey : undefined;
	if (fromOptions) return fromOptions;
	for (const headers of [init?.headers, options?.headers]) {
		const auth = headerLookup(headers, "authorization");
		if (auth) {
			const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
			return match?.[1] ?? auth.trim();
		}
		const xKey = headerLookup(headers, "x-api-key");
		if (xKey) return xKey;
	}
	return process.env[QDIV0_API_KEY_ENV] || undefined;
}

// ── 429 classification ───────────────────────────────────────────────────

export interface RateLimitClassification {
	kind: "throttle" | "quota";
	classifiedBy: "headers" | "text" | "default";
	retryAfterMs: number | null;
	retryAfterRaw: string | null;
	xShouldRetry: string | null;
	errorType: string | null;
	errorCode: string | null;
	messageExcerpt: string | null;
}

export interface RateLimitInput {
	status?: number;
	headers: Headers | Record<string, string> | readonly string[][];
	bodyText?: string;
	nowMs?: number;
}

function normalizeHeaders(headers: RateLimitInput["headers"]): Record<string, string> {
	const out: Record<string, string> = {};
	const add = (name: string, value: unknown): void => {
		if (typeof value !== "string") return;
		out[name.trim().toLowerCase()] = value;
	};
	if (typeof Headers !== "undefined" && headers instanceof Headers) {
		headers.forEach((value, name) => add(name, value));
	} else if (Array.isArray(headers)) {
		for (const pair of headers) {
			if (Array.isArray(pair) && pair.length >= 2) add(String(pair[0]), String(pair[1]));
		}
	} else if (typeof headers === "object" && headers !== null) {
		for (const [name, value] of Object.entries(headers as Record<string, unknown>)) add(name, value);
	}
	return out;
}

function parseRetryAfter(headers: Record<string, string>, nowMs: number): { ms: number | null; raw: string | null } {
	const msRaw = headers["retry-after-ms"];
	if (msRaw !== undefined && msRaw.trim().length > 0) {
		const ms = Number(msRaw);
		if (Number.isFinite(ms) && ms >= 0) return { ms: Math.round(ms), raw: msRaw };
	}
	const raw = headers["retry-after"];
	if (raw !== undefined && raw.trim().length > 0) {
		const seconds = Number(raw);
		if (Number.isFinite(seconds) && seconds >= 0) return { ms: Math.round(seconds * 1000), raw };
		const parsed = Date.parse(raw);
		if (Number.isFinite(parsed)) return { ms: Math.max(0, parsed - nowMs), raw };
	}
	const reset = headers["ratelimit-reset"] ?? headers["rate-limit-reset"] ?? headers["x-ratelimit-reset"];
	if (reset !== undefined && reset.trim().length > 0) {
		const seconds = Number(reset);
		if (Number.isFinite(seconds) && seconds >= 0) return { ms: Math.round(seconds * 1000), raw: reset };
	}
	return { ms: null, raw: null };
}

function parseBodyFields(bodyText: string): {
	message: string | null;
	errorType: string | null;
	errorCode: string | null;
} {
	const trimmed = bodyText.trim();
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		parsed = undefined;
	}
	let message: string | null = null;
	let errorType: string | null = null;
	let errorCode: string | null = null;
	if (isObject(parsed)) {
		const inner = isObject(parsed.error) ? parsed.error : parsed;
		if (typeof inner.message === "string" && inner.message.length > 0) message = inner.message;
		if (typeof inner.type === "string" && inner.type.length > 0) errorType = inner.type;
		if (typeof inner.code === "string" && inner.code.length > 0) errorCode = inner.code;
	}
	if (message === null && trimmed.length > 0) message = trimmed;
	return {
		message: message === null ? null : message.slice(0, MESSAGE_EXCERPT_MAX_CHARS),
		errorType,
		errorCode,
	};
}

const QUOTA_PATTERN =
	/quota|credit|billing|payment|insufficient|balance|allowance|subscription|monthly|exhaust|agotad|cr[eé]dito|cuota|saldo|facturaci/i;
const THROTTLE_PATTERN =
	/rate.?limit|too many requests|\brpm\b|per minute|requests? per|throttl|retry shortly|slow down|burst|try again later/i;

function headersSignalQuota(headers: Record<string, string>): boolean {
	for (const [name, value] of Object.entries(headers)) {
		if (!/quota|credit|billing|balance|allowance/.test(name)) continue;
		const normalized = value.trim().toLowerCase();
		if (normalized === "0" || /exceed|exhaust|insufficient|depleted|none|false|empty/.test(normalized)) return true;
		const numeric = Number(normalized);
		if (Number.isFinite(numeric) && numeric <= 0) return true;
	}
	return false;
}

function headersSignalThrottle(headers: Record<string, string>, retryAfterMs: number | null): boolean {
	if (retryAfterMs !== null && retryAfterMs <= THROTTLE_RETRY_AFTER_MAX_MS) return true;
	for (const name of Object.keys(headers)) {
		if (name.includes("ratelimit") || name.includes("rate-limit")) return true;
	}
	return false;
}

/**
 * Deterministic 429 classifier: explicit quota/credit/billing headers and quota
 * wording first, then transient Retry-After / rate_limit-* headers and
 * throttle wording, and anything unclassifiable defaults to `throttle` (S13)
 * with its bounded text recorded for calibration.
 */
export function classifyRateLimit(input: RateLimitInput, nowMsInput?: number): RateLimitClassification {
	const headers = normalizeHeaders(input.headers);
	const nowMs = nowMsInput ?? input.nowMs ?? Date.now();
	const retryAfter = parseRetryAfter(headers, nowMs);
	const xShouldRetry = headers["x-should-retry"] ?? null;
	const fields = parseBodyFields(input.bodyText ?? "");
	const combined = [fields.message, fields.errorType, fields.errorCode].filter(Boolean).join(" ");

	if (headersSignalQuota(headers)) {
		return {
			kind: "quota",
			classifiedBy: "headers",
			retryAfterMs: retryAfter.ms,
			retryAfterRaw: retryAfter.raw,
			xShouldRetry,
			errorType: fields.errorType,
			errorCode: fields.errorCode,
			messageExcerpt: fields.message,
		};
	}
	if (QUOTA_PATTERN.test(combined)) {
		return {
			kind: "quota",
			classifiedBy: "text",
			retryAfterMs: retryAfter.ms,
			retryAfterRaw: retryAfter.raw,
			xShouldRetry,
			errorType: fields.errorType,
			errorCode: fields.errorCode,
			messageExcerpt: fields.message,
		};
	}
	if (headersSignalThrottle(headers, retryAfter.ms)) {
		return {
			kind: "throttle",
			classifiedBy: "headers",
			retryAfterMs: retryAfter.ms,
			retryAfterRaw: retryAfter.raw,
			xShouldRetry,
			errorType: fields.errorType,
			errorCode: fields.errorCode,
			messageExcerpt: fields.message,
		};
	}
	if (THROTTLE_PATTERN.test(combined)) {
		return {
			kind: "throttle",
			classifiedBy: "text",
			retryAfterMs: retryAfter.ms,
			retryAfterRaw: retryAfter.raw,
			xShouldRetry,
			errorType: fields.errorType,
			errorCode: fields.errorCode,
			messageExcerpt: fields.message,
		};
	}
	return {
		kind: "throttle",
		classifiedBy: "default",
		retryAfterMs: retryAfter.ms,
		retryAfterRaw: retryAfter.raw,
		xShouldRetry,
		errorType: fields.errorType,
		errorCode: fields.errorCode,
		messageExcerpt: fields.message,
	};
}

// ── Evidence records & bounded sidecar ────────────────────────────────────

export interface AdmissionDecisionRecord {
	kind: "decision";
	timestamp: string;
	mode: AdmissionMode;
	key_fingerprint: string;
	model: string | null;
	window_count_60s: number;
	rpm: number;
	would_wait: boolean;
	would_wait_ms: number;
	waited_ms: number;
	outcome: "admitted" | "timeout" | "aborted";
	timeout_reason?: "max_wait" | "queue_full";
}

export interface AdmissionRateLimitRecord {
	kind: "rate_limited";
	timestamp: string;
	mode: AdmissionMode;
	key_fingerprint: string;
	model: string | null;
	status: 429;
	classification: "throttle" | "quota";
	classified_by: "headers" | "text" | "default";
	would_wait: boolean;
	would_wait_ms: number;
	waited_ms: number;
	non_wait_correct: boolean;
	x_should_retry: string | null;
	retry_after_ms: number | null;
	retry_after_raw: string | null;
	error_type: string | null;
	error_code: string | null;
	message_excerpt: string | null;
	window_count_60s: number;
	rpm: number;
}

export type AdmissionRecord = AdmissionDecisionRecord | AdmissionRateLimitRecord;

export interface AdmissionSink {
	record(record: AdmissionRecord): void;
}

export function defaultAdmissionSidecarPath(): string {
	return join(getAgentDir(), ADMISSION_SHADOW_FILE);
}

export function createAdmissionFileSink(filePath?: string, options: { maxLines?: number } = {}): AdmissionSink {
	return createBoundedJsonlSink({
		resolvePath: () => filePath ?? defaultAdmissionSidecarPath(),
		maxLines: options.maxLines ?? ADMISSION_MAX_LINES,
		warn: (error) =>
			console.warn(
				`[pi-qdiv0-unlimited] could not persist admission evidence (${error instanceof Error ? error.message : String(error)}); streams continue.`,
			),
	});
}

function isDecisionRecord(entry: Record<string, unknown>): entry is Record<string, unknown> & AdmissionDecisionRecord {
	return (
		typeof entry.timestamp === "string" &&
		typeof entry.mode === "string" &&
		(entry.mode === "shadow" || entry.mode === "enforce" || entry.mode === "off") &&
		typeof entry.key_fingerprint === "string" &&
		typeof entry.would_wait === "boolean" &&
		typeof entry.would_wait_ms === "number" &&
		typeof entry.waited_ms === "number" &&
		(entry.outcome === "admitted" || entry.outcome === "timeout" || entry.outcome === "aborted")
	);
}

function isRateLimitRecord(
	entry: Record<string, unknown>,
): entry is Record<string, unknown> & AdmissionRateLimitRecord {
	return (
		typeof entry.timestamp === "string" &&
		typeof entry.mode === "string" &&
		(entry.mode === "shadow" || entry.mode === "enforce" || entry.mode === "off") &&
		typeof entry.key_fingerprint === "string" &&
		entry.status === 429 &&
		(entry.classification === "throttle" || entry.classification === "quota")
	);
}

/** Read the admission sidecar; malformed or incomplete rows are skipped. */
export function readAdmissionRecords(filePath?: string): AdmissionRecord[] {
	const records: AdmissionRecord[] = [];
	try {
		const path = filePath ?? defaultAdmissionSidecarPath();
		if (!existsSync(path)) return records;
		for (const line of readFileSync(path, "utf8").split("\n")) {
			if (line.trim().length === 0) continue;
			try {
				const entry = JSON.parse(line) as unknown;
				if (!isObject(entry)) continue;
				if (entry.kind === "decision" && isDecisionRecord(entry)) {
					records.push(entry as unknown as AdmissionDecisionRecord);
				} else if (entry.kind === "rate_limited" && isRateLimitRecord(entry)) {
					records.push(entry as unknown as AdmissionRateLimitRecord);
				}
			} catch {
				// A corrupted line must not break the collector.
			}
		}
	} catch {
		// Unreadable sidecar = no evidence, never a crash.
	}
	return records;
}

// ── Attempt metadata shared with the #49 tap ──────────────────────────────

export const ADMISSION_ATTEMPT_META = Symbol("qdiv0.admission.attempt");

export interface AdmissionAttemptMeta {
	wait_ms: number;
	mode: AdmissionMode;
}

export function readAdmissionAttemptMeta(init: unknown): AdmissionAttemptMeta | undefined {
	if (!isObject(init)) return undefined;
	const meta = (init as Record<symbol, unknown>)[ADMISSION_ATTEMPT_META];
	if (!isObject(meta)) return undefined;
	if (typeof meta.wait_ms !== "number" || typeof meta.mode !== "string") return undefined;
	return { wait_ms: meta.wait_ms, mode: meta.mode as AdmissionMode };
}

function withAdmissionMeta(init: RequestInit | undefined, meta: AdmissionAttemptMeta): RequestInit {
	const next: Record<string, unknown> =
		init && typeof init === "object" && !(typeof Request !== "undefined" && init instanceof Request)
			? { ...(init as Record<string, unknown>) }
			: {};
	Object.defineProperty(next, ADMISSION_ATTEMPT_META, {
		value: meta,
		enumerable: false,
		configurable: true,
	});
	return next as RequestInit;
}

// ── Sliding window + FIFO queue ───────────────────────────────────────────

interface AdmissionCredentialsSnapshot {
	mode: AdmissionMode;
	rpm: number;
	maxWaitMs: number;
	maxQueued: number;
	windowMs: number;
}

interface Waiter {
	arrivedAt: number;
	deadline: number;
	model: string | null;
	keyFingerprint: string;
	initialWindowCount: number;
	initialWouldWaitMs: number;
	resolve: (result: { waitedMs: number; wouldWait: boolean; wouldWaitMs: number; windowCount: number }) => void;
	reject: (error: unknown) => void;
	record: (outcome: "admitted" | "timeout" | "aborted", waitedMs: number, reason?: "max_wait" | "queue_full") => void;
	signal?: AbortSignal;
	onAbort?: () => void;
}

interface KeyState {
	starts: number[];
	blockedUntil: number;
	queue: Waiter[];
	timer: unknown | null;
	cfg: AdmissionCredentialsSnapshot | null;
}

function pruneStarts(state: KeyState, nowMs: number, windowMs: number): void {
	while (state.starts.length > 0 && state.starts[0]! <= nowMs - windowMs) state.starts.shift();
}

function computeWaitMs(state: KeyState, nowMs: number, cfg: AdmissionCredentialsSnapshot): number {
	pruneStarts(state, nowMs, cfg.windowMs);
	let wait = 0;
	if (state.starts.length >= cfg.rpm) {
		const openingStart = state.starts[state.starts.length - cfg.rpm]!;
		wait = Math.max(wait, openingStart + cfg.windowMs - nowMs);
	}
	if (state.blockedUntil > nowMs) wait = Math.max(wait, state.blockedUntil - nowMs);
	return Math.max(0, wait);
}

function abortError(): Error {
	const error = new Error("Request aborted");
	error.name = "AbortError";
	return error;
}

// ── Wrapper ──────────────────────────────────────────────────────────────

export interface AdmissionOptions extends AdmissionResolveOptions {
	/** Injectable clock for deterministic tests (default Date.now). */
	now?: () => number;
	/** Injectable timers for deterministic tests. */
	setTimeout?: (fn: () => void, ms: number) => unknown;
	clearTimeout?: (handle: unknown) => void;
	/** Window length override (default 60 s; tests use short windows). */
	windowMs?: number;
	/** Evidence sink (default: bounded agent-dir JSONL file). */
	sink?: AdmissionSink;
}

/**
 * Wrap an api with the admission layer. Explicit `mode: "off"` returns the
 * same api object (pure passthrough); env/config `off` is handled per request.
 */
export function withAdmission(api: ProviderStreams, options: AdmissionOptions = {}): ProviderStreams {
	// Fail loud on a malformed admission env at provider construction time.
	resolveAdmissionConfig(options);
	if (options.mode === "off") return api;

	const sink = options.sink ?? createAdmissionFileSink();
	const now = options.now ?? (() => Date.now());
	const setTimer = options.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms) as unknown);
	const clearTimer =
		options.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
	const windowMs = options.windowMs ?? DEFAULT_ADMISSION_WINDOW_MS;
	if (!Number.isFinite(windowMs) || windowMs <= 0) {
		throw new AdmissionConfigError(`admission windowMs must be a positive number (got ${JSON.stringify(windowMs)}).`);
	}

	const states = new Map<string, KeyState>();
	const defaultFileConfig = options.fileConfig ?? readAdmissionFileConfig;

	const configForRequest = (): ResolvedAdmissionConfig => {
		const configured = typeof defaultFileConfig === "function" ? defaultFileConfig() : defaultFileConfig;
		return resolveAdmissionConfig(options, process.env, configured);
	};

	const stateFor = (fingerprint: string): KeyState => {
		let state = states.get(fingerprint);
		if (!state) {
			state = { starts: [], blockedUntil: 0, queue: [], timer: null, cfg: null };
			states.set(fingerprint, state);
		}
		return state;
	};

	const recordSafely = (record: AdmissionRecord): void => {
		try {
			sink.record(record);
		} catch {
			// Evidence capture is best-effort; never break the turn.
		}
	};

	const decisionRecord = (
		mode: AdmissionMode,
		keyFingerprint: string,
		model: string | null,
		cfg: AdmissionCredentialsSnapshot,
		windowCount: number,
		wouldWaitMs: number,
		waitedMs: number,
		outcome: AdmissionDecisionRecord["outcome"],
		timeoutReason?: "max_wait" | "queue_full",
	): AdmissionDecisionRecord => ({
		kind: "decision",
		timestamp: new Date(now()).toISOString(),
		mode,
		key_fingerprint: keyFingerprint,
		model,
		window_count_60s: windowCount,
		rpm: cfg.rpm,
		would_wait: wouldWaitMs > 0,
		would_wait_ms: wouldWaitMs,
		waited_ms: waitedMs,
		outcome,
		...(timeoutReason ? { timeout_reason: timeoutReason } : {}),
	});

	const finishWaiter = (
		state: KeyState,
		cfg: AdmissionCredentialsSnapshot,
		waiter: Waiter,
		outcome: "admitted" | "timeout" | "aborted",
	): void => {
		if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener("abort", waiter.onAbort);
		const nowMs = now();
		const waitedMs = Math.max(0, nowMs - waiter.arrivedAt);
		if (outcome === "admitted") {
			state.starts.push(nowMs);
			waiter.record(outcome, waitedMs);
			waiter.resolve({
				waitedMs,
				wouldWait: waiter.initialWouldWaitMs > 0,
				wouldWaitMs: waiter.initialWouldWaitMs,
				windowCount: waiter.initialWindowCount,
			});
			return;
		}
		const reason: "max_wait" = "max_wait";
		waiter.record(outcome, waitedMs, reason);
		waiter.reject(new AdmissionTimeoutError(reason, waitedMs, cfg.maxWaitMs));
	};

	const scheduleDrain = (keyFingerprint: string, state: KeyState): void => {
		if (state.timer !== null) {
			clearTimer(state.timer);
			state.timer = null;
		}
		const cfg = state.cfg;
		if (!cfg || state.queue.length === 0) return;
		const nowMs = now();
		pruneStarts(state, nowMs, cfg.windowMs);

		// Expire waiters past their deadline (the timeout row is evidence too).
		// Strict `<` here: a boundary-expired head (deadline == now) still belongs
		// to the admit loop below, which owns capacity admission for it (E-6-01).
		while (state.queue.length > 0 && state.queue[0]!.deadline < nowMs) {
			const expired = state.queue.shift()!;
			finishWaiter(state, cfg, expired, "timeout");
		}

		// Admit as many queued requests as capacity allows, FIFO.
		while (state.queue.length > 0) {
			const head = state.queue[0]!;
			const capacity = state.starts.length < cfg.rpm && nowMs >= state.blockedUntil;
			if (!capacity) break;
			// Strict `<`: admitting at deadline == now is on time (still inside the
			// budget), so a capacity-slot opened at the exact boundary instant is
			// spent on the head instead of surfacing a spurious timeout (E-6-01).
			if (head.deadline < nowMs) {
				state.queue.shift();
				finishWaiter(state, cfg, head, "timeout");
				continue;
			}
			state.queue.shift();
			finishWaiter(state, cfg, head, "admitted");
		}

		// Boundary-inclusive `<=` sweep: a head refused by capacity at the exact
		// deadline instant has no future slot to wait for — the admit loop's
		// strict check lets it survive this tick, so this pass is what resolves
		// it as a timeout instead of parking it until the next arm (E-6-01).
		while (state.queue.length > 0 && state.queue[0]!.deadline <= nowMs) {
			const expired = state.queue.shift()!;
			finishWaiter(state, cfg, expired, "timeout");
		}

		if (state.queue.length === 0) return;
		const head = state.queue[0]!;
		let nextAt = nowMs;
		if (state.starts.length >= cfg.rpm) {
			const openingStart = state.starts[state.starts.length - cfg.rpm]!;
			nextAt = Math.max(nextAt, openingStart + cfg.windowMs);
		}
		if (state.blockedUntil > nowMs) nextAt = Math.max(nextAt, state.blockedUntil);
		nextAt = Math.min(nextAt, head.deadline);
		const delay = Math.max(0, nextAt - nowMs);
		state.timer = setTimer(() => {
			state.timer = null;
			scheduleDrain(keyFingerprint, state);
		}, delay);
	};

	const observeRateLimit = async (
		response: Response,
		cfg: ResolvedAdmissionConfig,
		fingerprint: string,
		model: string | null,
		decision: { waitedMs: number; wouldWait: boolean; wouldWaitMs: number; windowCount: number },
		state: KeyState,
	): Promise<void> => {
		const bodyText = await readResponseTextBounded(response);
		const classification = classifyRateLimit({ status: response.status, headers: response.headers, bodyText }, now());
		const observedAt = now();
		const nonWaitCorrect = classification.kind === "quota" ? true : !decision.wouldWait;
		recordSafely({
			kind: "rate_limited",
			timestamp: new Date(observedAt).toISOString(),
			mode: cfg.mode,
			key_fingerprint: fingerprint,
			model,
			status: 429,
			classification: classification.kind,
			classified_by: classification.classifiedBy,
			would_wait: decision.wouldWait,
			would_wait_ms: decision.wouldWaitMs,
			waited_ms: decision.waitedMs,
			non_wait_correct: nonWaitCorrect,
			x_should_retry: classification.xShouldRetry,
			retry_after_ms: classification.retryAfterMs,
			retry_after_raw: classification.retryAfterRaw,
			error_type: classification.errorType,
			error_code: classification.errorCode,
			message_excerpt: classification.messageExcerpt,
			window_count_60s: decision.windowCount,
			rpm: cfg.rpm,
		});
		if (
			cfg.mode === "enforce" &&
			classification.kind === "throttle" &&
			classification.retryAfterMs !== null &&
			classification.retryAfterMs > 0
		) {
			state.blockedUntil = Math.max(state.blockedUntil, observedAt + classification.retryAfterMs);
			if (state.queue.length > 0) scheduleDrain(fingerprint, state);
		}
	};

	const admit = async (
		cfg: ResolvedAdmissionConfig,
		state: KeyState,
		fingerprint: string,
		model: string | null,
		signal: AbortSignal | undefined,
	): Promise<{ waitedMs: number; wouldWait: boolean; wouldWaitMs: number; windowCount: number }> => {
		const snapshot: AdmissionCredentialsSnapshot = { ...cfg, windowMs };
		state.cfg = snapshot;
		const arrival = now();
		pruneStarts(state, arrival, windowMs);
		const windowCount = state.starts.length;
		const wouldWaitMs = computeWaitMs(state, arrival, snapshot);

		if (cfg.mode === "shadow") {
			state.starts.push(arrival);
			recordSafely(decisionRecord(cfg.mode, fingerprint, model, snapshot, windowCount, wouldWaitMs, 0, "admitted"));
			return { waitedMs: 0, wouldWait: wouldWaitMs > 0, wouldWaitMs, windowCount };
		}

		// enforce
		if (wouldWaitMs <= 0 && state.queue.length === 0) {
			state.starts.push(arrival);
			recordSafely(decisionRecord(cfg.mode, fingerprint, model, snapshot, windowCount, 0, 0, "admitted"));
			return { waitedMs: 0, wouldWait: false, wouldWaitMs: 0, windowCount };
		}
		if (state.queue.length >= cfg.maxQueued) {
			recordSafely(
				decisionRecord(cfg.mode, fingerprint, model, snapshot, windowCount, wouldWaitMs, 0, "timeout", "queue_full"),
			);
			throw new AdmissionTimeoutError("queue_full", 0, cfg.maxWaitMs);
		}
		if (signal?.aborted) throw abortError();

		return new Promise((resolve, reject) => {
			const waiter: Waiter = {
				arrivedAt: arrival,
				deadline: arrival + cfg.maxWaitMs,
				model,
				keyFingerprint: fingerprint,
				initialWindowCount: windowCount,
				initialWouldWaitMs: wouldWaitMs,
				resolve,
				reject,
				record: (outcome, waitedMs, reason) => {
					recordSafely(
						decisionRecord(cfg.mode, fingerprint, model, snapshot, windowCount, wouldWaitMs, waitedMs, outcome, reason),
					);
				},
				signal,
			};
			if (signal) {
				const onAbort = (): void => {
					const index = state.queue.indexOf(waiter);
					if (index < 0) return;
					state.queue.splice(index, 1);
					finishWaiterWithAbort(state, snapshot, waiter);
					scheduleDrain(fingerprint, state);
				};
				waiter.onAbort = onAbort;
				signal.addEventListener("abort", onAbort, { once: true });
			}
			state.queue.push(waiter);
			scheduleDrain(fingerprint, state);
		});
	};

	const finishWaiterWithAbort = (state: KeyState, cfg: AdmissionCredentialsSnapshot, waiter: Waiter): void => {
		void state;
		if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener("abort", waiter.onAbort);
		const waitedMs = Math.max(0, now() - waiter.arrivedAt);
		waiter.record("aborted", waitedMs);
		void cfg;
		waiter.reject(abortError());
	};

	const wrapStream = <T extends object | undefined>(
		run: (model: unknown, context: unknown, streamOptions: T) => ReturnType<ProviderStreams["stream"]>,
		model: unknown,
		context: unknown,
		streamOptions: T,
	): ReturnType<ProviderStreams["stream"]> => {
		const cfg = configForRequest();
		if (cfg.mode === "off") return run(model, context, streamOptions);
		const opts = { ...((streamOptions ?? {}) as Record<string, unknown>) };
		const innerFetch = (opts.fetch as typeof fetch | undefined) ?? globalThis.fetch;
		const modelId = isObject(model) && typeof model.id === "string" ? model.id : null;

		opts.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const key = resolveApiKey(opts, init);
			const fingerprint = fingerprintApiKey(key);
			const state = stateFor(fingerprint);
			const signal = init?.signal ?? (opts.signal instanceof AbortSignal ? (opts.signal as AbortSignal) : undefined);
			const decision = await admit(cfg, state, fingerprint, modelId, signal);
			const initWithMeta = withAdmissionMeta(init ?? undefined, {
				wait_ms: Math.round(decision.waitedMs),
				mode: cfg.mode,
			});
			const response = await innerFetch(input, initWithMeta);
			if (response.status === 429) {
				await observeRateLimit(response, cfg, fingerprint, modelId, decision, state);
			}
			return response;
		}) as typeof fetch;

		return run(model, context, opts as T);
	};

	return {
		...api,
		stream: (model, context, streamOptions) =>
			wrapStream((m, c, o) => api.stream(m as never, c as never, o as never), model, context, streamOptions),
		streamSimple: (model, context, streamOptions) =>
			wrapStream((m, c, o) => api.streamSimple(m as never, c as never, o as never), model, context, streamOptions),
	};
}

/** Time-bounded, size-bounded clone read so a 429 body can never hang the caller. */
async function readResponseTextBounded(response: Response): Promise<string> {
	const body = response.clone().body;
	if (!body) return "";
	let text = "";
	let bytes = 0;
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const deadline =
			RATE_LIMIT_BODY_READ_TIMEOUT_MS > 0
				? new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error("body-read-bound")), RATE_LIMIT_BODY_READ_TIMEOUT_MS);
						timer.unref?.();
					})
				: undefined;
		for (;;) {
			const step = reader.read();
			const { done, value } = (deadline ? await Promise.race([step, deadline]) : await step) as {
				done: boolean;
				value?: Uint8Array;
			};
			if (done) break;
			if (value) {
				bytes += value.byteLength;
				text += decoder.decode(value, { stream: true });
			}
			if (bytes >= RATE_LIMIT_BODY_MAX_BYTES) {
				void reader.cancel().catch(() => undefined);
				break;
			}
		}
		if (bytes < RATE_LIMIT_BODY_MAX_BYTES) text += decoder.decode();
		return text;
	} catch {
		return text;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
