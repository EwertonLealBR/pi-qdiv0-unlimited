/**
 * ACCEPTANCE TESTS — issue #65
 * "one pass per served set — hoist attribution/live-caps out of the per-model
 * loop".
 *
 * https://github.com/gtrabanco/pi-qdiv0-unlimited/issues/65
 *
 * The read path (`provider.getModels()` / `getAllModels()`) used to run
 * independent per-model steps: the attribution gate and the #19 overlay, which
 * rebuilds every catalogued entry. At 5 served models that is 5 closure calls
 * and 5 rebuilt objects per read, and the module comment already promised
 * "once per served set".
 *
 * This suite pins the restructured pass:
 * - resolution happens once per read (1, not N);
 * - a set that needs nothing is returned as the provider's own array;
 * - the resulting entries are indistinguishable from the old chain's output;
 * - precedence is overlay (which owns the live caps) → attribution strip;
 * - mid-session flips and live-caps changes still land on the next read.
 *
 * No network: the composer is pure and every dependency is injected.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { Model } from "@earendil-works/pi-ai";
import { QDIV0_GENERATED_MODELS } from "../scripts/models.generated.ts";
import {
	PROVIDER_ATTRIBUTION_HEADER,
	configureProviderAttribution,
	stripProviderAttribution,
	withProviderAttribution,
} from "../src/attribution.ts";
import {
	NON_CHAT_MODEL_IDS,
	applyLiveCapabilities,
	applyOverlay,
	baselineModels,
	buildOverlayMap,
	resetLiveCapabilities,
	setLiveCapabilities,
	toModel,
	type OverlayMap,
} from "../src/fetch-models.ts";
import { createQdiv0CompatibleProvider, createServedSetComposer, type ServedSetDeps } from "../src/provider-factory.ts";
import { QDIV0_PROVIDER } from "../src/providers.ts";

const SOURCE = { providerId: "qdiv0", baseUrl: "https://api.qdiv0.com/v1" } as const;

/** Served-model shape the composer touches. */
type Served = Model<string>;

const overlayMap: OverlayMap = buildOverlayMap(SOURCE, QDIV0_GENERATED_MODELS);

/** Pre-change chain, kept verbatim as the reference implementation (S9). */
function legacyCompose(
	base: readonly Served[],
	overlay: OverlayMap,
	deps: Required<ServedSetDeps>,
): Served[] {
	const isStoredNonChatChatEntry = (m: Served): boolean =>
		NON_CHAT_MODEL_IDS[m.id] !== undefined;
	const policy = <T extends { headers?: Record<string, string> }>(m: T): T =>
		deps.attributionEnabled() ? m : stripProviderAttribution(m);
	return base
		.filter((m) => !isStoredNonChatChatEntry(m))
		.map((m) => policy(applyOverlay(m as never, overlay) as never)) as Served[];
}

/** Counts resolutions so "once per read" is observable, not assumed. */
function countingDeps(overrides: Partial<Required<ServedSetDeps>> = {}): {
	deps: Required<ServedSetDeps>;
	attributionReads: () => number;
} {
	let attribution = 0;
	const deps: Required<ServedSetDeps> = {
		attributionEnabled: () => {
			attribution += 1;
			return overrides.attributionEnabled?.() ?? true;
		},
		aliasIdOf: () => undefined,
	};
	return { deps, attributionReads: () => attribution };
}

/**
 * A stale persisted entry: written by an older package version, so it carries
 * old limits and no `compat`/`thinkingLevelMap`. It also carries the persisted
 * attribution header, which is what makes the strip observable.
 */
function staleChatEntry(id: string, overrides: Record<string, unknown> = {}): Served {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "qdiv0",
		baseUrl: "https://api.qdiv0.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
		headers: { [PROVIDER_ATTRIBUTION_HEADER]: "persisted" },
		...overrides,
	} as unknown as Served;
}

