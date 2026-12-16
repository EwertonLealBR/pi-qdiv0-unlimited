/**
 * Live capability discovery from `GET /v1/models`.
 *
 * QDivZero's OpenAI-compatible model list carries more than ids (verified
 * 2026-12-09 against https://api.qdiv0.com/v1/models with an API key): rows
 * carry `context_length` (missing on some rows) and a `capabilities` string
 * array — `completion` marks a chat model, and non-modifier values
 * (`embedding`, `rerank`, `audio_speech`, `audio_transcription`, `decision`)
 * classify non-chat endpoints. Those are the provider's own numbers, so they
 * beat the committed snapshot for the models the endpoint describes.
 *
 * Catalog scope (owner decision 2026-12-09): a live id outside the generated
 * catalog is REPORTED (`unknown`), never registered — a placeholder model
 * would fabricate capability claims the endpoint never made.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { QDIV0_GENERATED_MODELS } from "../scripts/models.generated.ts";
import {
	applyLiveCapabilities,
	applyOverlay,
	baselineModels,
	buildOverlayMap,
	listLiveModelIds,
	listLiveModels,
	mergeLiveWithGenerated,
	resetLiveCapabilities,
	resolveCatalog,
	setLiveCapabilities,
} from "../src/fetch-models.ts";

const SOURCE = {
	providerId: "qdiv0",
	baseUrl: "https://api.qdiv0.com/v1",
} as const;

function jsonFetch(body: unknown, status = 200): typeof fetch {
	return (async () =>
		new Response(typeof body === "string" ? body : JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		})) as unknown as typeof fetch;
}

/** Real shape measured on 2026-12-09 (trimmed to the rows that matter). */
const LIVE_PAYLOAD = {
	object: "list",
	data: [
		{
			id: "unlimited:z.ai/glm-5.3-flash",
			object: "model",
			context_length: 1_000_000,
			capabilities: ["completion", "tools", "vision"],
		},
		{
			id: "unlimited:qwen/qwen3.6-35b",
			object: "model",
			context_length: 256_000,
			capabilities: ["completion", "tools", "vision"],
		},
		{
			id: "unlimited:fusion",
			object: "model",
			capabilities: ["completion", "tools"],
		},
		{
			id: "public:qwen/qwen3-embedding-8b",
			object: "model",
			capabilities: ["embedding"],
		},
		{
			id: "subscription:z.ai/glm-5.3",
			object: "model",
			context_length: 327_680,
			capabilities: ["completion", "vision"],
		},
		{
			id: "public:openai/whisper-large-v3-turbo",
			object: "model",
			capabilities: ["audio_transcription"],
		},
		{ id: "public:clef-flash", object: "model", capabilities: ["decision"] },
	],
};

afterEach(() => {
	resetLiveCapabilities();
});

