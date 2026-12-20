/**
 * ACCEPTANCE TESTS — issue #6
 * In-process admission layer at the provider boundary: exact per-key 60 s
 * sliding window, shadow counting (no behavior change), enforce FIFO bounded
 * wait, throttle/quota 429 classification, admission_timeout before spending
 * the request, admission_wait_ms in the #49 attempt record, settings and
 * /qdiv0-debug evidence.
 *
 * RED-first corpus for issue #6 (O1–O17). The module does not exist on the
 * baseline tree, so every case fails before the implementation.
 *
 * https://github.com/gtrabanco/pi-qdiv0-unlimited/issues/6
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, ProviderStreams } from "@earendil-works/pi-ai";
import { isRetryableAssistantError, normalizeContext } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";

import {
	ADMISSION_SHADOW_FILE,
	AdmissionConfigError,
	AdmissionTimeoutError,
	DEFAULT_ADMISSION_MAX_QUEUED,
	DEFAULT_ADMISSION_MAX_WAIT_MS,
	DEFAULT_ADMISSION_MODE,
	DEFAULT_ADMISSION_RPM,
	QDIV0_ADMISSION_MAX_QUEUED_ENV,
	QDIV0_ADMISSION_MAX_WAIT_MS_ENV,
	QDIV0_ADMISSION_MODE_ENV,
	QDIV0_ADMISSION_RPM_ENV,
	classifyRateLimit,
	createAdmissionFileSink,
	fingerprintApiKey,
	isAdmissionTimeoutMessage,
	readAdmissionRecords,
	resolveAdmissionConfig,
	withAdmission,
	type AdmissionDecisionRecord,
	type AdmissionRecord,
	type AdmissionSink,
} from "../src/admission.ts";
import {
	HTTP_ATTEMPTS_FILE,
	withHttpAttemptCapture,
	type HttpAttemptEntry,
	type HttpAttemptSink,
} from "../src/http-attempts.ts";
import { buildDebugReport, renderDebugReport } from "../src/debug-report.ts";
import { parseQdiv0Config } from "../src/qdiv0-config.ts";
import { writeSetting } from "../src/settings-command.ts";
import { createQdiv0CompatibleProvider } from "../src/provider-factory.ts";
import { QDIV0_PROVIDER } from "../src/providers.ts";

const BASE_MS = Date.parse("2026-12-20T12:00:00.000Z");
const NOW = new Date(BASE_MS);

let scratchDirs: string[] = [];
function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "qdiv0-admission-"));
	scratchDirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
	scratchDirs = [];
	for (const key of [
		QDIV0_ADMISSION_MODE_ENV,
		QDIV0_ADMISSION_RPM_ENV,
		QDIV0_ADMISSION_MAX_WAIT_MS_ENV,
		QDIV0_ADMISSION_MAX_QUEUED_ENV,
	]) {
		delete process.env[key];
	}
});

// ── Harness ───────────────────────────────────────────────────────────────

interface Timer {
	id: number;
	at: number;
	fn: () => void;
}

/** Deterministic clock + timers for the sliding window and FIFO waits. */
class FakeTimers {
	elapsed = 0;
	nextId = 1;
	timers: Timer[] = [];

	now = (): number => BASE_MS + this.elapsed;

	setTimeout = (fn: () => void, ms: number): unknown => {
		const timer: Timer = { id: this.nextId++, at: this.elapsed + Math.max(0, ms), fn };
		this.timers.push(timer);
		return timer.id;
	};

	clearTimeout = (id: unknown): void => {
		this.timers = this.timers.filter((timer) => timer.id !== id);
	};

	async advance(ms: number): Promise<void> {
		const target = this.elapsed + ms;
		for (;;) {
			const due = this.timers.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
			if (!due) break;
			this.timers = this.timers.filter((timer) => timer !== due);
			this.elapsed = due.at;
			due.fn();
			for (let i = 0; i < 12; i += 1) await Promise.resolve();
		}
		this.elapsed = target;
		for (let i = 0; i < 12; i += 1) await Promise.resolve();
	}
}

