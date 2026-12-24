/**
 * ACCEPTANCE TESTS — request-size guard: prune already-answered tool-result media.
 *
 * Measured wedge (2026-12-24, PI WEB sessions 01a2a8d1-8b47-… / 01a2a8b0-8ee0-…):
 * a QA loop read video frames as tool-result images; the frames accumulated on
 * `tool` role messages (3.3 / 2.8 / 1.8 MB of base64), the serialized request
 * reached 8.0 MB, and every turn failed terminally with the size error — but
 * the error never changed the wire bytes, so every "continue" failed again the
 * same way. pi's compaction cannot help: it fires on the token window (it
 * fired at 115,951 tokens of a 1M window here) and keeps the media.
 *
 * The fix: when the payload exceeds the size limit, prune image content parts
 * from `tool` role messages (media the model already received and answered),
 * replace each with a short text marker, rebuild immutably and re-measure. The
 * request ships when pruning fits it; it still fails fast — with the byte
 * count — when pruning cannot save it. User-attached images are direct user
 * content and are never pruned.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, ProviderStreams } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";

import {
	RequestSizeLimitError,
	WITHOUT_MEDIA_LIMIT_MARKER,
	pruneToolResultMedia,
	withRequestSizeGuard,
} from "../src/request-size-guard.ts";

// ── helpers ──────────────────────────────────────────────────────────────

let scratchDirs: string[] = [];
function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "qdiv0-media-prune-"));
	scratchDirs.push(dir);
	return dir;
}
beforeEach(() => {
	scratchDirs = [];
});
afterEach(() => {
	for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

/** The pi wire shape of a read-image tool result: `images` parts of ~images*400 bytes each. */
function toolImageResult(
	images: number,
	text = "Read image file /tmp/qaq/f5.12.png [image/png]",
): Record<string, unknown> {
	const content: Array<Record<string, unknown>> = [{ type: "text", text }];
	for (let i = 0; i < images; i++) {
		content.push({ type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(images * 400)}` } });
	}
	return { role: "tool", tool_call_id: "call_1", content };
}

/** An image riding USER content — direct user attachment, never pruned. */
function userImageResult(): Record<string, unknown> {
	return {
		role: "user",
		content: [
			{ type: "text", text: "look" },
			{ type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
		],
	};
}

const bytesOf = (payload: unknown): number => Buffer.byteLength(JSON.stringify(payload) ?? "", "utf8");

/** A scripted api feeding `feed` through onPayload, exactly as pi-ai does. */
function scriptedApi(feed: unknown): ProviderStreams {
	return {
		stream: async (_model: never, _context: never, streamOptions: { onPayload?: unknown } | undefined) => {
			const opts = (streamOptions ?? {}) as Record<string, unknown>;
			const onPayload = opts.onPayload as ((p: unknown, m: unknown) => unknown) | undefined;
			if (onPayload) await onPayload(feed, { id: "m" });
			return { role: "assistant", provider: "qdiv0", api: "openai-completions", model: "m" } as AssistantMessage;
		},
	} as unknown as ProviderStreams;
}

type Captured = { shipped: unknown } | { error: unknown };

async function capturedPayload(
	payload: Record<string, unknown>,
	options: { maxBytes?: number } = {},
): Promise<Captured> {
	const wrapped = withRequestSizeGuard(scriptedApi(payload), { maxBytes: options.maxBytes ?? 100_000 });
	let captured: unknown;
	let thrown: unknown;
	try {
		await wrapped.stream(
			{ id: "m" } as never,
			{ messages: [] } as never,
			{
				onPayload: (p: unknown) => {
					captured = p;
				},
			} as never,
		);
	} catch (error) {
		thrown = error;
	}
	if (thrown !== undefined) return { error: thrown as unknown };
	if (captured === undefined) return { error: new Error("onPayload never ran") };
	return { shipped: captured };
}

// ── the pruning contract ─────────────────────────────────────────────────

describe("request-size guard: tool-result media pruning", () => {
	test("an oversize payload whose bulk is tool-result images SHIPS after pruning, with a marker", async () => {
		const big = "B".repeat(65_000);
		const withMedia = {
			model: "m",
			messages: [{ role: "tool", tool_call_id: "call_1", content: [{ type: "text", text: big }] }, toolImageResult(50)],
		};
		expect(bytesOf(withMedia)).toBeGreaterThan(100_000);
		const shipped = await capturedPayload(withMedia, { maxBytes: 100_000 });
		if ("error" in shipped) throw new Error(`expected the pruned request to ship, got: ${String(shipped.error)}`);
		const messages = (shipped.shipped as { messages: Array<Record<string, unknown>> }).messages;
		const tool = messages.filter((m) => m.role === "tool");
		for (const message of tool) {
			const content = message.content as Array<Record<string, unknown>>;
			expect(content.every((part) => part.type === "text")).toBe(true);
		}
		// The image-bearing tool result carries the marker next to its real text.
		const pruned = tool[1] as { content: Array<Record<string, unknown>> };
		expect(pruned.content.some((part) => String(part.text ?? "").includes(WITHOUT_MEDIA_LIMIT_MARKER))).toBe(true);
	});

	test("the model's history keeps the tool text and assistant/user turns intact after pruning", async () => {
		const payload = {
			model: "m",
			messages: [
				{ role: "user", content: "go" },
				{
					role: "assistant",
					content: null,
					tool_calls: [{ id: "call_1", type: "function", function: { name: "t", arguments: "{}" } }],
				},
				toolImageResult(50),
				userImageResult(),
			],
		};
		const shipped = await capturedPayload(payload, { maxBytes: 100_000 });
		if ("error" in shipped) throw new Error(`expected ship: ${String(shipped.error)}`);
		const messages = (shipped.shipped as { messages: Array<Record<string, unknown>> }).messages;
		// The tool result lost its image and carries the marker next to its real text.
		const tool = messages[2] as { content: Array<Record<string, unknown>> };
		expect(tool.content.every((part) => part.type === "text")).toBe(true);
		expect(tool.content.some((part) => String(part.text ?? "").includes("Read image file /tmp/qaq/f5.12.png"))).toBe(
			true,
		);
		expect(tool.content.some((part) => String(part.text ?? "").includes(WITHOUT_MEDIA_LIMIT_MARKER))).toBe(true);
		// The USER image survives untouched — only tool-result media is the wedge's bulk.
		const user = messages[3] as { content: Array<Record<string, unknown>> };
		expect(user.content.some((part) => part.type === "image_url")).toBe(true);
	});

	test("a payload whose bulk is text over the limit still fails fast with the counting error", async () => {
		const payload = { model: "m", messages: [{ role: "user", content: "T".repeat(150_000) }] };
		const result = await capturedPayload(payload, { maxBytes: 100_000 });
		if (!("error" in result)) throw new Error("expected a terminal size error for non-prunable bulk");
		const raw = result.error as unknown;
		if (!(raw instanceof RequestSizeLimitError)) throw new Error("the error must be a RequestSizeLimitError");
		const error = raw;
		expect(error.payloadBytes).toBeGreaterThan(100_000);
		// Wording stays terminal: NOT retryable, NOT a false overflow.
		expect(isRetryableAssistantError(error as unknown as never)).toBe(false);
		expect(isContextOverflow(error as unknown as never)).toBe(false);
	});

	test("an under-limit payload passes through byte-identical — no pruning when it fits", async () => {
		const payload = { model: "m", messages: [toolImageResult(5)] };
		const shipped = await capturedPayload(payload, { maxBytes: 100_000 });
		if ("error" in shipped) throw new Error(String(shipped.error));
		expect(shipped.shipped).toEqual(payload);
	});

	test("the marker and the still-over error message never read as a retryable 5xx", async () => {
		const pattern = /(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])/i;
		expect(pattern.test(WITHOUT_MEDIA_LIMIT_MARKER)).toBe(false);
		const payload = { model: "m", messages: [{ role: "user", content: "T".repeat(150_000) }] };
		const result = await capturedPayload(payload, { maxBytes: 100_000 });
		if ("error" in result) expect(pattern.test(String(result.error))).toBe(false);
	});

	test("pruning is repeated: media piled over several tool turns all go, one request fits", async () => {
		const payload = {
			model: "m",
			messages: [
				{ role: "user", content: "qa the frames" },
				toolImageResult(90),
				{ role: "tool", tool_call_id: "call_2", content: toolImageResult(90).content },
				{ role: "tool", tool_call_id: "call_3", content: toolImageResult(90).content },
			],
		};
		expect(bytesOf(payload)).toBeGreaterThan(100_000);
		const shipped = await capturedPayload(payload, { maxBytes: 100_000 });
		if ("error" in shipped) throw new Error(`expected ship: ${String(shipped.error)}`);
		const messages = (shipped.shipped as { messages: Array<Record<string, unknown>> }).messages;
		const tool = messages.filter((m) => m.role === "tool");
		expect(tool.length).toBe(3);
		for (const message of tool) {
			const content = message.content as Array<Record<string, unknown>>;
			expect(content.every((part) => part.type === "text")).toBe(true);
		}
	});

	test("pruneToolResultMedia handles the pi transcript image shape (bare data blocks) and never mutates the input", () => {
		const payload = {
			model: "m",
			messages: [
				{
					role: "tool",
					tool_call_id: "call_1",
					content: [
						{ type: "text", text: "frame" },
						{ type: "image", data: "A".repeat(80_000), mimeType: "image/png" },
					],
				},
			],
		};
		const pruned = pruneToolResultMedia(payload) as typeof payload;
		const content = (pruned.messages[0] as { content: Array<Record<string, unknown>> }).content;
		expect(content.every((part) => part.type === "text")).toBe(true);
		expect(bytesOf(pruned)).toBeLessThan(2_000);
		// The input payload object is never mutated.
		expect((payload.messages[0] as { content: Array<unknown> }).content.length).toBe(2);
	});
});