describe("listLiveModels", () => {
	test("parses the chat classification and context_length, ignoring rows without usable values", async () => {
		const models = await listLiveModels({
			baseUrl: SOURCE.baseUrl,
			fetchImpl: jsonFetch(LIVE_PAYLOAD),
		});
		expect(models).toBeDefined();
		const byId = new Map(models!.map((m) => [m.id, m]));
		expect(byId.get("unlimited:z.ai/glm-5.3-flash")).toEqual({
			id: "unlimited:z.ai/glm-5.3-flash",
			mode: "chat",
			contextWindow: 1_000_000,
		});
		// No context_length on the payload: the field stays absent, not 0.
		expect(byId.get("unlimited:fusion")).toEqual({
			id: "unlimited:fusion",
			mode: "chat",
		});
		// Non-modifier capabilities classify; the modifiers never do.
		expect(byId.get("public:qwen/qwen3-embedding-8b")?.mode).toBe("embedding");
		expect(byId.get("public:openai/whisper-large-v3-turbo")?.mode).toBe("audio_transcription");
		expect(byId.get("public:clef-flash")?.mode).toBe("decision");
	});

	test("drops non-numeric and non-positive limits instead of trusting them", async () => {
		const models = await listLiveModels({
			baseUrl: SOURCE.baseUrl,
			fetchImpl: jsonFetch({
				data: [
					{ id: "a", context_length: "1048576" },
					{ id: "b", context_length: -1 },
					{ id: "c", context_length: 0 },
				],
			}),
		});
		expect(models).toEqual([{ id: "a" }, { id: "b" }, { id: "c" }]);
	});

	test("listLiveModelIds stays the id-only view of the same payload", async () => {
		const ids = await listLiveModelIds({
			baseUrl: SOURCE.baseUrl,
			fetchImpl: jsonFetch(LIVE_PAYLOAD),
		});
		expect(ids).toEqual(LIVE_PAYLOAD.data.map((m) => m.id));
	});

	test("an unusable payload yields undefined so callers keep the snapshot", async () => {
		expect(
			await listLiveModels({
				baseUrl: SOURCE.baseUrl,
				fetchImpl: jsonFetch({ data: [] }),
			}),
		).toBeUndefined();
		expect(
			await listLiveModels({
				baseUrl: SOURCE.baseUrl,
				fetchImpl: jsonFetch({ data: "nope" }),
			}),
		).toBeUndefined();
		expect(
			await listLiveModels({
				baseUrl: SOURCE.baseUrl,
				fetchImpl: jsonFetch({}, 500),
			}),
		).toBeUndefined();
	});
});

describe("mergeLiveWithGenerated — catalog scope", () => {
	test("live limits correct the committed snapshot for catalogued ids", () => {
		const merged = mergeLiveWithGenerated(["unlimited:z.ai/glm-5.3-flash"], SOURCE, QDIV0_GENERATED_MODELS, [
			{
				id: "unlimited:z.ai/glm-5.3-flash",
				mode: "chat",
				contextWindow: 2_000_000,
			},
		]);
		const model = merged.models[0]!;
		expect(model.contextWindow).toBe(2_000_000);
		// Everything else still comes from the catalog entry.
		expect(model.maxTokens).toBe(262_144);
		expect(model.reasoning).toBe(true);
		expect(model.input).toEqual(["text", "image"]);
		expect(model.thinkingLevelMap?.off).toBe("none");
	});

	test("out-of-catalog chat ids are reported, never registered", () => {
		// The plan catalog covers the subscription ids now; a live chat id
		// outside it (a public-tier row or a brand-new launch) stays unregistered.
		const merged = mergeLiveWithGenerated(["public:gpt-6.1-sol"], SOURCE, QDIV0_GENERATED_MODELS, [
			{ id: "public:gpt-6.1-sol", mode: "chat", contextWindow: 1_050_000 },
		]);
		expect(merged.models).toEqual([]);
		expect(merged.unknown).toEqual(["public:gpt-6.1-sol"]);
	});

	test("plan subscription ids register with their catalog data", () => {
		const merged = mergeLiveWithGenerated(["subscription:z.ai/glm-5.3"], SOURCE, QDIV0_GENERATED_MODELS, [
			{
				id: "subscription:z.ai/glm-5.3",
				mode: "chat",
				contextWindow: 327_680,
			},
		]);
		expect(merged.matched).toEqual(["subscription:z.ai/glm-5.3"]);
		expect(merged.unknown).toEqual([]);
		expect(merged.models[0]!.contextWindow).toBe(327_680);
	});

	test("a model the endpoint declares non-chat never becomes a chat model", () => {
		const merged = mergeLiveWithGenerated(
			["public:qwen/qwen3-embedding-8b", "public:openai/whisper-large-v3-turbo", "public:clef-flash"],
			SOURCE,
			QDIV0_GENERATED_MODELS,
			[
				{ id: "public:qwen/qwen3-embedding-8b", mode: "embedding" },
				{
					id: "public:openai/whisper-large-v3-turbo",
					mode: "audio_transcription",
				},
				{ id: "public:clef-flash", mode: "decision" },
			],
		);
		expect(merged.models).toEqual([]);
		expect(merged.unknown).toEqual([]);
		expect(merged.nonChat).toEqual([
			"public:qwen/qwen3-embedding-8b",
			"public:openai/whisper-large-v3-turbo",
			"public:clef-flash",
		]);
	});
});

