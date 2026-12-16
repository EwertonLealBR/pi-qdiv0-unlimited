/**
 * ACCEPTANCE TESTS — issue #79 (owner-diagnosed 2026-12-10)
 * The request-size guard: QDivZero's gateway answers oversized payloads with a
 * deterministic HTTP 503 ("503 · Service unavailable | Valendra" HTML page,
 * measured 2026-12-10: 5.25 MB → 503 in ~5 s, 1.5–4.5 MB → 200). pi-ai's
 * retryProviderRequest retries every 5xx, so a deterministic 503 spins the
 * retry chain (owner settings: agent 200 × provider 50 × 5 s base delay)
 * while the session sits wedged on `isStreaming: true`.
 *
 * The fix: measure the fully serialized request payload (after the strict
 * sanitizer and the platform-feature extensions — the bytes that actually
 * hit the wire) and fail fast with a TERMINAL, non-retryable error before
 * any byte leaves the process.
 *
 * Frozen-failure corpus. Every case is RED on the unmodified tree
 * (no src/request-size-guard.ts exists).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, ProviderStreams } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";

import {
	DEFAULT_QDIV0_MAX_REQUEST_BYTES,
	QDIV0_MAX_REQUEST_BYTES_ENV,
	RequestSizeLimitError,
	requestSizeLimitErrorMessage,
	resolveMaxRequestBytes,
	spillOversizeUserMessage,
	withRequestSizeGuard,
} from "../src/request-size-guard.ts";
import { withHttpAttemptCapture, type HttpAttemptEntry, type HttpAttemptSink } from "../src/http-attempts.ts";
import { classifyErrorMessage } from "../src/debug-report.ts";
import { HTTP_ATTEMPTS_FILE } from "../src/http-attempts.ts";

// ── helpers ──────────────────────────────────────────────────────────────

const NOW = new Date("2026-12-10T12:00:00.000Z");

let scratchDirs: string[] = [];
function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "qdiv0-79-"));
	scratchDirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
	scratchDirs = [];
	delete process.env[QDIV0_MAX_REQUEST_BYTES_ENV];
});

/** The big user text a real wedged session carried (a pasted log). */
function bigText(chars: number): string {
	return "L" + "x".repeat(chars - 1);
}

/** Memoized oversize texts: the suite builds each size once, never per test. */
const bigTextMemo = new Map<number, string>();
function bigTextOnce(chars: number): string {
	let text = bigTextMemo.get(chars);
	if (text === undefined) {
		text = bigText(chars);
		bigTextMemo.set(chars, text);
	}
	return text;
}

/** A payload serialized size ≥ `bytes` via one huge user message. */
function oversizePayload(bytes: number): Record<string, unknown> {
	// JSON wrapper overhead ~40 chars; the string itself is the body.
	return {
		model: "m",
		stream: true,
		messages: [{ role: "user", content: bigTextOnce(bytes) }],
	};
}

/** A payload comfortably under every threshold. */
function smallPayload(): Record<string, unknown> {
	return {
		model: "m",
		stream: true,
		messages: [{ role: "user", content: "hi" }],
	};
}

/** Agent-dir isolation: the tests must never touch the developer's sidecars. */
function isolateAgentDir(): string {
	const dir = scratch();
	process.env.PI_CODING_AGENT_DIR = dir;
	return dir;
}

/**
 * A fake openai-completions api, exactly the hooks pi-ai invokes (the same
 * scripted shape test/issue-49-http-attempts.test.ts uses): onPayload once,
 * then one fetch per attempt. The api echoes its final options so the tests
 * can drive the wrapped onPayload exactly like pi-ai does.
 */
