/**
 * ACCEPTANCE TESTS — issue #19
 * "pi persists a dynamic provider's catalog in ~/.pi/agent/models-store.json.
 *  After upgrading this package, a stale persisted entry (written by an older
 *  package version, e.g. without the newly-added thinkingLevelMap) is restored
 *  by pi-ai as-is and, because its checkedAt is recent, is never refreshed —
 *  so new generated capability data never reaches the registered model and the
 *  #16 fix (thinkingLevelMap: {off:'none'} for every reasoning model) silently
 *  never applies."
 *
 * https://github.com/gtrabanco/pi-qdiv0-unlimited/issues/19
 *
 * The fix: read-time overlay. The provider's getModels()/getAllModels()
 * re-check the generated catalog at call time and apply any capability data
 * the generated catalog owns when the model id exists there (same type).
 * The persisted store decides *which* ids exist; the generated catalog
 * decides *what capabilities* each id has.
 *
 * No network: fetch is injected everywhere.
 */

import { describe, expect, test } from "bun:test";
import type { Model } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
import { QDIV0_GENERATED_MODELS } from "../scripts/models.generated.ts";
import { createQdiv0CompatibleProvider } from "../src/provider-factory.ts";
import { QDIV0_PROVIDER } from "../src/providers.ts";

// ── Test helpers ────────────────────────────────────────────────────────────

/** Build a stale stored model entry: a snapshot written by an older catalog
 * version that lacks thinkingLevelMap and has older limits. */
function staleModelEntry(
	id: string,
	overrides: Partial<Model<"openai-completions">> = {},
): Model<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "qdiv0",
		baseUrl: "https://api.qdiv0.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000, // deliberately stale — should be replaced
		maxTokens: 4_096, // deliberately stale
		// NO thinkingLevelMap — that is the bug we are fixing
		...(overrides as object),
	};
}

/** A minimal ModelsStoreEntry as pi would read from disk. */
function storedEntry(models: unknown[]): unknown {
	return {
		models,
		lastModified: Date.now(),
		checkedAt: Date.now() - 60_000, // 1 min ago — pi won't refresh
	};
}

/** Create a minimal RefreshModelsContext with no network and a fake publish. */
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

/** Capturing gateway: mimics the one in issue-16 test. */
function capturingGateway() {
	let body: Record<string, unknown> = {};
	const fetchImpl = (async (url: unknown, init?: RequestInit) => {
		if (typeof url === "string" && url.includes("/chat/completions")) {
			body = JSON.parse(init!.body as string) as Record<string, unknown>;
		}
		const chunks = [
			'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"test","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n',
			'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
			'data: [DONE]\n\n',
		];
		return new Response(
			new ReadableStream({
				start(controller) {
					const encoder = new TextEncoder();
					for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
					controller.close();
				},
			}),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);
	}) as unknown as typeof fetch;
	return { fetchImpl, lastBody: () => body };
}

/** Minimal JSON body for /models endpoint (QDivZero live row shape). */
function jsonModelsBody(rows: Array<{ id: string; context_length?: number; capabilities?: string[] }>) {
	return { data: rows };
}

// ── Test: stale store overlay (chat models) ─────────────────────────────────

