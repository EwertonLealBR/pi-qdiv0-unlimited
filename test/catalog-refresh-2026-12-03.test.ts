import { describe, expect, test } from "bun:test";
import { GENERATED_CATALOG_META, QDIV0_GENERATED_MODELS } from "../scripts/models.generated.ts";

/**
 * Catalog provenance pins for the QDivZero port (owner order 2026-12-09).
 *
 * The catalog was the five measured `unlimited:*` models (2026-12-09); it is
 * now six — the 2026-12-17 launch added the measured qwen4-35b-pi LoRA row.
 * to a live probe or https://qdiv0.com/en/docs/unlimited/ recorded in each
 * entry's notes, and the live `GET /v1/models` shape (`context_length`,
 * `capabilities`) is what the runtime overlay applies. The capability pins
 * below are the invariance guard: if a future regeneration changes any of
 * them without a new measurement, the catalog drifted and must not ship.
 */

const byId = new Map(QDIV0_GENERATED_MODELS.map((entry) => [entry.id, entry]));

describe("QDivZero unlimited catalog (2026-12-09, +pi row 2026-12-17)", () => {
	test("the catalog covers the plan: the measured unlimited models plus the 12 credit-priced subscription ids", () => {
		const ids = QDIV0_GENERATED_MODELS.map((m) => m.id);
		// Clef 2 (public:clef-2, 2026-12-12 launch) is a classifier row like the
		// decider: chat-only assertions below keep it out of the unlimited and
		// subscription buckets.
		expect(ids.filter((id) => id.startsWith("public:")).sort()).toEqual(["public:clef-2"]);
		expect(ids.filter((id) => id.startsWith("unlimited:")).sort()).toEqual([
			"unlimited:fusion",
			"unlimited:qwen/qwen-3.8-27b",
			"unlimited:qwen/qwen3.6-35b",
			"unlimited:qwen/qwen4-35b",
			"unlimited:qwen/qwen4-35b-pi",
			"unlimited:z.ai/glm-5.3-flash",
		]);
		// The plan's premium shared list (credits endpoint, 2026-12-09 battery
		// + the 2026-12-17 refresh): the chat subscription rows register too,
		// plus the System One deciders (classifier rows, never in /model — the
		// decision router resolves them). The 2026-12-17 refresh added five
		// chat ids (gpt-6.2-sol, gpt-6.2-astra, gpt-6.3-astra, glm-5.4,
		// deepseek-v4.1-flash-1214) and moved clef-2 into the subscription tier.
		expect(ids.filter((id) => id.startsWith("subscription:"))).toEqual([
			"subscription:amazon/ergo-1.0",
			"subscription:cloudflare/clef-2",
			"subscription:cloudflare/clef-flash",
			"subscription:deepseek/deepseek-v4-flash-0731",
			"subscription:deepseek/deepseek-v4.1-flash",
			"subscription:deepseek/deepseek-v4.1-flash-1017",
			"subscription:deepseek/deepseek-v4.1-flash-1214",
			"subscription:moonshotai/kimi-k3",
			"subscription:moonshotai/kimi-k3.1-pro",
			"subscription:openai/gpt-6-astra",
			"subscription:openai/gpt-6-luna",
			"subscription:openai/gpt-6.1-sol",
			"subscription:openai/gpt-6.1-terra",
			"subscription:openai/gpt-6.2-astra",
			"subscription:openai/gpt-6.2-sol",
			"subscription:openai/gpt-6.3-astra",
			"subscription:qwen/qwen4-35-max-context",
			"subscription:thinkingmachines/inkling-2-small",
			"subscription:z.ai/glm-5.3",
			"subscription:z.ai/glm-5.3-flash",
			"subscription:z.ai/glm-5.4",
		]);
		// 29 plan ids + the preferred decider public:clef-2 (classifier row):
		// the 2026-12-22 refresh added the inkling-2-small / qwen4-35-max-context
		// chat rows; the hermes/opencode unlimited adapters stay out by owner
		// decision (2026-12-17, reaffirmed 2026-12-22) — see
		// PROVIDER_REMOVED_MODEL_IDS in scripts/generate-models.ts.
		expect(ids).toHaveLength(28);
	});

	test("no entry carries a stale mirror or an undeclared field", () => {
		// The generated shape is fixed by GeneratedModelEntry; `extras` (the old
		// models.dev mirror) must never come back.
		for (const entry of QDIV0_GENERATED_MODELS) {
			expect((entry as unknown as Record<string, unknown>).extras, `${entry.id} extras`).toBeUndefined();
		}
	});

	test("glm-5.3-flash keeps its measured full-ladder capability fields", () => {
		const glm = byId.get("unlimited:z.ai/glm-5.3-flash");
		expect(glm).toBeDefined();
		expect(glm?.contextWindow).toBe(1_000_000);
		expect(glm?.maxTokens).toBe(262_144);
		expect(glm?.reasoning).toBe(true);
		expect(glm?.input).toEqual(["text", "image"]);
		expect(glm?.reasoningEffortValues).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
		expect(glm?.thinkingLevelMap).toEqual({
			off: "none",
			xhigh: "xhigh",
			max: "max",
		});
		expect(glm?.cost).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
		});
	});

	test("fusion stays non-reasoning with no effort ladder", () => {
		const fusion = byId.get("unlimited:fusion");
		expect(fusion).toBeDefined();
		expect(fusion?.reasoning).toBe(false);
		expect(fusion?.reasoningEffortValues).toBeUndefined();
		expect(fusion?.thinkingLevelMap).toBeUndefined();
	});

	test("the Qwen models exclude minimal and offer xhigh (measured 400 / opt-in)", () => {
		for (const id of ["unlimited:qwen/qwen-3.8-27b", "unlimited:qwen/qwen3.6-35b", "unlimited:qwen/qwen4-35b"]) {
			const model = byId.get(id);
			expect(model, id).toBeDefined();
			expect(model?.reasoningEffortValues).toEqual(["none", "low", "medium", "high", "xhigh"]);
			expect(model?.thinkingLevelMap).toEqual({
				off: "none",
				minimal: null,
				xhigh: "xhigh",
			});
		}
	});

	test("every entry's provider-consumed cost stays pinned to 0 (unlimited tier bills no credits)", () => {
		for (const entry of QDIV0_GENERATED_MODELS) {
			expect(entry.cost).toEqual({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
			});
		}
	});

	test("every entry carries a provenance note and the measured compat", () => {
		for (const entry of QDIV0_GENERATED_MODELS) {
			expect(entry.notes?.length, `${entry.id} notes`).toBeGreaterThan(0);
			expect(entry.compat?.supportsMidConvoSystemMessages, `${entry.id} mid-convo`).toBe(true);
			expect(entry.compat?.supportsDeveloperRole, `${entry.id} developer role`).toBe(false);
			expect(entry.compat?.maxTokensField, `${entry.id} max tokens field`).toBe("max_tokens");
		}
	});

	test("the catalog meta records the pinned cost decision and the port date", () => {
		const notes = JSON.stringify(GENERATED_CATALOG_META.notes);
		expect(notes).toContain("QDIV0_CATALOG_COST");
		expect(GENERATED_CATALOG_META.fetchedAt >= "2026-12-09").toBe(true);
	});
});
