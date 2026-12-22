/**
 * QDivZero model-facts schema, provenance table and builder (issue #47).
 *
 * The provider already knows the fleet's limits, but they live in prose and in
 * pi-only capability data. This module turns them into one typed record that a
 * consumer can read: facts only (what a model *is*), never policy (how a
 * consumer should batch or route work), and every cell carrying a provenance id
 * from the closed set below.
 *
 * Why a separate module from `src/model-facts.ts`: this file must stay free of
 * catalog imports so `scripts/generate-models.ts` can validate the freshly
 * generated entries before they are written. The public frozen record lives in
 * `src/model-facts.ts`, which imports the generated catalog and this builder.
 *
 * Provenance model: a cell's value is always paired with a `Qdiv0FactSource` id.
 * `QDIV0_FACT_SOURCES` resolves each id to its citation (URL and check date, or a
 * dated measurement already recorded in the repo). Three ids point into the
 * entry's own `notes` — `override`, `compat` and `catalog-cost` — because the
 * generated catalog already records those provenance notes there; duplicating
 * them per cell would fork the same truth into two places.
 */

import type { OpenAICompletionsCompat, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { GeneratedModelEntry } from "./fetch-models.ts";

// ── Documented value sets (membership-pinned) ───────────────────────────────

/** Tool protocol the model's tool calling rides on (docs `capabilities`). */
export type Qdiv0ToolCalling = "openai-tools" | "xml" | "unmeasured";
export const QDIV0_TOOL_CALLING_VALUES: readonly Qdiv0ToolCalling[] = ["openai-tools", "xml", "unmeasured"];

/** Whether `max_tokens` caps reasoning + answer, or only the visible answer. */
export type Qdiv0MaxTokensSemantics = "bounds-total" | "bounds-visible-answer" | "unmeasured";
export const QDIV0_MAX_TOKENS_SEMANTICS_VALUES: readonly Qdiv0MaxTokensSemantics[] = [
	"bounds-total",
	"bounds-visible-answer",
	"unmeasured",
];

/** Whether the gateway honours a `thinking_budget` on the model. */
export type Qdiv0ThinkingBudget = "honoured" | "ignored" | "unmeasured";
export const QDIV0_THINKING_BUDGET_VALUES: readonly Qdiv0ThinkingBudget[] = ["honoured", "ignored", "unmeasured"];

/** Whether the prompt cache engages automatically or needs an opt-in. */
export type Qdiv0CacheMode = "automatic" | "opt-in" | "unsupported" | "unmeasured";
export const QDIV0_CACHE_MODE_VALUES: readonly Qdiv0CacheMode[] = ["automatic", "opt-in", "unsupported", "unmeasured"];

/** How QDivZero bills the model: credits standard, credits faster (larger), or quota. */
export type Qdiv0BillingClass = "quota-only" | "credit-standard" | "credit-larger";
export const QDIV0_BILLING_CLASS_VALUES: readonly Qdiv0BillingClass[] = [
	"quota-only",
	"credit-standard",
	"credit-larger",
];

/** A tri-state capability fact: measured true, measured false, or not measured. */
export type Qdiv0TriState = boolean | "unmeasured";

// ── Provenance ──────────────────────────────────────────────────────────────

/**
 * Closed set of provenance ids. Every exported cell names one of these, and
 * `QDIV0_MODEL_FACTS_META.sources` resolves it for a consumer. Adding a fact
 * means adding a citation here first; a cell cannot be sourced from nowhere.
 */
export const QDIV0_FACT_SOURCES = Object.freeze({
	catalog:
		"scripts/manual-overrides.ts MANUAL_OVERRIDES — the numeric limits, modalities and reasoning flag come from that table, and every entry's note records where its value was confirmed (live probe 2026-12-09 and/or https://qdiv0.com/en/docs/unlimited/); the generation date is QDIV0_MODEL_FACTS_META.fetchedAt",
	override:
		"scripts/manual-overrides.ts MANUAL_OVERRIDES — the value is a recorded override, and the entry's notes carry its per-model provenance note (source URL and date)",
	compat:
		"the shared QDIV0_COMPAT constant in scripts/generate-models.ts — the compat note in the entry's notes carries its provenance (live probes 2026-12-09: system role, reasoning_effort, streaming usage, finish_reason, mid-conversation system)",
	"catalog-cost":
		"the shared QDIV0_CATALOG_COST constant in scripts/generate-models.ts — measured 2026-12-09: GET /v1/billing/subscriptions/credits lists every unlimited:* id with 0 cost under membership fair use (QDivZero bills AI Credits, never per-token USD)",
	docs: "https://qdiv0.com/en/docs/unlimited/ (checked 2026-12-09)",
	"docs-api": "https://qdiv0.com/en/docs/api-reference/ (checked 2026-12-09)",
	"measured-1209":
		"live probes against https://api.qdiv0.com/v1 with the maintainer's key, 2026-12-09 (effort ladder per level, max_tokens semantics, vision red-PNG probe, tools parameter acceptance, mid-conversation system role)",
	"measured-1217":
		"live probes against https://api.qdiv0.com/v1 with the maintainer's key, 2026-12-17 (unlimited:qwen/qwen4-35b-pi launch battery: effort ladder per level, max_tokens 64 + effort high truncation, max_tokens 262144 ceiling, vision red-PNG probe, OpenAI function-tool call; usage-shape drift noted — completion_tokens_details.reasoning_tokens no longer reported, reasoning arrives as message.reasoning)",
	"measured-1222":
		"live probes against https://api.qdiv0.com/v1 with the maintainer's key, 2026-12-22 (also the hermes/opencode batteries, whose ids stay out of the catalog by owner decision — preserved in MANUAL_OVERRIDES: effort ladder per level, max_tokens 64 + effort high truncation, max_tokens 262144 ceiling, vision red-PNG probe, OpenAI function-tool call; clef-2 classifier-images sweep 32 accepted/33 rejected; clef-flash 4 accepted/5 rejected; deepseek-v4.1-flash-1214 red-PNG vision probe; subscription:thinkingmachines/inkling-2-small battery: ladder seven levels, max_tokens 64 + effort high truncation, ceiling 262144, vision red-PNG probe at max_tokens 1024, OpenAI function-tool call; qwen4-35-max-context answered 503/timeouts on every probe)",
	none: 'no source: the cell is the "unmeasured" sentinel or a field the catalog does not declare; the entry\'s notes explain why',
} as const);

/** Provenance id of a single exported cell. */
export type Qdiv0FactSource = keyof typeof QDIV0_FACT_SOURCES;

// ── Cells ───────────────────────────────────────────────────────────────────

/** Cells the generated catalog already carried (issue #47, "already carried"). */
export const CARRIED_FACT_CELLS = [
	"contextWindow",
	"maxTokens",
	"input",
	"cost",
	"reasoning",
	"reasoningEffortValues",
	"thinkingLevelMap",
	"compat",
] as const;

/** Cells this issue promotes out of README prose into data. */
export const NEW_FACT_CELLS = [
	"toolCalling",
	"maxTokensSemantics",
	"thinkingBudget",
	"coldCeilingTokens",
	"cacheMode",
	"billingClass",
	"parallelToolCalls",
	"structuredOutput",
] as const;

/** Every exported fact cell. A record row carries one provenance id per entry. */
export const FACT_CELLS = [...CARRIED_FACT_CELLS, ...NEW_FACT_CELLS] as const;
export type Qdiv0CarriedFactCell = (typeof CARRIED_FACT_CELLS)[number];
export type Qdiv0NewFactCell = (typeof NEW_FACT_CELLS)[number];
export type Qdiv0FactCell = (typeof FACT_CELLS)[number];

// ── The exported record ─────────────────────────────────────────────────────

/** Cost rates the catalog carries (all pinned to 0 by the credit-pool decision). */
export interface Qdiv0ModelCostFact {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/**
 * One model's facts. Plain data only: no pi Model object, no `api`/`baseUrl`,
 * no policy (batching, routing ladders), no rate limits — deliberately out of
 * scope per issue #47 (S18/C15): the docs publish rpm/concurrency figures
 * (checked 2026-11-23), so their absence here is the frozen scope decision,
 * and adding the field is a future owner decision.
 */
export interface Qdiv0ModelFacts {
	id: string;
	name: string;
	contextWindow: number;
	maxTokens: number;
	input: readonly ("text" | "image")[];
	cost: Readonly<Qdiv0ModelCostFact>;
	reasoning: boolean;
	/** Empty array = the effort parameter is accepted but depth is model-managed. */
	reasoningEffortValues: readonly string[];
	/** Empty map = no thinking level is mapped for this model. */
	thinkingLevelMap: Readonly<ThinkingLevelMap>;
	compat: Readonly<OpenAICompletionsCompat>;
	toolCalling: Qdiv0ToolCalling;
	maxTokensSemantics: Qdiv0MaxTokensSemantics;
	thinkingBudget: Qdiv0ThinkingBudget;
	/**
	 * Per-model cold-prompt ceiling. Always `"unmeasured"` today: the only
	 * measurement is endpoint-wide, so it ships as `QDIV0_ENDPOINT_FACTS` rather
	 * than as a per-model claim.
	 */
	coldCeilingTokens: number | "unmeasured";
	cacheMode: Qdiv0CacheMode;
	billingClass: Qdiv0BillingClass;
	parallelToolCalls: Qdiv0TriState;
	structuredOutput: Qdiv0TriState;
	/** One provenance id per exported cell. */
	provenance: Readonly<Record<Qdiv0FactCell, Qdiv0FactSource>>;
	/** The generated catalog's provenance notes (they carry the override/compat/cost citations). */
	notes: readonly string[];
}

/** Build-time metadata every facts record is stamped with. */
export interface ModelFactsBuildMeta {
	source: string;
	fetchedAt: string;
	modelCount: number;
}

/** Public metadata: the build stamp plus the citation table. */
export interface Qdiv0ModelFactsMeta extends ModelFactsBuildMeta {
	sources: typeof QDIV0_FACT_SOURCES;
}

/** Measured endpoint-wide gateway behavior (not a per-model capability). */
export interface Qdiv0EndpointFacts {
	/**
	 * The message QDivZero returns (HTTP 400) when a request exceeds the
	 * destination model's capacity — measured, and the marker the overflow
	 * classifier keys on. QDivZero is not LiteLLM: there is no generic
	 * "Invalid request" 400 and no Cloudflare 524 cold-cache path.
	 */
	overContextSignal: string;
	/** Date the overflow probes ran. */
	overContextMeasuredAt: string;
	/** What the signal describes — endpoint-wide, never a per-model capability. */
	overContextScope: string;
	/** The measurement itself, as recorded in the repo. */
	overContextSources: string;
	/** Rate-limit headers the gateway reports on /v1/models (measured 2026-12-09); chat calls carry no Retry-After. */
	rateLimitHeaders: readonly string[];
}

// ── The manual declaration a model must ship ────────────────────────────────

/**
 * The eight new facts plus one provenance id per fact. Declared per model in
 * `scripts/model-facts.ts` (the manual-override path), validated at generation
 * time and again when the public record is built.
 */
export interface ModelFactsDeclaration {
	toolCalling: Qdiv0ToolCalling;
	maxTokensSemantics: Qdiv0MaxTokensSemantics;
	thinkingBudget: Qdiv0ThinkingBudget;
	coldCeilingTokens: number | "unmeasured";
	cacheMode: Qdiv0CacheMode;
	billingClass: Qdiv0BillingClass;
	parallelToolCalls: Qdiv0TriState;
	structuredOutput: Qdiv0TriState;
	sources: Readonly<Record<Qdiv0NewFactCell, Qdiv0FactSource>>;
}

/** Declarations keyed by model id. */
export type ModelFactsDeclarations = Readonly<Record<string, ModelFactsDeclaration>>;

// ── Builder ─────────────────────────────────────────────────────────────────

/** The fields of an override entry that change a carried cell's provenance. */
const CARRIED_OVERRIDE_FIELDS = [
	"contextWindow",
	"maxTokens",
	"input",
	"reasoning",
	"cost",
	"reasoningEffortValues",
	"thinkingLevelMap",
	"maxTokensField",
	"midConvoSystemMessages",
] as const;

/**
 * Reduce an override map to the field names each model declares. Keeping this
 * as a key list (instead of the override objects) keeps this module free of a
 * runtime import from `scripts/`, so the generator can use it safely.
 */
export function overrideFieldKeys(
	overrides: Readonly<Record<string, object>>,
): Readonly<Record<string, readonly string[]>> {
	const keys: Record<string, readonly string[]> = {};
	for (const [id, override] of Object.entries(overrides)) {
		keys[id] = Object.keys(override);
	}
	return keys;
}

const VALUED_NEW_FACTS: Record<string, readonly unknown[]> = {
	toolCalling: QDIV0_TOOL_CALLING_VALUES,
	maxTokensSemantics: QDIV0_MAX_TOKENS_SEMANTICS_VALUES,
	thinkingBudget: QDIV0_THINKING_BUDGET_VALUES,
	cacheMode: QDIV0_CACHE_MODE_VALUES,
	billingClass: QDIV0_BILLING_CLASS_VALUES,
	parallelToolCalls: [true, false, "unmeasured"],
	structuredOutput: [true, false, "unmeasured"],
};

function validateDeclaration(id: string, declaration: ModelFactsDeclaration, problems: string[]): void {
	for (const [cell, allowed] of Object.entries(VALUED_NEW_FACTS)) {
		const value = (declaration as unknown as Record<string, unknown>)[cell];
		if (!allowed.includes(value)) {
			problems.push(
				`model-facts: ${id}: ${cell} value ${JSON.stringify(value)} is not one of ${allowed
					.map((v) => JSON.stringify(v))
					.join(", ")}`,
			);
		}
	}
	const cold = declaration.coldCeilingTokens;
	if (cold !== "unmeasured" && !(typeof cold === "number" && Number.isFinite(cold) && cold > 0)) {
		problems.push(
			`model-facts: ${id}: coldCeilingTokens must be a positive number or "unmeasured" (got ${JSON.stringify(cold)})`,
		);
	}
	const sources = declaration.sources as Readonly<Record<string, unknown>> | undefined;
	for (const cell of NEW_FACT_CELLS) {
		const source = sources?.[cell];
		if (typeof source !== "string" || !Object.hasOwn(QDIV0_FACT_SOURCES, source)) {
			problems.push(
				`model-facts: ${id}: ${cell} has no provenance source (expected one of ${Object.keys(QDIV0_FACT_SOURCES).join(
					", ",
				)}, got ${JSON.stringify(source)})`,
			);
		}
	}
}

function carriedSource(
	declaredFields: readonly string[],
	field: (typeof CARRIED_OVERRIDE_FIELDS)[number],
	fallback: Qdiv0FactSource,
): Qdiv0FactSource {
	return declaredFields.includes(field) ? "override" : fallback;
}

/**
 * Build the per-model facts record from generated catalog entries plus the
 * manual declarations. Throws (aggregating every problem) when the catalog and
 * the declarations disagree, when a documented value is outside its union, or
 * when a cell has no provenance — the generator turns that throw into a
 * non-zero exit, so a published catalog can never carry an unsourced cell.
 */
export function buildModelFacts(
	entries: readonly GeneratedModelEntry[],
	declarations: ModelFactsDeclarations,
	overrideKeys: Readonly<Record<string, readonly string[]>>,
	meta: ModelFactsBuildMeta,
): Record<string, Qdiv0ModelFacts> {
	const problems: string[] = [];
	const entryIds = new Set(entries.map((entry) => entry.id));

	for (const id of entryIds) {
		if (!Object.hasOwn(declarations, id)) {
			problems.push(`model-facts: ${id}: catalog model has no facts declaration in scripts/model-facts.ts`);
		}
	}
	for (const id of Object.keys(declarations)) {
		if (!entryIds.has(id)) {
			problems.push(`model-facts: ${id}: declared in scripts/model-facts.ts but absent from the catalog`);
		}
	}

	const record: Record<string, Qdiv0ModelFacts> = {};
	for (const entry of [...entries].sort((a, b) => a.id.localeCompare(b.id))) {
		const declaration = declarations[entry.id];
		if (!declaration) continue; // already reported above
		validateDeclaration(entry.id, declaration, problems);

		const declaredFields = overrideKeys[entry.id] ?? [];
		const provenance: Record<Qdiv0FactCell, Qdiv0FactSource> = {
			contextWindow: carriedSource(declaredFields, "contextWindow", "catalog"),
			maxTokens: carriedSource(declaredFields, "maxTokens", "catalog"),
			input: carriedSource(declaredFields, "input", "catalog"),
			reasoning: carriedSource(declaredFields, "reasoning", "catalog"),
			cost: carriedSource(declaredFields, "cost", "catalog-cost"),
			// Both compat-scoped overrides (the issue #34 request field and the
			// issue #58 mid-conversation flag) make the compat cell an override.
			compat:
				declaredFields.includes("maxTokensField") || declaredFields.includes("midConvoSystemMessages")
					? "override"
					: entry.compat
						? "compat"
						: "none",
			reasoningEffortValues: declaredFields.includes("reasoningEffortValues") ? "override" : "none",
			thinkingLevelMap: declaredFields.includes("thinkingLevelMap") ? "override" : "none",
			toolCalling: declaration.sources.toolCalling,
			maxTokensSemantics: declaration.sources.maxTokensSemantics,
			thinkingBudget: declaration.sources.thinkingBudget,
			coldCeilingTokens: declaration.sources.coldCeilingTokens,
			cacheMode: declaration.sources.cacheMode,
			billingClass: declaration.sources.billingClass,
			parallelToolCalls: declaration.sources.parallelToolCalls,
			structuredOutput: declaration.sources.structuredOutput,
		};

		// An `unmeasured` new-fact cell means "no claim". Sourcing it from a
		// document would read as a claim that the document says so.
		for (const cell of NEW_FACT_CELLS) {
			const value = declaration[cell];
			if (value === "unmeasured" && provenance[cell] !== "none") {
				problems.push(
					`model-facts: ${entry.id}: ${cell} is "unmeasured" but is sourced as ${JSON.stringify(
						provenance[cell],
					)} — an unmeasured cell carries no source`,
				);
			}
		}

		record[entry.id] = {
			id: entry.id,
			name: entry.name,
			contextWindow: entry.contextWindow,
			maxTokens: entry.maxTokens,
			input: [...entry.input],
			cost: { ...entry.cost },
			reasoning: entry.reasoning,
			reasoningEffortValues: [...(entry.reasoningEffortValues ?? [])],
			thinkingLevelMap: { ...(entry.thinkingLevelMap ?? {}) },
			compat: { ...(entry.compat ?? {}) },
			toolCalling: declaration.toolCalling,
			maxTokensSemantics: declaration.maxTokensSemantics,
			thinkingBudget: declaration.thinkingBudget,
			coldCeilingTokens: declaration.coldCeilingTokens,
			cacheMode: declaration.cacheMode,
			billingClass: declaration.billingClass,
			parallelToolCalls: declaration.parallelToolCalls,
			structuredOutput: declaration.structuredOutput,
			provenance,
			notes: [...(entry.notes ?? [])],
		};
	}

	if (problems.length > 0) {
		throw new Error(problems.join("\n"));
	}
	if (Object.keys(record).length !== meta.modelCount) {
		throw new Error(
			`model-facts: built ${Object.keys(record).length} entries but the catalog reports ${meta.modelCount}`,
		);
	}
	return record;
}

/** Deep-freeze the built record so a consumer cannot mutate another's view. */
export function freezeModelFacts(facts: Record<string, Qdiv0ModelFacts>): Readonly<Record<string, Qdiv0ModelFacts>> {
	for (const entry of Object.values(facts)) {
		Object.freeze(entry.cost);
		Object.freeze(entry.compat);
		Object.freeze(entry.input);
		Object.freeze(entry.reasoningEffortValues);
		Object.freeze(entry.thinkingLevelMap);
		Object.freeze(entry.provenance);
		Object.freeze(entry.notes);
		Object.freeze(entry);
	}
	return Object.freeze(facts);
}