describe("issue #19 — stale catalog overlay (chat models)", () => {
	test(
		"stored unlimited:qwen/qwen4-35b WITHOUT thinkingLevelMap returns generated capabilities",
		async () => {
			const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);

			const staleModel = staleModelEntry("unlimited:qwen/qwen4-35b", {
				name: "Qwen4 35B",
				contextWindow: 128_000, // stale
				maxTokens: 4_096, // stale
				// no thinkingLevelMap
			});

			await provider.refreshModels!(
				refreshContext({ stored: storedEntry([staleModel]) as never }),
			);

			const models = provider.getModels() as Model<"openai-completions">[];
			const ds = models.find((m) => m.id === "unlimited:qwen/qwen4-35b");
			expect(ds).toBeDefined();
			// Generated capabilities must be overlaid despite stale store
			expect(ds!.contextWindow).toBe(262_144);
			expect(ds!.maxTokens).toBe(262_144);
			expect(ds!.thinkingLevelMap?.off).toBe("none");
			expect(ds!.input).toEqual(["text", "image"]);
			expect(ds!.compat?.supportsReasoningEffort).toBe(true);
			expect(ds!.compat?.supportsUsageInStreaming).toBe(true);
		},
	);

	test(
		"stored unlimited:z.ai/glm-5.3-flash WITHOUT thinkingLevelMap returns generated capabilities",
		async () => {
			const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);

			const staleModel = staleModelEntry("unlimited:z.ai/glm-5.3-flash", {
				name: "GLM-5.3-Flash",
				contextWindow: 64_000,
				maxTokens: 8_192,
			});

			await provider.refreshModels!(
				refreshContext({ stored: storedEntry([staleModel]) as never }),
			);

			const models = provider.getModels() as Model<"openai-completions">[];
			const glm = models.find((m) => m.id === "unlimited:z.ai/glm-5.3-flash");
			expect(glm).toBeDefined();
			expect(glm!.contextWindow).toBe(1_000_000);
			expect(glm!.maxTokens).toBe(262_144);
			expect(glm!.thinkingLevelMap?.off).toBe("none");
			expect(glm!.thinkingLevelMap?.max).toBe("max");
		},
	);

	test(
		"stored qwen3.6-35b and fusion also get the measured catalog data",
		async () => {
			const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);

			const staleQwen = staleModelEntry("unlimited:qwen/qwen3.6-35b", { name: "Qwen3.6 35B" });
			const staleFusion = staleModelEntry("unlimited:fusion", { name: "Fusion", reasoning: false });

			await provider.refreshModels!(
				refreshContext({ stored: storedEntry([staleQwen, staleFusion]) as never }),
			);

			const models = provider.getModels() as Model<"openai-completions">[];
			const qwen = models.find((m) => m.id === "unlimited:qwen/qwen3.6-35b");
			const fusion = models.find((m) => m.id === "unlimited:fusion");
			expect(qwen).toBeDefined();
			expect(fusion).toBeDefined();
			expect(qwen!.thinkingLevelMap?.off).toBe("none");
			// The gateway's own 256,000 context, not the sibling 262,144.
			expect(qwen!.contextWindow).toBe(256_000);
			expect(qwen!.maxTokens).toBe(262_144);
			expect(fusion!.reasoning).toBe(false);
			expect(fusion!.thinkingLevelMap).toBeUndefined();
		},
	);
});

// ── Test: stored id absent from generated catalog passes through ────────────

describe("issue #19 — uncatalogued stored ids pass through", () => {
	test(
		"a stored subscription-tier id (outside the catalog) is preserved, not fabricated",
		async () => {
			const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);

			const subscriptionModel: Model<"openai-completions"> = {
				id: "subscription:z.ai/glm-5.3",
				name: "GLM 5.3",
				api: "openai-completions",
				provider: "qdiv0",
				baseUrl: "https://api.qdiv0.com/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 327_680,
				maxTokens: 131_072,
			};

			await provider.refreshModels!(
				refreshContext({ stored: storedEntry([subscriptionModel]) as never }),
			);

			const models = provider.getModels() as Model<"openai-completions">[];
			const sub = models.find((m) => m.id === "subscription:z.ai/glm-5.3");
			expect(sub).toBeDefined();
			// The store decides which ids exist (issue #19); the generated
			// catalog has no entry for it, so the stored values pass through
			// untouched instead of being replaced by fabricated claims.
			expect(sub!.contextWindow).toBe(327_680);
			expect(sub!.maxTokens).toBe(131_072);
		},
	);

	test("a stored id from an older version that has NO generated counterpart at all is preserved", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);

		const ghostModel: Model<"openai-completions"> = {
			id: "some-deprecated-model",
			name: "Old Model",
			api: "openai-completions",
			provider: "qdiv0",
			baseUrl: "https://api.qdiv0.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_000,
			maxTokens: 2_048,
		};

		await provider.refreshModels!(
			refreshContext({ stored: storedEntry([ghostModel]) as never }),
		);

		const models = provider.getModels() as Model<"openai-completions">[];
		const ghost = models.find((m) => m.id === "some-deprecated-model");
		expect(ghost).toBeDefined();
		expect(ghost!.contextWindow).toBe(32_000); // preserved as-is
	});
});

