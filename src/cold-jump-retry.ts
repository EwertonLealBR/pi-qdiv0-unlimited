/**
 * Retry guard for QDivZero's cold-request capacity 400.
 *
 * Root cause (measured against `~/.pi/agent/qdiv0-http-attempts.jsonl`,
 * 2026-12-16): the gateway answers the FIRST request of a fresh big session —
 * cold, no cache prefix — with an instant
 *   HTTP 400 `{"message":"Inference failed. The runtime returned no public diagnostic."}`
 * (~300 ms, prompt_tokens 0) while the same model serves warm multi-hundred-KB
 * requests at 200 all day. 9 of ~7,088 large requests that day; ~51 equally
 * cold ones succeeded, and the exact rejected payloads answered 200 on replay
 * minutes later — content is irrelevant, it is a GPU-pool capacity rejection
 * on the cold-allocation path (the same family as the documented over-capacity
 * `GPU selection or capacity is unavailable.` 400, just without the public
 * diagnostic).
 *
 * pi-ai's `retryProviderRequest` never retries a 400 (only 408/409/429/5xx),
 * so the turn dies and every manual retry re-sends the same cold payload —
 * the immediate retry frequently fails too (measured 2/2 at 21:09). Sessions
 * therefore die on their first turn; `unit-lane` invocations, which always
 * open a fresh session with a ~50k-token prompt, hit this consistently.
 *
 * The guard sits at the STREAM layer: it calls the inner `api.stream` /
 * `api.streamSimple` and inspects the terminal message. When the message is
 * the cold-jump signature — `stopReason: "error"`, the no-public-diagnostic
 * body, usage all zeros (the gateway never counted the prompt) — it re-invokes
 * the inner stream with the same arguments, up to COLD_JUMP_MAX_RETRIES times,
 * sleeping the backoff between attempts. Consumers (pi-ai, pi) only ever see
 * the final attempt, so a recovered request never surfaces as an error. Any
 * other error — validation 400s, overflow, content — passes through untouched;
 * a message with token usage or duration cannot be a cold-jump (the real
 * inference allocated and ran).
 */

import type {
	AssistantMessage,
	AssistantMessageEventStream,
	ProviderStreams,
	StreamOptions,
	SimpleStreamOptions,
	Model,
	TranscriptContext,
} from "@earendil-works/pi-ai";

/** The body QDivZero returns for a rejected cold request (measured 2026-12-16). */
export const QDIV0_NO_PUBLIC_DIAGNOSTIC_SIGNAL = "The runtime returned no public diagnostic.";

/** Bounded retries inside the guard (total turn retry budget stays pi's own). */
export const COLD_JUMP_MAX_RETRIES = 3;

/**
 * Backoff schedule (ms): ~15 s, ~45 s, ~90 s.
 *
 * Measured 2026-12-17 against the live gateway and the sidecar: rejected
 * cold allocations fail in ~300 ms — a GPU-pool decision made BEFORE the
 * prompt is read (prompt_tokens 0) — while cold requests that succeed take
 * 8–18 s to first header, and a payload rejected 3× at T+10s was served 200
 * to a sibling request seconds later; the same rejected payload served 200
 * two minutes later on a manual retry (requests 23e0bdce/a3261107 vs
 * 640b4868/e73c4173). Capacity at this edge fluctuates on the order of a
 * minute, so the original 2 s/5 s schedule burned both retries inside the
 * same refusal window and the turn still died. The schedule now spans it:
 * the first retry at ~15 s, then ~45 s, then ~90 s (~2.5 min total), which
 * is exactly the recovery window the manual retry measured.
 */
const BACKOFF_BASE_MS = 15_000;

export interface ColdJumpRetryOptions {
	/** Sleep implementation for tests (default: real timer). */
	sleep?: (ms: number) => Promise<void>;
	/** Backoff schedule (default: 15 s, 45 s, 90 s). */
	retryDelayMs?: (attempt: number) => number;
	/** Max re-invocations (default 3). */
	maxRetries?: number;
}

/** True when a terminal message carries the measured cold-jump signature. */
export function isColdJump400Message(message: AssistantMessage | undefined): boolean {
	if (!message || message.stopReason !== "error") return false;
	const text = message.errorMessage;
	if (typeof text !== "string" || !text.includes(QDIV0_NO_PUBLIC_DIAGNOSTIC_SIGNAL)) return false;
	const usage = message.usage;
	// A real inference ran when any token was counted; the cold reject reports
	// prompt_tokens 0 / completion 0 (sink-verified across all 9 events).
	const tokens = numberOrZero(usage?.input) + numberOrZero(usage?.output) + numberOrZero(usage?.reasoning);
	return tokens === 0;
}

function numberOrZero(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Wrap an api so the cold-jump 400 is retried at the stream layer: the inner
 * stream runs again with the identical arguments and the LAST attempt's events
 * are what downstream consumers observe. Because the re-invocation passes
 * fresh options through the same inner chain, every HTTP attempt (original +
 * retries) still flows through the instrumentation wrappers inside.
 */
export function withColdJumpRetry(api: ProviderStreams, options: ColdJumpRetryOptions = {}): ProviderStreams {
	const maxRetries = options.maxRetries ?? COLD_JUMP_MAX_RETRIES;
	const backoff = options.retryDelayMs ?? ((attempt: number) => BACKOFF_BASE_MS * (attempt === 0 ? 1 : 3 * attempt));
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

	const retryStream = (run: () => AssistantMessageEventStream): AssistantMessageEventStream => {
		const attempt = run();
		let current = attempt;
		const settled = (async () => {
			let message = await current.result();
			for (let retry = 0; retry < maxRetries; retry++) {
				if (!isColdJump400Message(message)) return message;
				await sleep(backoff(retry));
				current = run();
				message = await current.result();
			}
			return message;
		})();
		// Proxy the event surface of the LATEST inner stream. A cold-jump 400
		// aborts before the first content chunk, so a failed attempt yields only
		// its terminal error event; consumers observe the final attempt's event
		// stream (the iterator resolves against `current` at call time) and the
		// settled replacement result through `result()`.
		return new Proxy(attempt, {
			get(target, property, receiver) {
				if (property === "result") return () => settled;
				if (property === Symbol.asyncIterator) {
					return () => current[Symbol.asyncIterator]();
				}
				return Reflect.get(target, property, receiver);
			},
		}) as AssistantMessageEventStream;
	};

	return {
		...api,
		stream: (model: Model<never>, context: TranscriptContext, streamOptions?: StreamOptions) =>
			retryStream(() => api.stream(model, context, streamOptions as never)),
		streamSimple: (model: Model<never>, context: TranscriptContext, streamOptions?: SimpleStreamOptions) =>
			retryStream(() => api.streamSimple(model, context, streamOptions as never)),
	};
}
