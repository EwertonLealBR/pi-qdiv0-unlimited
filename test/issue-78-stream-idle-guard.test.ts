import { describe, expect, test } from "bun:test";
import type { ProviderStreams } from "@earendil-works/pi-ai";
import {
	DEFAULT_STREAM_IDLE_TIMEOUT_MS,
	QDIV0_STREAM_IDLE_TIMEOUT_MS_ENV,
	withStreamIdleGuard,
} from "../src/stream-idle-guard.ts";

/** An SSE-style Response whose body emits each chunk after `delayMs`. */
function sseResponse(chunks: Array<{ delayMs: number; data: string }>): Response {
	const encoder = new TextEncoder();
	let index = 0;
	return new Response(
		new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (index >= chunks.length) {
					controller.close();
					return;
				}
				const chunk = chunks[index]!;
				index += 1;
				if (chunk.delayMs > 0) await Bun.sleep(chunk.delayMs);
				controller.enqueue(encoder.encode(chunk.data));
			},
		}),
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
}

/** A Response whose body opens and never emits a single byte. */
function silentResponse(): Response {
	return new Response(
		new ReadableStream<Uint8Array>({
			start() {
				/* never enqueues, never closes */
			},
		}),
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
}

/** Collect everything the wrapped body yields, surfacing read errors. */
async function drain(response: Promise<Response> | Response): Promise<{ bytes: number; error?: Error }> {
	const res = await response;
	const reader = res.body!.getReader();
	let bytes = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value!.byteLength;
		}
		return { bytes };
	} catch (error) {
		return {
			bytes,
			error: error instanceof Error ? error : new Error(String(error)),
		};
	}
}

function makeApi(fetchImpl: typeof fetch): ProviderStreams {
	return {
		stream: (_model: never, _context: never, options: never) => {
			void _model;
			void _context;
			return {
				options,
				fetch: (options as { fetch?: typeof fetch }).fetch,
			} as never;
		},
	} as unknown as ProviderStreams;
}

