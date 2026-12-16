/**
 * QDivZero-aware context-overflow classification.
 *
 * Root cause (pi-ai, verified on 0.87.1): when history is replayed
 * into a DIFFERENT model, `transformMessages` downgraded every non-redacted
 * `thinking` block to plain `text` verbatim, with no size bound. pi-ai 1.3.0
 * landed the upstream fix (`if (!isSameModel) return []`: the blocks are now
 * dropped on a model switch) and this package's peer floor is `>=1.3.0`, so
 * the extension-side guard that used to mitigate it was REMOVED in package
 * 1.4.0.
 *
 * The request can still overflow — the inflation is not a `thinking` block
 * (large tool outputs, images), or the destination window is simply smaller —
 * and QDivZero's gateway answers an over-capacity request with
 *   HTTP 400 `GPU selection or capacity is unavailable.`
 * (measured 2026-12-09: ~280,000-token prompt on `unlimited:qwen/qwen4-35b`,
 * 3/3; ~240,000 tokens answered 200). QDivZero is not LiteLLM: there is no
 * generic "Invalid request" 400 and no Cloudflare 524 cold-cache path on this
 * gateway. pi's auto-compaction keys on pi-ai's `isContextOverflow()`, whose
 * documented patterns do NOT match that text, so the session wedges at the
 * ceiling.
 *
 * This module makes the package **re-check the request size on the way out**.
 * When the terminal error carries QDivZero's over-capacity marker AND the
 * estimated input tokens exceed the destination model's `contextWindow`, the
 * message is rewritten into a pi-recognizable overflow so pi compacts and
 * retries instead of wedging. The marker alone is not enough — a 400 may be
 * caused by other violations — so the rewrite conservatively requires the
 * request to be over the window, and the original provider text is preserved
 * in the rewritten message.
 *
 * A 503 (measured on very large prompts as an HTML "Service unavailable" page)
 * is deliberately NOT reclassified: pi-ai treats 503 as retryable and QDivZero's
 * capacity errors are transient — GPU capacity fluctuates, so a retry is the
 * right response.
 *
 * Estimation ratio: chars/3.47 with the system prompt and tool schemas counted
 * explicitly. This is a heuristic for deciding whether the marker is plausibly
 * an overflow — it never fabricates model metadata.
 */

import type {
	AssistantMessage,
	AssistantMessageEventStream,
	Context,
	Model,
	ProviderStreams,
} from "@earendil-works/pi-ai";

/**
 * The body QDivZero's gateway returns (HTTP 400) for an over-capacity request.
 * Measured 2026-12-09 and shipped as `QDIV0_ENDPOINT_FACTS.overContextSignal`.
 */
export const QDIV0_OVER_CONTEXT_SIGNAL = "GPU selection or capacity is unavailable.";

/**
 * Characters per token used for the request-size estimate. Same ratio as the
 * issue's offline measurements (chars/3.47); a conservative, provider-agnostic
 * heuristic, never a capability claim.
 */
export const ESTIMATED_CHARS_PER_TOKEN = 3.47;

/**
 * Estimate the input tokens of an outgoing request from its character size.
 * Returns 0 when the context cannot be serialized (nothing is reclassified).
 */
export function estimateRequestTokens(
	context: Pick<Context, "systemPrompt" | "messages" | "tools"> | undefined,
): number {
	if (!context) return 0;
	const systemChars = typeof context.systemPrompt === "string" ? context.systemPrompt.length : 0;
	const toolsChars = safeJsonLength(context.tools);
	const messagesChars = safeJsonLength(context.messages);
	const total = systemChars + toolsChars + messagesChars;
	if (!Number.isFinite(total) || total <= 0) return 0;
	return Math.ceil(total / ESTIMATED_CHARS_PER_TOKEN);
}

function safeJsonLength(value: unknown): number {
	if (value === undefined || value === null) return 0;
	if (Array.isArray(value) && value.length === 0) return 0;
	try {
		return JSON.stringify(value)?.length ?? 0;
	} catch {
		return 0;
	}
}

/**
 * Estimates already computed for a request, keyed on the context object the
 * wrappers receive unchanged. The message count is the invalidation signature:
 * an appended transcript re-computes instead of reading a stale number, while
 * the classifier and the mid-conversation guard inside one request share a
 * single serialization (issue #64, S6).
 */
