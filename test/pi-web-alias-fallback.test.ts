/**
 * PI WEB alias fallback (upstream: jmfederico/pi-web#549).
 *
 * PI WEB deliberately rejects every `pi.registerVirtualModel` call: the daemon
 * shadows the methods on the shared model runtime with throwing stubs before
 * global extensions load, because virtual-model routers close over
 * session-bound context while the runtime is shared across sessions. During
 * extension-factory execution pi queues these calls, so the throw is NOT
 * observable inside the factory — the only reliable host signal is the
 * documented environment marker the daemon sets for itself and every nested
 * process: `PI_WEB_SESSION=1`.
 *
 * Fallback contract: under a PI WEB host the same short ids are served as
 * plain provider models (1:1 aliases of the physical catalog entries,
 * registered through the supported `registerProvider` path), so selection
 * keeps working and the wire still carries the physical gateway id. The
 * dynamic `route()` semantics (retry/failure switching) are a virtual-model
 * capability and are intentionally absent from the fallback.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	QDIV0_VIRTUAL_MODEL_IDS,
	qdiv0AliasModels,
	registerQdiv0VirtualModels,
} from "../src/virtual-models.ts";
import { isPiWebHost } from "../src/pi-web-host.ts";
import {
	QDIV0_GENERATED_MODELS,
	mergeLiveWithGenerated,
	type CatalogSource,
} from "../src/fetch-models.ts";
import { createQdiv0CompatibleProvider } from "../src/provider-factory.ts";
import { QDIV0_PROVIDER } from "../src/providers.ts";

const SOURCE: CatalogSource = { providerId: "qdiv0", baseUrl: "https://api.qdiv0.com/v1" };
const CATALOG_IDS = new Set(Object.values(QDIV0_VIRTUAL_MODEL_IDS));

function catalogEntryOf(physicalId: string) {
	return QDIV0_GENERATED_MODELS.find((entry) => entry.id === physicalId);
}

const RESTORE_ENV: Array<[string, string | undefined]> = [
	["PI_WEB_SESSION", process.env.PI_WEB_SESSION],
	["QDIV0_API_KEY", process.env.QDIV0_API_KEY],
];

function setEnv(key: string, value: string | undefined): void {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

beforeEach(() => {
	delete process.env.PI_WEB_SESSION;
	delete process.env.QDIV0_API_KEY;
});

afterEach(() => {
	for (const [key, value] of RESTORE_ENV) setEnv(key, value);
});

describe("isPiWebHost", () => {
	test("detects the documented daemon marker", () => {
		process.env.PI_WEB_SESSION = "1";
		expect(isPiWebHost()).toBe(true);
	});

	test("is false for unset, empty, and non-1 values", () => {
		delete process.env.PI_WEB_SESSION;
		expect(isPiWebHost()).toBe(false);
		process.env.PI_WEB_SESSION = "";
		expect(isPiWebHost()).toBe(false);
		process.env.PI_WEB_SESSION = "0";
		expect(isPiWebHost()).toBe(false);
		process.env.PI_WEB_SESSION = "true";
		expect(isPiWebHost()).toBe(false);
	});
});

describe("qdiv0AliasModels", () => {
	test("one alias per catalogued physical id, carrying the entry's measured data", () => {
		const aliases = qdiv0AliasModels(SOURCE);
		const expected = Object.values(QDIV0_VIRTUAL_MODEL_IDS).filter((id) => CATALOG_IDS.has(id)).length;
		expect(aliases).toHaveLength(expected);

		const fusion = aliases.find((model) => model.id === "fusion");
		const entry = catalogEntryOf(QDIV0_VIRTUAL_MODEL_IDS.fusion!);
		expect(fusion).toBeDefined();
		expect(fusion?.provider).toBe("qdiv0");
		expect(fusion?.api).toBe("openai-completions");
		expect(fusion?.contextWindow).toBe(entry?.contextWindow);
		expect(fusion?.maxTokens).toBe(entry?.maxTokens);
		expect(fusion?.reasoning).toBe(entry?.reasoning);
	});

	test("alias ids never collide with physical ids or each other", () => {
		const ids = qdiv0AliasModels(SOURCE).map((model) => model.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const id of ids) expect(CATALOG_IDS.has(id)).toBe(false);
	});
});

interface RecordedProviderConfig {
	id: string;
	config: { name: string; models: Array<{ id: string; name: string }> };
}

/**
 * One alias mechanism, inside the provider: the factory option serves the
 * short ids as plain models next to the physical catalog. A separate
 * registerProvider pass would merge over (or replace) the native provider and
 * discard the whole served-set pipeline — so the fallback must not be a second
 * registration.
 */
