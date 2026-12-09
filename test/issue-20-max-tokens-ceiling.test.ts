/**
 * ACCEPTANCE TESTS — issue #20 pattern, re-grounded on QDivZero (2026-12-09).
 *
 * https://github.com/gtrabanco/pi-qdiv0-provider/issues/20
 *
 * HISTORY (the pattern this keeps): the previous gateway capped `deepseek-v4-flash` output via a
 * pinned 32,768 that the gateway had since lifted, silently shrinking the model.
 * The lesson — a pin must never cap a model the endpoint accepts more of — is
 * re-measured here on QDivZero's unlimited tier.
 *
 * MEASURED (2026-12-09, live gateway, `$QDIV0_API_KEY`): `max_tokens: 262144`
 * with a one-line prompt answers **HTTP 200** on every `unlimited:*` model;
 * ~280k-token prompts answer HTTP 400 "GPU selection or capacity is
 * unavailable." (3/3), and ~240k answers 200. The catalog therefore declares
 * 262,144 for both the context window and the answer budget — the largest
 * verified pair — and the live `/v1/models` `context_length` always wins over
 * the snapshot at runtime.
 *
 * This file stays as the record of the measurement: if a ceiling ever comes
 * back, the numbers that reproduced it are here.
 */

import { describe, expect, test } from "bun:test";
import { MANUAL_OVERRIDES } from "../scripts/manual-overrides.ts";
import { QDIV0_GENERATED_MODELS } from "../scripts/models.generated.ts";
import { baselineModels, mergeLiveWithGenerated, toModel } from "../src/fetch-models.ts";

const SOURCE = { providerId: "qdiv0", baseUrl: "https://api.qdiv0.com/v1" } as const;

const byId = new Map(QDIV0_GENERATED_MODELS.map((entry) => [entry.id, entry]));

describe("issue #20 pattern — the unlimited models' measured output ceiling", () => {
	test("the catalog carries the measured ceiling, 262,144, on every model", () => {
		for (const entry of QDIV0_GENERATED_MODELS) {
			expect(entry.maxTokens, entry.id).toBe(262_144);
		}
	});

	test("a live context_length overrides the snapshot instead of being refused", () => {
		const merged = mergeLiveWithGenerated(
			["unlimited:qwen/qwen4-35b"],
			SOURCE,
			QDIV0_GENERATED_MODELS,
			[{ id: "unlimited:qwen/qwen4-35b", mode: "chat", contextWindow: 512_000 }],
		);
		const model = merged.models[0]!;
		expect(model.contextWindow).toBe(512_000);
		// The snapshot's maxTokens survives: the endpoint publishes no answer
		// ceiling in /v1/models, so nothing overrides the measured 262,144.
		expect(model.maxTokens).toBe(262_144);
	});

	test("baseline and toModel expose the same ceiling", () => {
		for (const entry of QDIV0_GENERATED_MODELS) {
			const model = baselineModels(SOURCE).find((m) => m.id === entry.id);
			expect(model!.maxTokens).toBe(262_144);
			expect(toModel(entry, SOURCE).maxTokens).toBe(262_144);
		}
	});

	test("every ceiling traces to a dated provenance note", () => {
		for (const id of Object.keys(MANUAL_OVERRIDES)) {
			const note = MANUAL_OVERRIDES[id]!.note;
			// The measurement and its date; the over-context boundary that
			// bounds the window.
			expect(note, `${id} note`).toContain("2026-12-09");
			expect(note, `${id} note`).toContain("262144");
		}
	});
});