function message(model: string, text = "ok"): AssistantMessage {
	return {
		role: "assistant",
		provider: "qdiv0",
		api: "openai-completions",
		model,
		responseId: "chatcmpl-ok",
		content: [{ type: "text", text }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: NOW.getTime(),
	} as AssistantMessage;
}

function errorMessage(model: string, error: unknown): AssistantMessage {
	return {
		...message(model),
		content: [],
		stopReason: "error",
		errorMessage: error instanceof Error ? error.message : String(error),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	} as AssistantMessage;
}

/** A fake openai-completions api: one fetch per stream, hooks untouched by pi-ai. */
function fetchApi(options: { catchErrors?: boolean } = {}): ProviderStreams {
	const run = async (modelId: string, streamOptions: Record<string, unknown> | undefined) => {
		const fetchImpl = streamOptions?.fetch as typeof fetch | undefined;
		if (!fetchImpl) throw new Error("missing injected fetch");
		try {
			const response = await fetchImpl("https://api.qdiv0.com/v1/chat/completions", {
				method: "POST",
				body: JSON.stringify({ model: modelId }),
				...(streamOptions?.signal ? { signal: streamOptions.signal as AbortSignal } : {}),
			});
			if (response.status >= 400) {
				throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
			}
			return message(modelId);
		} catch (error) {
			if (options.catchErrors) return errorMessage(modelId, error);
			throw error;
		}
	};
	const wrap = (model: { id?: string }, streamOptions: unknown) => {
		const runResult = run(model?.id ?? "unknown", streamOptions as Record<string, unknown> | undefined);
		return {
			[Symbol.asyncIterator]: async function* () {
				yield { type: "done", reason: "stop", message: await runResult };
			},
			result: () => runResult,
		} as never;
	};
	return {
		stream: (model: never, _context: never, streamOptions?: never) => wrap(model, streamOptions),
		streamSimple: (model: never, _context: never, streamOptions?: never) => wrap(model, streamOptions),
	} as unknown as ProviderStreams;
}

async function send(
	api: ProviderStreams,
	fetchImpl: typeof fetch,
	model = "qwen3.6",
	options: Record<string, unknown> = {},
): Promise<Awaited<ReturnType<ReturnType<ProviderStreams["stream"]>["result"]>>> {
	return api.stream({ id: model } as never, { messages: [] } as never, { fetch: fetchImpl, ...options }).result();
}

function okFetch(model?: string): typeof fetch {
	return (async () =>
		new Response(JSON.stringify({ model: model ?? "ok" }), {
			status: 200,
			headers: { "content-type": "application/json" },
		})) as unknown as typeof fetch;
}

function rateLimitResponse(status = 429, headers: Record<string, string> = {}, body: unknown = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function memorySink(): { sink: AdmissionSink; records: AdmissionRecord[] } {
	const records: AdmissionRecord[] = [];
	return { records, sink: { record: (record) => records.push(record) } };
}

function decisionRecord(overrides: Partial<AdmissionDecisionRecord> = {}): AdmissionDecisionRecord {
	return {
		kind: "decision",
		timestamp: "2026-12-20T10:00:00.000Z",
		mode: "shadow",
		key_fingerprint: "0123456789abcdef",
		model: "qwen3.6",
		window_count_60s: 0,
		rpm: 60,
		would_wait: false,
		would_wait_ms: 0,
		waited_ms: 0,
		outcome: "admitted",
		...overrides,
	};
}

// ── Config & off switch ───────────────────────────────────────────────────

describe("issue #6 — config & off-switch (O1, C1)", () => {
	test("defaults are shadow / 60 rpm / 30000 ms / 32", () => {
		expect(DEFAULT_ADMISSION_MODE).toBe("shadow");
		expect(DEFAULT_ADMISSION_RPM).toBe(60);
		expect(DEFAULT_ADMISSION_MAX_WAIT_MS).toBe(30_000);
		expect(DEFAULT_ADMISSION_MAX_QUEUED).toBe(32);
		const resolved = resolveAdmissionConfig({}, {}, {});
		expect(resolved).toMatchObject({
			mode: "shadow",
			rpm: 60,
			maxWaitMs: 30_000,
			maxQueued: 32,
		});
	});

	test("env overrides file values; explicit options win over env", () => {
		const resolved = resolveAdmissionConfig(
			{},
			{ QDIV0_ADMISSION_MODE: "enforce", QDIV0_ADMISSION_RPM: "70" },
			{ mode: "off", rpm: 10, maxWaitMs: 5_000, maxQueued: 4 },
		);
		expect(resolved).toMatchObject({ mode: "enforce", rpm: 70, maxWaitMs: 5_000, maxQueued: 4 });
		const explicit = resolveAdmissionConfig({ mode: "shadow", rpm: 12 }, { QDIV0_ADMISSION_RPM: "70" }, {});
		expect(explicit).toMatchObject({ mode: "shadow", rpm: 12 });
	});

	test("invalid admission env vars fail loud with the variable and expected values", () => {
		expect(() => resolveAdmissionConfig({}, { QDIV0_ADMISSION_MODE: "sometimes" }, {})).toThrow(AdmissionConfigError);
		expect(() => resolveAdmissionConfig({}, { QDIV0_ADMISSION_MODE: "sometimes" }, {})).toThrow(/QDIV0_ADMISSION_MODE/);
		expect(() => resolveAdmissionConfig({}, { QDIV0_ADMISSION_RPM: "abc" }, {})).toThrow(AdmissionConfigError);
		expect(() => resolveAdmissionConfig({}, { QDIV0_ADMISSION_RPM: "0" }, {})).toThrow(/QDIV0_ADMISSION_RPM/);
		expect(() => resolveAdmissionConfig({}, { QDIV0_ADMISSION_MAX_WAIT_MS: "-1" }, {})).toThrow(AdmissionConfigError);
		expect(() => resolveAdmissionConfig({}, { QDIV0_ADMISSION_MAX_QUEUED: "1.5" }, {})).toThrow(AdmissionConfigError);
	});

	test("off is a true passthrough: no wait, no sidecar row, fetch called immediately", async () => {
		const { sink, records } = memorySink();
		const timers = new FakeTimers();
		let calls = 0;
		const inner = fetchApi();
		const off = withAdmission(inner, { mode: "off", rpm: 1 });
		expect(off).toBe(inner);
		const wrapped = withAdmission(inner, {
			mode: "off",
			rpm: 1,
			windowMs: 1_000,
			now: timers.now,
			sink,
		});
		const fetchImpl = (async () => {
			calls += 1;
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		await send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" });
		await send(wrapped, fetchImpl, "m2", { apiKey: "sk-a" });
		expect(calls).toBe(2);
		expect(records).toEqual([]);
	});
});

// ── Classification ────────────────────────────────────────────────────────

describe("issue #6 — 429 classification (O2, C2)", () => {
	test("throttle by headers with short Retry-After and IETF rate_limit headers", () => {
		const classified = classifyRateLimit({
			status: 429,
			headers: { "retry-after": "2", "ratelimit-remaining": "9", "x-should-retry": "true" },
			bodyText: "",
		});
		expect(classified.kind).toBe("throttle");
		expect(classified.classifiedBy).toBe("headers");
		expect(classified.retryAfterMs).toBe(2_000);
		expect(classified.xShouldRetry).toBe("true");
	});

	test("quota by text (even when a transient header exists)", () => {
		const classified = classifyRateLimit({
			status: 429,
			headers: { "retry-after": "1" },
			bodyText: JSON.stringify({
				error: {
					message: "Insufficient credits: monthly quota reached for this plan.",
					type: "insufficient_quota",
					code: "insufficient_quota",
				},
			}),
		});
		expect(classified.kind).toBe("quota");
		expect(classified.messageExcerpt).toContain("Insufficient credits");
		expect(classified.errorType).toBe("insufficient_quota");
	});

	test("quota by explicit quota/credit headers", () => {
		const classified = classifyRateLimit({
			status: 429,
			headers: { "x-quota-remaining": "0", "x-should-retry": "false" },
			bodyText: "",
		});
		expect(classified.kind).toBe("quota");
		expect(classified.classifiedBy).toBe("headers");
	});

	test("throttle by gateway text", () => {
		const classified = classifyRateLimit({
			status: 429,
			headers: {},
			bodyText: JSON.stringify({
				error: { message: "Rate limit reached. Please retry shortly.", type: "rate_limit_error" },
			}),
		});
		expect(classified.kind).toBe("throttle");
		expect(classified.classifiedBy).toBe("text");
	});

	test("unknown text defaults to throttle and records the bounded text for calibration", () => {
		const longText = `odd gateway refusal ${"x".repeat(600)}`;
		const classified = classifyRateLimit({ status: 429, headers: {}, bodyText: longText });
		expect(classified.kind).toBe("throttle");
		expect(classified.classifiedBy).toBe("default");
		expect(classified.messageExcerpt).toContain("odd gateway refusal");
		expect(classified.messageExcerpt!.length).toBeLessThanOrEqual(320);
	});

	test("retry-after-ms wins over retry-after and HTTP-date Retry-After parses", () => {
		const ms = classifyRateLimit({
			status: 429,
			headers: { "retry-after-ms": "750", "retry-after": "9" },
			bodyText: "",
		});
		expect(ms.retryAfterMs).toBe(750);
		const date = new Date(NOW.getTime() + 5_000).toUTCString();
		const parsed = classifyRateLimit({ status: 429, headers: { "retry-after": date }, bodyText: "" }, NOW.getTime());
		expect(parsed.retryAfterMs).toBeGreaterThanOrEqual(3_000);
		expect(parsed.retryAfterMs).toBeLessThanOrEqual(6_000);
	});

	test("api-key fingerprints are stable, distinct and never expose the key", () => {
		const a = fingerprintApiKey("sk-secret-key-a");
		const b = fingerprintApiKey("sk-secret-key-b");
		expect(a).toBe(fingerprintApiKey("sk-secret-key-a"));
		expect(a).not.toBe(b);
		expect(a).not.toContain("sk-secret-key-a");
		expect(a).toHaveLength(16);
	});
});

// ── Shadow ────────────────────────────────────────────────────────────────

describe("issue #6 — shadow phase counts only (O3, C3)", () => {
	test("each POST joins the exact 60 s window per key fingerprint; shadow never waits", async () => {
		const timers = new FakeTimers();
		const { sink, records } = memorySink();
		const wrapped = withAdmission(fetchApi(), {
			mode: "shadow",
			rpm: 2,
			windowMs: 1_000,
			now: timers.now,
			sink,
		});
		let calls = 0;
		const fetchImpl = (async () => {
			calls += 1;
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		const started = Date.now();
		await send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" });
		await send(wrapped, fetchImpl, "m2", { apiKey: "sk-a" });
		// Different key fingerprint keeps its own window.
		await send(wrapped, fetchImpl, "m3", { apiKey: "sk-b" });
		// Third POST on key A at the same instant would wait for the first slot to age out.
		await send(wrapped, fetchImpl, "m4", { apiKey: "sk-a" });
		expect(Date.now() - started).toBeLessThan(100);
		expect(calls).toBe(4);

		const decisions = records.filter((record): record is AdmissionDecisionRecord => record.kind === "decision");
		expect(decisions).toHaveLength(4);
		expect(decisions.map((row) => row.model)).toEqual(["m1", "m2", "m3", "m4"]);
		expect(decisions.map((row) => row.would_wait)).toEqual([false, false, false, true]);
		expect(decisions[3]!.would_wait_ms).toBe(1_000);
		expect(decisions[3]!.waited_ms).toBe(0);
		expect(decisions[2]!.key_fingerprint).not.toBe(decisions[3]!.key_fingerprint);
		expect(decisions[0]!.key_fingerprint).toBe(decisions[1]!.key_fingerprint);
	});

	test("the window expires exactly at windowMs and counts are exact", async () => {
		const timers = new FakeTimers();
		const { sink, records } = memorySink();
		const wrapped = withAdmission(fetchApi(), {
			mode: "shadow",
			rpm: 2,
			windowMs: 1_000,
			now: timers.now,
			sink,
		});
		const fetchImpl = okFetch();
		await send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" });
		await send(wrapped, fetchImpl, "m2", { apiKey: "sk-a" });
		await timers.advance(999);
		await send(wrapped, fetchImpl, "m3", { apiKey: "sk-a" });
		await timers.advance(1);
		await send(wrapped, fetchImpl, "m4", { apiKey: "sk-a" });
		const decisions = records.filter((record): record is AdmissionDecisionRecord => record.kind === "decision");
		expect(decisions.map((row) => row.would_wait)).toEqual([false, false, true, false]);
		expect(decisions[2]!.would_wait_ms).toBe(1);
		expect(decisions[2]!.window_count_60s).toBe(2);
	});

	test("shadow records a real 429 classification and whether not waiting was right", async () => {
		const timers = new FakeTimers();
		const { sink, records } = memorySink();
		const wrapped = withAdmission(fetchApi(), {
			mode: "shadow",
			rpm: 1,
			windowMs: 1_000,
			now: timers.now,
			sink,
		});
		let call = 0;
		const fetchImpl = (async () => {
			call += 1;
			if (call === 1) return new Response(null, { status: 200 });
			return rateLimitResponse(
				429,
				{ "retry-after": "3", "x-should-retry": "false" },
				{
					error: {
						message: "Rate limit reached. Please retry shortly.",
						type: "rate_limit_error",
						code: "rate_limit_exceeded",
					},
				},
			);
		}) as unknown as typeof fetch;
		await send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" });
		// Second POST at the same instant: shadow would have waited, got 429 throttle.
		await expect(send(wrapped, fetchImpl, "m2", { apiKey: "sk-a" })).rejects.toThrow(/HTTP 429/);

		const limited = records.filter((record) => record.kind === "rate_limited");
		expect(limited).toHaveLength(1);
		expect(limited[0]).toMatchObject({
			kind: "rate_limited",
			mode: "shadow",
			model: "m2",
			status: 429,
			classification: "throttle",
			would_wait: true,
			non_wait_correct: false,
			x_should_retry: "false",
			retry_after_ms: 3_000,
		});
		expect((limited[0] as { message_excerpt: string }).message_excerpt).toContain("Rate limit reached");
	});

	test("a quota 429 in shadow is recorded as quota and not waiting is the right decision", async () => {
		const timers = new FakeTimers();
		const { sink, records } = memorySink();
		const wrapped = withAdmission(fetchApi(), {
			mode: "shadow",
			rpm: 10,
			windowMs: 1_000,
			now: timers.now,
			sink,
		});
		const fetchImpl = (async () =>
			rateLimitResponse(
				429,
				{},
				{
					error: { message: "Monthly quota exhausted: insufficient credits", code: "insufficient_quota" },
				},
			)) as unknown as typeof fetch;
		await expect(send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" })).rejects.toThrow(/HTTP 429/);
		const limited = records.filter((record) => record.kind === "rate_limited");
		expect(limited).toHaveLength(1);
		expect(limited[0]).toMatchObject({
			classification: "quota",
			non_wait_correct: true,
		});
	});
});

// ── Enforce ───────────────────────────────────────────────────────────────

describe("issue #6 — enforce queue (O5, O8, C5, C7, C8)", () => {
	test("admitted requests pass immediately; a full window waits for the slot and then exits", async () => {
		const timers = new FakeTimers();
		const { sink, records } = memorySink();
		const wrapped = withAdmission(fetchApi(), {
			mode: "enforce",
			rpm: 1,
			windowMs: 100,
			maxWaitMs: 1_000,
			maxQueued: 2,
			now: timers.now,
			setTimeout: timers.setTimeout,
			clearTimeout: timers.clearTimeout,
			sink,
		});
		const calls: string[] = [];
		const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as { model: string };
			calls.push(body.model);
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;

		await send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" });
		const second = send(wrapped, fetchImpl, "m2", { apiKey: "sk-a" });
		await Promise.resolve();
		expect(calls).toEqual(["m1"]);
		expect(timers.timers.length).toBeGreaterThan(0);
		await timers.advance(100);
		await second;
		expect(calls).toEqual(["m1", "m2"]);

		const decisions = records.filter((record): record is AdmissionDecisionRecord => record.kind === "decision");
		expect(decisions).toHaveLength(2);
		expect(decisions[1]).toMatchObject({
			mode: "enforce",
			model: "m2",
			would_wait: true,
			waited_ms: 100,
			outcome: "admitted",
		});
	});

	test("FIFO order: two queued requests leave in arrival order", async () => {
		const timers = new FakeTimers();
		const { sink } = memorySink();
		const wrapped = withAdmission(fetchApi(), {
			mode: "enforce",
			rpm: 1,
			windowMs: 100,
			maxWaitMs: 1_000,
			maxQueued: 3,
			now: timers.now,
			setTimeout: timers.setTimeout,
			clearTimeout: timers.clearTimeout,
			sink,
		});
		const calls: string[] = [];
		const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
			calls.push((JSON.parse(String(init?.body)) as { model: string }).model);
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		await send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" });
		const second = send(wrapped, fetchImpl, "m2", { apiKey: "sk-a" });
		await Promise.resolve();
		const third = send(wrapped, fetchImpl, "m3", { apiKey: "sk-a" });
		await Promise.resolve();
		await timers.advance(100);
		await second;
		await timers.advance(100);
		await third;
		expect(calls).toEqual(["m1", "m2", "m3"]);
	});

	test("enforce timeout withholds the request before any fetch and writes a timeout row", async () => {
		const timers = new FakeTimers();
		const { sink, records } = memorySink();
		const wrapped = withAdmission(fetchApi(), {
			mode: "enforce",
			rpm: 1,
			windowMs: 1_000,
			maxWaitMs: 50,
			maxQueued: 2,
			now: timers.now,
			setTimeout: timers.setTimeout,
			clearTimeout: timers.clearTimeout,
			sink,
		});
		const calls: string[] = [];
		const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
			calls.push((JSON.parse(String(init?.body)) as { model: string }).model);
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		await send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" });
		const second = send(wrapped, fetchImpl, "m2", { apiKey: "sk-a" });
		await Promise.resolve();
		expect(calls).toEqual(["m1"]);
		await timers.advance(50);
		let thrown: unknown;
		try {
			await second;
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(AdmissionTimeoutError);
		expect((thrown as AdmissionTimeoutError).errorType).toBe("admission_timeout");
		expect(calls).toEqual(["m1"]);
		const timeoutRow = records.find(
			(record) => record.kind === "decision" && (record as AdmissionDecisionRecord).outcome === "timeout",
		) as AdmissionDecisionRecord | undefined;
		expect(timeoutRow).toBeDefined();
		expect(timeoutRow).toMatchObject({ mode: "enforce", model: "m2", outcome: "timeout", timeout_reason: "max_wait" });
	});

	test("queue full refuses immediately with admission_timeout and no fetch", async () => {
		const timers = new FakeTimers();
		const { sink, records } = memorySink();
		const wrapped = withAdmission(fetchApi(), {
			mode: "enforce",
			rpm: 1,
			windowMs: 1_000,
			maxWaitMs: 2_000,
			maxQueued: 1,
			now: timers.now,
			setTimeout: timers.setTimeout,
			clearTimeout: timers.clearTimeout,
			sink,
		});
		const calls: string[] = [];
		const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
			calls.push((JSON.parse(String(init?.body)) as { model: string }).model);
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		await send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" });
		const second = send(wrapped, fetchImpl, "m2", { apiKey: "sk-a" });
		await Promise.resolve();
		let thirdError: unknown;
		try {
			await send(wrapped, fetchImpl, "m3", { apiKey: "sk-a" });
		} catch (error) {
			thirdError = error;
		}
		expect(thirdError).toBeInstanceOf(AdmissionTimeoutError);
		const timeoutRow = records.find(
			(record) => record.kind === "decision" && (record as AdmissionDecisionRecord).timeout_reason === "queue_full",
		) as AdmissionDecisionRecord | undefined;
		expect(timeoutRow).toBeDefined();
		await timers.advance(1_000);
		await second;
		expect(calls).toEqual(["m1", "m2"]);
	});

	test("a waiter whose deadline expires exactly at the drain tick times out, it is never admitted (boundary pin)", async () => {
		// Pins the drain queue's intentional asymmetry (E-6-01): the admit loop's
		// strict `deadline < nowMs` head check guards capacity admission (a
		// boundary-expired waiter must not be admitted and hand the caller a
		// post-deadline send), while the closing `deadline <= nowMs` sweep is
		// boundary-inclusive. Both paths resolve the identical timeout, so the
		// observable contract at the deadline instant is: timeout, zero fetch.
		const timers = new FakeTimers();
		const { sink, records } = memorySink();
		const wrapped = withAdmission(fetchApi(), {
			mode: "enforce",
			rpm: 1,
			windowMs: 1_000,
			maxWaitMs: 100,
			maxQueued: 4,
			now: timers.now,
			setTimeout: timers.setTimeout,
			clearTimeout: timers.clearTimeout,
			sink,
		});
		const calls: string[] = [];
		const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
			calls.push((JSON.parse(String(init?.body)) as { model: string }).model);
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		await send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" });
		const second = send(wrapped, fetchImpl, "m2", { apiKey: "sk-a" });
		await Promise.resolve();
		// Advance exactly to the waiter's deadline instant (arrival + 100ms).
		await timers.advance(100);
		let boundaryError: unknown;
		try {
			await second;
		} catch (error) {
			boundaryError = error;
		}
		expect(boundaryError).toBeInstanceOf(AdmissionTimeoutError);
		expect((boundaryError as AdmissionTimeoutError).errorType).toBe("admission_timeout");
		expect(calls).toEqual(["m1"]);
		const row = records.find(
			(record) => record.kind === "decision" && (record as AdmissionDecisionRecord).model === "m2",
		) as AdmissionDecisionRecord | undefined;
		expect(row).toMatchObject({ outcome: "timeout", timeout_reason: "max_wait", waited_ms: 100 });
	});

	test("a waiter whose deadline lands exactly when a window slot opens is admitted on time, not timed out (boundary-on-time pin)", async () => {
		// Complement of the timeout boundary pin: admitting at deadline == now is
		// still inside the budget, so the strict `deadline < nowMs` check in the
		// admit loop must spend the freshly opened slot on the head instead of
		// surfacing a spurious timeout (E-6-01).
		// Geometry: window 100, rpm 2, starts at t=0 and t=50; head queued at
		// t=50 with maxWaitMs 50 → deadline = 100. The m1 start (t=0) leaves the
		// window at exactly t=100, so the drain tick at the deadline instant has
		// capacity with head.deadline == now — on-time admission, not a timeout.
		const timers = new FakeTimers();
		const { sink, records } = memorySink();
		const wrapped = withAdmission(fetchApi(), {
			mode: "enforce",
			rpm: 2,
			windowMs: 100,
			maxWaitMs: 50,
			maxQueued: 4,
			now: timers.now,
			setTimeout: timers.setTimeout,
			clearTimeout: timers.clearTimeout,
			sink,
		});
		const calls: string[] = [];
		const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
			calls.push((JSON.parse(String(init?.body)) as { model: string }).model);
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		await send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" });
		await timers.advance(50);
		await send(wrapped, fetchImpl, "m2", { apiKey: "sk-a" });
		const third = send(wrapped, fetchImpl, "m3", { apiKey: "sk-a" });
		await Promise.resolve();
		await timers.advance(50); // exactly to t=100: m3's deadline instant
		await third;
		expect(calls).toEqual(["m1", "m2", "m3"]);
		const row = records.find(
			(record) => record.kind === "decision" && (record as AdmissionDecisionRecord).model === "m3",
		) as AdmissionDecisionRecord | undefined;
		expect(row).toMatchObject({ outcome: "admitted" });
		expect(row!.outcome).toBe("admitted");
		expect((row as unknown as { waited_ms: number }).waited_ms).toBe(50);
	});

	test("timeout wording is terminal: no pi-ai retryable or overflow pattern matches", () => {
		const error = new AdmissionTimeoutError("max_wait", 50, 50);
		expect(isAdmissionTimeoutMessage(error.message)).toBe(true);
		expect(error.message.toLowerCase()).not.toContain("timeout");
		expect(isRetryableAssistantError({ stopReason: "error", errorMessage: error.message } as never)).toBe(false);
		expect(isContextOverflow({ stopReason: "error", errorMessage: error.message } as never)).toBe(false);
	});

	test("a real 429 under enforce reaches the caller intact, adds no hidden retry and records evidence", async () => {
		const timers = new FakeTimers();
		const { sink, records } = memorySink();
		const wrapped = withAdmission(fetchApi(), {
			mode: "enforce",
			rpm: 10,
			windowMs: 1_000,
			maxWaitMs: 1_000,
			maxQueued: 2,
			now: timers.now,
			setTimeout: timers.setTimeout,
			clearTimeout: timers.clearTimeout,
			sink,
		});
		let calls = 0;
		const response = rateLimitResponse(
			429,
			{ "cf-ray": "ray-429", "retry-after": "2" },
			{
				error: { message: "Rate limit reached. Please retry shortly.", code: "rate_limit_exceeded" },
			},
		);
		const fetchImpl = (async () => {
			calls += 1;
			return response;
		}) as unknown as typeof fetch;
		await expect(send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" })).rejects.toThrow();
		expect(calls).toBe(1);
		expect(records.filter((record) => record.kind === "rate_limited")).toHaveLength(1);
		expect(response.status).toBe(429);
		expect(response.headers.get("cf-ray")).toBe("ray-429");
	});

	test("a quota 429 never blocks the queue, even with Retry-After present", async () => {
		const timers = new FakeTimers();
		const { sink, records } = memorySink();
		const wrapped = withAdmission(fetchApi(), {
			mode: "enforce",
			rpm: 10,
			windowMs: 1_000,
			maxWaitMs: 500,
			maxQueued: 2,
			now: timers.now,
			setTimeout: timers.setTimeout,
			clearTimeout: timers.clearTimeout,
			sink,
		});
		let calls = 0;
		const fetchImpl = (async () => {
			calls += 1;
			if (calls === 1) {
				return rateLimitResponse(
					429,
					{ "retry-after": "30" },
					{
						error: { message: "Insufficient credits: monthly quota exhausted", code: "insufficient_quota" },
					},
				);
			}
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		await expect(send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" })).rejects.toThrow();
		await send(wrapped, fetchImpl, "m2", { apiKey: "sk-a" });
		expect(calls).toBe(2);
		const limited = records.filter((record) => record.kind === "rate_limited");
		expect(limited).toHaveLength(1);
		expect(limited[0]).toMatchObject({ classification: "quota" });
	});

	test("Retry-After from a throttle 429 feeds the window and delays the next request", async () => {
		const timers = new FakeTimers();
		const { sink, records } = memorySink();
		const wrapped = withAdmission(fetchApi(), {
			mode: "enforce",
			rpm: 10,
			windowMs: 1_000,
			maxWaitMs: 5_000,
			maxQueued: 2,
			now: timers.now,
			setTimeout: timers.setTimeout,
			clearTimeout: timers.clearTimeout,
			sink,
		});
		let calls: string[] = [];
		const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
			const model = (JSON.parse(String(init?.body)) as { model: string }).model;
			calls.push(model);
			if (model === "m1") {
				return rateLimitResponse(
					429,
					{ "retry-after": "2" },
					{
						error: { message: "Rate limit reached. Please retry shortly.", code: "rate_limit_exceeded" },
					},
				);
			}
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		await expect(send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" })).rejects.toThrow();
		const second = send(wrapped, fetchImpl, "m2", { apiKey: "sk-a" });
		await Promise.resolve();
		expect(calls).toEqual(["m1"]);
		await timers.advance(2_000);
		await second;
		expect(calls).toEqual(["m1", "m2"]);
		const decisions = records.filter((record): record is AdmissionDecisionRecord => record.kind === "decision");
		expect(decisions[1]).toMatchObject({ model: "m2", waited_ms: 2_000 });
	});

	test("a throttle 429 without a measured Retry-After invents no block", async () => {
		const timers = new FakeTimers();
		const { sink } = memorySink();
		const wrapped = withAdmission(fetchApi(), {
			mode: "enforce",
			rpm: 10,
			windowMs: 1_000,
			maxWaitMs: 5_000,
			maxQueued: 2,
			now: timers.now,
			setTimeout: timers.setTimeout,
			clearTimeout: timers.clearTimeout,
			sink,
		});
		let calls = 0;
		const fetchImpl = (async () => {
			calls += 1;
			if (calls === 1) {
				return rateLimitResponse(429, {}, { error: { message: "Rate limit reached. Please retry shortly." } });
			}
			return new Response(null, { status: 200 });
		}) as unknown as typeof fetch;
		await expect(send(wrapped, fetchImpl, "m1", { apiKey: "sk-a" })).rejects.toThrow();
		await send(wrapped, fetchImpl, "m2", { apiKey: "sk-a" });
		expect(calls).toBe(2);
	});
});

// ── Attempt tap integration ───────────────────────────────────────────────

describe("issue #6 — attempt tap interaction (O6, O7, C6, C9)", () => {
	test("admission_wait_ms is recorded on the attempt row and started_at is the post-wait send time", async () => {
		const timers = new FakeTimers();
		const admission = memorySink();
		const attempts: HttpAttemptEntry[] = [];
		const httpSink: HttpAttemptSink = { record: (entry) => attempts.push(entry) };
		const api = withHttpAttemptCapture(
			withAdmission(fetchApi({ catchErrors: true }), {
				mode: "enforce",
				rpm: 1,
				windowMs: 100,
				maxWaitMs: 1_000,
				maxQueued: 2,
				now: timers.now,
				setTimeout: timers.setTimeout,
				clearTimeout: timers.clearTimeout,
				sink: admission.sink,
			}),
			{ sink: httpSink, now: () => new Date(timers.now()), requestId: () => "req" },
		);
		await send(api, okFetch(), "m1", { apiKey: "sk-a" });
		const second = send(api, okFetch(), "m2", { apiKey: "sk-a" });
		await Promise.resolve();
		await timers.advance(100);
		await second;

		const rows = attempts.filter((entry) => entry.kind === "attempt") as Array<{
			model: string;
			admission_wait_ms: number;
			started_at: string;
		}>;
		expect(rows).toHaveLength(2);
		expect(rows[0]!.admission_wait_ms).toBe(0);
		expect(rows[1]!.admission_wait_ms).toBe(100);
		expect(rows[1]!.started_at).toBe(new Date(BASE_MS + 100).toISOString());
	});

	test("a timeout produces zero attempt rows and a response row classified admission_timeout", async () => {
		const timers = new FakeTimers();
		const admission = memorySink();
		const attempts: HttpAttemptEntry[] = [];
		const httpSink: HttpAttemptSink = { record: (entry) => attempts.push(entry) };
		const api = withHttpAttemptCapture(
			withAdmission(fetchApi({ catchErrors: true }), {
				mode: "enforce",
				rpm: 1,
				windowMs: 1_000,
				maxWaitMs: 50,
				maxQueued: 2,
				now: timers.now,
				setTimeout: timers.setTimeout,
				clearTimeout: timers.clearTimeout,
				sink: admission.sink,
			}),
			{ sink: httpSink, now: () => new Date(timers.now()), requestId: () => "req" },
		);
		await send(api, okFetch(), "m1", { apiKey: "sk-a" });
		const second = send(api, okFetch(), "m2", { apiKey: "sk-a" });
		await Promise.resolve();
		await timers.advance(50);
		const result = await second;
		expect(result.stopReason).toBe("error");
		expect(isAdmissionTimeoutMessage(result.errorMessage)).toBe(true);

		expect(attempts.filter((entry) => entry.kind === "attempt")).toHaveLength(1);
		const responses = attempts.filter((entry) => entry.kind === "response") as Array<{
			attempts: number;
			status: number | null;
			error_type: string | null;
		}>;
		expect(responses).toHaveLength(2);
		expect(responses[1]).toMatchObject({ attempts: 0, status: null, error_type: "admission_timeout" });
	});
});

// ── Factory wiring / settings / debug / sidecar ───────────────────────────

describe("issue #6 — factory wiring (O9, O15, C10)", () => {
	test("createQdiv0CompatibleProvider wires admission into the provider stream path", async () => {
		const savedMode = process.env[QDIV0_ADMISSION_MODE_ENV];
		const savedRpm = process.env[QDIV0_ADMISSION_RPM_ENV];
		process.env[QDIV0_ADMISSION_MODE_ENV] = "shadow";
		process.env[QDIV0_ADMISSION_RPM_ENV] = "1";
		try {
			const admission = memorySink();
			const attempts: HttpAttemptEntry[] = [];
			const fetchImpl = (async () => {
				const encoder = new TextEncoder();
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(
								encoder.encode(
									'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"done"},"finish_reason":"stop"}]}\n\n',
								),
							);
							controller.enqueue(encoder.encode("data: [DONE]\n\n"));
							controller.close();
						},
					}),
					{ status: 200, headers: { "content-type": "text/event-stream" } },
				);
			}) as unknown as typeof fetch;
			const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, {
				admissionSink: admission.sink,
				httpAttemptSink: { record: (entry) => attempts.push(entry) },
			});
			const model = provider.getModels()[0]!;
			for (const _turn of [0, 1]) {
				const stream = provider.stream(
					model,
					normalizeContext({
						systemPrompt: "helper",
						messages: [{ role: "user", content: "hi" }] as never,
						tools: [],
					}),
					{ apiKey: "sk-test", fetch: fetchImpl },
				);
				for await (const _event of stream) {
					// consume
				}
				await stream.result();
			}
			const decisions = admission.records.filter((record) => record.kind === "decision") as AdmissionDecisionRecord[];
			expect(decisions).toHaveLength(2);
			expect(decisions[0]!.would_wait).toBe(false);
			expect(decisions[1]!.would_wait).toBe(true);
			const attemptRows = attempts.filter((entry) => entry.kind === "attempt");
			expect(attemptRows).toHaveLength(2);
			expect(attemptRows.every((row) => (row as { admission_wait_ms: number }).admission_wait_ms === 0)).toBe(true);
		} finally {
			if (savedMode === undefined) delete process.env[QDIV0_ADMISSION_MODE_ENV];
			else process.env[QDIV0_ADMISSION_MODE_ENV] = savedMode;
			if (savedRpm === undefined) delete process.env[QDIV0_ADMISSION_RPM_ENV];
			else process.env[QDIV0_ADMISSION_RPM_ENV] = savedRpm;
		}
	});
});

describe("issue #6 — settings admission (O12, C11)", () => {
	test("parseQdiv0Config accepts admission.mode and drops invalid values", () => {
		expect(parseQdiv0Config(JSON.stringify({ admission: { mode: "enforce" } }))?.admission).toEqual({
			mode: "enforce",
		});
		expect(parseQdiv0Config(JSON.stringify({ admission: { mode: "sometimes" } }))?.admission).toBeUndefined();
	});

	test("/qdiv0-settings admission persists the mode, preserves siblings and the resolver reads it", () => {
		const dir = scratch();
		const path = join(dir, "pi-qdiv0-config.json");
		writeFileSync(
			path,
			JSON.stringify({ router: { policy: "always" }, platform: { paranoid: "mask" } }, null, "\t") + "\n",
		);
		const result = writeSetting(dir, "admission", "enforce");
		expect(result.ok).toBe(true);
		const parsed = parseQdiv0Config(readFileSync(path, "utf8"));
		expect(parsed?.admission?.mode).toBe("enforce");
		expect(parsed?.router?.policy).toBe("always");
		expect(parsed?.platform?.paranoid).toBe("mask");
		expect(writeSetting(dir, "admission", "fast").ok).toBe(false);

		const savedCwd = process.cwd();
		process.chdir(dir);
		try {
			expect(resolveAdmissionConfig().mode).toBe("enforce");
			expect(resolveAdmissionConfig({}, { QDIV0_ADMISSION_MODE: "off" }, parsed?.admission).mode).toBe("off");
		} finally {
			process.chdir(savedCwd);
		}
	});
});

describe("issue #6 — bounded sidecar (O10, C3)", () => {
	test("appends JSONL, keeps only the newest maxLines and tolerates unwritable paths", () => {
		const dir = scratch();
		const path = join(dir, ADMISSION_SHADOW_FILE);
		const sink = createAdmissionFileSink(path, { maxLines: 3 });
		for (let i = 1; i <= 5; i += 1) {
			sink.record(decisionRecord({ model: `m${i}` }));
		}
		const lines = readFileSync(path, "utf8").trim().split("\n");
		expect(lines).toHaveLength(3);
		expect(lines.map((line: string) => (JSON.parse(line) as AdmissionDecisionRecord).model)).toEqual([
			"m3",
			"m4",
			"m5",
		]);

		const blocker = join(dir, "file");
		writeFileSync(blocker, "x");
		const broken = createAdmissionFileSink(join(blocker, "nested", ADMISSION_SHADOW_FILE));
		expect(() => broken.record(decisionRecord())).not.toThrow();
	});

	test("the reader tolerates missing files, corrupted and incomplete rows", () => {
		const dir = scratch();
		expect(readAdmissionRecords(join(dir, "absent.jsonl"))).toEqual([]);
		const path = join(dir, ADMISSION_SHADOW_FILE);
		writeFileSync(
			path,
			[
				"not-json",
				JSON.stringify({ kind: "decision", model: "incomplete" }),
				JSON.stringify(decisionRecord({ model: "valid" })),
				"",
			].join("\n"),
		);
		expect(readAdmissionRecords(path).map((row) => (row as AdmissionDecisionRecord).model)).toEqual(["valid"]);
	});
});

describe("issue #6 — /qdiv0-debug visibility (O11, C12)", () => {
	test("window-filtered admission rows are embedded and summarized; timeout is visible", async () => {
		const agentDir = scratch();
		writeFileSync(
			join(agentDir, ADMISSION_SHADOW_FILE),
			[
				JSON.stringify(decisionRecord({ model: "old", timestamp: "2026-12-01T10:00:00.000Z" })),
				JSON.stringify(decisionRecord({ model: "m1", timestamp: "2026-12-20T10:00:00.000Z" })),
				JSON.stringify(
					decisionRecord({
						model: "m2",
						timestamp: "2026-12-20T10:00:01.000Z",
						mode: "enforce",
						outcome: "timeout",
						timeout_reason: "max_wait",
						waited_ms: 50,
					}),
				),
				JSON.stringify({
					kind: "rate_limited",
					timestamp: "2026-12-20T10:00:02.000Z",
					mode: "shadow",
					key_fingerprint: "0123456789abcdef",
					model: "m1",
					status: 429,
					classification: "throttle",
					classified_by: "text",
					would_wait: true,
					would_wait_ms: 1000,
					waited_ms: 0,
					non_wait_correct: false,
					x_should_retry: "false",
					retry_after_ms: 2000,
					retry_after_raw: "2",
					error_type: "rate_limit_error",
					error_code: "rate_limit_exceeded",
					message_excerpt: "Rate limit reached",
					window_count_60s: 1,
					rpm: 60,
				}),
				"",
			].join("\n"),
		);
		const report = await buildDebugReport({ agentDir, now: NOW, windowDays: 1 });
		const rendered = renderDebugReport(report);
		expect(rendered.files["admission_shadow.jsonl"]).toBeDefined();
		const rows = rendered.files["admission_shadow.jsonl"]!.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(rows).toHaveLength(3);
		expect(rendered.files["admission_shadow.jsonl"]).not.toContain("old");
		const summary = (report.metadata as Record<string, any>).admission_summary;
		expect(summary).toMatchObject({
			decisions: 2,
			timeouts: 1,
			rate_limited: 1,
			throttle: 1,
			quota: 0,
		});
		expect(rendered.preview).toContain("admission");
	});

	test("without admission rows the legacy artifact file set stays unchanged", async () => {
		const agentDir = scratch();
		mkdirSync(join(agentDir, "sessions"), { recursive: true });
		const report = await buildDebugReport({ agentDir, now: NOW, windowDays: 1 });
		const rendered = renderDebugReport(report);
		expect(Object.keys(rendered.files)).not.toContain("admission_shadow.jsonl");
	});
});
