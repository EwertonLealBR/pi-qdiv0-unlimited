import { describe, expect, test } from "bun:test";
import { isContextOverflow, normalizeContext } from "@earendil-works/pi-ai";
import {
	classifyContextOverflowError,
	classifyStreamContextOverflow,
	estimateRequestTokens,
	ESTIMATED_CHARS_PER_TOKEN,
	isQdiv0OverContext,
	QDIV0_OVER_CONTEXT_SIGNAL,
	withContextOverflowClassification,
} from "../src/context-overflow-classifier.ts";
import type { AssistantMessage, AssistantMessageEventStream, ProviderStreams } from "@earendil-works/pi-ai";

const OVER_CONTEXT_400_WRAPPED = `400: {"message":"${QDIV0_OVER_CONTEXT_SIGNAL}","type":"invalid_request_error"}`;

function errorMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		provider: "qdiv0",
		api: "openai-completions",
		model: "qwen3.6",
		content: [],
		usage: {
			input: 300_000,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 300_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: OVER_CONTEXT_400_WRAPPED,
		timestamp: 1,
		...overrides,
	} as AssistantMessage;
}

const WINDOW = 262_144;

describe("estimateRequestTokens", () => {
	test("normalized (TranscriptContext) estimate never under-counts compared to raw Context", () => {
		// Runtime: pi now hands the provider a TranscriptContext (systemPrompt & tools
		// folded into messages[0] as toolsAdded).  estimateRequestTokens must not
		// under-count when the prompt is expressed via normalizeContext vs the legacy
		// raw Context shape.
		const systemPrompt = "s".repeat(3_470);
		const messages = [{ role: "user", content: "m".repeat(3_470) }];
		const tools = [{ name: "bash", description: "t".repeat(3_470) }];

		const raw = estimateRequestTokens({
			systemPrompt,
			messages,
			tools,
		} as never);
		const normalized = estimateRequestTokens(normalizeContext({ systemPrompt, messages, tools } as never));

		// Must be > 0 (not empty) and must never under-count.
		expect(normalized).toBeGreaterThan(0);
		expect(normalized).toBeGreaterThanOrEqual(raw);
	});

	test("counts system prompt, tool schemas and message bodies at the documented ratio", () => {
		const systemPrompt = "s".repeat(3_470);
		const messages = [{ role: "user", content: "m".repeat(3_470) }];
		const tools = [{ name: "bash", description: "t".repeat(3_470) }];
		const chars = systemPrompt.length + JSON.stringify(messages).length + JSON.stringify(tools).length;
		expect(estimateRequestTokens({ systemPrompt, messages, tools } as never)).toBe(
			Math.ceil(chars / ESTIMATED_CHARS_PER_TOKEN),
		);
		expect(ESTIMATED_CHARS_PER_TOKEN).toBe(3.47);
	});

	test("returns 0 for an empty or unserializable context instead of over-claiming", () => {
		expect(estimateRequestTokens(undefined)).toBe(0);
		expect(estimateRequestTokens({ systemPrompt: "", messages: [], tools: [] })).toBe(0);
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		expect(estimateRequestTokens({ messages: [circular] as never })).toBe(0);
	});
});

describe("isQdiv0OverContext", () => {
	test("matches QDivZero's over-capacity 400 with or without pi-ai's status wrapper", () => {
		expect(isQdiv0OverContext({ errorMessage: QDIV0_OVER_CONTEXT_SIGNAL })).toBe(true);
		expect(isQdiv0OverContext({ errorMessage: OVER_CONTEXT_400_WRAPPED })).toBe(true);
	});

	test("does not match unrelated errors or a missing message", () => {
		expect(
			isQdiv0OverContext({
				errorMessage: "Stream ended without finish_reason",
			}),
		).toBe(false);
		expect(isQdiv0OverContext({ errorMessage: "" })).toBe(false);
		expect(isQdiv0OverContext(undefined)).toBe(false);
	});
});

