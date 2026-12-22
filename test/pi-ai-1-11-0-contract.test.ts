/**
 * CONTRACT TESTS — pi-ai 1.11.0 behavior this package depends on (pi SDK 1.11.0
 * baseline bump; devDependencies 1.10.0 → 1.11.0).
 *
 * The 1.11.0 wire surface moved nothing this package's QDivZero wire uses:
 * `utils/overflow.js`, `utils/transcript.js`, `api/openai-completions.js` and
 * `api/classifier-shared.js` are byte-identical to 1.10.0 (tarball diff,
 * 2026-12-22). `utils/retry.js` adds `schema_enforcement_failed` as retryable
 * (a Claude 5.6 stop reason; harmless here — QDivZero never emits it and a
 * retry is the right answer if one ever matches). `Provider` gains derived
 * `chatApis`/`classifierApis`/`imageApis`, and the new opt-in extension APIs
 * this package adopts (`getDefaultModelId`, `directCallError`) live in the
 * pi-coding-agent layer, tested with the feature suites.
 *
 * What is pinned here:
 *
 *  1. The verified baseline really is 1.11.0 (`PI_AI_VERSION`, and the
 *     pi-coding-agent `VERSION` that carries attribution).
 *  2. The QDivZero retry and overflow invariants survive unchanged, and the
 *     new retryable pattern does not capture a deterministic QDivZero 400.
 *
 * Wire-level, no network: fetch is injected (nothing fetched here).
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

describe("pi-ai 1.11.0 contract — the pinned runtime is the verified baseline", () => {
	test("PI_AI_VERSION is 1.11.0", () => {
		expect(PI_AI_VERSION).toBe("1.11.0");
	});

	test("pi-coding-agent VERSION is 1.11.0", () => {
		expect(PI_CODING_AGENT_VERSION.startsWith("1.11.0")).toBe(true);
	});
});

describe("pi-ai 1.11.0 contract — QDivZero invariants survive the Claude-5.6-only change", () => {
	test("the deterministic QDivZero 400 stays non-retryable; transient drops stay retryable", () => {
		expect(isRetryableAssistantError(failedAssistant("GPU selection or capacity is unavailable."))).toBe(false);
		expect(isRetryableAssistantError(failedAssistant("upstream_error: upstream SSE stream failed"))).toBe(true);
		expect(isRetryableAssistantError(failedAssistant("provider stopped with: malformed_response"))).toBe(true);
		expect(isRetryableAssistantError(failedAssistant("Stream ended without finish_reason"))).toBe(true);
	});

	test("the new schema_enforcement_failed retryable pattern does not capture a QDivZero error", () => {
		expect(isRetryableAssistantError(failedAssistant("schema_enforcement_failed"))).toBe(true);
		expect(isRetryableAssistantError(failedAssistant("GPU selection or capacity is unavailable."))).toBe(false);
	});

	test("the opaque QDivZero 400 is still not an overflow", () => {
		expect(isContextOverflow(failedAssistant("GPU selection or capacity is unavailable."))).toBe(false);
	});
});
