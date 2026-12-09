import { describe, expect, test } from "bun:test";
import { GENERATED_CATALOG_META, QDIV0_GENERATED_MODELS } from "../scripts/models.generated.ts";

/**
 * Catalog provenance pins for the QDivZero port (owner order 2026-12-09).
 *
 * The catalog is the five measured `unlimited:*` models — every value traces
 * to a live probe or https://qdiv0.com/en/docs/unlimited/ recorded in each
 * entry's notes, and the live `GET /v1/models` shape (`context_length`,
 * `capabilities`) is what the runtime overlay applies. The capability pins
 * below are the invariance guard: if a future regeneration changes any of
 * them without a new measurement, the catalog drifted and must not ship.
 */

const byId = new Map(QDIV0_GENERATED_MODELS.map((entry) => [entry.id, entry]));

describe("QDivZero unlimited catalog (2026-12-09)", () => {
	test("the catalog exposes exactly the five measured unlimited models", () => {
		expect(QDIV0_GENERATED_MODELS.map((m) => m.id)).toEqual([
			"unlimited:fusion",
			"unlimited:qwen/qwen-3.8-27b",
			"unlimited:qwen/qwen3.6-35b",
			"unlimited:qwen/qwen4-35b",
			"unlimited:z.ai/glm-5.3-flash",
		]);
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
		expect(glm?.thinkingLevelMap).toEqual({ off: "none", xhigh: "xhigh", max: "max" });
		expect(glm?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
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
			expect(model?.thinkingLevelMap).toEqual({ off: "none", minimal: null, xhigh: "xhigh" });
		}
	});

	test("every entry's provider-consumed cost stays pinned to 0 (unlimited tier bills no credits)", () => {
		for (const entry of QDIV0_GENERATED_MODELS) {
			expect(entry.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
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