describe("classifyContextOverflowError", () => {
	test("reclassifies an over-window over-capacity 400 into a pi-recognizable context overflow", () => {
		const message = errorMessage();
		const result = classifyContextOverflowError(message, { contextWindow: WINDOW }, WINDOW + 1);
		expect(result).toBe(message);
		expect(isContextOverflow(message, WINDOW)).toBe(true);
		// The original provider text is preserved, never silently discarded.
		expect(message.errorMessage).toContain(QDIV0_OVER_CONTEXT_SIGNAL);
	});

	test("leaves a over-capacity 400 on a within-window request untouched", () => {
		const message = errorMessage();
		const before = message.errorMessage;
		classifyContextOverflowError(message, { contextWindow: WINDOW }, WINDOW);
		expect(message.errorMessage).toBe(before);
		expect(isContextOverflow(message, WINDOW)).toBe(false);
	});

	test("leaves non-error stops and non-generic errors untouched", () => {
		const stop = errorMessage({
			stopReason: "stop" as AssistantMessage["stopReason"],
			usage: { ...errorMessage().usage, input: 0, totalTokens: 0 },
		});
		classifyContextOverflowError(stop, { contextWindow: WINDOW }, WINDOW + 1);
		expect(isContextOverflow(stop, WINDOW)).toBe(false);

		const unrelated = errorMessage({
			errorMessage: "400: rate limit exceeded",
		});
		classifyContextOverflowError(unrelated, { contextWindow: WINDOW }, WINDOW + 1);
		expect(unrelated.errorMessage).toBe("400: rate limit exceeded");
		expect(isContextOverflow(unrelated, WINDOW)).toBe(false);
	});

	test("never reclassifies without a finite positive context window", () => {
		for (const model of [undefined, {}, { contextWindow: 0 }, { contextWindow: Number.NaN }]) {
			const message = errorMessage();
			const before = message.errorMessage;
			classifyContextOverflowError(message, model as never, WINDOW + 1);
			expect(message.errorMessage).toBe(before);
			expect(isContextOverflow(message, WINDOW)).toBe(false);
		}
	});
});

describe("classifyContextOverflowError — gateway capacity 503 branch", () => {
	const CAPACITY_503_WRAPPED = "QDivZero API error (503): 503 · Service unavailable | Valendra";

	function capacity503Message(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
		return errorMessage({ errorMessage: CAPACITY_503_WRAPPED, ...overrides });
	}

	test("reclassifies the measured wedge: 503 HTML at an estimate near half the window", () => {
		// The 2026-12-10/11 wedged turns: ≈398k estimated tokens on the 1M window.
		const message = capacity503Message();
		const estimate = 398_000;
		const result = classifyContextOverflowError(message, { contextWindow: 1_000_000 }, estimate);
		expect(result).toBe(message);
		expect(isContextOverflow(message, 1_000_000)).toBe(true);
		// Not retryable: pi must compact, not spin its retry budget.
		expect((message.errorMessage ?? "").includes(CAPACITY_503_WRAPPED)).toBe(false);
		expect(message.errorMessage).toContain("503");
	});

	test("leaves a within-window 503 untouched — transient capacity is retried, never compacted", () => {
		// A small request that hits a transient capacity 503 must stay retryable.
		const message = capacity503Message();
		const before = message.errorMessage;
		classifyContextOverflowError(message, { contextWindow: 1_000_000 }, 10_000);
		expect(message.errorMessage).toBe(before);
	});

	test("leaves a 503 without a valid window untouched — never guesses metadata", () => {
		const message = capacity503Message();
		const before = message.errorMessage;
		classifyContextOverflowError(message, undefined, 398_000);
		expect(message.errorMessage).toBe(before);
	});

	test("keeps non-503 errors through the same path untouched", () => {
		const message = errorMessage({ errorMessage: "HTTP 502 bad gateway" });
		const before = message.errorMessage;
		classifyContextOverflowError(message, { contextWindow: 1_000_000 }, 398_000);
		expect(message.errorMessage).toBe(before);
	});
});

describe("classifyStreamContextOverflow / withContextOverflowClassification", () => {
	test("the structural wrapper preserves the api surface and only names classification for stream calls", () => {
		const calls: string[] = [];
		const fake = {
			stream: () => {
				calls.push("stream");
				return {} as AssistantMessageEventStream;
			},
			streamSimple: () => {
				calls.push("streamSimple");
				return {} as AssistantMessageEventStream;
			},
			fetchDeferred: () => {
				calls.push("fetchDeferred");
				return {} as AssistantMessageEventStream;
			},
		} as unknown as ProviderStreams;
		const wrapped = withContextOverflowClassification(fake);
		expect(typeof wrapped.stream).toBe("function");
		expect(typeof wrapped.streamSimple).toBe("function");
		expect(typeof wrapped.fetchDeferred).toBe("function");
	});

	test("classifyStreamContextOverflow rewrites the terminal error event and result()", async () => {
		const message = errorMessage();
		const stream = {
			result: async () => message,
			[Symbol.asyncIterator]: async function* () {
				yield { type: "error", reason: "error", error: message };
			},
		} as unknown as AssistantMessageEventStream;

		const wrapped = classifyStreamContextOverflow(stream, { contextWindow: WINDOW }, WINDOW + 1);
		for await (const event of wrapped) {
			expect((event as { type: string }).type).toBe("error");
		}
		const final = await wrapped.result();
		expect(isContextOverflow(final, WINDOW)).toBe(true);
	});
});
