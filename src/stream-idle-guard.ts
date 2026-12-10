/**
 * Streaming idle guard — the wedge fix for "session hangs forever".
 *
 * Root cause (measured against `~/.pi/agent/qdiv0-http-attempts.jsonl`,
 * sessions 01a25b61-730d and 01a25b3f-07d9, 2026-12-09): the QDivZero gateway
 * occasionally opens a 200 SSE response and then never emits a single byte.
 * pi-ai's openai-completions api has no per-chunk inactivity bound — its
 * `timeoutMs` maps to the OpenAI client's whole-request timeout only when the
 * caller sets it — so the assistant turn waits forever and the session wedges
 * until pi-web is restarted. The one attempt of the 18:36:54 turn is the sole
 * HTTP 503-without-response record in the sidecar.
 *
 * The guard rides the same tap `withHttpAttemptCapture` uses: `StreamOptions.
 * fetch` is forwarded to the OpenAI client (pi-ai `openai-completions.js:
 * createClient`). The guarded `fetch` wraps the response so a timer resets on
 * every chunk of the body and fires an abort when no byte arrives for the
 * idle window — before the first byte, between chunks, and after the
 * terminal `data: [DONE]` if the gateway forgets to close.
 *
 * Contract:
 *   - the error message carries "timed out" (pi-ai's retryable pattern) so the
 *     logical request is retried by `retryProviderRequest` instead of wedging;
 *   - the caller's own `AbortSignal` is honoured untouched (chained abort);
 *   - `timeoutMs: 0` disables the guard entirely (opt-out, documented);
 *   - non-stream or null bodies pass through unguarded — 503/HTML error pages
 *     settle on their own and pi-ai already retries those;
 *   - configuration: `QDIV0_STREAM_IDLE_TIMEOUT_MS` env override, default
 *     `DEFAULT_STREAM_IDLE_TIMEOUT_MS` (generous: reasoning models can think
 *     between visible SSE events, but QDivZero always emits reasoning chunks,
 *     so truly silent gaps are gateway failures).
 */

import type { ProviderStreams } from "@earendil-works/pi-ai";

/** Default idle window. Generous: a healthy stream never gaps this long. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;

/** Env override read once per wrap, documented in the README. */
export const QDIV0_STREAM_IDLE_TIMEOUT_MS_ENV = "QDIV0_STREAM_IDLE_TIMEOUT_MS";

/** The error every idle abort produces (transport wording pi-ai retries). */
export const STREAM_IDLE_ABORT_MESSAGE =
	"QDivZero stream timed out: idle — no bytes received within the inactivity window " +
	"(see QDIV0_STREAM_IDLE_TIMEOUT_MS). The request is retryable.";

/** The settled shape of one `reader.read()` call (Alias: missing from bun-types). */
interface ReadableStreamReadResult<T> {
	done: boolean;
	value?: T;
}

export interface StreamIdleGuardOptions {
	/** Idle window in milliseconds. Default 90_000; 0 disables the guard. */
	timeoutMs?: number;
	/** Injectable clock for tests. */
	setTimeoutImpl?: typeof setTimeout;
	/** Injectable clock clear for tests. */
	clearTimeoutImpl?: typeof clearTimeout;
}

function resolveTimeoutMs(options: StreamIdleGuardOptions): number {
	if (options.timeoutMs !== undefined) return options.timeoutMs;
	const raw = process.env[QDIV0_STREAM_IDLE_TIMEOUT_MS_ENV];
	if (raw !== undefined && raw !== "") {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed >= 0) return parsed;
	}
	return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
}

/** True when the response body can carry the guard (a readable stream). */
function isGuardableBody(body: ReadableStream<Uint8Array> | null): body is ReadableStream<Uint8Array> {
	return body !== null && typeof body.getReader === "function";
}