function scriptedApi(feed: Record<string, unknown> = smallPayload()): ProviderStreams {
	const run = async (streamOptions: Record<string, unknown> | undefined): Promise<AssistantMessage> => {
		const onPayload = streamOptions?.onPayload as ((p: unknown, m: unknown) => unknown) | undefined;
		const fetchImpl = streamOptions?.fetch as typeof fetch | undefined;
		try {
			// pi-ai order: onPayload runs INSIDE the try, before the request.
			if (onPayload) await onPayload(feed, { id: "m" });
			const response = await fetchImpl!("https://api.qdiv0.com/v1/chat/completions", { method: "POST", body: "{}" });
			if (response.status >= 400)
				throw Object.assign(new Error(`HTTP ${response.status}`), {
					status: response.status,
				});
			return {
				role: "assistant",
				provider: "qdiv0",
				api: "openai-completions",
				model: "m",
				responseId: "chatcmpl-ok",
				content: [{ type: "text", text: "ok" }],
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
		} catch (error) {
			return {
				role: "assistant",
				provider: "qdiv0",
				api: "openai-completions",
				model: "m",
				content: [],
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "error",
				errorMessage: error instanceof Error ? error.message : String(error),
				timestamp: NOW.getTime(),
			} as AssistantMessage;
		}
	};
	const makeStream = (runOptions: Record<string, unknown> | undefined) => {
		const result = run(runOptions);
		return {
			[Symbol.asyncIterator]: async function* () {
				yield { type: "done", reason: "stop", message: await result };
			},
			result: () => result,
			// The hooks the tests (and pi-ai) drive, mirrored onto the stream object.
			onPayload: runOptions?.onPayload,
		};
	};
	return {
		stream: (_model: unknown, _context: unknown, streamOptions: unknown) =>
			makeStream(streamOptions as Record<string, unknown> | undefined) as never,
		streamSimple: (_model: unknown, _context: unknown, streamOptions: unknown) =>
			({
				[Symbol.asyncIterator]: async function* () {},
				result: () => run(streamOptions as Record<string, unknown> | undefined),
				onPayload: (streamOptions as Record<string, unknown> | undefined)?.onPayload,
			}) as never,
	} as unknown as ProviderStreams;
}

function recordedSink(): {
	entries: HttpAttemptEntry[];
	sink: HttpAttemptSink;
} {
	const entries: HttpAttemptEntry[] = [];
	return { entries, sink: { record: (entry) => entries.push(entry) } };
}

/** Serialized byte length of a payload, mirroring the guard's own measurement. */
function terminalOf_bytes(payload: unknown): number {
	return Buffer.byteLength(JSON.stringify(payload) ?? "", "utf8");
}

/** Terminal message from a stream (error or success), same as pi consumes. */
async function terminalOf(stream: { result: () => Promise<AssistantMessage> }): Promise<AssistantMessage> {
	return stream.result();
}

function asFetch(
	fn: (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response> | Response,
): typeof fetch {
	return fn as unknown as typeof fetch;
}

// ── the contract ─────────────────────────────────────────────────────────

describe("issue #79 — constants and configuration", () => {
	test("the default threshold is 4.5 MB — under the measured ~5 MB gateway limit, over every healthy measured request", () => {
		expect(DEFAULT_QDIV0_MAX_REQUEST_BYTES).toBe(4_500_000);
	});

	test("the env override follows the stream-idle-guard contract", () => {
		expect(QDIV0_MAX_REQUEST_BYTES_ENV).toBe("QDIV0_MAX_REQUEST_BYTES");
	});

	test("the env override wins over the default; invalid values fall back to the default", () => {
		process.env[QDIV0_MAX_REQUEST_BYTES_ENV] = "1000";
		expect(resolveMaxRequestBytes()).toBe(1000);
		process.env[QDIV0_MAX_REQUEST_BYTES_ENV] = "not-a-number";
		expect(resolveMaxRequestBytes()).toBe(DEFAULT_QDIV0_MAX_REQUEST_BYTES);
		process.env[QDIV0_MAX_REQUEST_BYTES_ENV] = "-5";
		expect(resolveMaxRequestBytes()).toBe(DEFAULT_QDIV0_MAX_REQUEST_BYTES);
		delete process.env[QDIV0_MAX_REQUEST_BYTES_ENV];
		expect(resolveMaxRequestBytes()).toBe(DEFAULT_QDIV0_MAX_REQUEST_BYTES);
	});

	test("an explicit option beats the env", () => {
		process.env[QDIV0_MAX_REQUEST_BYTES_ENV] = "1000";
		expect(resolveMaxRequestBytes({ maxBytes: 7 })).toBe(7);
	});
});

describe("issue #79 — terminal error wording (the retry-chain contract)", () => {
	const LIMIT = DEFAULT_QDIV0_MAX_REQUEST_BYTES;

	test("RequestSizeLimitError carries the actionable wording with both byte counts", () => {
		const error = new RequestSizeLimitError(6_080_189, LIMIT);
		expect(error).toBeInstanceOf(Error);
		expect(error.name).toBe("RequestSizeLimitError");
		expect(error.message).toContain("6080189");
		expect(error.message).toContain(String(LIMIT));
		expect(error.payloadBytes).toBe(6_080_189);
		expect(error.limitBytes).toBe(LIMIT);
	});

	test("the message avoids every pi-ai retryable pattern — the retry chain must NOT spin", () => {
		const message = requestSizeLimitErrorMessage(6_080_189, LIMIT);
		// No status number anywhere: formatProviderError prepends "<status>: " and
		// RETRYABLE_PROVIDER_ERROR_PATTERN matches bare 5xx codes.
		expect(message).not.toMatch(/(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])/);
		expect(message).not.toMatch(/retry\s*delay/i);
		expect(message).not.toMatch(/timed? out|timeout|terminated/i);
		expect(message).not.toMatch(/overloaded|server_busy|rate.?limit|too many requests/i);
		expect(message).not.toMatch(/internal.?error|server.?error|network.?error|fetch failed/i);
		expect(message).not.toMatch(/connection\.?\s?(error|refused|closed|lost|reset)/i);
		expect(message).not.toMatch(/service.?(?:is.?)?(?:temporarily.?)?unavailable/i);
		expect(message).not.toMatch(/provider.?(?:is.?)?temporarily.?unavailable/i);
		expect(message).not.toMatch(/quota|billing|budget/i);
		expect(message).not.toMatch(/please retry|try your request again|you can retry|repeat the request later/i);
	});

	test("the message avoids every isContextOverflow pattern — pi must NOT enter compaction-retry", () => {
		const message = requestSizeLimitErrorMessage(6_080_189, LIMIT);
		// Direct probes of the pi-ai 1.9.0 pattern list (request byte-size family).
		expect(/prompt (?:is )?too long/i.test(message)).toBe(false);
		expect(/prompt exceeds max length/i.test(message)).toBe(false);
		expect(/request_too_large/i.test(message)).toBe(false);
		expect(/decoded body exceeds \d+ bytes/i.test(message)).toBe(false);
		expect(/exceeds the (?:model's )?maximum context length/i.test(message)).toBe(false);
		expect(/context window exceeded|context window exceeds limit/i.test(message)).toBe(false);
		expect(/too many tokens|token limit exceeded/i.test(message)).toBe(false);
		expect(/^(?:[\w -]+ API error \(413\):|413(?:\s|:|$))/i.test(message)).toBe(false);
	});

	test("isRetryableAssistantError returns false for the real terminal message (the anti-spin contract)", () => {
		const message = requestSizeLimitErrorMessage(6_080_189, LIMIT);
		expect(
			isRetryableAssistantError({
				stopReason: "error",
				errorMessage: message,
			} as AssistantMessage),
		).toBe(false);
	});

	test("isContextOverflow returns false for the real terminal message (the anti-compaction contract)", () => {
		const message = requestSizeLimitErrorMessage(6_080_189, LIMIT);
		expect(
			isContextOverflow({
				stopReason: "error",
				errorMessage: message,
			} as AssistantMessage),
		).toBe(false);
	});

	test("isRetryableAssistantError keeps rejecting the message after pi-ai wraps it", () => {
		// normalizeProviderError: no status/body on a thrown Error → withCauseDetail
		// → the message survives verbatim; assert the wrapped forms too.
		const raw = requestSizeLimitErrorMessage(6_080_189, LIMIT);
		for (const wrapped of [raw, `Error: ${raw}`, `${raw}: cause detail`, `cause: ${raw}`]) {
			expect(
				isRetryableAssistantError({
					stopReason: "error",
					errorMessage: wrapped,
				} as AssistantMessage),
			).toBe(false);
		}
	});
});

describe("issue #79 — withRequestSizeGuard (the fail-fast contract)", () => {
	let spillDir = "";
	beforeEach(() => {
		spillDir = scratch();
	});
	test("a payload under the limit reaches the inner api untouched", async () => {
		let fetchCalls = 0;
		const inner = scriptedApi();
		const wrapped = withRequestSizeGuard(inner, { maxBytes: 100_000 });
		const stream = wrapped.stream({ id: "m" } as never, {} as never, {
			fetch: asFetch(() => {
				fetchCalls += 1;
				return Promise.resolve(new Response("data: [DONE]\n\n", { status: 200 }));
			}),
		});
		const terminal = await terminalOf(stream as never);
		expect(terminal.stopReason).toBe("stop");
		expect(fetchCalls).toBe(1);
	});

	test("a 6 MB payload fails fast with RequestSizeLimitError and ZERO fetch calls", async () => {
		let fetchCalls = 0;
		// pi-ai order: onPayload first (with the FINAL payload), then fetch. The
		// oversize payload must die at the hook — the fetch is never reached.
		const payload = oversizePayload(6_000_000);
		const inner = scriptedApi(payload);
		const wrapped = withRequestSizeGuard(inner, {
			maxBytes: DEFAULT_QDIV0_MAX_REQUEST_BYTES,
			spillDir,
		});
		const stream = wrapped.stream({ id: "m" } as never, {} as never, {
			fetch: asFetch(() => {
				fetchCalls += 1;
				return Promise.resolve(new Response("data: [DONE]\n\n", { status: 200 }));
			}),
		});
		const terminal = await terminalOf(stream as never);
		expect(terminal.stopReason).toBe("error");
		expect(fetchCalls).toBe(0);
		// The wording survives pi-ai's error plumbing verbatim: the same byte
		// counts, the same remedy, the spill path named. The exact spill variant
		// construction is pinned by the small-spill message test above, so here
		// the assertion is structural — re-spilling 6 MB just to diff the message
		// would double the suite's serialization cost for zero extra coverage.
		expect(terminal.errorMessage).toContain(
			`exceeds QDivZero gateway limit (${terminalOf_bytes(payload)} bytes > ${DEFAULT_QDIV0_MAX_REQUEST_BYTES})`,
		);
		expect(terminal.errorMessage).toContain("was preserved at ");
		expect(terminal.errorMessage).toContain("Compact or truncate the request; blind retries always fail at this size.");
		expect(isRetryableAssistantError(terminal)).toBe(false);
	});

	test("streamSimple gets the same guard", async () => {
		const inner = scriptedApi();
		const wrapped = withRequestSizeGuard(inner, { maxBytes: 1000 });
		const opts = wrapped.streamSimple({ id: "m" } as never, {} as never, {}) as unknown as {
			onPayload?: (p: unknown, m: unknown) => Promise<unknown>;
		};
		expect(typeof opts.onPayload).toBe("function");
		await expect(opts.onPayload!(oversizePayload(2000), { id: "m" })).rejects.toBeInstanceOf(RequestSizeLimitError);
	});

	test("the guard measures the payload AFTER the sanitizer and platform features (composition position)", () => {
		// The composition in provider-factory.ts places the size guard OUTSIDE
		// withQdiv0PlatformFeatures(wrapApiForStrictSanitization(...)). Pin the
		// composition block itself so a reorder fails here, not in production.
		const source = readFileSync(new URL("../src/provider-factory.ts", import.meta.url), "utf8");
		const composition = source.slice(source.indexOf("api: withHttpAttemptCapture("));
		const guardPos = composition.indexOf("withRequestSizeGuard(");
		const platformPos = composition.indexOf("withQdiv0PlatformFeatures(");
		const sanitizerPos = composition.indexOf("wrapApiForStrictSanitization(");
		expect(guardPos).toBeGreaterThan(-1);
		expect(platformPos).toBeGreaterThan(-1);
		expect(sanitizerPos).toBeGreaterThan(-1);
		expect(guardPos).toBeLessThan(platformPos);
		expect(platformPos).toBeLessThan(sanitizerPos);
	});

	test("the caller's own onPayload still runs when the payload fits (chaining preserved)", async () => {
		const seen: unknown[] = [];
		const inner: ProviderStreams = {
			stream: (_m: unknown, _c: unknown, o: unknown) => {
				const opts = o as {
					onPayload?: (p: unknown, m: unknown) => Promise<unknown>;
				};
				return { onPayload: opts.onPayload } as never;
			},
		} as unknown as ProviderStreams;
		const wrapped = withRequestSizeGuard(inner, { maxBytes: 100_000 });
		const opts = wrapped.stream({ id: "m" } as never, {} as never, {
			onPayload: async (payload: unknown) => {
				seen.push(payload);
				return payload;
			},
		}) as unknown as {
			onPayload?: (p: unknown, m: unknown) => Promise<unknown>;
		};
		const payload = smallPayload();
		const result = await opts.onPayload!(payload, { id: "m" });
		expect(seen).toHaveLength(1);
		expect(result).toBe(payload);
	});
});

describe("issue #79 — spillover (Fix 3)", () => {
	test("spillOversizeUserMessage writes the text verbatim and returns the path", () => {
		const dir = scratch();
		const text = "LOG LINE 1\nLOG LINE 2\nLOG LINE 3";
		const spill = spillOversizeUserMessage(text, "sess-1", dir);
		expect(spill.path!.startsWith(dir)).toBe(true);
		expect(existsSync(spill.path!)).toBe(true);
		const written = readFileSync(spill.path!, "utf8");
		expect(written).toContain("LOG LINE 1");
		expect(written).toContain("LOG LINE 3");
		expect(spill.bytes).toBeGreaterThan(0);
	});

	test("two different texts get distinct hashed files (no overwrite)", () => {
		const dir = scratch();
		const first = spillOversizeUserMessage("alpha", "sess-1", dir);
		const second = spillOversizeUserMessage("beta", "sess-1", dir);
		expect(first.path).not.toBe(second.path);
		expect(readFileSync(first.path!, "utf8")).toContain("alpha");
		expect(readFileSync(second.path!, "utf8")).toContain("beta");
	});

	test("the spill file name carries no 3+ digit run — the path can never read as a 5xx code", () => {
		const dir = scratch();
		const spill = spillOversizeUserMessage("body", "session-with-503-id", dir);
		expect(spill.path).not.toBeNull();
		expect(/(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])/i.test(spill.path!)).toBe(false);
		// The pointer (and therefore the error message) inherits the same safety.
		expect(/(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])/i.test(spill.pointerMessage)).toBe(false);
	});

	test("a repeat spill of the same text reuses the hashed file instead of growing the disk", () => {
		const dir = scratch();
		const text = "the same big log".repeat(10);
		const first = spillOversizeUserMessage(text, "sess-1", dir);
		const second = spillOversizeUserMessage(text, "sess-1", dir);
		expect(second.path).toBe(first.path);
		expect(readdirSync(dir)).toHaveLength(1);
	});

	test("the pointer message carries the path, the size and the truncation note", () => {
		const text = "x".repeat(100);
		const spill = spillOversizeUserMessage(text, "sess-1", scratch());
		expect(spill.pointerMessage).toContain(spill.path!);
		expect(spill.pointerMessage).toContain("100");
		expect(spill.pointerMessage.toLowerCase()).toContain("truncat");
	});

	test("the full request-size error message embeds the spill path and stays non-retryable", () => {
		const text = "x".repeat(100);
		const spill = spillOversizeUserMessage(text, "sess-1", scratch());
		const message = requestSizeLimitErrorMessage(6_000_000, DEFAULT_QDIV0_MAX_REQUEST_BYTES, spill);
		expect(message).toContain(spill.path!);
		expect(
			isRetryableAssistantError({
				stopReason: "error",
				errorMessage: message,
			} as AssistantMessage),
		).toBe(false);
	});

	test("an unwritable spill dir degrades to a no-path pointer — the turn still fails fast", () => {
		// A path that cannot exist: a file where a directory is required.
		const dir = scratch();
		const blocker = join(dir, "blocker");
		writeFileSync(blocker, "not a dir");
		const spill = spillOversizeUserMessage("content", "sess-1", join(blocker, "sub"));
		expect(spill.path).toBeNull();
		expect(spill.pointerMessage).toContain("could not be spilled");
		expect(spill.pointerMessage).toContain("7");
	});
});

describe("issue #79 — anti-freeze end-to-end (the Valendra 503 scenario)", () => {
	test("two mocked Valendra 503s queued but an oversize payload: terminal error, no retry spin, size error wins", async () => {
		// The gateway's own deterministic-503 page (measured 2026-12-10).
		const VALENDRA = `<!DOCTYPE html><html><head><title>503 · Service unavailable | Valendra</title></head><body><h1>503</h1><p>Try again in a moment.</p></body></html>`;
		const responses = [new Response(VALENDRA, { status: 503 }), new Response(VALENDRA, { status: 503 })];
		let fetchCalls = 0;
		const inner = scriptedApi(oversizePayload(4_600_000));
		const wrapped = withRequestSizeGuard(inner, {
			maxBytes: DEFAULT_QDIV0_MAX_REQUEST_BYTES,
			spillDir: scratch(),
		});
		const stream = wrapped.stream({ id: "m" } as never, {} as never, {
			fetch: asFetch(() => {
				fetchCalls += 1;
				return Promise.resolve(responses.shift() ?? new Response("nope", { status: 500 }));
			}),
		});
		const terminal = await terminalOf(stream as never);
		// The oversize check fires BEFORE any fetch: the 503s stay unconsumed, the
		// turn ends terminal, and no retry spin starts.
		expect(terminal.stopReason).toBe("error");
		expect(fetchCalls).toBe(0);
		expect(responses).toHaveLength(2);
		// And the terminal message is non-retryable, so pi's retry chain stops.
		expect(isRetryableAssistantError(terminal)).toBe(false);
	});
});

describe("issue #79 — evidence sidecar", () => {
	test("the guard's error type flows to the http-attempts response record", async () => {
		const { entries, sink } = recordedSink();
		isolateAgentDir();
		// The oversize payload dies at the guard's hook; the tap's response record
		// must still carry the size-limit signal even though NO fetch happened.
		const inner = scriptedApi(oversizePayload(4_600_000));
		const tap = withHttpAttemptCapture(
			withRequestSizeGuard(inner, {
				maxBytes: DEFAULT_QDIV0_MAX_REQUEST_BYTES,
				spillDir: scratch(),
			}),
			{
				sink,
				now: () => NOW,
			},
		);
		const stream = tap.stream({ id: "m" } as never, {} as never, {
			fetch: asFetch(() => Promise.resolve(new Response(null, { status: 200 }))),
		});
		await terminalOf(stream as never);
		const responseRow = entries.find((entry) => entry.kind === "response");
		expect(responseRow).toBeDefined();
		// The scripted api turns the thrown RequestSizeLimitError into a terminal
		// error message; the tap must see it as the size-limit signal.
		expect((responseRow as { error_type: string | null }).error_type).toBe("request_size_limit");
	});

	test("errors.jsonl classifies the size-limit message as size_limit", () => {
		const message = requestSizeLimitErrorMessage(6_080_189, DEFAULT_QDIV0_MAX_REQUEST_BYTES);
		expect(classifyErrorMessage(message)).toBe("size_limit");
	});

	test("other error messages keep their existing classes (no regression)", () => {
		expect(classifyErrorMessage("429 rate limit exceeded, retry later")).toBe("rate_limited");
		expect(classifyErrorMessage("Invalid request. Check your request parameters.")).toBe("invalid_request");
		expect(classifyErrorMessage("weird failure")).toBe("other");
	});
});

describe("issue #79 — record shape (no content, no credential)", () => {
	test("the http-attempts record shape stays pinned after the size-limit flow", async () => {
		const { entries, sink } = recordedSink();
		isolateAgentDir();
		const inner = scriptedApi();
		const tap = withHttpAttemptCapture(withRequestSizeGuard(inner, { maxBytes: 1000 }), { sink, now: () => NOW });
		const stream = tap.stream({ id: "m" } as never, {} as never, {
			fetch: asFetch(() => Promise.resolve(new Response(null, { status: 200 }))),
		});
		await terminalOf(stream as never);
		const responseRow = entries.find((entry) => entry.kind === "response") as Record<string, unknown> | undefined;
		expect(responseRow).toBeDefined();
		expect(Object.keys(responseRow!).sort()).toEqual([
			"attempts",
			"created",
			"duration_ms",
			"ended_at",
			"error_code",
			"error_type",
			"finish_reason",
			"kind",
			"model",
			"request",
			"request_id",
			"response_id",
			"status",
			"usage",
		]);
	});
});
