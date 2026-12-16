import { describe, expect, test } from "bun:test";
import {
	NON_CHAT_MODEL_IDS,
	baselineModels,
	mergeLiveWithGenerated,
	resolveCatalog,
	type LiveModelCapabilities,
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

// ---------------------------------------------------------------------------
// Issue #15 pattern, re-grounded on QDivZero (2026-12-09): the live rows carry
// a `capabilities` array — `completion` marks a chat model; `embedding`,
// `audio_transcription` and `decision` rows must never surface as chat models.
// NON_CHAT_MODEL_IDS is the manual backstop (empty by design: the endpoint's
// own capabilities classify every row).
// ---------------------------------------------------------------------------

describe("NON_CHAT_MODEL_IDS export", () => {
	test("NON_CHAT_MODEL_IDS is exported as a Readonly<Record<string, string>>", () => {
		expect(typeof NON_CHAT_MODEL_IDS).toBe("object");
		expect(NON_CHAT_MODEL_IDS).not.toBeNull();
		for (const [id, reason] of Object.entries(NON_CHAT_MODEL_IDS) as Array<[string, string]>) {
			expect(typeof id).toBe("string");
			expect(id.length).toBeGreaterThan(0);
			expect(typeof reason).toBe("string");
			expect(reason.length).toBeGreaterThan(0);
			// Provenance discipline: every reason cites a source URL.
			expect(reason).toContain("https://");
		}
	});

	test("the manual map is empty: QDivZero's capabilities classify every live row", () => {
		// Measured 2026-12-09: all 43 live rows carry `capabilities`; a
		// hand-maintained list would be a second, contradictory source.
		expect(Object.keys(NON_CHAT_MODEL_IDS)).toEqual([]);
	});
});

describe("mergeLiveWithGenerated — capabilities-derived non-chat ids", () => {
	// Data-driven: the row's own mode (derived from capabilities) classifies.
	const liveCaps: LiveModelCapabilities[] = [
		{ id: "public:qwen/qwen3-embedding-8b", mode: "embedding" },
		{ id: "subscription:qwen/qwen3-embedding-8b", mode: "embedding" },
		{ id: "public:whisper-large-v3", mode: "audio_transcription" },
		{
			id: "subscription:openai/whisper-large-v3-turbo",
			mode: "audio_transcription",
		},
		{ id: "public:clef-flash", mode: "decision" },
		{ id: "subscription:cloudflare/clef-flash", mode: "decision" },
	];

	test.each(liveCaps.map((caps) => [caps.id!, caps.mode!]))(
		"mergeLiveWithGenerated([%s]) → models: [], unknown: [], nonChat: [%s]",
		(id, mode) => {
			const merged = mergeLiveWithGenerated([id], SOURCE, undefined, liveCaps);
			expect(merged.models).toEqual([]);
			expect(merged.unknown).toEqual([]);
			expect(merged.nonChat).toEqual([id]);
			expect(mode).not.toBe("chat");
		},
	);

	test("mixed live list: catalog ids in models, non-chat in nonChat only", () => {
		const merged = mergeLiveWithGenerated(
			["unlimited:fusion", "public:whisper-large-v3", "public:qwen/qwen3-embedding-8b", "brand-new-model"],
			SOURCE,
			undefined,
			liveCaps,
		);

		// Chat ids that have generated data go to matched/models.
		expect(merged.matched).toEqual(["unlimited:fusion"]);
		// Out-of-catalog chat ids go to unknown (reported, not registered).
		expect(merged.unknown).toEqual(["brand-new-model"]);
		// nonChat gets the non-chat ids in live order.
		expect(merged.nonChat).toEqual(["public:whisper-large-v3", "public:qwen/qwen3-embedding-8b"]);
		// models: only the catalogued chat model.
		expect(merged.models.map((m) => m.id)).toEqual(["unlimited:fusion"]);
	});
});

describe("resolveCatalog — non-chat ids", () => {
	test("non-chat ids excluded from models; nonChatIds set populated", async () => {
		const liveResponse = {
			data: [
				{
					id: "unlimited:fusion",
					context_length: 262_144,
					capabilities: ["completion", "tools"],
				},
				{
					id: "public:whisper-large-v3",
					capabilities: ["audio_transcription"],
				},
				{ id: "public:qwen/qwen3-embedding-8b", capabilities: ["embedding"] },
				{ id: "public:clef-flash", capabilities: ["decision", "vision"] },
				{ id: "brand-new-model", capabilities: ["completion"] },
			],
		};
		const catalog = await resolveCatalog(SOURCE, {
			fetchImpl: jsonFetch(liveResponse),
		});

		// models must NOT contain non-chat ids.
		const modelIds = catalog.models.map((m) => m.id);
		expect(modelIds).not.toContain("public:whisper-large-v3");
		expect(modelIds).not.toContain("public:qwen/qwen3-embedding-8b");
		expect(modelIds).not.toContain("public:clef-flash");
		// models contains the catalogued chat id only.
		expect(modelIds).toContain("unlimited:fusion");
		expect(modelIds).not.toContain("brand-new-model");

		// nonChatIds must be the three non-chat rows, in live order.
		expect(catalog.nonChatIds).toEqual([
			"public:whisper-large-v3",
			"public:qwen/qwen3-embedding-8b",
			"public:clef-flash",
		]);
		// Out-of-catalog chat ids are reported but not registered.
		expect(catalog.unknownIds).toEqual(["brand-new-model"]);

		// liveIds is the FULL live set, including non-chat ids (authoritative list).
		expect(catalog.liveIds).not.toBeUndefined();
		const liveSet = catalog.liveIds!;
		expect(liveSet.size).toBe(5);
		expect(liveSet.has("public:whisper-large-v3")).toBe(true);
	});

	test("fallback path (401) → nonChatIds is []", async () => {
		const catalog = await resolveCatalog(SOURCE, {
			fetchImpl: jsonFetch({ error: { message: "auth" } }, 401),
		});
		expect(catalog.nonChatIds).toEqual([]);
		// liveIds undefined on fallback.
		expect(catalog.liveIds).toBeUndefined();
	});
});

describe("baselineModels — defense in depth", () => {
	test("baselineModels must not contain any non-chat id", () => {
		const baselineIds = new Set(baselineModels(SOURCE).map((m) => m.id));
		for (const nonChatId of Object.keys(NON_CHAT_MODEL_IDS)) {
			expect(baselineIds.has(nonChatId), `baseline should not contain ${nonChatId}`).toBe(false);
		}
		// The generated catalog is chat-only by construction: every entry's
		// compat rides the shared chat gateway flags.
		for (const model of baselineModels(SOURCE)) {
			expect(model.api).toBe("openai-completions");
		}
	});
});