function generatedEntry(id: string) {
	const entry = QDIV0_GENERATED_MODELS.find((candidate) => candidate.id === id);
	if (!entry) throw new Error(`catalog entry ${id} missing`);
	return entry;
}

/** One entry of every kind the issue names, in a fixed order. */
function mixedSet(): Served[] {
	return [
		toModel(generatedEntry("unlimited:qwen/qwen4-35b"), SOURCE), // catalog chat, freshly built
		staleChatEntry("unlimited:z.ai/glm-5.3-flash"), // stale stored chat, no cap data
		staleChatEntry("unlimited:qwen/qwen4-35b", { contextWindow: 128_000, maxTokens: 4_096 }), // stale, same id as the fresh one
		staleChatEntry("a-model-launched-today", { reasoning: false }), // uncatalogued live id
	];
}

afterEach(() => {
	resetLiveCapabilities();
});

// ── C3 / O1: resolution happens once per read ───────────────────────────────

describe("issue #65 — resolution is once per read", () => {
	test("the composer resolves the gate once for the whole set", () => {
		const { deps, attributionReads } = countingDeps();
		const base = [...baselineModels(SOURCE)] as Served[];
		expect(base.length).toBeGreaterThan(1);

		createServedSetComposer(overlayMap, deps)(base);

		expect(attributionReads()).toBe(1);
	});

	test("two reads resolve twice, never more", () => {
		const { deps, attributionReads } = countingDeps();
		const compose = createServedSetComposer(overlayMap, deps);
		const base = [...baselineModels(SOURCE)] as Served[];

		compose(base);
		compose(base);

		expect(attributionReads()).toBe(2);
	});

	test("the pre-change chain resolved once per model (the regression this fixes)", () => {
		const { deps, attributionReads } = countingDeps();
		const base = [...baselineModels(SOURCE)] as Served[];

		legacyCompose(base, overlayMap, deps);

		expect(attributionReads()).toBe(base.length);
	});
});

// ── C2 / O2: nothing to do → the provider's own array ───────────────────────

describe("issue #65 — a healthy set is returned untouched", () => {
	test("compose returns the exact input array and the same element objects", () => {
		const { deps } = countingDeps();
		const compose = createServedSetComposer(overlayMap, deps);
		const base = [...baselineModels(SOURCE)] as Served[];

		const served = compose(base);

		expect(served).toBe(base);
		for (let index = 0; index < base.length; index += 1) expect(served[index]).toBe(base[index]);
	});

	test("a set that needs work is not returned untouched", () => {
		const { deps } = countingDeps();
		const compose = createServedSetComposer(overlayMap, deps);
		const base = mixedSet();

		expect(compose(base)).not.toBe(base);
	});

	test("a stale stored entry is rebuilt with catalog data", () => {
		const { deps } = countingDeps();
		const compose = createServedSetComposer(overlayMap, deps);
		const base = [staleChatEntry("unlimited:z.ai/glm-5.3-flash")];

		const [served] = compose(base);
		const entry = generatedEntry("unlimited:z.ai/glm-5.3-flash");

		expect(served!.contextWindow).toBe(entry.contextWindow);
		expect(served!.maxTokens).toBe(entry.maxTokens);
	});

	test("a disabled gate is enough to leave the fast path", () => {
		const off = countingDeps({ attributionEnabled: () => false }).deps;
		const base = [...baselineModels(SOURCE)] as Served[];

		expect(createServedSetComposer(overlayMap, off)(base)).not.toBe(base);
	});
});

// ── C1 / O3: equivalence with the pre-change chain ──────────────────────────

