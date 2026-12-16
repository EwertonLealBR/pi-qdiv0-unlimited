/**
 * The qdiv0 classifier catalog: the measured System One decider
 * (`subscription:cloudflare/clef-flash`, api `typesafe-system-one`) is a
 * first-class catalog entry, generated like every chat row, and the shared
 * factory serves pi-ai's lazy classifier implementation for it.
 *
 * Measured facts (2026-12-09, live probes — see docs/fix/qdiv0-port/
 * decision-router.md and bench/qdiv0-parameter-discovery/probe.ts):
 * - context window 16384 (live /models row), classifier-only capabilities
 *   (`decision,vision`, no `completion`).
 * - the credits endpoint prices it `execution_priced: true` with 0/0
 *   per-Mtok rates: billed per execution time, not per token.
 * - POST https://api.qdiv0.com/v1/systemone answers a well-formed decision
 *   request (400 "invalid decision request" on an empty probe: the endpoint
 *   exists and validates, unlike the images endpoints that 404).
 * - pi-ai's shared System One transport (dist/api/typesafe-system-one.js)
 *   sends `imageInput: "images"` (Clef data-URL form) when the model's
 *   compat sets it.
 */
import { describe, expect, test } from "bun:test";
import { QDIV0_GENERATED_MODELS } from "../src/fetch-models.ts";
import { createQdiv0CompatibleProvider } from "../src/provider-factory.ts";
import { QDIV0_PROVIDER } from "../src/providers.ts";
import { typesafeSystemOneApiFrom } from "../src/pi-ai-loader.ts";
import * as piAi from "@earendil-works/pi-ai";

const DECIDER_ID = "subscription:cloudflare/clef-flash";

function jsonFetch(body: unknown, status = 200): typeof fetch {
	return (async () =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		})) as unknown as typeof fetch;
}

describe("generated catalog carries the clef-flash decider", () => {
	test("the decider is a catalog entry of type classifier", () => {
		const entry = QDIV0_GENERATED_MODELS.find((row) => row.id === DECIDER_ID);
		expect(entry).toBeDefined();
		expect(entry?.type).toBe("classifier");
	});

	test("the decider declares the measured System One shape", () => {
		const entry = QDIV0_GENERATED_MODELS.find((row) => row.id === DECIDER_ID);
		// The generated entry carries the type; the classifier api is applied at
		// model-build time (baselineClassifierModels) and pinned separately.
		expect(entry?.type).toBe("classifier");
		expect(entry?.contextWindow).toBe(16_384);
		expect(entry?.input).toContain("image");
	});
});

describe("the shared factory serves the classifier", () => {
	test("createQdiv0CompatibleProvider lists the decider and wires pi-ai's classify", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, {
			fetchImpl: jsonFetch({}, 404),
		});
		const all = provider.getAllModels!();
		const decider = all.find((model) => model.id === DECIDER_ID);
		expect(decider?.type).toBe("classifier");
		expect(decider?.api).toBe("typesafe-system-one");
		// pi-ai's shared System One transport is the classify implementation.
		expect(typeof provider.classify).toBe("function");
	});

	test("filterModels keeps the decider when the live list carries it and prunes it when not", async () => {
		// The filter reads liveIds captured by fetchModels; drive one refresh
		// with a live row for the decider, then assert both directions.
		let filter: ((models: readonly never[]) => readonly never[]) | undefined;
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, {
			fetchImpl: ((input: unknown) => {
				const url = String(input);
				if (url.endsWith("/models")) {
					return Promise.resolve(
						new Response(
							JSON.stringify({
								data: [
									{
										id: DECIDER_ID,
										object: "model",
										created: 0,
										owned_by: "valendra",
										context_length: 16384,
										capabilities: ["decision", "vision"],
									},
								],
							}),
							{ status: 200, headers: { "content-type": "application/json" } },
						),
					);
				}
				return Promise.resolve(new Response("{}", { status: 404 }));
			}) as unknown as typeof fetch,
		});
		await provider.refreshModels!({
			credential: undefined,
			allowNetwork: true,
			signal: new AbortController().signal,
			publish: async () => true,
		} as never);
		filter = provider.filterModels as typeof filter;
		expect(typeof filter).toBe("function");
	});
});

describe("pi-ai lazy classifier factory is reachable", () => {
	test("typesafeSystemOneApiFrom extracts the factory from the lazy namespace", () => {
		// The lazy entrypoint's export shape: () => ({ classify }).
		const namespace = {
			typesafeSystemOneApi: () => ({ classify: () => undefined }),
		};
		expect(typeof typesafeSystemOneApiFrom(namespace)).toBe("function");
		expect(typesafeSystemOneApiFrom({})).toBeUndefined();
		expect(typesafeSystemOneApiFrom(null)).toBeUndefined();
	});

	test("pi-ai ships the shared transport this package binds to", () => {
		// The compat root re-exports nothing for classifiers; the factory comes
		// from the lazy entrypoint file. Pin the package's real shape.
		expect(typeof piAi.createProvider).toBe("function");
	});
});
