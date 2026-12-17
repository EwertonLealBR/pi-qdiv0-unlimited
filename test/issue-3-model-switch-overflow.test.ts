/**
 * ACCEPTANCE TESTS — issue #3
 * "Tracking: upstream pi fix for cross-model thinking replay inflating the
 * request (QDivZero 400 on model switch)".
 *
 * https://github.com/gtrabanco/pi-qdiv0-unlimited/issues/3
 *
 * The bug: pi-ai's `transformMessages` downgrades a previous model's `thinking`
 * blocks to plain assistant text with **no size bound** when history is replayed
 * into a different model. Switching from a 1M-context model (glm5.3-flash,
 * deepseek-v4-flash) to a 262K one (`qwen3.6`) therefore overflows the window,
 * and QDivZero's LiteLLM gateway answers the generic
 *   HTTP 400 `GPU selection or capacity is unavailable.`
 * instead of naming the context overflow.
 *
 * Two layers were required to actually fix the user-visible failure:
 *
 *  1. pi-ai >= 1.3.0 DROPS thinking blocks produced by a different model in
 *     `transformMessages` (`if (!isSameModel) return []`) — the upstream fix
 *     this issue asked for. The package's own extension-side guard
 *     (`src/cross-model-thinking-guard.ts`, the pre-1.3.0 mitigation) was
 *     REMOVED in package 1.4.0 together with the `>=1.3.0` peer floor: every
 *     supported pi now ships the upstream drop, so the replayed-thinking
 *     scenario can no longer overflow. The first test below pins that
 *     upstream behavior through the real adapter.
 *  2. The provider **re-checks the outcome on the way back**: when a request
 *     still exceeds the target model's context window and the gateway answers
 *     the generic 400, that error is reclassified into a recognizable context
 *     overflow. pi's auto-compaction keys on pi-ai's
 *     `isContextOverflow()`; the generic text does not match it, so today the
 *     session wedges permanently at the ceiling (upstream
 *     earendil-works/pi#9409, listed by the issue). Reclassifying the error lets
 *     pi compact and retry instead of stalling. Since the owner's 2026-12-17
 *     order the pre-send context-ceiling guard is opt-in
 *     (`QDIV0_COMPACT_THRESHOLD_PCT`), so this response-side layer is the
 *     always-on rescue path and is tested with an over-window request pi-ai
 *     cannot shrink (oversized USER content): users legitimately paste
 *     hundreds of thousands of tokens into a 262K window, the gateway answers
 *     the opaque generic 400, and pi must still be able to recognize it as an
 *     overflow.
 *
 * These tests are FROZEN acceptance criteria. They drive the real pi-ai
 * `openai-completions` adapter end-to-end through the real provider and a mock
 * QDivZero gateway (no network; fetch is injected). The gateway mimics QDivZero exactly:
 * it returns the generic 400 whenever the body overflows the model's window.
 */

import { describe, expect, test } from "bun:test";
import { isContextOverflow, normalizeContext } from "@earendil-works/pi-ai";
import { baselineModels } from "../src/fetch-models.ts";
import { createQdiv0CompatibleProvider } from "../src/provider-factory.ts";
import { QDIV0_PROVIDER } from "../src/providers.ts";

const SOURCE = {
	providerId: "qdiv0",
	baseUrl: QDIV0_PROVIDER.baseUrl,
} as const;

/** The exact generic body QDivZero's gateway returns for an over-window request. */
const GENERIC_QDIV0_400 = "GPU selection or capacity is unavailable.";

/**
 * Char→token ratio the maintainer used for the offline session measurements in
 * the issue (chars/3.47 + tools + system). The mock gateway uses the same ratio
 * to decide overflow, so the test mirrors the real gateway's behavior.
 */
const CHARS_PER_TOKEN = 3.47;

const SYSTEM_PROMPT = "You are a coding assistant.";

interface TestBlock {
	type: string;
	thinking?: string;
	text?: string;
	id?: string;
	name?: string;
	arguments?: unknown;
	[key: string]: unknown;
}