describe("resolveCatalog wires the endpoint through", () => {
	test("catalog ids reach the registry with the endpoint's limits", async () => {
		const resolved = await resolveCatalog(SOURCE, {
			fetchImpl: jsonFetch({
				data: [
					{
						id: "unlimited:qwen/qwen4-35b",
						context_length: 512_000,
						capabilities: ["completion", "tools"],
					},
					{ id: "unlimited:fusion", capabilities: ["completion"] },
				],
			}),
		});
		const raised = resolved.models.find((m) => m.id === "unlimited:qwen/qwen4-35b")!;
		expect(raised.contextWindow).toBe(512_000);
		// Only the catalogued id registers; the live set carries both.
		expect(resolved.models.map((m) => m.id)).toEqual(["unlimited:qwen/qwen4-35b", "unlimited:fusion"]);
		expect(resolved.liveIds!.has("unlimited:qwen/qwen4-35b")).toBe(true);
	});

	test("the discovered limits survive the read-time overlay (issue #19 intact)", async () => {
		const resolved = await resolveCatalog(SOURCE, {
			fetchImpl: jsonFetch({
				data: [
					{
						id: "unlimited:z.ai/glm-5.3-flash",
						context_length: 2_000_000,
						capabilities: ["completion"],
					},
				],
			}),
		});
		// The overlay maps every id back to the committed catalog entry. Without
		// the live-capability layer it would restore the snapshot's window and
		// undo what the endpoint just said.
		const overlay = buildOverlayMap(SOURCE);
		const overlaid = applyOverlay(resolved.models[0]!, overlay);
		expect(overlaid.contextWindow).toBe(2_000_000);
		expect(overlaid.maxTokens).toBe(262_144);
		expect(overlaid.reasoning).toBe(true);
	});

	test("a failed live fetch leaves the snapshot untouched", async () => {
		const resolved = await resolveCatalog(SOURCE, {
			fetchImpl: jsonFetch({}, 503),
		});
		expect(resolved.liveIds).toBeUndefined();
		expect(resolved.models).toEqual(baselineModels(SOURCE));
	});
});

describe("setLiveCapabilities / applyLiveCapabilities", () => {
	test("applyLiveCapabilities is a no-op for models without a window override", () => {
		setLiveCapabilities([{ id: "unlimited:fusion", mode: "chat" }]);
		const model = {
			id: "unlimited:fusion",
			api: "openai-completions",
			contextWindow: 262_144,
			maxTokens: 262_144,
		} as never;
		expect(applyLiveCapabilities(model)).toBe(model);
	});

	test("the discovered map is replaced wholesale, never merged across refreshes", () => {
		setLiveCapabilities([{ id: "a", mode: "chat", contextWindow: 10 }]);
		setLiveCapabilities([{ id: "b", mode: "chat", contextWindow: 20 }]);
		const model = {
			id: "a",
			api: "openai-completions",
			contextWindow: 1,
			maxTokens: 1,
		} as never;
		expect(applyLiveCapabilities(model)).toBe(model);
	});

	test("a catalogued model under the current generation is marked, not rebuilt", () => {
		const catalog = baselineModels(SOURCE)[0]!;
		setLiveCapabilities([
			{
				id: catalog.id,
				mode: "chat",
				contextWindow: catalog.contextWindow + 1,
			},
		]);
		const applied = applyLiveCapabilities(catalog);
		expect(applied).not.toBe(catalog);
		expect(applied.contextWindow).toBe(catalog.contextWindow + 1);
	});
});
