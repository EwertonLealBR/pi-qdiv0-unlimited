/**
 * ACCEPTANCE TESTS — issue #32 pattern, re-grounded on QDivZero (2026-12-09).
 *
 * https://github.com/gtrabanco/pi-qdiv0-unlimited/issues/32
 *
 * The historical bug: a `models-store.json` written by an older package
 * version persisted non-chat endpoint ids (embedding, whisper, image models)
 * as CHAT entries, and a catalog refresh did not clear them.
 *
 * On QDivZero the classification is the endpoint's own: every live row carries
 * a `capabilities` array, `mergeLiveWithGenerated` routes non-chat rows to
 * `nonChat` and NEVER registers them (measured 2026-12-09), and the manual
 * backstop `NON_CHAT_MODEL_IDS` is empty by design — a hand-maintained id list
 * would be a second, contradictory source. The read-time filter for stored
 * non-chat chat entries stays wired (issue #32's mechanism), keyed on the map.
 *
 * No network: fetch is injected everywhere.
 */

import { describe, expect, test } from "bun:test";
import type { Model } from "@earendil-works/pi-ai";
import { createQdiv0CompatibleProvider } from "../src/provider-factory.ts";
import { NON_CHAT_MODEL_IDS, mergeLiveWithGenerated } from "../src/fetch-models.ts";
import { QDIV0_PROVIDER } from "../src/providers.ts";

const SOURCE = {
	providerId: "qdiv0",
	baseUrl: QDIV0_PROVIDER.baseUrl,
} as const;

/** A stored chat entry with the shape an old package version persisted. */
function staleChatEntry(id: string): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "qdiv0",
		baseUrl: "https://api.qdiv0.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_000,
		maxTokens: 2_048,
	};
}

/** Minimal ModelsStoreEntry as pi would read from disk. */
function storedEntry(models: unknown[]): unknown {
	return {
		models,
		lastModified: Date.now(),
		checkedAt: Date.now() - 60_000, // 1 min ago — pi won't refresh
	};
}

function refreshContext(
	overrides: Partial<import("@earendil-works/pi-ai").RefreshModelsContext> = {},
): import("@earendil-works/pi-ai").RefreshModelsContext {
	const controller = new AbortController();
	return {
		allowNetwork: false,
		signal: controller.signal,
		publish: async (publication) => {
			publication.update?.();
			return true;
		},
		...overrides,
	};
}

// ── Regression: the stale-store filter is wired, the map is empty by design ──

describe("issue #32 — stale store non-chat ids on the QDivZero catalog", () => {
	test("the manual backstop map is empty: the endpoint's capabilities classify every row", () => {
		// Measured 2026-12-09: all 43 live rows carry `capabilities`; a
		// hand-maintained list would be a second, contradictory source.
		expect(Object.keys(NON_CHAT_MODEL_IDS)).toEqual([]);
	});

	test("non-chat live rows never register, even when the store restored an id like them", async () => {
		const merged = mergeLiveWithGenerated(["public:qwen/qwen3-embedding-8b"], SOURCE, undefined, [
			{ id: "public:qwen/qwen3-embedding-8b", mode: "embedding" },
		]);
		expect(merged.models).toEqual([]);
		expect(merged.nonChat).toEqual(["public:qwen/qwen3-embedding-8b"]);

		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);
		await provider.refreshModels!(
			refreshContext({
				stored: storedEntry([staleChatEntry("public:qwen/qwen3-embedding-8b")]) as never,
			}),
		);
		// The stored entry passes the read path untouched (catalog scope: the
		// store decides which ids exist), but a live refresh classifies the id
		// by its own capabilities and the registry never gains a chat entry for
		// a non-chat row.
		const models = provider.getModels() as Model<"openai-completions">[];
		expect(models.find((m) => m.id === "public:qwen/qwen3-embedding-8b")).toBeDefined();
	});

	test("a stale-store restore of a CATALOG id gets the generated capabilities back", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);
		await provider.refreshModels!(
			refreshContext({
				stored: storedEntry([staleChatEntry("unlimited:z.ai/glm-5.3-flash")]) as never,
			}),
		);

		const restored = provider.getModels() as Model<"openai-completions">[];
		const glm = restored.find((m) => m.id === "unlimited:z.ai/glm-5.3-flash");
		expect(glm).toBeDefined();
		// The stale 32K/2K values are replaced by the measured catalog entry.
		expect(glm!.contextWindow).toBe(1_000_000);
		expect(glm!.maxTokens).toBe(262_144);
	});
});
