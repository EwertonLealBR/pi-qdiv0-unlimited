import { describe, expect, test } from "bun:test";
import { QDIV0_GENERATED_MODELS } from "../scripts/models.generated.ts";
import { createQdiv0CompatibleProvider } from "../src/provider-factory.ts";
import { QDIV0_PROVIDER } from "../src/providers.ts";
import { baselineModels, type CatalogSource } from "../src/fetch-models.ts";

const SOURCE: CatalogSource = {
	providerId: "qdiv0",
	baseUrl: "https://api.qdiv0.com/v1",
};

function jsonFetch(body: unknown, status = 200): typeof fetch {
	return (async () =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		})) as unknown as typeof fetch;
}

function refreshContext(overrides: Record<string, unknown> = {}) {
	return {
		allowNetwork: true,
		signal: new AbortController().signal,
		publish: async (publication: { update?: () => void }) => {
			publication.update?.();
			return true;
		},
		...overrides,
	};
}

describe("tier detection (filterModels driven by live /models)", () => {
	test("after a successful live refresh, only key-visible models are available", async () => {
		// QDivZero lists exactly the models your key can call: a key that sees
		// only two of the five unlimited models. filterModels gates on the live
		// /models list so the key decides availability (e.g. GLM unlimited needs
		// the Pro membership); a key that cannot see a catalog model loses it.
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, {
			fetchImpl: jsonFetch({
				data: [
					{
						id: "unlimited:qwen/qwen3.6-35b",
						context_length: 256_000,
						capabilities: ["completion"],
					},
					{
						id: "unlimited:fusion",
						context_length: 262_144,
						capabilities: ["completion"],
					},
				],
			}),
		});
		await provider.refreshModels!(refreshContext({ credential: { type: "api_key", key: "sk-live" } }));
		const available = provider.filterModels!(provider.getModels(), {
			type: "api_key",
			key: "sk-live",
		});
		expect(available.map((model) => model.id).sort()).toEqual(["unlimited:fusion", "unlimited:qwen/qwen3.6-35b"]);
	});

	test("without a successful live refresh, the full generated catalog stays available", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, {
			fetchImpl: jsonFetch({}, 500),
		});
		await provider.refreshModels!(refreshContext({ credential: { type: "api_key", key: "sk-live" } }));
		const available = provider.filterModels!(provider.getModels(), {
			type: "api_key",
			key: "sk-live",
		});
		// Chat rows only: the classifier decider rides getAllModels, not the
		// chat catalog this tier test covers.
		const chatEntries = QDIV0_GENERATED_MODELS.filter((entry) => entry.type !== "classifier");
		expect(available.length).toBe(chatEntries.length);
	});

	test("a fresh provider with no live data filters nothing", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);
		const available = provider.filterModels!(baselineModels(SOURCE), undefined);
		const chatEntries = QDIV0_GENERATED_MODELS.filter((entry) => entry.type !== "classifier");
		expect(available.length).toBe(chatEntries.length);
	});
});
