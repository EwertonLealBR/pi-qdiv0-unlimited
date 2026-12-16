/**
 * ACCEPTANCE TESTS — issue #16 pattern, re-grounded on QDivZero (2026-12-09).
 *
 * https://github.com/gtrabanco/pi-qdiv0-unlimited/issues/16
 *
 * The bug: pi-ai's buildRequest maps `reasoning: "off"` to
 * `reasoningEffort: undefined`, then fires the "off" branch which only
 * sends `reasoning_effort` when `model.thinkingLevelMap?.off` is a string.
 * A catalog entry without an off map → no `reasoning_effort` on the wire →
 * the gateway reasons by default → runaway reasoning → `finish_reason:
 * "length"` with ZERO answer text → empty assistant message → wedge.
 *
 * The fix: every QDivZero reasoning model carries `thinkingLevelMap` in its
 * generated catalog entry (source: live probe battery, 2026-12-09 against
 * https://api.qdiv0.com/v1). MEASURED: `none` gives 0 reasoning tokens on
 * every reasoning unlimited model, so every reasoning map sends `off → "none"`.
 * `minimal` answers HTTP 400 on the Qwen models and Fusion (suppressed with a
 * `null` map entry); GLM 5.3 Flash accepts the full ladder.
 *
 * These tests drive the real pi-ai `openai-completions` adapter end-to-end
 * through the real provider against a mock gateway that captures the request
 * body. No network: fetch is injected.
 */

import { describe, expect, test } from "bun:test";
import { normalizeContext, type Model } from "@earendil-works/pi-ai";
import { toModel } from "../src/fetch-models.ts";
import { createQdiv0CompatibleProvider } from "../src/provider-factory.ts";
import { QDIV0_PROVIDER } from "../src/providers.ts";
import { QDIV0_GENERATED_MODELS } from "../scripts/models.generated.ts";

type Json = Record<string, unknown>;

const SOURCE = {
	providerId: "qdiv0",
	baseUrl: "https://api.qdiv0.com/v1",
} as const;

/** A catalog model by id, optionally with extra fields applied. */
function modelFor(id: string, extra?: Partial<Model<"openai-completions">>): Model<"openai-completions"> {
	const entry = QDIV0_GENERATED_MODELS.find((e) => e.id === id);
	if (!entry) throw new Error(`generated catalog is missing model "${id}"`);
	return { ...toModel(entry, SOURCE), ...extra };
}

/**
 * Mock gateway that captures the last request body and replays a simple
 * answer (no reasoning blocks — those are the gateway's responsibility).
 */
function capturingGateway() {
	let body: Json = {};
	const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
		body = JSON.parse(init!.body as string) as Json;
		const chunks = [
			'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"test","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n',
			'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
			"data: [DONE]\n\n",
		];
		return new Response(
			new ReadableStream({
				start(controller) {
					const encoder = new TextEncoder();
					for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
					controller.close();
				},
			}),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);
	}) as unknown as typeof fetch;
	return { fetchImpl, lastBody: () => body };
}

/** Drive one turn through the real provider and consume to completion. */
async function runTurn(
	model: Model<"openai-completions">,
	gateway: { fetchImpl: typeof fetch },
	options: { reasoningEffort?: "xhigh" } = {},
): Promise<unknown> {
	const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);
	const stream = provider.stream(
		model,
		normalizeContext({
			systemPrompt: "You are a helper",
			messages: [{ role: "user", content: "hi" }] as never,
			tools: [],
		}),
		{ apiKey: "sk-test", fetch: gateway.fetchImpl, ...options },
	);
	for await (const _event of stream) {
		// consume to completion
	}
	return await stream.result();
}

describe("issue #16 — thinkingLevelMap flows to the wire", () => {
	test("unlimited:qwen/qwen4-35b with reasoning: 'off' sends reasoning_effort: 'none'", async () => {
		const model = modelFor("unlimited:qwen/qwen4-35b");
		expect(model.thinkingLevelMap?.off).toBe("none");
		expect(model.reasoning).toBe(true);
		expect(model.compat?.supportsReasoningEffort).toBe(true);

		const gateway = capturingGateway();
		await runTurn(model, gateway);

		// The decisive wire contract: reasoning_effort must be "none" (not absent).
		expect(gateway.lastBody().reasoning_effort).toBe("none");
	});

	test("unlimited:z.ai/glm-5.3-flash with reasoning: 'off' sends reasoning_effort: 'none'", async () => {
		const model = modelFor("unlimited:z.ai/glm-5.3-flash");
		expect(model.thinkingLevelMap?.off).toBe("none");
		expect(model.reasoning).toBe(true);

		const gateway = capturingGateway();
		await runTurn(model, gateway);

		expect(gateway.lastBody().reasoning_effort).toBe("none");
	});

	test("unlimited:qwen/qwen3.6-35b with reasoning: 'off' sends reasoning_effort: 'none'", async () => {
		const model = modelFor("unlimited:qwen/qwen3.6-35b");
		expect(model.thinkingLevelMap?.off).toBe("none");
		expect(model.reasoning).toBe(true);

		const gateway = capturingGateway();
		await runTurn(model, gateway);

		expect(gateway.lastBody().reasoning_effort).toBe("none");
	});

	test("fusion is non-reasoning: reasoning: 'off' sends NO reasoning_effort", async () => {
		// MEASURED 2026-12-09: the gateway reports 0 reasoning tokens at every
		// effort level — the model does not reason, so pi gets only `off` and
		// there is nothing to send.
		const model = modelFor("unlimited:fusion");
		expect(model.reasoning).toBe(false);
		expect(model.thinkingLevelMap?.off).toBeUndefined();

		const gateway = capturingGateway();
		await runTurn(model, gateway);

		expect("reasoning_effort" in gateway.lastBody()).toBe(false);
	});

	test("a non-off level reaches the wire verbatim (xhigh)", async () => {
		// xhigh is opt-in: pi-ai only lists it when the map carries a non-null
		// entry, and the gateway accepts it (measured 2026-12-09 on the Qwen
		// models and GLM).
		const model = modelFor("unlimited:qwen/qwen4-35b");
		const gateway = capturingGateway();
		await runTurn(model, gateway, { reasoningEffort: "xhigh" });

		expect(gateway.lastBody().reasoning_effort).toBe("xhigh");
	});

	test("unlimited:qwen/qwen4-35b reasoningEffortValues is the measured ladder", async () => {
		// MEASURED: none→0 reasoning tokens, low/medium/high/xhigh reasoned,
		// minimal and max → HTTP 400 — so the catalog stops at xhigh and never
		// offers minimal (the null map entry suppresses it).
		const entry = QDIV0_GENERATED_MODELS.find((e) => e.id === "unlimited:qwen/qwen4-35b");
		expect(entry).toBeDefined();
		expect(entry!.reasoningEffortValues).toEqual(["none", "low", "medium", "high", "xhigh"]);
		expect(entry!.thinkingLevelMap?.off).toBe("none");
		expect(entry!.thinkingLevelMap?.minimal).toBeNull();
	});

	test("unlimited:z.ai/glm-5.3-flash reasoningEffortValues includes 'minimal'", async () => {
		// MEASURED: the full ladder none…max answers 200 on this model alone.
		const entry = QDIV0_GENERATED_MODELS.find((e) => e.id === "unlimited:z.ai/glm-5.3-flash");
		expect(entry).toBeDefined();
		expect(entry!.reasoningEffortValues).toContain("minimal");
		expect(entry!.reasoningEffortValues).toContain("max");
	});
});
