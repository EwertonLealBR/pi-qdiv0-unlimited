/**
 * ACCEPTANCE TESTS — the PI WEB alias wire-model-id contract.
 *
 * PI WEB rejects virtual-model registration by policy (jmfederico/pi-web#549),
 * so the package serves the short ids as plain provider alias models there
 * (`shortIdAliases`). pi-ai builds the wire payload from the SELECTED model's
 * id (`openai-completions.js`: `model: model.id`), so without a rewrite the
 * gateway received the SHORT id — which QDivZero does not serve. Measured
 * 2026-12-15 against `~/.pi/agent/qdiv0-http-attempts.jsonl`: every request
 * carrying a short id answered HTTP 200 with `finish: "stop"` and ZERO usage
 * (empty completions — `qwen4-35b` 2026-12-13, `deepseek-v4.1-flash-1017` and
 * `kimi-k3.1-pro` 2026-12-15), while the same prompts on their full physical
 * ids answered normally (9×200 with real usage for the physical twin).
 *
 * The contract these tests pin:
 * - the wire ALWAYS carries the physical gateway id behind the selection;
 * - selection, UI and events keep the short form;
 * - the attempt sidecar keeps attributing by the selected (short) id;
 * - the bare-pi path (virtual models resolved by pi core) is untouched.
 *
 * No network: fetch is injected (the suite's network guard makes any live
 * call fail loudly).
 */

import { describe, expect, test } from "bun:test";
import { normalizeContext, type Model } from "@earendil-works/pi-ai";
import { createQdiv0CompatibleProvider, wrapApiForStrictSanitization } from "../src/provider-factory.ts";
import { QDIV0_PROVIDER } from "../src/providers.ts";
import { QDIV0_VIRTUAL_MODEL_IDS } from "../src/virtual-models.ts";
import { sanitizeOpenAICompatPayload } from "../src/openai-compat-sanitizer.ts";
import type { HttpAttemptEntry } from "../src/http-attempts.ts";

type Json = Record<string, unknown>;

/** Sinks that keep the test run off the agent dir's sidecar files. */
const silentSinks = {
	httpAttemptSink: { record: () => {} },
	cacheAnomalySink: { record: () => {} },
	responseRaySink: { record: () => {} },
};

/** A sink that records every attempt entry for attribution assertions. */
function recordingSink(): { entries: HttpAttemptEntry[]; sink: { record: (entry: HttpAttemptEntry) => void } } {
	const entries: HttpAttemptEntry[] = [];
	return { entries, sink: { record: (entry) => void entries.push(entry) } };
}

/**
 * Mock QDivZero gateway that captures the last request body and replays a
 * simple streamed answer (the issue-34 pattern).
 */
