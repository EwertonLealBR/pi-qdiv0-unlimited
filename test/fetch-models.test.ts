import { describe, expect, test } from "bun:test";
import { QDIV0_GENERATED_MODELS } from "../scripts/models.generated.ts";
import {
	baselineModels,
	fetchQdiv0CompatibleModels,
	listLiveModelIds,
	mergeLiveWithGenerated,
} from "../src/fetch-models.ts";

const SOURCE = {
	providerId: "qdiv0",
	baseUrl: "https://api.qdiv0.com/v1",
} as const;

/** Minimal fetch stub returning a fixed JSON body with the given status. */
function jsonFetch(body: unknown, status = 200): typeof fetch {
	return (async () =>
		new Response(typeof body === "string" ? body : JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		})) as unknown as typeof fetch;
}

/** Fetch stub that hangs until aborted — simulates a slow endpoint. */
function hangingFetch(): typeof fetch {
	return ((_input: unknown, init?: RequestInit) =>
		new Promise<Response>((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(new Error("Aborted")));
		})) as unknown as typeof fetch;
}

/** Fetch stub capturing the request for assertions, then delegating. */
function capturingFetch(delegate: typeof fetch): {
	fetch: typeof fetch;
	calls: Array<{ url: string; init: RequestInit }>;
} {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const stub = (async (input: unknown, init?: RequestInit) => {
		calls.push({ url: String(input), init: init ?? {} });
		return delegate(input as Parameters<typeof fetch>[0], init);
	}) as unknown as typeof fetch;
	return { fetch: stub, calls };
}

describe("listLiveModelIds", () => {
	test("returns trimmed, de-duplicated live ids in order", async () => {
		const ids = await listLiveModelIds({
			baseUrl: SOURCE.baseUrl,
			fetchImpl: jsonFetch({
				data: [{ id: " qwen3.6 " }, { id: "qwen3.6" }, { id: "glm5.3-flash" }, { id: "" }, {}],
			}),
		});
		expect(ids).toEqual(["qwen3.6", "glm5.3-flash"]);
	});

	test("sends Authorization bearer header when an api key is given", async () => {
		const { fetch: stub, calls } = capturingFetch(jsonFetch({ data: [{ id: "qwen3.6" }] }));
		await listLiveModelIds({
			baseUrl: SOURCE.baseUrl,
			apiKey: "sk-test",
			fetchImpl: stub,
		});
		expect(calls.length).toBe(1);
		expect(calls[0]!.url).toBe(`${SOURCE.baseUrl}/models`);
		const headers = calls[0]!.init.headers as Record<string, string>;
		expect(headers.Authorization).toBe("Bearer sk-test");
	});

	test("sends no Authorization header without an api key", async () => {
		const { fetch: stub, calls } = capturingFetch(jsonFetch({ data: [{ id: "qwen3.6" }] }));
		await listLiveModelIds({ baseUrl: SOURCE.baseUrl, fetchImpl: stub });
		const headers = calls[0]!.init.headers as Record<string, string>;
		expect(headers.Authorization).toBeUndefined();
	});

	test("non-OK status yields undefined", async () => {
		const ids = await listLiveModelIds({
			baseUrl: SOURCE.baseUrl,
			fetchImpl: jsonFetch({ error: { message: "No api key passed in." } }, 401),
		});
		expect(ids).toBeUndefined();
	});

	test("timeout aborts and yields undefined", async () => {
		const start = Date.now();
		const ids = await listLiveModelIds({
			baseUrl: SOURCE.baseUrl,
			timeoutMs: 25,
			fetchImpl: hangingFetch(),
		});
		expect(ids).toBeUndefined();
		expect(Date.now() - start).toBeLessThan(2000);
	});

	test("malformed JSON yields undefined", async () => {
		const ids = await listLiveModelIds({
			baseUrl: SOURCE.baseUrl,
			fetchImpl: jsonFetch("<html>gateway error</html>"),
		});
		expect(ids).toBeUndefined();
	});

	test("non-array data yields undefined", async () => {
		const ids = await listLiveModelIds({
			baseUrl: SOURCE.baseUrl,
			fetchImpl: jsonFetch({ models: [{ id: "qwen3.6" }] }),
		});
		expect(ids).toBeUndefined();
	});

	test("empty data array yields undefined", async () => {
		const ids = await listLiveModelIds({
			baseUrl: SOURCE.baseUrl,
			fetchImpl: jsonFetch({ data: [] }),
		});
		expect(ids).toBeUndefined();
	});
});