interface TestMessage {
	role: string;
	provider?: string;
	api?: string;
	model?: string;
	content?: unknown;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	usage?: Record<string, unknown>;
	stopReason?: string;
	timestamp?: number;
	[key: string]: unknown;
}

function modelFor(id: string): ReturnType<typeof baselineModels>[number] {
	const model = baselineModels(SOURCE).find((candidate) => candidate.id === id);
	if (!model) throw new Error(`catalog model not found: ${id}`);
	return model;
}

const TARGET = modelFor("unlimited:qwen/qwen3.6-35b"); // 262,144-token window — the issue's destination model.

function emptyUsage(): Record<string, unknown> {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/**
 * A realistic session that triggers the issue: research done on a 1M-context
 * model (glm5.3-flash) then replayed into qwen3.6 (262K). The reasoning trace is
 * the degenerate-size one the issue measured in the wild.
 */
function crossModelReasoningSession(reasoningChars: number): TestMessage[] {
	return [
		{
			role: "user",
			content: "research the codebase and report back",
			timestamp: 1,
		},
		{
			role: "assistant",
			provider: "qdiv0",
			api: "openai-completions",
			model: "unlimited:z.ai/glm-5.3-flash",
			content: [
				{ type: "thinking", thinking: "R".repeat(reasoningChars) },
				{ type: "text", text: "I inspected the repository." },
				{
					type: "toolCall",
					id: "call_1",
					name: "bash",
					arguments: { command: "ls -R" },
				},
			],
			usage: emptyUsage(),
			stopReason: "toolUse",
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "bash",
			content: [{ type: "text", text: "src/index.ts" }],
			isError: false,
			timestamp: 3,
		},
		{ role: "user", content: "now summarize what you found", timestamp: 4 },
	];
}

/**
 * A session whose USER content alone exceeds the destination window — the
 * over-window case pi-ai cannot mitigate, so only the provider's own size
 * re-check (layer 2) can rescue it from the opaque 400.
 */
function overWindowUserSession(contentChars: number): TestMessage[] {
	return [
		{ role: "user", content: "U".repeat(contentChars), timestamp: 1 },
		{ role: "user", content: "summarize the above", timestamp: 2 },
	];
}

const WITHIN_WINDOW_SESSION: TestMessage[] = [
	{ role: "user", content: "hello", timestamp: 1 },
	{
		role: "assistant",
		provider: "qdiv0",
		api: "openai-completions",
		model: "unlimited:qwen/qwen3.6-35b",
		content: [{ type: "text", text: "hi" }],
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: 2,
	},
];

/** An SSE stream that completes cleanly with the given assistant text. */
function okSse(text: string): Response {
	const encoder = new TextEncoder();
	return new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(
					encoder.encode(
						`data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"qwen3.6","choices":[{"index":0,"delta":{"role":"assistant","content":"${text}"},"finish_reason":"stop"}]}\n\n`,
					),
				);
				controller.enqueue(encoder.encode("data: [DONE]\n\n"));
				controller.close();
			},
		}),
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
}

/** QDivZero's generic 400, exactly as the live gateway shapes it. */
function generic400(): Response {
	return new Response(
		JSON.stringify({
			error: {
				message: GENERIC_QDIV0_400,
				type: "invalid_request_error",
				code: "invalid_request",
			},
		}),
		{ status: 400, headers: { "content-type": "application/json" } },
	);
}

interface MockGateway {
	fetchImpl: typeof fetch;
	lastBodyChars(): number;
	lastBody: () => Record<string, unknown>;
}

/**
 * A mock QDivZero gateway: over-window requests get the opaque generic 400 (what the
 * real gateway does today); everything else succeeds. `alwaysFail` forces the
 * generic 400 even for within-window requests (a non-overflow 400).
 */
function createGateway(
	model: ReturnType<typeof baselineModels>[number],
	options: { alwaysFail?: boolean } = {},
): MockGateway {
	let bodyChars = 0;
	let body: Record<string, unknown> = {};
	const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
		const raw = init?.body as string;
		bodyChars = raw.length;
		body = JSON.parse(raw) as Record<string, unknown>;
		const overWindow = raw.length / CHARS_PER_TOKEN > model.contextWindow;
		if (options.alwaysFail || overWindow) return generic400();
		return okSse("done");
	}) as unknown as typeof fetch;
	return { fetchImpl, lastBodyChars: () => bodyChars, lastBody: () => body };
}