describe("issue #65 — equivalence with the pre-change composition", () => {
	test("both read paths produce identical output over the mixed set", () => {
		const deps = countingDeps().deps;
		const compose = createServedSetComposer(overlayMap, deps);
		const base = mixedSet();

		expect(compose(base)).toStrictEqual(legacyCompose(base, overlayMap, deps));
		// Same composition, same result on a second read (no cross-read state).
		expect(compose(base)).toStrictEqual(legacyCompose(base, overlayMap, deps));
	});

	test("equivalence holds with the gate disabled", () => {
		const deps = countingDeps({ attributionEnabled: () => false }).deps;
		const compose = createServedSetComposer(overlayMap, deps);
		const base = mixedSet();

		expect(compose(base)).toStrictEqual(legacyCompose(base, overlayMap, deps));
	});

	test("equivalence holds with live capabilities applied", () => {
		setLiveCapabilities([
			{ id: "unlimited:z.ai/glm-5.3-flash", contextWindow: 2_000_000 },
			{ id: "a-model-launched-today", contextWindow: 900_000 },
		]);
		const deps = countingDeps().deps;
		const compose = createServedSetComposer(overlayMap, deps);
		const base = mixedSet();

		expect(compose(base)).toStrictEqual(legacyCompose(base, overlayMap, deps));
	});
});

// ── C4 / O4: precedence, strip last ─────────────────────────────────────────

describe("issue #65 — precedence keeps the strip last", () => {
	test("a disabled gate strips the baked header from every served entry", () => {
		const deps = countingDeps({ attributionEnabled: () => false }).deps;
		const compose = createServedSetComposer(overlayMap, deps);
		const base = [...baselineModels(SOURCE)] as Served[];
		expect(base.every((m) => (m as { headers?: Record<string, string> }).headers?.[PROVIDER_ATTRIBUTION_HEADER])).toBe(true);

		const served = compose(base) as { headers?: Record<string, string> }[];

		expect(served).toHaveLength(base.length);
		expect(served.every((m) => m.headers?.[PROVIDER_ATTRIBUTION_HEADER] === undefined)).toBe(true);
	});

	test("an entry rebuilt by the overlay is stripped too, not only untouched ones", () => {
		const compose = createServedSetComposer(
			overlayMap,
			countingDeps({ attributionEnabled: () => false }).deps,
		);
		// `unlimited:z.ai/glm-5.3-flash` is catalogued, so the overlay rebuilds
		// it; the rebuild bakes a header only when the gate is on, which is
		// exactly the case a strip that ran BEFORE the overlay would miss.
		const baked = withProviderAttribution(toModel(generatedEntry("unlimited:z.ai/glm-5.3-flash"), SOURCE)) as Served;

		const served = applyOverlay(baked as never, overlayMap) as { headers?: Record<string, string> };
		expect(served.headers?.[PROVIDER_ATTRIBUTION_HEADER]).toBeDefined();

		const [out] = compose([baked]) as { headers?: Record<string, string> }[];
		expect(out!.headers?.[PROVIDER_ATTRIBUTION_HEADER]).toBeUndefined();
	});
});

// ── C5 / O5, O6: flips land on the next read ────────────────────────────────