describe("createQdiv0CompatibleProvider shortIdAliases", () => {
	function jsonFetch(body: unknown, status = 200): typeof fetch {
		return (async () =>
			new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })) as unknown as typeof fetch;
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

	test("the static baseline serves aliases next to the physical catalog", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, { shortIdAliases: true });
		const ids = provider.getModels().map((model) => model.id);
		for (const physicalId of CATALOG_IDS) expect(ids).toContain(physicalId);
		for (const shortId of Object.keys(QDIV0_VIRTUAL_MODEL_IDS)) {
			if (CATALOG_IDS.has(QDIV0_VIRTUAL_MODEL_IDS[shortId]!)) expect(ids).toContain(shortId);
		}
	});

	test("without the option the served set is physical-only", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);
		const ids = provider.getModels().map((model) => model.id);
		expect(ids).not.toContain("fusion");
		expect(ids).toContain("unlimited:fusion");
	});

	test("a live refresh keeps aliases whose physical id the key can call", async () => {
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER, {
			shortIdAliases: true,
			fetchImpl: jsonFetch({
				data: [
					{ id: "unlimited:fusion", context_length: 262_144, capabilities: ["completion"] },
					{ id: "unlimited:qwen/qwen3.6-35b", context_length: 256_000, capabilities: ["completion"] },
				],
			}),
		});
		await provider.refreshModels!(refreshContext({ credential: { type: "api_key", key: "sk-live" } }));
		const available = provider.filterModels!(provider.getModels(), { type: "api_key", key: "sk-live" });
		const ids = available.map((model) => model.id);
		expect(ids).toContain("unlimited:fusion");
		expect(ids).toContain("fusion");
		expect(ids).toContain("unlimited:qwen/qwen3.6-35b");
		// the alias mirrors its physical window (live 262_144 here)
		const alias = available.find((model) => model.id === "fusion");
		expect(alias?.contextWindow).toBe(262_144);
		// an alias whose physical id the key cannot see is filtered out
		expect(ids).not.toContain("qwen4-35b");
	});
});

describe("registerQdiv0VirtualModels host dispatch", () => {
	interface RecordedVirtual {
		provider: string;
		id: string;
	}

	function fakePiFull() {
		const virtual: RecordedVirtual[] = [];
		const providers: RecordedProviderConfig[] = [];
		return {
			virtual,
			providers,
			api: {
				registerVirtualModel(entry: RecordedVirtual) {
					virtual.push(entry);
				},
				unregisterVirtualModel() {},
				registerProvider(id: string, config: RecordedProviderConfig["config"]) {
					providers.push({ id, config });
				},
			} as never,
		};
	}

	test("under a PI WEB host: registers nothing — the provider factory serves the aliases", () => {
		process.env.PI_WEB_SESSION = "1";
		const { virtual, providers, api } = fakePiFull();
		const warnings: string[] = [];
		const original = console.warn;
		console.warn = (message: string) => warnings.push(message);
		try {
			const count = registerQdiv0VirtualModels(api, SOURCE);
			expect(count).toBe(0);
		} finally {
			console.warn = original;
		}
		expect(virtual).toHaveLength(0);
		// no second provider registration: the native provider must survive intact
		expect(providers).toHaveLength(0);
		expect(warnings.join("\n")).toContain("PI WEB");
	});

	test("outside PI WEB: virtual models, registerProvider untouched", () => {
		delete process.env.PI_WEB_SESSION;
		const { virtual, providers, api } = fakePiFull();
		const count = registerQdiv0VirtualModels(api, SOURCE);
		expect(virtual.length).toBeGreaterThan(0);
		expect(providers).toHaveLength(0);
		expect(count).toBe(virtual.length);
	});
});

describe("mergeLiveWithGenerated alias support", () => {
	const aliasPairs = Object.entries(QDIV0_VIRTUAL_MODEL_IDS).map(
		([short, physical]) => [short, physical] as const,
	);

	test("an alias whose physical id is live-verified is appended after the physical set", () => {
		const merged = mergeLiveWithGenerated(["unlimited:fusion"], SOURCE, undefined, [], aliasPairs);
		expect(merged.models.map((model) => model.id)).toEqual(["unlimited:fusion", "fusion"]);
	});

	test("aliases whose physical id is not live-verified are not served", () => {
		// qwen4-35b's physical id is absent from the live list: the key cannot
		// call it, so neither the physical model nor its alias may appear.
		const merged = mergeLiveWithGenerated(["unlimited:fusion"], SOURCE, undefined, [], aliasPairs);
		const ids = merged.models.map((model) => model.id);
		expect(ids).toEqual(["unlimited:fusion", "fusion"]);
		expect(ids).not.toContain("qwen4-35b");
		expect(merged.matched).not.toContain("qwen4-35b");
	});

	test("without aliases the merged set is unchanged", () => {
		const merged = mergeLiveWithGenerated(["unlimited:fusion"], SOURCE, undefined, []);
		expect(merged.models.map((model) => model.id)).toEqual(["unlimited:fusion"]);
	});
});
