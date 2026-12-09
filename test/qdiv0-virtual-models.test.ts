/**
 * Virtual models (QDivZero port): short ids route 1:1 to the physical
 * catalog entry. This suite pins the registration contract without a real
 * pi host: the fake ExtensionAPI records what was registered, and the
 * recorded `route` is exercised against a stub model registry.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { QDIV0_VIRTUAL_MODEL_IDS, registerQdiv0VirtualModels } from "../src/virtual-models.ts";
import { QDIV0_GENERATED_MODELS, type CatalogSource } from "../src/fetch-models.ts";

const SOURCE: CatalogSource = { providerId: "qdiv0", baseUrl: "https://api.qdiv0.com/v1" };

/**
 * This suite pins the non-PI-WEB dispatch path (pi virtual models). The
 * `PI_WEB_SESSION` host marker is the dispatch switch, so the suite pins it
 * explicitly — before the fallback it only assumed a bare pi host implicitly.
 */
let savedPiWebSession: string | undefined;

beforeEach(() => {
	savedPiWebSession = process.env.PI_WEB_SESSION;
	delete process.env.PI_WEB_SESSION;
});

afterEach(() => {
	if (savedPiWebSession === undefined) delete process.env.PI_WEB_SESSION;
	else process.env.PI_WEB_SESSION = savedPiWebSession;
});

interface RecordedVirtual {
	provider: string;
	id: string;
	name: string;
	thinkingLevels?: readonly string[];
	contextWindow?: number;
	maxTokens?: number;
	input?: readonly string[];
	route: (request: { thinkingLevel?: string }, ctx: { modelRegistry: { find(provider: string, id: string): unknown } }) => unknown;
}

function fakePi() {
	const registered: RecordedVirtual[] = [];
	const unregistered: string[] = [];
	return {
		registered,
		unregistered,
		api: {
			registerVirtualModel(entry: RecordedVirtual) {
				registered.push(entry);
			},
			unregisterVirtualModel(_provider: string, id: string) {
				unregistered.push(id);
				if (id === "boom") throw new Error("host rejected");
			},
		} as never,
	};
}

describe("QDIV0_VIRTUAL_MODEL_IDS", () => {
	test("every short id maps to a catalogued physical id", () => {
		const catalogIds = new Set(QDIV0_GENERATED_MODELS.map((entry) => entry.id));
		for (const physicalId of Object.values(QDIV0_VIRTUAL_MODEL_IDS)) {
			expect(catalogIds.has(physicalId)).toBe(true);
		}
	});

	test("the mapping is 1:1 — no short id collides", () => {
		const shorts = Object.keys(QDIV0_VIRTUAL_MODEL_IDS);
		expect(new Set(shorts).size).toBe(shorts.length);
		const physical = Object.values(QDIV0_VIRTUAL_MODEL_IDS);
		expect(new Set(physical).size).toBe(physical.length);
	});
});

describe("registerQdiv0VirtualModels", () => {
	test("registers one virtual model per catalogued physical id", () => {
		const { registered, unregistered, api } = fakePi();
		const count = registerQdiv0VirtualModels(api, SOURCE);
		const catalogIds = new Set(QDIV0_GENERATED_MODELS.map((entry) => entry.id));
		const expected = Object.values(QDIV0_VIRTUAL_MODEL_IDS).filter((id) => catalogIds.has(id)).length;
		expect(count).toBe(expected);
		expect(registered).toHaveLength(expected);
		// idempotency: every registration first unregisters the previous entry
		expect(unregistered).toHaveLength(expected);
	});

	test("the registered entry carries the catalog's measured data", () => {
		const { registered, api } = fakePi();
		registerQdiv0VirtualModels(api, SOURCE);
		const entry = registered.find((model) => model.id === "fusion");
		expect(entry).toBeDefined();
		expect(entry?.provider).toBe("qdiv0");
		expect(entry?.name).toContain("unlimited");
		const physical = QDIV0_GENERATED_MODELS.find((model) => model.id === "unlimited:fusion");
		expect(entry?.contextWindow).toBe(physical?.contextWindow);
		expect(entry?.maxTokens).toBe(physical?.maxTokens);
		// fusion declares no reasoning: the selector offers only "off"
		expect(entry?.thinkingLevels).toEqual(["off"]);
	});

	test("route resolves the physical model through the registry", () => {
		const { registered, api } = fakePi();
		registerQdiv0VirtualModels(api, SOURCE);
		const entry = registered.find((model) => model.id === "glm-5.3-flash");
		const physicalModel = { id: "unlimited:z.ai/glm-5.3-flash" };
		const found: Array<[string, string]> = [];
		const result = entry?.route(
			{ thinkingLevel: "low" },
			{
				modelRegistry: {
					find(provider: string, id: string) {
						found.push([provider, id]);
						return provider === "qdiv0" && id === "unlimited:z.ai/glm-5.3-flash" ? physicalModel : undefined;
					},
				},
			},
		);
		expect(found).toEqual([["qdiv0", "unlimited:z.ai/glm-5.3-flash"]]);
		expect(result).toEqual({ model: physicalModel, thinkingLevel: "low" });
	});

	test("route throws loudly when the physical model is not registered", () => {
		const { registered, api } = fakePi();
		registerQdiv0VirtualModels(api, SOURCE);
		const entry = registered[0]!;
		expect(() =>
			entry.route({ thinkingLevel: "off" }, { modelRegistry: { find: () => undefined } }),
		).toThrow(/cannot route/);
	});

	test("a pi build without registerVirtualModel warns and registers nothing", () => {
		const warnings: string[] = [];
		const original = console.warn;
		console.warn = (message: string) => warnings.push(message);
		try {
			const count = registerQdiv0VirtualModels({} as never, SOURCE);
			expect(count).toBe(0);
			expect(warnings.join("\n")).toContain("registerVirtualModel");
		} finally {
			console.warn = original;
		}
	});
});