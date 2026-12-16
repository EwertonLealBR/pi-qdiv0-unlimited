/**
 * ACCEPTANCE TESTS — issue #34/#36 pattern, re-grounded on QDivZero (2026-12-09).
 *
 * #34 "qwen3.8-flash: QDivZero confirms max_tokens does not bound reasoning and the
 * excess bills the quota — send max_completion_tokens as the interim bound."
 * https://github.com/gtrabanco/pi-qdiv0-unlimited/issues/34
 *
 * QDivZero's measurement is the opposite of the NaN-era case: `max_tokens` bounds the TOTAL
 * (reasoning plus answer) — measured 2026-12-09: `max_tokens: 64` with
 * `reasoning_effort: high` returned `finish_reason: "length"`,
 * `completion_tokens: 64`, empty content. Every catalog model therefore
 * declares `maxTokensField: "max_tokens"` and no model needs the interim
 * field; the sanitizer's per-model opt-in stays for user overrides.
 *
 * These tests are the contract. They drive the real pi-ai
 * `openai-completions` adapter end-to-end through the real provider (including
 * the strict-schema sanitizer wrapper) against a mock QDivZero gateway that captures
 * the request body. No network: fetch is injected.
 */

import { describe, expect, test } from "bun:test";
import { normalizeContext, type Model } from "@earendil-works/pi-ai";
import { toModel } from "../src/fetch-models.ts";
import { createQdiv0CompatibleProvider } from "../src/provider-factory.ts";
import { QDIV0_PROVIDER } from "../src/providers.ts";
import { QDIV0_GENERATED_MODELS } from "../scripts/models.generated.ts";
import { MANUAL_OVERRIDES } from "../scripts/manual-overrides.ts";
import { sanitizeOpenAICompatPayload } from "../src/openai-compat-sanitizer.ts";

type Json = Record<string, unknown>;

const SOURCE = {
	providerId: "qdiv0",
	baseUrl: "https://api.qdiv0.com/v1",
} as const;

/** A catalog model by id. */
function modelFor(id: string): Model<"openai-completions"> {
	const entry = QDIV0_GENERATED_MODELS.find((e) => e.id === id);
	if (!entry) throw new Error(`generated catalog is missing model "${id}"`);
	return toModel(entry, SOURCE);
}

/**
 * Mock QDivZero gateway that captures the last request body and replays a simple
 * answer (no reasoning blocks — the gateway's responsibility).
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

/** Drive one turn through the real provider (sanitizer included) and consume it. */
async function runTurn(model: Model<"openai-completions">, gateway: { fetchImpl: typeof fetch }): Promise<unknown> {
	const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);
	const stream = provider.stream(
		model,
		normalizeContext({
			systemPrompt: "You are a helper",
			messages: [{ role: "user", content: "hi" }] as never,
			tools: [],
		}),
		{ apiKey: "sk-test", fetch: gateway.fetchImpl, maxTokens: 32_768 },
	);
	for await (const _event of stream) {
		// consume to completion
	}
	return await stream.result();
}

describe("issue #34 pattern — QDivZero bills against max_tokens on every model", () => {
	test("every catalog entry declares maxTokensField 'max_tokens' (measured 2026-12-09)", () => {
		for (const entry of QDIV0_GENERATED_MODELS) {
			expect(entry.compat?.maxTokensField, entry.id).toBe("max_tokens");
		}
		// No manual override switches the field on any catalog model: the
		// gateway's `max_tokens` bounded reasoning PLUS answer (measured:
		// max_tokens 64 + reasoning_effort high → completion_tokens 64,
		// finish_reason length), so no model needs max_completion_tokens.
		for (const [modelId, override] of Object.entries(MANUAL_OVERRIDES)) {
			expect(override.maxTokensField, modelId).toBeUndefined();
		}
	});

	test("the provenance note records the measurement", () => {
		const entry = QDIV0_GENERATED_MODELS.find((e) => e.id === "unlimited:qwen/qwen-3.8-27b");
		const note = entry!.notes?.join(" ") ?? "";
		expect(note).toContain("max_tokens");
		expect(note).toContain("2026-12-09");
		expect(/bounds reasoning PLUS answer/i.test(note)).toBe(true);
	});

	test("a catalog model wire request sends max_tokens (not max_completion_tokens)", async () => {
		const model = modelFor("unlimited:qwen/qwen4-35b");
		expect(model.compat?.maxTokensField).toBe("max_tokens");

		const gateway = capturingGateway();
		await runTurn(model, gateway);

		expect(gateway.lastBody().max_tokens).toBe(32_768);
		expect("max_completion_tokens" in gateway.lastBody()).toBe(false);
	});

	test("the non-reasoning model wire request also sends max_tokens", async () => {
		const model = modelFor("unlimited:fusion");

		const gateway = capturingGateway();
		await runTurn(model, gateway);

		expect(gateway.lastBody().max_tokens).toBe(32_768);
		expect("max_completion_tokens" in gateway.lastBody()).toBe(false);
	});

	// Sanitizer gate, default side: hand-built payloads stay on the strict
	// `max_tokens` shape.
	test("sanitizer keeps renaming max_completion_tokens → max_tokens by default", () => {
		const payload: Json = {
			model: "unlimited:fusion",
			max_completion_tokens: 123,
			messages: [{ role: "user", content: "hi" }],
		};
		const out = sanitizeOpenAICompatPayload(payload) as Json;
		expect(out.max_tokens).toBe(123);
		expect("max_completion_tokens" in out).toBe(false);
	});

	// Sanitizer gate, opt-in side: the mechanism stays for a models.json
	// override that declares `maxTokensField: "max_completion_tokens"`.
	test("sanitizer preserves max_completion_tokens when the model opts in", () => {
		const payload: Json = {
			model: "custom-model",
			max_completion_tokens: 32_768,
			messages: [{ role: "user", content: "hi" }],
		};
		const out = sanitizeOpenAICompatPayload(payload, {
			preserveMaxCompletionTokens: true,
		}) as Json;
		expect(out.max_completion_tokens).toBe(32_768);
		expect("max_tokens" in out).toBe(false);
	});
});
