/**
 * The public model-facts catalog (issue #47).
 *
 * A frozen, typed record keyed by model id: one entry per billed chat model,
 * facts only — what the model *is* (limits, modalities, cost rates, reasoning
 * contract, tool protocol, `max_tokens` semantics, thinking budget, cache mode,
 * billing class), never how a consumer should batch or route work.
 *
 * Derivation, and why the two-layer contract holds: the record is built from
 * the shipped generated catalog plus the manual facts layer, both of which are
 * baked at publish time. Reading it performs no network call, and it never
 * feeds back into provider registration — the read-time overlay
 * (`withStaleCatalogOverlay`, issue #19) stays the only thing that shapes the
 * pi models a session sees.
 *
 * Every cell is paired with a provenance id; `QDIV0_MODEL_FACTS_META.sources`
 * resolves it to a citation. The over-context signal is the one fact that is
 * endpoint-wide rather than per-model, so it ships as `QDIV0_ENDPOINT_FACTS`.
 */

import { GENERATED_CATALOG_META, QDIV0_GENERATED_MODELS } from "../scripts/models.generated.ts";
import { MANUAL_OVERRIDES } from "../scripts/manual-overrides.ts";
import { MODEL_FACTS } from "../scripts/model-facts.ts";
import {
	buildModelFacts,
	freezeModelFacts,
	QDIV0_FACT_SOURCES,
	overrideFieldKeys,
	type ModelFactsBuildMeta,
	type Qdiv0EndpointFacts,
	type Qdiv0ModelFacts,
	type Qdiv0ModelFactsMeta,
} from "./model-facts-core.ts";

const BUILD_META: ModelFactsBuildMeta = {
	source: GENERATED_CATALOG_META.source,
	fetchedAt: GENERATED_CATALOG_META.fetchedAt,
	modelCount: GENERATED_CATALOG_META.modelCount,
};

/**
 * One entry per billed chat model, keyed by model id, deep-frozen.
 *
 * ```ts
 * import { QDIV0_MODEL_FACTS } from "@gtrabanco/pi-qdiv0-unlimited-provider";
 * const facts = QDIV0_MODEL_FACTS["unlimited:qwen/qwen4-35b"];
 * facts.contextWindow;      // 262144
 * facts.billingClass;       // "quota-only"
 * facts.maxTokensSemantics; // "bounds-total" (measured on this model)
 * ```
 */
export const QDIV0_MODEL_FACTS: Readonly<Record<string, Qdiv0ModelFacts>> = freezeModelFacts(
	buildModelFacts(QDIV0_GENERATED_MODELS, MODEL_FACTS, overrideFieldKeys(MANUAL_OVERRIDES), BUILD_META),
);

/**
 * The measured over-context signal, which is endpoint-wide rather than a model
 * capability: past the destination model's capacity QDivZero answers HTTP 400
 * "GPU selection or capacity is unavailable." whatever model is called (there
 * is no generic LiteLLM 400 and no Cloudflare 524 cold-cache path on this
 * gateway). Do not read it as a per-model limit (every per-model
 * `coldCeilingTokens` cell stays `"unmeasured"`).
 */
export const QDIV0_ENDPOINT_FACTS: Qdiv0EndpointFacts = Object.freeze({
	overContextSignal: "GPU selection or capacity is unavailable.",
	overContextMeasuredAt: "2026-12-09",
	overContextScope:
		"endpoint-wide capacity signal — an over-context request answers HTTP 400 with this message regardless of model; it is NOT a per-model capability, and QDivZero has no Cloudflare 524 cold-cache path",
	overContextSources:
		"measured 2026-12-09: a ~280,000-token prompt on unlimited:qwen/qwen4-35b answered HTTP 400 'GPU selection or capacity is unavailable.' (3/3), while ~240,000 tokens answered 200; large public-tier prompts answered a 503 HTML page instead",
	rateLimitHeaders: ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"],
});

/** Build stamp (models.dev fetch date) plus the provenance citation table. */
export const QDIV0_MODEL_FACTS_META: Qdiv0ModelFactsMeta = Object.freeze({
	...BUILD_META,
	sources: QDIV0_FACT_SOURCES,
});

export { QDIV0_FACT_SOURCES };
export {
	CARRIED_FACT_CELLS,
	FACT_CELLS,
	NEW_FACT_CELLS,
	type ModelFactsBuildMeta,
	type ModelFactsDeclaration,
	type ModelFactsDeclarations,
	type Qdiv0BillingClass,
	type Qdiv0CacheMode,
	type Qdiv0EndpointFacts,
	type Qdiv0FactCell,
	type Qdiv0FactSource,
	type Qdiv0MaxTokensSemantics,
	type Qdiv0ModelCostFact,
	type Qdiv0ModelFacts,
	type Qdiv0ModelFactsMeta,
	type Qdiv0ThinkingBudget,
	type Qdiv0ToolCalling,
	type Qdiv0TriState,
} from "./model-facts-core.ts";