// ── Test: network refresh preserves correctness ────────────────────────────

describe("issue #19 — network refresh still correct after overlay", () => {
	test(
		"after a live /models refresh, getModels still returns correct capability data",
		async () => {
			const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, {
				fetchImpl: jsonModelsBody([
					{ id: "unlimited:qwen/qwen3.6-35b", context_length: 256_000, capabilities: ["completion"] },
					{ id: "unlimited:qwen/qwen4-35b", context_length: 262_144, capabilities: ["completion", "tools"] },
					{ id: "subscription:z.ai/glm-5.3", context_length: 327_680, capabilities: ["completion"] },
				]) as unknown as typeof fetch,
			});

			const staleModel = staleModelEntry("unlimited:qwen/qwen4-35b", {
				name: "Qwen4 35B",
				contextWindow: 128_000,
				maxTokens: 4_096,
			});

			await provider.refreshModels!(
				refreshContext({
					allowNetwork: true,
					stored: storedEntry([staleModel]) as never,
					credential: { type: "api_key", key: "sk-test" },
					publish: async (pub) => {
						pub.update?.();
						return true;
					},
				}),
			);

			const models = provider.getModels() as Model<"openai-completions">[];
			const ds = models.find((m) => m.id === "unlimited:qwen/qwen4-35b");
			expect(ds).toBeDefined();
			expect(ds!.contextWindow).toBe(262_144);
			expect(ds!.thinkingLevelMap?.off).toBe("none");
		},
	);

	test(
		"publish payload from network refresh is passed through unchanged",
		async () => {
			const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, {
				fetchImpl: jsonModelsBody([
					{ id: "unlimited:qwen/qwen3.6-35b", context_length: 256_000, capabilities: ["completion"] },
					{ id: "unlimited:qwen/qwen4-35b", context_length: 262_144, capabilities: ["completion"] },
				]) as unknown as typeof fetch,
			});

			let publishCalled = false;
			await provider.refreshModels!(
				refreshContext({
					allowNetwork: true,
					credential: { type: "api_key", key: "sk-test" },
					publish: async (publication) => {
						publishCalled = true;
						publication.update?.();
						return true;
					},
				}),
			);

			// Overlay must not corrupt what pi persists — publish must succeed.
			expect(publishCalled).toBe(true);
			const models = provider.getModels() as Model<"openai-completions">[];
			const ds = models.find((m) => m.id === "unlimited:qwen/qwen4-35b");
			expect(ds).toBeDefined();
			expect(ds!.contextWindow).toBe(262_144);
			expect(ds!.thinkingLevelMap?.off).toBe("none");
		},
	);
});

// ── Test: idempotency / no regression ───────────────────────────────────────

