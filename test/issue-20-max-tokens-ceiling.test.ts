/**
 * ACCEPTANCE TESTS — issue #20 pattern, re-grounded on QDivZero (2026-12-09).
 *
 * https://github.com/gtrabanco/pi-qdiv0-unlimited/issues/20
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

const SOURCE = {
	providerId: "qdiv0",
	baseUrl: "https://api.qdiv0.com/v1",
} as const;

const byId = new Map(QDIV0_GENERATED_MODELS.map((entry) => [entry.id, entry]));

describe("issue #20 pattern — the unlimited models' measured output ceiling", () => {
	test("unlimited models carry the measured 262,144 ceiling", () => {
		const unlimited = QDIV0_GENERATED_MODELS.filter((entry) => entry.id.startsWith("unlimited:"));
		expect(unlimited.length).toBeGreaterThan(0);
		for (const entry of unlimited) {
			expect(entry.maxTokens, entry.id).toBe(262_144);
		}
	});

	test("plan subscription models carry their measured 131,072 ceiling", () => {
		// Measured 2026-12-09 (first battery) and 2026-12-17 (refresh: five new
		// chat rows + the subscription clef-2 classifier row; probes in
		// /tmp/qdiv0-probe-1217): max_tokens 131072 answered HTTP 200 on every
		// probed plan subscription model, 262144 too on the new ids — the
		// catalog records the conservative family value per id.
		const subscription = QDIV0_GENERATED_MODELS.filter((entry) => entry.id.startsWith("subscription:"));
		// 19 chat subscription ids + the two classifier deciders (System One
		// rows with no chat max_tokens semantics; their notes record the shape).
		expect(subscription.length).toBe(21);
		// The 2026-12-22 rows carry 262144: inkling-2-small measured it
		// (max_tokens 262144 answered HTTP 200) and qwen4-35-max-context
		// declares the Qwen4 35B family value (every probe 503). GLM 5.4
		// joined on 2026-12-24: max_tokens 131072 AND 262144 both answered
		// HTTP 200, so its measured ceiling exceeds the 131072 family value.
		const ceiling262 = new Set([
			"subscription:thinkingmachines/inkling-2-small",
			"subscription:qwen/qwen4-35-max-context",
			"subscription:z.ai/glm-5.4",
		]);
		for (const entry of subscription) {
			if (entry.type === "classifier") continue;
			expect(entry.maxTokens, entry.id).toBe(ceiling262.has(entry.id) ? 262_144 : 131_072);
		}
	});

	test("a live context_length overrides the snapshot instead of being refused", () => {
		const merged = mergeLiveWithGenerated(["unlimited:qwen/qwen4-35b"], SOURCE, QDIV0_GENERATED_MODELS, [
			{
				id: "unlimited:qwen/qwen4-35b",
				mode: "chat",
				contextWindow: 512_000,
			},
		]);
		const model = merged.models[0]!;
		expect(model.contextWindow).toBe(512_000);
		// The snapshot's maxTokens survives: the endpoint publishes no answer
		// ceiling in /v1/models, so nothing overrides the measured 262,144.
		expect(model.maxTokens).toBe(262_144);
	});

	test("baseline and toModel expose each entry's own ceiling", () => {
		for (const entry of QDIV0_GENERATED_MODELS) {
			if (entry.type === "classifier") continue; // no chat ceiling to expose
			const model = baselineModels(SOURCE).find((m) => m.id === entry.id);
			expect(model!.maxTokens).toBe(entry.maxTokens);
			expect(toModel(entry, SOURCE).maxTokens).toBe(entry.maxTokens);
		}
	});

	test("every ceiling traces to a dated provenance note", () => {
		for (const [id, override] of Object.entries(MANUAL_OVERRIDES)) {
			const note = override.note;
			// The measurement and its date, plus the entry's own measured
			// ceiling (262144 on the unlimited ids, 131072 on the plan's
			// credit-priced rows). public:clef-2 was measured on 2026-12-12
			// (the 2026-12-12 launch-day probe window); the 2026-12-17 rows were
			// probed that day (battery in /tmp/qdiv0-probe-1217).
			const measuredOn =
				id === "public:clef-2" || id === "subscription:cloudflare/clef-2"
					? "2026-12-12"
					: note.includes("2026-12-22")
						? "2026-12-22"
						: note.includes("2026-12-17")
							? "2026-12-17"
							: "2026-12-09";
			expect(note, `${id} note`).toContain(measuredOn);
			if (id === "public:clef-2") {
				// MEASURED 2026-12-12: the ceiling is the live row's context_length
				// (65536, capabilities decision+vision); a decision model has no
				// max_tokens ceiling.
				expect(note, `${id} note`).toContain("65536");
			} else if (id === "subscription:cloudflare/clef-flash") {
				// The clef-flash decider's ceiling is its context window (16384,
				// the live row's context_length); chat max_tokens semantics do
				// not apply to a decision model.
				expect(note, `${id} note`).toContain("16384");
			} else if (id === "subscription:cloudflare/clef-2") {
				// The subscription clef-2 twin: ceiling mirrors the measured
				// public:clef-2 classifier (context window 65536, live row).
				expect(note, `${id} note`).toContain("65536");
			} else if (
				id === "subscription:thinkingmachines/inkling-2-small" ||
				id === "subscription:qwen/qwen4-35-max-context"
			) {
				expect(note, `${id} note`).toContain("262144");
			} else {
				expect(note, `${id} note`).toContain(id.startsWith("unlimited:") ? "262144" : "131072");
			}
		}
	});
});