interface TerminalMessage {
	stopReason?: string;
	errorMessage?: string;
	content?: TestBlock[];
}

async function runTurn(
	messages: TestMessage[],
	gateway: MockGateway,
	model = TARGET,
): Promise<{ final: TerminalMessage; events: Array<Record<string, unknown>> }> {
	const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);
	const stream = provider.stream(
		model,
		normalizeContext({
			systemPrompt: SYSTEM_PROMPT,
			messages: messages as never,
			tools: [],
		}),
		{ apiKey: "sk-test", fetch: gateway.fetchImpl },
	);
	const events: Array<Record<string, unknown>> = [];
	for await (const event of stream) events.push(event as Record<string, unknown>);
	const final = (await stream.result()) as unknown as TerminalMessage;
	return { final, events };
}

describe("issue #3 — an over-window replay must not wedge the session on QDivZero's generic 400", () => {
	test("pi-ai >= 1.3.0 drops the cross-model reasoning itself: the replayed session fits", async () => {
		// The reasoning trace alone is ~2.5x qwen3.6's window — the exact situation
		// the issue documents. No extension-side guard exists anymore (removed in
		// package 1.4.0): what happens here is pi-ai's own behavior — since 1.3.0,
		// `transformMessages` drops thinking blocks from another model outright
		// (upstream fix for this issue), so the replayed prefix fits and the turn
		// succeeds. This pins the upstream fix the removed guard used to mirror.
		const messages = crossModelReasoningSession(1_200_000);

		const gateway = createGateway(TARGET);
		const { final } = await runTurn(messages, gateway);

		// pi-ai dropped the cross-model thinking before serializing: the gateway
		// saw a body that fits qwen3.6's window and the turn completes.
		expect(gateway.lastBodyChars() / CHARS_PER_TOKEN).toBeLessThan(TARGET.contextWindow);
		expect(final.stopReason).toBe("stop");
		expect((final.content ?? []).map((block) => block.text).join("")).toContain("done");
	});

	test("a genuinely over-window request pi-ai cannot shrink is still rescued: the shipped request's opaque 400 is reclassified as a context overflow", async () => {
		// Oversized USER content (~2.5x qwen3.6's window) — pi-ai never drops user
		// text. Since the owner's 2026-12-17 order the context-ceiling guard is
		// OFF unless configured, so this request SHIPS and the gateway answers its
		// opaque generic 400; the response-side classifier rewrites that body into
		// the overflow wording pi compacts on (compact-and-retry keeps recent
		// context verbatim — no useful context is lost). The pre-send guard
		// remains the opt-in fast path (QDIV0_COMPACT_THRESHOLD_PCT); its unit
		// corpus lives in test/context-ceiling-guard.test.ts.
		const messages = overWindowUserSession(1_200_000);
		const gateway = createGateway(TARGET);
		const { final } = await runTurn(messages as never, gateway);

		// Guard off by default: the request shipped (the gateway saw the body).
		expect(gateway.lastBodyChars()).toBeGreaterThan(0);
		expect(final.stopReason).toBe("error");

		// The decisive contract is unchanged: pi must recognize this as a context
		// overflow so auto-compaction can rescue the session.
		expect(isContextOverflow(final as never, TARGET.contextWindow)).toBe(true);
	});
});

describe("issue #3 — reclassification is conservative", () => {
	test("a generic 400 on a within-window request stays a generic error, never a false overflow", async () => {
		const gateway = createGateway(TARGET, { alwaysFail: true });
		const { final } = await runTurn(WITHIN_WINDOW_SESSION, gateway);

		expect(gateway.lastBodyChars() / CHARS_PER_TOKEN).toBeLessThan(TARGET.contextWindow);
		expect(final.stopReason).toBe("error");
		expect(final.errorMessage ?? "").toContain(GENERIC_QDIV0_400);
		expect(isContextOverflow(final as never, TARGET.contextWindow)).toBe(false);
	});
});
