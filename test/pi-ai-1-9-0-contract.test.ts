/**
 * CONTRACT TESTS — pi-ai 1.9.0 behavior this package depends on (pi SDK 1.9.0
 * baseline bump; devDependencies 1.8.0 → 1.9.0).
 *
 * The 1.9.0 type surface moved nothing this package imports: pi-ai's
 * `utils/overflow.js`, `utils/transcript.js`, `api/openai-completions.js`,
 * `api/openai-completions.lazy.js`, `api/typesafe-system-one.lazy.js`,
 * `api/simple-options.js`, `index.js`, `models.js` and
 * `providers/data/deepseek.json` are byte-identical to 1.8.0 (tarball diff,
 * 2026-12-10). pi-coding-agent's `core/provider-composer.js` and
 * `core/extensions/loader.js` are byte-identical too. What DID move, verified
 * not to touch this package's wire:
 *
 *  1. The verified baseline really is 1.9.0 (`PI_AI_VERSION`, and the
 *     pi-coding-agent `VERSION` that carries attribution).
 *  2. `RETRYABLE_PROVIDER_ERROR_PATTERN` gains three Google AI Ultra
 *     allowance-reached patterns. The QDivZero invariants survive: the
 *     deterministic QDivZero 400 stays non-retryable, issue #2's
 *     truncated-stream error stays retryable, the 1.8.0 additions
 *     (`upstream_error: upstream SSE stream failed`,
 *     `provider stopped with: malformed_response`) stay retryable, and none of
 *     the new Google patterns capture a QDivZero message.
 *  3. `rank`/`label` appear on `BaseModel` as OPTIONAL cosmetic fields. They
 *     are deliberately not adopted (cosmetic, no second-choice model in the
 *     catalog), and the full 618+ case baseline stays green on 1.9.0.
 *
 * Wire-level, no network: fetch is injected.
 */

import { describe, expect, test } from "bun:test";
import { PI_AI_VERSION } from "@earendil-works/pi-ai";
import { VERSION as PI_CODING_AGENT_VERSION } from "@earendil-works/pi-coding-agent";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";

function failedAssistant(message: string): Parameters<typeof isRetryableAssistantError>[0] {
	return {
		role: "assistant",
		provider: "qdiv0",
		api: "openai-completions",
		model: "qwen3.6",
		content: [{ type: "text", text: "" }],
		usage: {
			input: 0,
			output: 0,
			reasoning: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: message,
		timestamp: 0,
	} as unknown as Parameters<typeof isRetryableAssistantError>[0];
}

describe("pi-ai 1.9.0 contract — the pinned runtime was the verified 1.9.0 baseline", () => {
	// Floor checks since the 1.10.0 baseline bump: the exact-1.10.0 pins
	// live in test/pi-ai-1-10-0-contract.test.ts.
	test("PI_AI_VERSION is at least 1.9.0", () => {
		const parts = PI_AI_VERSION.split(".").map(Number);
		const [major = 0, minor = 0] = parts;
		expect(major > 1 || (major === 1 && minor >= 9), `PI_AI_VERSION ${PI_AI_VERSION} < 1.9.0`).toBe(true);
	});

	test("pi-coding-agent VERSION is at least 1.9.0", () => {
		const parts = PI_CODING_AGENT_VERSION.split(".").map(Number);
		const [major = 0, minor = 0] = parts;
		expect(major > 1 || (major === 1 && minor >= 9), `pi-coding-agent ${PI_CODING_AGENT_VERSION} < 1.9.0`).toBe(true);
	});
});

describe("pi-ai 1.9.0 contract — QDivZero retry invariants survive the Google AI Ultra additions", () => {
	const stillRetryable = [
		"upstream_error: upstream SSE stream failed",
		"provider stopped with: malformed_response",
		"Stream ended without finish_reason",
	];

	test("the 1.8.0 gateway-drop additions and #2's truncated stream stay retryable", () => {
		for (const message of stillRetryable) {
			expect(isRetryableAssistantError(failedAssistant(message)), message).toBe(true);
		}
	});

	test("the deterministic QDivZero 400 stays non-retryable", () => {
		expect(isRetryableAssistantError(failedAssistant("GPU selection or capacity is unavailable."))).toBe(false);
		expect(isRetryableAssistantError(failedAssistant("Invalid request: throttling error: Rate exceeded"))).toBe(false);
	});

	test("the new Google AI Ultra allowance patterns do not capture a QDivZero message", () => {
		// Measured against pi-ai 1.9.0's own pattern list: the new patterns are
		// quoted literal strings / specific regexes, and the NON_RETRYABLE
		// limit pattern wins first. A QDivZero text that already fails on
		// 1.8.0 must keep its verdict on 1.9.0 — no accidental capture either
		// direction.
		// Retryable-involving new pattern (regex: "reached (?:your monthly|today's)"):
		expect(
			isRetryableAssistantError(
				failedAssistant("429 Too Many Requests: flashlight exceeded your monthly allowance for this model"),
			),
		).toBe(true);
		// Deliberately NON-retryable new literals (quota exhaustion, not transient):
		expect(isRetryableAssistantError(failedAssistant("Monthly Google AI Ultra allowance reached"))).toBe(false);
		expect(isRetryableAssistantError(failedAssistant("gemini-pro is not available on the Google AI Ultra plan"))).toBe(
			false,
		);
		// The QDivZero invariants on both sides stay:
		expect(isRetryableAssistantError(failedAssistant("upstream_error: upstream SSE stream failed"))).toBe(true);
		expect(isRetryableAssistantError(failedAssistant("GPU selection or capacity is unavailable."))).toBe(false);
	});
});

describe("pi-ai 1.9.0 contract — the overflow classifier keeps QDivZero's behavior", () => {
	test("the opaque QDivZero 400 is still not an overflow", () => {
		expect(isContextOverflow(failedAssistant("GPU selection or capacity is unavailable."))).toBe(false);
		expect(isContextOverflow(failedAssistant("400: Invalid request. Check your request parameters."))).toBe(false);
	});
});