const requestTokenEstimates = new WeakMap<object, { messageCount: number; tokens: number }>();

/**
 * `estimateRequestTokens` memoized per request context. Same result as the pure
 * function; the point is that two layers asking about the same request do not
 * serialize it twice.
 */
export function memoizedRequestTokens(
	context: Pick<Context, "systemPrompt" | "messages" | "tools"> | undefined,
): number {
	if (!context || typeof context !== "object") return estimateRequestTokens(context);
	const messageCount = Array.isArray(context.messages) ? context.messages.length : -1;
	const cached = requestTokenEstimates.get(context);
	if (cached !== undefined && cached.messageCount === messageCount) return cached.tokens;
	const tokens = estimateRequestTokens(context);
	requestTokenEstimates.set(context, { messageCount, tokens });
	return tokens;
}

/**
 * True when a terminal error message carries QDivZero's over-capacity marker
 * (with or without the `400: {...}` wrapper pi-ai adds).
 */
export function isQdiv0OverContext(message: Pick<AssistantMessage, "errorMessage"> | undefined): boolean {
	return typeof message?.errorMessage === "string" && message.errorMessage.includes(QDIV0_OVER_CONTEXT_SIGNAL);
}

/**
 * The gateway's over-capacity 503: an HTML page ("503 · Service unavailable |
 * Valendra") with no JSON error and no `error_type` in the sidecar. Measured
 * on the 2026-12-10/11 wedged turns at ~1.35–1.38 MB payloads (≈398k estimated
 * tokens): inside the catalog window, over the measured capacity edge.
 */
export const QDIV0_CAPACITY_503_SIGNAL = "Service unavailable";

/**
 * The estimate share a 503 must exceed before this classifier treats it as the
 * capacity edge instead of a transient dip: 35% of the window — below the
 * context-ceiling guard's default 40% so the reactive leg still catches
 * requests whose estimate slipped under the pre-send ceiling, and far above
 * the small transient 503s, which must stay retryable (measured: the gateway's
 * capacity fluctuates; the wedged turns sat at ≈40% of the window).
 */
export const CAPACITY_503_ESTIMATE_SHARE = 0.35;

/**
 * True when a terminal error is the gateway's HTML 503 capacity page, in either
 * surface pi-ai produces (the `formatProviderError` status prefix or the raw
 * HTML body): a bare 503 status word plus the page's title text.
 */
export function isQdiv0Capacity503(message: Pick<AssistantMessage, "errorMessage"> | undefined): boolean {
	const text = message?.errorMessage;
	return typeof text === "string" && /\b503\b/.test(text) && text.includes(QDIV0_CAPACITY_503_SIGNAL);
}

/**
 * An estimate, or a thunk that produces it. The thunk form exists so a
 * successful turn never serializes the context: the value is only resolved on
 * a terminal branch that actually classifies (issue #64, S6).
 */
type EstimatedInputTokens = number | (() => number);

function resolveEstimate(source: EstimatedInputTokens): number {
	return typeof source === "function" ? source() : source;
}

/** Build a resolver that runs the source at most once per stream. */
function onceResolved(source: EstimatedInputTokens): () => number {
	let resolved = false;
	let value = 0;
	return () => {
		if (!resolved) {
			resolved = true;
			value = resolveEstimate(source);
		}
		return value;
	};
}

/**
 * Reclassify a terminal assistant error as a context overflow when:
 *   1. QDivZero returned its over-capacity 400 for a request estimated to
 *      exceed the model's context window (the original branch), or
 *   2. the gateway answered its HTTP 503 HTML capacity page for a request
 *      estimated over the over-capacity edge — the 2026-12-10/11 measured wedge
 *      (sessions 01a2656b/01a26223): inside the catalog window, so the request
 *      was never compacted, and the owner's `retry.maxRetries: 200` spun the
 *      turn for hours. The rewrite is conservative: a within-window 503 stays
 *      retryable (the gateway's capacity fluctuates, a retry is right).
 *
 * Mutates and returns the message (the same object flows through the error
 * event and `result()`).
 *
 * `estimatedInputTokens` may be a thunk (issue #64): it is resolved inside the
 * branch that needs it, so an unrelated error or a successful turn pays
 * nothing.
 */