describe("mergeLiveWithGenerated", () => {
	test("live ids with generated matches keep the generated capabilities", () => {
		const merged = mergeLiveWithGenerated(["unlimited:qwen/qwen4-35b"], SOURCE);
		expect(merged.matched).toEqual(["unlimited:qwen/qwen4-35b"]);
		expect(merged.unknown).toEqual([]);
		const model = merged.models[0]!;
		// Measured 2026-12-09: 262,144 context / 262,144 max tokens (the largest
		// verified max_tokens value), reasoning true, text+image.
		expect(model.contextWindow).toBe(262_144);
		expect(model.maxTokens).toBe(262_144);
		expect(model.reasoning).toBe(true);
		expect(model.api).toBe("openai-completions");
		expect(model.provider).toBe("qdiv0");
		expect(model.baseUrl).toBe(SOURCE.baseUrl);
	});

	test("catalog scope: live ids outside the plan catalog are reported, never registered", () => {
		// The plan catalog now covers the 12 chat subscription ids; only the
		// public tier (pay-as-you-go, not part of the plan) and truly unknown
		// ids stay unregistered — registering placeholders would fabricate
		// capability claims the endpoint never made.
		const merged = mergeLiveWithGenerated(["public:qwen-3.8-27b", "public:gpt-6.1-sol", "brand-new-model"], SOURCE);
		expect(merged.unknown).toEqual(["public:qwen-3.8-27b", "public:gpt-6.1-sol", "brand-new-model"]);
		expect(merged.matched).toEqual([]);
		expect(merged.models).toEqual([]);
	});

	test("plan subscription ids now register with their catalog data", () => {
		const merged = mergeLiveWithGenerated(["subscription:z.ai/glm-5.3", "subscription:openai/gpt-6-luna"], SOURCE);
		expect(merged.matched).toEqual(["subscription:z.ai/glm-5.3", "subscription:openai/gpt-6-luna"]);
		expect(merged.unknown).toEqual([]);
		const glm = merged.models.find((m) => m.id === "subscription:z.ai/glm-5.3")!;
		expect(glm.contextWindow).toBe(327_680);
		expect(glm.reasoning).toBe(true);
	});

	test("mixed live list keeps catalog matches and reports the rest", () => {
		const merged = mergeLiveWithGenerated(["unlimited:z.ai/glm-5.3-flash", "public:kimi-k3"], SOURCE);
		expect(merged.models.length).toBe(1);
		expect(merged.matched).toEqual(["unlimited:z.ai/glm-5.3-flash"]);
		expect(merged.unknown).toEqual(["public:kimi-k3"]);
	});

	test("a capabilities-derived non-chat id is excluded and reported", () => {
		// The live row's own capabilities classify it (measured 2026-12-09: the
		// embedding row lists `embedding`, not `completion`).
		const merged = mergeLiveWithGenerated(["public:qwen/qwen3-embedding-8b"], SOURCE, undefined, [
			{ id: "public:qwen/qwen3-embedding-8b", mode: "embedding" },
		]);
		expect(merged.nonChat).toEqual(["public:qwen/qwen3-embedding-8b"]);
		expect(merged.models).toEqual([]);
	});
});

describe("finish-reason compat (retryable truncation)", () => {
	test("baseline models propagate supportsFinishReason: true so truncation is a retryable error", () => {
		for (const model of baselineModels(SOURCE)) {
			expect(model.compat?.supportsFinishReason, model.id).toBe(true);
		}
	});
});