describe("issue #65 — mid-session flips reach the next read", () => {
	test("the gate flip applies both ways", () => {
		let enabled = true;
		const compose = createServedSetComposer(overlayMap, {
			attributionEnabled: () => enabled,
			aliasIdOf: () => undefined,
		});
		const base = [...baselineModels(SOURCE)] as Served[];

		expect((compose(base)[0] as { headers?: Record<string, string> }).headers?.[PROVIDER_ATTRIBUTION_HEADER]).toBeDefined();

		enabled = false;
		expect((compose(base)[0] as { headers?: Record<string, string> }).headers?.[PROVIDER_ATTRIBUTION_HEADER]).toBeUndefined();

		enabled = true;
		expect((compose(base)[0] as { headers?: Record<string, string> }).headers?.[PROVIDER_ATTRIBUTION_HEADER]).toBeDefined();
	});

	test("a live-caps change is applied on the next read", () => {
		const compose = createServedSetComposer(overlayMap, countingDeps().deps);
		const base = [...baselineModels(SOURCE)] as Served[];
		const catalogWindow = (base.find((m) => m.id === "unlimited:qwen/qwen4-35b") as Model<"openai-completions">)
			.contextWindow;

		setLiveCapabilities([{ id: "unlimited:qwen/qwen4-35b", contextWindow: 512_000 }]);
		const raised = compose(base).find((m) => m.id === "unlimited:qwen/qwen4-35b") as Model<"openai-completions">;
		expect(raised.contextWindow).toBe(512_000);

		resetLiveCapabilities();
		const restored = compose(base).find((m) => m.id === "unlimited:qwen/qwen4-35b") as Model<"openai-completions">;
		expect(restored.contextWindow).toBe(catalogWindow);
	});

	test("a second read after a caps change serves the same values", () => {
		const compose = createServedSetComposer(overlayMap, countingDeps().deps);
		const base = [...baselineModels(SOURCE)] as Served[];

		setLiveCapabilities([{ id: "unlimited:z.ai/glm-5.3-flash", contextWindow: 2_000_000 }]);
		const first = compose(base);
		const second = compose(base);

		// Object identity is NOT asserted across reads here: this base was built
		// before the caps change, so every read re-applies them to an unmarked
		// entry. A published set (built under the current generation) is marked and
		// takes the identity path — that is the "healthy set" group above.
		expect(second).toStrictEqual(first);
	});
});

// ── O7: read-path edges preserved ───────────────────────────────────────────

describe("issue #65 — read-path edges", () => {
	test("an empty set is returned as the same empty array", () => {
		const compose = createServedSetComposer(overlayMap, countingDeps().deps);
		const base: Served[] = [];

		expect(compose(base)).toBe(base);
	});

	test("an uncatalogued live id passes through untouched", () => {
		const compose = createServedSetComposer(overlayMap, countingDeps().deps);
		const live = staleChatEntry("a-model-launched-today", { reasoning: false });
		const served = compose([live]);

		expect(served).toHaveLength(1);
		expect(served[0]).toBe(live);
	});
});

// ── C2 / D-65-04: the real wiring is identity-stable too ────────────────────

describe("issue #65 — the real provider wiring is identity-stable", () => {
	test("getModels and getAllModels return the same array across reads", async () => {
		configureProviderAttribution(() => true);
		const provider = await createQdiv0CompatibleProvider(QDIV0_PROVIDER);

		const chatFirst = provider.getModels();
		const chatSecond = provider.getModels();
		expect(chatSecond).toBe(chatFirst);

		const allFirst = provider.getAllModels?.() ?? [];
		const allSecond = provider.getAllModels?.() ?? [];
		expect(allSecond).toBe(allFirst);
		// getAllModels also serves the classifier deciders (clef-flash, the
		// preferred decider public:clef-2): two extra entries.
		const chatEntries = QDIV0_GENERATED_MODELS.filter((entry) => entry.type !== "classifier");
		const classifierCount = QDIV0_GENERATED_MODELS.filter((entry) => entry.type === "classifier").length;
		expect(allFirst.length).toBe(chatEntries.length + classifierCount);
	});
});

// ── C6: the pass owns live caps through the overlay, not a fourth wrapper ───

describe("issue #65 — live caps stay inside the overlay stage", () => {
	test("applyOverlay (which applies the live caps) is what the composer calls", () => {
		setLiveCapabilities([{ id: "unlimited:z.ai/glm-5.3-flash", contextWindow: 1_500_000 }]);
		const deps = countingDeps().deps;
		const compose = createServedSetComposer(overlayMap, deps);
		const base = [staleChatEntry("unlimited:z.ai/glm-5.3-flash")];

		const [served] = compose(base);
		const viaStages = applyLiveCapabilities(applyOverlay(base[0] as never, overlayMap) as never);

		expect(served!.contextWindow).toBe(1_500_000);
		expect(served).toStrictEqual(viaStages);
	});
});