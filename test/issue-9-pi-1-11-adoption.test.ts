/**
 * Issue #9 — pi 1.11.0 adoption:
 *
 *  - `Provider.getDefaultModelId()`: the recommended account default comes
 *    from pi-qdiv0-config.json (`defaultModel`: `"auto"` by default,
 *    `"off"` to opt out, or an exact catalog id), and `"auto"` only exists
 *    where the virtual-model router can be registered.
 *  - the entrypoint restores the `qdiv0/auto` router registration (lost when
 *    the short-id layer retired) and still no-ops on a PI WEB host.
 *  - `ToolDefinition.directCallError` tells the model how to reach a deferred
 *    QDivZero tool instead of the bare "Tool not found".
 *  - classifier rows carry their measured `inputLimits.images.maxPerRequest`
 *    (pi-ai 1.11 only enforces an image cap declared there).
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ToolLoadout } from "@earendil-works/pi-coding-agent";
import extension from "../src/index.ts";
import { createQdiv0CompatibleProvider } from "../src/provider-factory.ts";
import { QDIV0_PROVIDER } from "../src/providers.ts";
import { parseQdiv0Config, resolveRecommendedDefaultModel } from "../src/qdiv0-config.ts";
import { qdiv0MultimodalTools } from "../src/qdiv0-tool-defs.ts";

const originalPiWebSession = process.env.PI_WEB_SESSION;
afterEach(() => {
	if (originalPiWebSession === undefined) delete process.env.PI_WEB_SESSION;
	else process.env.PI_WEB_SESSION = originalPiWebSession;
});

describe("defaultModel config + Provider.getDefaultModelId", () => {
	test("defaultModel parses field by field and unknown types drop", () => {
		expect(parseQdiv0Config(JSON.stringify({ defaultModel: " unlimited:qwen/qwen4-35b " }))?.defaultModel).toBe(
			"unlimited:qwen/qwen4-35b",
		);
		expect(parseQdiv0Config(JSON.stringify({ defaultModel: 42 }))?.defaultModel).toBeUndefined();
		expect(parseQdiv0Config(JSON.stringify({ defaultModel: "  " }))?.defaultModel).toBeUndefined();
	});

	test("resolution: auto by default (router available), off disables, explicit id passes through", () => {
		expect(resolveRecommendedDefaultModel(undefined, { routerAvailable: true })).toBe("auto");
		expect(resolveRecommendedDefaultModel({}, { routerAvailable: true })).toBe("auto");
		expect(resolveRecommendedDefaultModel({ defaultModel: "auto" }, { routerAvailable: true })).toBe("auto");
		expect(resolveRecommendedDefaultModel(undefined, { routerAvailable: false })).toBeUndefined();
		expect(resolveRecommendedDefaultModel({ defaultModel: "off" }, { routerAvailable: true })).toBeUndefined();
		expect(resolveRecommendedDefaultModel({ defaultModel: "off" }, { routerAvailable: false })).toBeUndefined();
		expect(
			resolveRecommendedDefaultModel({ defaultModel: "unlimited:qwen/qwen4-35b" }, { routerAvailable: false }),
		).toBe("unlimited:qwen/qwen4-35b");
	});

	test("the provider exposes the recommendation through getDefaultModelId", async () => {
		const recommended = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, {
			recommendedDefaultModel: "auto",
		});
		expect(recommended.getDefaultModelId?.()).toBe("auto");

		const explicit = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, {
			recommendedDefaultModel: "unlimited:qwen/qwen4-35b",
		});
		expect(explicit.getDefaultModelId?.()).toBe("unlimited:qwen/qwen4-35b");

		const none = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);
		expect(none.getDefaultModelId).toBeUndefined();
	});

	test("pi-ai 1.11 derives chatApis and classifierApis from the registered models", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);
		expect(provider.chatApis).toContain("openai-completions");
		expect(provider.classifierApis).toContain("typesafe-system-one");
		// The wrapper must preserve the derived lists (spread composition).
		expect(provider.chatApis).not.toContain("typesafe-system-one");
	});
});

describe("entrypoint wiring under pi 1.11", () => {
	test("registers qdiv0/auto and recommends it as account default on bare pi", async () => {
		delete process.env.PI_WEB_SESSION;
		const providers: unknown[] = [];
		const virtualModels: unknown[] = [];
		const fakePi = {
			registerProvider: (provider: unknown) => providers.push(provider),
			registerTool: () => undefined,
			registerCommand: () => undefined,
			registerVirtualModel: (definition: unknown) => virtualModels.push(definition),
			unregisterVirtualModel: () => undefined,
			getSettings: () => undefined,
		} as unknown as ExtensionAPI;

		await extension(fakePi);

		expect(virtualModels.length).toBe(1);
		expect((virtualModels[0] as { provider: string; id: string }).provider).toBe("qdiv0");
		expect((virtualModels[0] as { provider: string; id: string }).id).toBe("auto");
		const provider = providers[0] as { getDefaultModelId?: () => string | undefined };
		expect(provider.getDefaultModelId?.()).toBe("auto");
	});

	test("a PI WEB host keeps the router unregistered and recommends no auto default", async () => {
		process.env.PI_WEB_SESSION = "1";
		const providers: unknown[] = [];
		let virtualRegistrations = 0;
		const fakePi = {
			registerProvider: (provider: unknown) => providers.push(provider),
			registerTool: () => undefined,
			registerCommand: () => undefined,
			registerVirtualModel: () => {
				virtualRegistrations++;
			},
			unregisterVirtualModel: () => undefined,
			getSettings: () => undefined,
		} as unknown as ExtensionAPI;

		await extension(fakePi);

		expect(virtualRegistrations).toBe(0);
		const provider = providers[0] as { getDefaultModelId?: () => string | undefined };
		expect(provider.getDefaultModelId?.()).toBeUndefined();
	});
});

describe("directCallError on the deferred tools", () => {
	const loadout = (declared: string[]): ToolLoadout =>
		({ declared: declared.map((name) => ({ name })) }) as unknown as ToolLoadout;

	test("every qdiv0 tool carries the hook and explains inactive deferred tools", () => {
		for (const tool of qdiv0MultimodalTools()) {
			expect(typeof tool.directCallError, `${tool.name} directCallError`).toBe("function");
			for (const name of ["qdiv0_generate_image", "qdiv0_edit_image", "qdiv0_generate_video"]) {
				const message = tool.directCallError!(name, loadout([]));
				expect(message, `${tool.name} -> ${name}`).toContain(name);
				expect(message).toContain("tool_search");
				expect(message).toContain(`await tools.${name}(args)`);
			}
			expect(tool.directCallError!("read", loadout([]))).toBeUndefined();
			expect(tool.directCallError!("qdiv0_attach_document", loadout([]))).toBeUndefined();
		}
	});

	test("a deferred tool already declared in the turn answers undefined", () => {
		const staging = qdiv0MultimodalTools().find((entry) => entry.name === "qdiv0_attach_document")!;
		expect(staging.directCallError!("qdiv0_generate_image", loadout(["qdiv0_generate_image"]))).toBeUndefined();
	});
});

describe("classifier inputLimits (measured 2026-12-22)", () => {
	test("both clef-2 classifier models carry images.maxPerRequest 32", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);
		const all = provider.getAllModels!();
		for (const id of ["public:clef-2", "subscription:cloudflare/clef-2"]) {
			const model = all.find((entry) => entry.id === id) as
				{ inputLimits?: { images?: { maxPerRequest?: number } } } | undefined;
			expect(model, `${id} registered`).toBeDefined();
			expect(model?.inputLimits?.images?.maxPerRequest, `${id} maxPerRequest`).toBe(32);
		}
	});
});