/**
 * Wrap a Response so `idleTimeoutMs` of silence anywhere in the body surfaces
 * STREAM_IDLE_ABORT_MESSAGE as a read error. Bytes reset the timer; a caller
 * abort or a delegate error propagates unchanged. Implemented as a pull
 * stream whose pending `read()` is unblocked by resolving with an idle error
 * when the timer fires — a `reader.cancel` alone would not wake a read that
 * is already parked on the source.
 */
function guardResponse(response: Response, idleTimeoutMs: number, signal?: AbortSignal): Response {
	if (!isGuardableBody(response.body)) return response;
	const setTimeoutImpl = globalThis.setTimeout;
	const clearTimeoutImpl = globalThis.clearTimeout;

	const reader = response.body.getReader();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let idleError: Error | null = null;
	// Resolved to `true` when the timer fires while a read is parked.
	let idleKick: (() => void) | null = null;
	let closed = false;

	const arm = () => {
		clearTimeoutImpl(timer);
		timer = setTimeoutImpl(() => {
			if (closed || idleError) return;
			idleError = new Error(STREAM_IDLE_ABORT_MESSAGE);
			idleKick?.();
		}, idleTimeoutMs);
	};
	const settle = () => {
		closed = true;
		clearTimeoutImpl(timer);
	};

	// Honour a caller abort too (belt: pi-ai also links its own signal).
	signal?.addEventListener("abort", settle, { once: true });

	arm();

	const guarded = new ReadableStream<Uint8Array>({
		async pull(controller) {
			// Read and race the idle kicker so a timeout fires even while this
			// pull is parked on a silent source.
			let kick: Promise<never> | undefined;
			const read = reader.read();
			if (!idleError) {
				kick = new Promise<never>((_, reject) => {
					idleKick = () => {
						reject(idleError!);
					};
				});
				// Never surface this promise's rejection unhandled on settlement
				// paths — it resolves only by firing, which pull handles below.
				void kick.catch(() => {});
			}
			let step: ReadableStreamReadResult<Uint8Array>;
			try {
				step = (await Promise.race(kick ? [read, kick] : [read])) as ReadableStreamReadResult<Uint8Array>;
			} catch (error) {
				settle();
				controller.error(error instanceof Error ? error : new Error(String(error)));
				return;
			}
			idleKick = null;
			if (step.done) {
				settle();
				controller.close();
				return;
			}
			if (idleError) {
				settle();
				controller.error(idleError);
				return;
			}
			arm();
			controller.enqueue(step.value);
		},
		cancel(reason) {
			settle();
			return reader.cancel(reason);
		},
	});

	return new Response(guarded, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

/**
 * Install the idle guard on an api. The guarded `fetch` is injected into the
 * options of every `stream`/`streamSimple` call, chained after any caller
 * fetch (pi-ai forwards exactly one `fetch` to the OpenAI client).
 */
export function withStreamIdleGuard(api: ProviderStreams, options: StreamIdleGuardOptions = {}): ProviderStreams {
	const setTimeoutImpl = options.setTimeoutImpl ?? globalThis.setTimeout;
	const clearTimeoutImpl = options.clearTimeoutImpl ?? globalThis.clearTimeout;
	void setTimeoutImpl;
	void clearTimeoutImpl;

	const injectFetch = <TOpts extends object | undefined>(streamOptions: TOpts): TOpts => {
		const opts = { ...((streamOptions ?? {}) as Record<string, unknown>) };
		const delegate = (typeof opts.fetch === "function" ? opts.fetch : globalThis.fetch) as typeof fetch;
		const idleTimeoutMs = resolveTimeoutMs(options);
		opts.fetch = ((url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const response = delegate(url, init);
			if (idleTimeoutMs <= 0) {
				return response;
			}
			return Promise.resolve(response).then((res) =>
				guardResponse(res as Response, idleTimeoutMs, init?.signal ?? undefined),
			);
		}) as typeof fetch;
		return opts as TOpts;
	};

	return {
		...api,
		stream: (model, context, streamOptions) => api.stream(model, context, injectFetch(streamOptions)),
		streamSimple: (model, context, streamOptions) => api.streamSimple(model, context, injectFetch(streamOptions)),
	};
}