describe("baselineModels", () => {
	test("returns the full generated catalog as pi-ai models", () => {
		const models = baselineModels(SOURCE);
		// The chat baseline carries every CHAT entry; the classifier decider is
		// served through baselineClassifierModels, never as a chat model.
		const chatEntries = QDIV0_GENERATED_MODELS.filter((entry) => entry.type !== "classifier");
		expect(models.length).toBe(chatEntries.length);
		for (const model of models) {
			expect(model.api).toBe("openai-completions");
			expect(model.provider).toBe("qdiv0");
			expect(model.baseUrl).toBe(SOURCE.baseUrl);
			expect(model.id).not.toBe("subscription:cloudflare/clef-flash");
		}
	});

	test("covers the plan models with their measured limits (unlimited + subscription)", () => {
		const byIdAll = new Map(baselineModels(SOURCE).map((model) => [model.id, model]));
		expect(byIdAll.get("subscription:z.ai/glm-5.3")).toMatchObject({
			contextWindow: 327_680,
			maxTokens: 131_072,
			reasoning: true,
		});
		expect(byIdAll.get("subscription:moonshotai/kimi-k3.1-pro")).toMatchObject({
			contextWindow: 1_113_088,
			maxTokens: 131_072,
			reasoning: true,
			input: ["text", "image"],
		});
		expect(byIdAll.get("subscription:amazon/ergo-1.0")).toMatchObject({
			contextWindow: 1_000_000,
			maxTokens: 131_072,
		});
	});

	test("covers the five unlimited models with their measured limits", () => {
		const byId = new Map(baselineModels(SOURCE).map((model) => [model.id, model]));
		expect(byId.get("unlimited:qwen/qwen-3.8-27b")).toMatchObject({
			contextWindow: 262_144,
			maxTokens: 262_144,
			reasoning: true,
			input: ["text", "image"],
		});
		expect(byId.get("unlimited:qwen/qwen3.6-35b")).toMatchObject({
			contextWindow: 256_000,
			maxTokens: 262_144,
			reasoning: true,
			input: ["text", "image"],
		});
		expect(byId.get("unlimited:qwen/qwen4-35b")).toMatchObject({
			contextWindow: 262_144,
			maxTokens: 262_144,
			reasoning: true,
			input: ["text", "image"],
		});
		expect(byId.get("unlimited:fusion")).toMatchObject({
			contextWindow: 262_144,
			maxTokens: 262_144,
			reasoning: false,
			input: ["text", "image"],
		});
		expect(byId.get("unlimited:z.ai/glm-5.3-flash")).toMatchObject({
			contextWindow: 1_000_000,
			maxTokens: 262_144,
			reasoning: true,
			input: ["text", "image"],
		});
	});

	test("image input carries its provenance note", () => {
		const entry = QDIV0_GENERATED_MODELS.find((model) => model.id === "unlimited:qwen/qwen4-35b");
		const notes = entry?.notes?.join(" ") ?? "";
		expect(notes).toContain("2026-12-09");
		expect(notes).toContain("red-PNG");
	});
});

describe("fetchQdiv0CompatibleModels", () => {
	test("success merges live ids with generated capabilities (catalog subset)", async () => {
		const models = await fetchQdiv0CompatibleModels(SOURCE, {
			fetchImpl: jsonFetch({
				data: [
					{
						id: "unlimited:qwen/qwen4-35b",
						context_length: 262_144,
						capabilities: ["completion", "tools"],
					},
					{
						id: "subscription:z.ai/glm-5.3",
						context_length: 327_680,
						capabilities: ["completion", "vision"],
					},
				],
			}),
		});
		// Catalog scope: catalogued ids register with their generated data; the
		// subscription row now registers too (it IS part of the plan catalog),
		// while an out-of-plan public row would be reported, not registered.
		expect(models.length).toBe(2);
		const qwen = models.find((model) => model.id === "unlimited:qwen/qwen4-35b")!;
		expect(qwen.contextWindow).toBe(262_144);
		const glm = models.find((model) => model.id === "subscription:z.ai/glm-5.3")!;
		expect(glm.contextWindow).toBe(327_680);
	});

	test("the endpoint's context_length wins over the snapshot", async () => {
		const models = await fetchQdiv0CompatibleModels(SOURCE, {
			fetchImpl: jsonFetch({
				data: [
					{
						id: "unlimited:qwen/qwen4-35b",
						context_length: 512_000,
						capabilities: ["completion"],
					},
				],
			}),
		});
		expect(models[0]!.contextWindow).toBe(512_000);
	});

	test("timeout falls back entirely to the generated catalog", async () => {
		const models = await fetchQdiv0CompatibleModels(SOURCE, {
			timeoutMs: 25,
			fetchImpl: hangingFetch(),
		});
		// Chat entries only: the classifier decider is not a chat model.
		const chatEntries = QDIV0_GENERATED_MODELS.filter((entry) => entry.type !== "classifier");
		expect(models.length).toBe(chatEntries.length);
	});

	test("auth error (401) falls back to the generated catalog", async () => {
		const models = await fetchQdiv0CompatibleModels(SOURCE, {
			fetchImpl: jsonFetch({ error: { message: "Authentication Error" } }, 401),
		});
		const chatEntries = QDIV0_GENERATED_MODELS.filter((entry) => entry.type !== "classifier");
		expect(models.length).toBe(chatEntries.length);
	});

	test("empty live catalog falls back to the generated catalog", async () => {
		const models = await fetchQdiv0CompatibleModels(SOURCE, {
			fetchImpl: jsonFetch({ data: [] }),
		});
		const chatEntries = QDIV0_GENERATED_MODELS.filter((entry) => entry.type !== "classifier");
		expect(models.length).toBe(chatEntries.length);
	});
});