function capturingGateway() {
	let body: Json = {};
	const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
		body = JSON.parse(init!.body as string) as Json;
		const chunks = [
			'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"gw","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n',
			'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"gw","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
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
async function runTurn(
	provider: Awaited<ReturnType<typeof createQdiv0CompatibleProvider>>,
	model: Model<"openai-completions">,
	gateway: { fetchImpl: typeof fetch },
): Promise<void> {
	const stream = provider.stream(
		model,
		normalizeContext({ systemPrompt: "You are a helper", messages: [{ role: "user", content: "hi" }] as never, tools: [] }),
		{ apiKey: "sk-test", fetch: gateway.fetchImpl, maxTokens: 32_768 },
	);
	for await (const _event of stream) {
		// consume to completion
	}
	await stream.result();
}

describe("sanitizeOpenAICompatPayload — wireModelId", () => {
	test("rewrites a short host-facing id to the physical gateway id", () => {
		const out = sanitizeOpenAICompatPayload(
			{ model: "qwen4-35b", messages: [{ role: "user", content: "hi" }] },
			{ wireModelId: "unlimited:qwen/qwen4-35b" },
		) as Json;
		expect(out.model).toBe("unlimited:qwen/qwen4-35b");
	});

	test("every catalogued alias maps short → physical", () => {
		for (const [shortId, physicalId] of Object.entries(QDIV0_VIRTUAL_MODEL_IDS)) {
			const out = sanitizeOpenAICompatPayload(
				{ model: shortId, messages: [] },
				{ wireModelId: physicalId },
			) as Json;
			expect(out.model).toBe(physicalId);
		}
	});

	test("without the option the payload's model field is untouched", () => {
		const out = sanitizeOpenAICompatPayload({ model: "qwen4-35b", messages: [] }) as Json;
		expect(out.model).toBe("qwen4-35b");
	});

	test("a physical selection with no alias behind it is untouched", () => {
		const out = sanitizeOpenAICompatPayload(
			{ model: "unlimited:qwen/qwen4-35b", messages: [] },
			{ wireModelId: undefined },
		) as Json;
		expect(out.model).toBe("unlimited:qwen/qwen4-35b");
	});
});

describe("wrapApiForStrictSanitization — alias map wiring", () => {
	/** A fake api that echoes the options it receives, so the test drives onPayload like pi-ai does. */
	const fakeApi = {
		stream: (_model: unknown, _context: unknown, options: unknown) => options as never,
		streamSimple: (_model: unknown, _context: unknown, options: unknown) => options as never,
		fetchDeferred: () => ({}) as never,
	};

	/** Drive the wrapped onPayload the way pi-ai does and return the payload. */
	async function driveOnPayload(
		wrapped: ReturnType<typeof wrapApiForStrictSanitization>,
		model: unknown,
		payload: Json,
	): Promise<Json> {
		const options = wrapped.stream(model as Model<"openai-completions">, {} as never, {} as never) as {
			onPayload?: (p: unknown, m: unknown) => Promise<unknown>;
		};
		const sanitized = await options.onPayload!(payload, model);
		return sanitized as Json;
	}

	test("with the map, an alias selection sends the physical id on the wire", async () => {
		const wrapped = wrapApiForStrictSanitization(fakeApi as never, QDIV0_VIRTUAL_MODEL_IDS);
		const model = { id: "deepseek-v4.1-flash-1017", api: "openai-completions" };
		const sanitized = await driveOnPayload(wrapped, model, {
			model: "deepseek-v4.1-flash-1017",
			messages: [],
		});
		expect(sanitized.model).toBe("subscription:deepseek/deepseek-v4.1-flash-1017");
	});

	test("without the map, the alias id passes through untouched", async () => {
		const wrapped = wrapApiForStrictSanitization(fakeApi as never);
		const model = { id: "deepseek-v4.1-flash-1017", api: "openai-completions" };
		const sanitized = await driveOnPayload(wrapped, model, {
			model: "deepseek-v4.1-flash-1017",
			messages: [],
		});
		expect(sanitized.model).toBe("deepseek-v4.1-flash-1017");
	});
});

describe("end-to-end through the real provider (real pi-ai adapter, mock gateway)", () => {
	test("a PI WEB alias selection carries the physical id on the wire", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, {
			shortIdAliases: true,
			...silentSinks,
		});
		const alias = provider.getModels().find((m) => m.id === "qwen4-35b");
		expect(alias).toBeDefined();
		const gateway = capturingGateway();
		await runTurn(provider, alias as Model<"openai-completions">, gateway);
		expect(gateway.lastBody().model).toBe("unlimited:qwen/qwen4-35b");
	});

	test("a physical selection is untouched on a PI WEB host", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, {
			shortIdAliases: true,
			...silentSinks,
		});
		const physical = provider.getModels().find((m) => m.id === "unlimited:qwen/qwen4-35b");
		expect(physical).toBeDefined();
		const gateway = capturingGateway();
		await runTurn(provider, physical as Model<"openai-completions">, gateway);
		expect(gateway.lastBody().model).toBe("unlimited:qwen/qwen4-35b");
	});

	test("the bare-pi path is untouched (no alias rows, wire = selection)", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, { ...silentSinks });
		const physical = provider.getModels().find((m) => m.id === "unlimited:qwen/qwen4-35b");
		expect(physical).toBeDefined();
		const gateway = capturingGateway();
		await runTurn(provider, physical as Model<"openai-completions">, gateway);
		expect(gateway.lastBody().model).toBe("unlimited:qwen/qwen4-35b");
	});

	test("the attempt sidecar still attributes by the selected (short) id", async () => {
		const { entries, sink } = recordingSink();
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, {
			shortIdAliases: true,
			httpAttemptSink: sink,
			cacheAnomalySink: silentSinks.cacheAnomalySink,
			responseRaySink: silentSinks.responseRaySink,
		});
		const alias = provider.getModels().find((m) => m.id === "qwen4-35b");
		expect(alias).toBeDefined();
		const gateway = capturingGateway();
		await runTurn(provider, alias as Model<"openai-completions">, gateway);
		const attempts = entries.filter((e) => e.kind === "attempt");
		expect(attempts.length).toBeGreaterThan(0);
		for (const entry of attempts) {
			expect(entry.model).toBe("qwen4-35b");
		}
		// …and the wire still carried the physical id.
		expect(gateway.lastBody().model).toBe("unlimited:qwen/qwen4-35b");
	});
});