export function classifyContextOverflowError<T extends AssistantMessage>(
	message: T,
	model: Pick<Model<"openai-completions">, "contextWindow"> | { contextWindow?: number } | undefined,
	estimatedInputTokens: EstimatedInputTokens,
): T {
	if (message.stopReason !== "error") return message;

	const contextWindow = model?.contextWindow;
	const hasValidWindow = Number.isFinite(contextWindow) && contextWindow! > 0;

	if (isQdiv0OverContext(message) && hasValidWindow) {
		const inputTokens = resolveEstimate(estimatedInputTokens);
		if (Number.isFinite(inputTokens) && inputTokens > contextWindow!) {
			message.errorMessage =
				`Requested token count exceeds the model's maximum context length of ${contextWindow!} tokens ` +
				`(estimated ${Math.ceil(inputTokens)} input tokens). ` +
				`QDivZero's gateway answered HTTP 400 "${QDIV0_OVER_CONTEXT_SIGNAL}" for this over-window request, ` +
				`so the context must be compacted before retrying.`;
			return message;
		}
	}

	if (hasValidWindow && isQdiv0Capacity503(message)) {
		const inputTokens = resolveEstimate(estimatedInputTokens);
		if (Number.isFinite(inputTokens) && inputTokens > contextWindow! * CAPACITY_503_ESTIMATE_SHARE) {
			message.errorMessage =
				`Requested token count exceeds the model's maximum context length of ${contextWindow!} tokens ` +
				`(estimated ${Math.ceil(inputTokens)} input tokens — the estimate is at least half the window, ` +
				`the zone where QDivZero's gateway answered HTTP 503 with its HTML capacity page for this request). ` +
				`Compact the conversation and retry; blind retries at this size keep failing.`;
			return message;
		}
	}

	return message;
}

/**
 * Wrap a provider stream so its terminal error is classified against the size
 * of the request that produced it. Both the `error` event and `result()` yield
 * the same (mutated) message, so iterating consumers and `result()`-only
 * consumers agree.
 */
export function classifyStreamContextOverflow(
	stream: AssistantMessageEventStream,
	model: { contextWindow?: number } | undefined,
	estimatedInputTokens: EstimatedInputTokens,
): AssistantMessageEventStream {
	const estimate = onceResolved(estimatedInputTokens);
	const rewrite = (message: AssistantMessage | undefined): AssistantMessage | undefined => {
		if (message) classifyContextOverflowError(message, model, estimate);
		return message;
	};
	const resultPromise = stream.result().then(rewrite);

	return new Proxy(stream, {
		get(target, property, receiver) {
			if (property === "result") return () => resultPromise;
			if (property === Symbol.asyncIterator) {
				return () => {
					const iterator = target[Symbol.asyncIterator]();
					return {
						async next() {
							const step = await iterator.next();
							if (!step.done && step.value?.type === "error") rewrite(step.value.error);
							return step;
						},
						async return(value?: unknown) {
							return iterator.return ? iterator.return(value) : { done: true, value };
						},
						async throw(error?: unknown) {
							if (iterator.throw) return iterator.throw(error);
							throw error;
						},
						[Symbol.asyncIterator]() {
							return this;
						},
					};
				};
			}
			const value = Reflect.get(target, property, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as AssistantMessageEventStream;
}

/**
 * Wrap every `stream`/`streamSimple` call so a QDivZero over-window request whose
 * gateway answer is the over-capacity 400 is surfaced as a context overflow.
 *
 * The estimate is lazy and memoized on the request context (issue #64): a
 * successful turn never serializes the transcript, and the mid-conversation
 * guard inside this wrapper reads the same memoized number instead of
 * serializing it a second time.
 */
export function withContextOverflowClassification(api: ProviderStreams): ProviderStreams {
	return {
		...api,
		stream: (model, context, options) =>
			classifyStreamContextOverflow(api.stream(model, context, options), model, () =>
				memoizedRequestTokens(context as never),
			),
		streamSimple: (model, context, options) =>
			classifyStreamContextOverflow(api.streamSimple(model, context, options), model, () =>
				memoizedRequestTokens(context as never),
			),
	};
}