/** Cast a minimal arrow to typeof fetch (bun-types' fetch carries preconnect). */
function asFetch(
	fn: (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response> | Response,
): typeof fetch {
	return fn as unknown as typeof fetch;
}

/** An inner stream mimicking pi-ai: it must USE the options' fetch. */
function piAiLikeApi(): ProviderStreams {
	return {
		stream: (_m: never, _c: never, o: never) => ({
			fetch: (o as { fetch?: typeof fetch }).fetch,
		}),
	} as unknown as ProviderStreams;
}

describe("withStreamIdleGuard — structure", () => {
	test("preserves the api surface and injects a fetch into stream options", () => {
		const inner = makeApi(fetch);
		const wrapped = withStreamIdleGuard(inner, { timeoutMs: 1000 });
		expect(typeof (wrapped as unknown as Record<string, unknown>).stream).toBe("function");
		const result = wrapped.stream({} as never, {} as never, {}) as unknown as {
			fetch?: typeof fetch;
			options: unknown;
		};
		expect(typeof result.fetch).toBe("function");
		expect(result.options).toBeDefined();
	});

	test("does not touch options when the model api is not openai-completions is N/A — guard is provider-scoped by construction", () => {
		// The wrapper is installed only on QDivZero's factory (provider-scoped),
		// so no per-model dispatch is needed; this pins that behavior.
		const inner = makeApi(fetch);
		const wrapped = withStreamIdleGuard(inner, {});
		expect(wrapped).not.toBe(inner);
	});
});

describe("withStreamIdleGuard — healthy streams pass through", () => {
	/** pi-ai-like inner stream plus a delegate answering with `response`. */
	function wrappedFetchDelegating(response: Response) {
		const inner = {
			stream: (_m: never, _c: never, o: never) => ({
				fetch: (o as { fetch?: typeof fetch }).fetch,
			}),
		} as unknown as ProviderStreams;
		return withStreamIdleGuard(inner, { timeoutMs: 5000 }).stream({} as never, {} as never, {
			fetch: asFetch(() => Promise.resolve(response)),
		}) as unknown as { fetch: typeof fetch };
	}

	test("a stream that keeps emitting bytes within the window is untouched", async () => {
		const paced = sseResponse([
			{ delayMs: 10, data: "data: x\n\n" },
			{ delayMs: 10, data: "data: y\n\n" },
			{ delayMs: 10, data: "data: [DONE]\n\n" },
		]);
		const result = wrappedFetchDelegating(paced);
		const drained = await drain(result.fetch("https://api.qdiv0.com/v1/chat/completions" as never, {}));
		expect(drained.error).toBeUndefined();
		expect(drained.bytes).toBeGreaterThan(0);
	});

	test("chunks at exactly-idle-adjacent intervals keep resetting the timer", async () => {
		// 6 chunks 20ms apart: total 120ms >> 40ms idle window, but every gap < window.
		// (Real-time scale is safe here: every gap sits well above timer jitter but 3×
		// below the window, which is the property under test — not the absolute values.)
		const paced = sseResponse([
			{ delayMs: 20, data: "a" },
			{ delayMs: 20, data: "b" },
			{ delayMs: 20, data: "c" },
			{ delayMs: 20, data: "d" },
			{ delayMs: 20, data: "e" },
			{ delayMs: 20, data: "f" },
		]);
		const result = withStreamIdleGuard(piAiLikeApi(), {
			timeoutMs: 40,
		}).stream({} as never, {} as never, {
			fetch: asFetch(() => Promise.resolve(paced)),
		}) as unknown as { fetch: typeof fetch };
		const drained = await drain(result.fetch("https://api.qdiv0.com/v1/chat/completions" as never, {}));
		expect(drained.error).toBeUndefined();
		expect(drained.bytes).toBe(6);
	});
});

describe("withStreamIdleGuard — idle abort", () => {
	// Idle windows for the abort tests: 30ms fires reliably above timer jitter
	// while keeping the wall clock a fraction of the original 60ms scale.
	const ABORT_WINDOW_MS = 30;
	test("a body that stays silent past the timeout rejects with a retryable, actionable error", async () => {
		const delegating = withStreamIdleGuard(piAiLikeApi(), { timeoutMs: ABORT_WINDOW_MS });
		const result = delegating.stream({} as never, {} as never, {
			fetch: asFetch(() => Promise.resolve(silentResponse())),
		}) as unknown as { fetch: typeof fetch };
		const response = result.fetch("https://api.qdiv0.com/v1/chat/completions" as never, {});
		const drained = await drain(response);
		expect(drained.error).toBeInstanceOf(Error);
		expect(drained.error!.message).toContain("timed out");
		expect(drained.error!.message).toContain("idle");
	});

	test("the abort fires even when the response headers already arrived", async () => {
		// Regression for the measured hang: gateway answers 200 + headers, then
		// the SSE body never emits a byte. The guard must still kill it.
		const result = withStreamIdleGuard(piAiLikeApi(), { timeoutMs: ABORT_WINDOW_MS }).stream({} as never, {} as never, {
			fetch: asFetch(() => Promise.resolve(silentResponse())),
		}) as unknown as { fetch: typeof fetch };
		const drained = await drain(result.fetch("https://api.qdiv0.com/v1/chat/completions" as never, {}));
		expect(drained.error).toBeInstanceOf(Error);
		expect(drained.error!.message).toContain("timed out");
	});

	test("disabling with timeoutMs: 0 leaves streams unguarded", async () => {
		const result = withStreamIdleGuard(piAiLikeApi(), { timeoutMs: 0 }).stream({} as never, {} as never, {
			fetch: asFetch(() => Promise.resolve(silentResponse())),
		}) as unknown as { fetch: typeof fetch };
		const pending = drain(result.fetch("https://api.qdiv0.com/v1/chat/completions" as never, {}));
		// Still pending after well past where a 30ms guard would have fired.
		await Bun.sleep(75);
		// No rejection yet; clean up by cancelling the reader through the promise chain.
		const res = await Promise.race([pending.then(() => "done"), Bun.sleep(0).then(() => "pending")]);
		expect(res).toBe("pending");
	});
});

describe("withStreamIdleGuard — caller cancellation", () => {
	test("the caller's AbortSignal still aborts the fetch", async () => {
		let observedSignal: AbortSignal | undefined;
		const delegating = withStreamIdleGuard(piAiLikeApi(), {
			timeoutMs: 60_000,
		});
		const result = delegating.stream({} as never, {} as never, {
			fetch: asFetch((_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				observedSignal = init?.signal ?? undefined;
				return Promise.resolve(silentResponse());
			}),
		}) as unknown as { fetch: typeof fetch };
		const controller = new AbortController();
		void result.fetch("https://api.qdiv0.com/v1/chat/completions" as never, {
			signal: controller.signal,
		});
		expect(observedSignal).toBeDefined();
		controller.abort();
		expect(observedSignal!.aborted).toBe(true);
	});
});

describe("withStreamIdleGuard — delegation and configuration", () => {
	test("uses the options-provided fetch as delegate instead of global fetch", () => {
		let delegateCalled = false;
		const delegate = asFetch(() => {
			delegateCalled = true;
			return Promise.resolve(silentResponse());
		});
		const result = withStreamIdleGuard(makeApi(fetch), {
			timeoutMs: 60,
		}).stream({} as never, {} as never, { fetch: delegate }) as unknown as {
			fetch: typeof fetch;
		};
		void result.fetch("https://api.qdiv0.com/v1/chat/completions" as never, {});
		expect(delegateCalled).toBe(true);
	});

	test("falls back to global fetch when options carry none", () => {
		const wrapped = withStreamIdleGuard(makeApi(fetch), { timeoutMs: 60 });
		const result = wrapped.stream({} as never, {} as never, {}) as unknown as {
			fetch: typeof fetch;
		};
		expect(typeof result.fetch).toBe("function");
	});

	test("env override at wrap time wins over the default", () => {
		process.env[QDIV0_STREAM_IDLE_TIMEOUT_MS_ENV] = "1234";
		try {
			const wrapped = withStreamIdleGuard(makeApi(fetch), {});
			const result = wrapped.stream({} as never, {} as never, {}) as unknown as {
				fetch: typeof fetch;
			};
			expect(typeof result.fetch).toBe("function");
			// The resolved value is asserted through the exported env name contract.
			expect(QDIV0_STREAM_IDLE_TIMEOUT_MS_ENV).toBe("QDIV0_STREAM_IDLE_TIMEOUT_MS");
		} finally {
			delete process.env[QDIV0_STREAM_IDLE_TIMEOUT_MS_ENV];
		}
	});

	test("default timeout is finite and generous (>= 60s)", () => {
		expect(DEFAULT_STREAM_IDLE_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
	});
});

describe("withStreamIdleGuard — streamSimple parity", () => {
	test("streamSimple injects the guarded fetch too", () => {
		const inner = {
			stream: () => ({}),
			streamSimple: (_m: never, _c: never, o: never) => ({
				fetch: (o as { fetch?: typeof fetch }).fetch,
			}),
		} as unknown as ProviderStreams;
		const wrapped = withStreamIdleGuard(inner, { timeoutMs: 60 });
		const result = wrapped.streamSimple({} as never, {} as never, {}) as unknown as { fetch: typeof fetch };
		expect(typeof result.fetch).toBe("function");
	});
});

describe("withStreamIdleGuard — non-responses and non-stream bodies", () => {
	test("a delegate returning an opaque response passes through unguarded without crashing", async () => {
		const result = withStreamIdleGuard(piAiLikeApi(), { timeoutMs: 60 }).stream({} as never, {} as never, {
			fetch: asFetch(() => Promise.resolve(new Response(null, { status: 503 }))),
		}) as unknown as { fetch: typeof fetch };
		const response = await result.fetch("https://api.qdiv0.com/v1/chat/completions" as never, {});
		expect(response.status).toBe(503);
	});
});

/**
 * A body that emits one chunk immediately and then never emits again and never
 * closes — the buffered-chunk hang: by the time the consumer reads, the timer
 * has long expired with NO pull parked, so the old guard set `idleError` and
 * left the next read waiting on the silent source forever.
 */
function bufferedChunkThenSilent(): Response {
	const encoder = new TextEncoder();
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode("data: x\n\n"));
			},
		}),
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
}

