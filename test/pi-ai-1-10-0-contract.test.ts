/**
 * CONTRACT TESTS — pi-ai 1.10.0 behavior this package depends on (pi SDK 1.10.0
 * baseline bump; devDependencies 1.9.0 → 1.10.0).
 *
 * The 1.10.0 type surface moved nothing this package imports: pi-ai's
 * `utils/retry.js`, `utils/overflow.js`, `utils/transcript.js` and
 * `api/openai-completions.js` are byte-identical to 1.9.0 (tarball diff,
 * 2026-12-12). The provider runtime changes are Anthropic-only
 * (claudeCodeToolNames plumbing in `api/anthropic-messages.js`) and provider
 * data JSON refreshes (azure, openai, qwen-token-plan*, …) that do not touch
 * the QDivZero wire. pi-coding-agent 1.10.0's one breaking change —
 * codemode's `reachesTools` returning no tools, replaced by
 * `pi.registerPendingNamespace()` — does not apply: this package registers no
 * tools from a `tool_call` handler and never calls `reachesTools`.
 *
 * What is pinned here:
 *
 *  1. The verified baseline really is 1.10.0 (`PI_AI_VERSION`, and the
 *     pi-coding-agent `VERSION` that carries attribution).
 *  2. The QDivZero retry and overflow invariants survive unchanged
 *     (byte-identical `retry.js`/`overflow.js` — pinned so an accidental
 *     behavior drift cannot pass silently).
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

describe("pi-ai 1.10.0 contract — the pinned runtime was the verified 1.10.0 baseline", () => {
	// Floor checks since the 1.11.0 baseline bump: the exact-1.11.0 pins
	// live in test/pi-ai-1-11-0-contract.test.ts.
	test("PI_AI_VERSION is at least 1.10.0", () => {
		const parts = PI_AI_VERSION.split(".").map(Number);
		const [major = 0, minor = 0] = parts;
		expect(major > 1 || (major === 1 && minor >= 10), `PI_AI_VERSION ${PI_AI_VERSION} < 1.10.0`).toBe(true);
	});

	test("pi-coding-agent VERSION is at least 1.10.0", () => {
		const parts = PI_CODING_AGENT_VERSION.split(".").map(Number);
		const [major = 0, minor = 0] = parts;
		expect(major > 1 || (major === 1 && minor >= 10), `pi-coding-agent ${PI_CODING_AGENT_VERSION} < 1.10.0`).toBe(true);
	});
});

describe("pi-ai 1.10.0 contract — QDivZero invariants survive the Anthropic-only changes", () => {
	test("the deterministic QDivZero 400 stays non-retryable; transient drops stay retryable", () => {
		expect(isRetryableAssistantError(failedAssistant("GPU selection or capacity is unavailable."))).toBe(false);
		expect(isRetryableAssistantError(failedAssistant("upstream_error: upstream SSE stream failed"))).toBe(true);
		expect(isRetryableAssistantError(failedAssistant("provider stopped with: malformed_response"))).toBe(true);
		expect(isRetryableAssistantError(failedAssistant("Stream ended without finish_reason"))).toBe(true);
	});

	test("the opaque QDivZero 400 is still not an overflow", () => {
		expect(isContextOverflow(failedAssistant("GPU selection or capacity is unavailable."))).toBe(false);
	});
});