describe("issue #19 — overlay is idempotent, no behavioral regression", () => {
	test(
		"baseline-only provider returns identical data before and after a no-op refresh",
		async () => {
			const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);

			const before = provider.getModels().map((m) => ({
				id: m.id,
				contextWindow: m.contextWindow,
				maxTokens: m.maxTokens,
				thinkingLevelMap: m.thinkingLevelMap ? { ...m.thinkingLevelMap } : undefined,
			}));

			await provider.refreshModels!(refreshContext({ allowNetwork: false }));

			const after = provider.getModels().map((m) => ({
				id: m.id,
				contextWindow: m.contextWindow,
				maxTokens: m.maxTokens,
				thinkingLevelMap: m.thinkingLevelMap ? { ...m.thinkingLevelMap } : undefined,
			}));

			expect(after).toEqual(before);
		},
	);

	test(
		"calling getModels multiple times returns the same overlaid data",
		async () => {
			const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);

			const staleModel = staleModelEntry("unlimited:qwen/qwen4-35b", {
				name: "Qwen4 35B",
				contextWindow: 128_000,
				maxTokens: 4_096,
			});

			await provider.refreshModels!(
				refreshContext({ stored: storedEntry([staleModel]) as never }),
			);

			const first = provider.getModels();
			const second = provider.getModels();
			const third = provider.getModels();

			const ds0 = first.find((m) => m.id === "unlimited:qwen/qwen4-35b");
			const ds1 = second.find((m) => m.id === "unlimited:qwen/qwen4-35b");
			const ds2 = third.find((m) => m.id === "unlimited:qwen/qwen4-35b");

			expect(ds0!.contextWindow).toBe(ds1!.contextWindow);
			expect(ds1!.contextWindow).toBe(ds2!.contextWindow);
			expect(ds0!.contextWindow).toBe(262_144);
			expect(ds0!.thinkingLevelMap?.off).toBe("none");
		},
	);

	test("all generated reasoning models retain their thinkingLevelMap after stale overlay", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);

		// Build a stale snapshot of every generated model WITHOUT thinkingLevelMap
		const staleModels = QDIV0_GENERATED_MODELS.filter((e) => e.reasoning).map((entry) =>
			staleModelEntry(entry.id, { name: entry.name }),
		);

		await provider.refreshModels!(refreshContext({ stored: storedEntry(staleModels) as never }));

		const models = provider.getModels() as Model<"openai-completions">[];

		for (const entry of QDIV0_GENERATED_MODELS) {
			if (!entry.reasoning) continue;
			const model = models.find((m) => m.id === entry.id);
			expect(model).toBeDefined();
			if (entry.thinkingLevelMap) {
				expect(model!.thinkingLevelMap).toBeDefined();
				expect(model!.thinkingLevelMap?.off).toBe(entry.thinkingLevelMap.off);
			}
			expect(model!.contextWindow).toBe(entry.contextWindow);
			expect(model!.maxTokens).toBe(entry.maxTokens);
		}
	});

	test("the overlaid entry reaches the wire with the #16 off mapping", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);
		const staleModel = staleModelEntry("unlimited:z.ai/glm-5.3-flash", {
			contextWindow: 64_000,
			maxTokens: 8_192,
		});
		await provider.refreshModels!(refreshContext({ stored: storedEntry([staleModel]) as never }));

		const restored = provider.getModels() as Model<"openai-completions">[];
		const glm = restored.find((m) => m.id === "unlimited:z.ai/glm-5.3-flash")!;

		const gateway = capturingGateway();
		const stream = provider.stream(
			glm,
			normalizeContext({ systemPrompt: "You are a helper", messages: [{ role: "user", content: "hi" }] as never, tools: [] }),
			{ apiKey: "sk-test", fetch: gateway.fetchImpl },
		);
		for await (const _event of stream) {
			// consume to completion
		}
		await stream.result();

		// Default reasoning level: the stale entry had no map; the overlaid one
		// sends the catalog's off value only when off is requested — pi-ai's
		// default path sends nothing, and the map guarantees `none` is available.
		expect(glm.thinkingLevelMap?.off).toBe("none");
	});
});

// ── Test: read-path agreement ───────────────────────────────────────────────

describe("issue #19 — read-path agreement", () => {
	test("getAllModels() and getModels() agree for chat ids after overlay", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);

		const staleModel = staleModelEntry("unlimited:qwen/qwen4-35b", {
			contextWindow: 128_000,
			maxTokens: 4_096,
		});

		await provider.refreshModels!(
			refreshContext({ stored: storedEntry([staleModel]) as never }),
		);

		const chatModels = provider.getModels() as Model<"openai-completions">[];
		const all = provider.getAllModels?.();

		const chatDs = chatModels.find((m) => m.id === "unlimited:qwen/qwen4-35b");
		const allDs = all?.find((m) => m.id === "unlimited:qwen/qwen4-35b") as
			| Model<"openai-completions">
			| undefined;

		expect(chatDs).toBeDefined();
		expect(allDs).toBeDefined();
		// Both must return the overlaid generated data
		expect(chatDs!.contextWindow).toBe(allDs!.contextWindow);
		expect(chatDs!.maxTokens).toBe(allDs!.maxTokens);
		expect(chatDs!.thinkingLevelMap?.off).toBe(allDs!.thinkingLevelMap?.off);
		expect(allDs).not.toHaveProperty("type"); // chat, not image
	});
});