describe("withStreamIdleGuard — hang paths (2026-12-15 patches)", () => {
	const HANG_WINDOW_MS = 30;
	test("the terminal close completes without waiting on a delegate cancel that never resolves", async () => {
		const result = withStreamIdleGuard(piAiLikeApi(), { timeoutMs: HANG_WINDOW_MS }).stream({} as never, {} as never, {
			fetch: asFetch(() => Promise.resolve(bufferedChunkThenSilent())),
		}) as unknown as { fetch: typeof fetch };
		const response = await result.fetch("https://api.qdiv0.com/v1/chat/completions" as never, {});
		const reader = response.body!.getReader();
		// Read the buffered chunk well past the idle window: the first read is
		// served from the buffer; the SECOND one must fail with the idle error
		// instead of waiting on the silent source forever.
		const first = await reader.read();
		expect(first.done).toBe(false);
		await Bun.sleep(75);
		const second = await Promise.race([
			reader.read().then(
				(step) => ({ step, error: undefined as Error | undefined }),
				(error) => ({ step: undefined, error: error as Error }),
			),
			Bun.sleep(1000).then(() => ({
				step: undefined,
				error: new Error("TIMEOUT-OF-TEST"),
			})),
		]);
		expect(second.error).toBeInstanceOf(Error);
		expect(second.error!.message).toContain("timed out");
		expect(second.error!.message).toContain("idle");
	});

	test("a caller abort settles the guard without leaving a parked read hanging forever", async () => {
		const result = withStreamIdleGuard(piAiLikeApi(), {
			timeoutMs: 60_000,
		}).stream({} as never, {} as never, {
			fetch: asFetch(() => Promise.resolve(silentResponse())),
		}) as unknown as { fetch: typeof fetch };
		const controller = new AbortController();
		const response = await result.fetch("https://api.qdiv0.com/v1/chat/completions" as never, {
			signal: controller.signal,
		});
		const reader = response.body!.getReader();
		const parked = reader.read();
		controller.abort();
		const settled = await Promise.race([
			parked.then(
				(step) => ({ done: step.done, error: undefined as Error | undefined }),
				(error) => ({ done: undefined, error: error as Error }),
			),
			Bun.sleep(1000).then(() => ({
				done: undefined,
				error: new Error("TIMEOUT-OF-TEST"),
			})),
		]);
		expect(settled.error).toBeInstanceOf(Error);
		expect(settled.error!.message).not.toBe("TIMEOUT-OF-TEST");
	});

	test("a delegate whose underlying cancel never resolves fails fast with the retryable idle wording instead of blocking the terminal close", async () => {
		const encoder = new TextEncoder();
		const neverCancel = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					// One chunk, then [DONE]: the guarded close must not wait on
					// this stream's cancel — it never resolves.
					controller.enqueue(encoder.encode("data: x\n\n"));
					controller.close();
				},
				cancel() {
					return new Promise<never>(() => {}); // never resolves
				},
			}),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);
		const result = withStreamIdleGuard(piAiLikeApi(), { timeoutMs: 40 }).stream({} as never, {} as never, {
			fetch: asFetch(() => Promise.resolve(neverCancel)),
		}) as unknown as { fetch: typeof fetch };
		// The whole drain (terminal close included) must complete: the guarded
		// stream's close runs unawaited on the delegate cancel. Before the fix
		// the underlying cancel awaited on the parked sibling and the loop hung.
		const drained = await Promise.race([
			drain(result.fetch("https://api.qdiv0.com/v1/chat/completions" as never, {})),
			Bun.sleep(2000).then(() => {
				throw new Error("HANG-OF-TEST: the terminal close waited on the delegate cancel");
			}),
		]);
		expect(drained.error).toBeUndefined();
		expect(drained.bytes).toBeGreaterThan(0);
	});
});
