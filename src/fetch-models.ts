/**
 * Runtime model catalog for QDivZero-compatible providers.
 *
 * Two layers, composed at every read:
 *
 *  1. Committed snapshot — `scripts/models.generated.ts`, generated offline
 *     from `scripts/manual-overrides.ts` (five measured `unlimited:*` models).
 *     It decides modalities, reasoning, the effort ladder, the max-tokens
 *     ceiling and the compat flags.
 *
 *  2. Runtime fetch of the provider's own `GET /models`. QDivZero rows carry
 *     `context_length` and a `capabilities` array (`completion`, `tools`,
 *     `vision`, `embedding`, `audio_transcription`, `decision` — verified
 *     2026-12-09, 43 rows). Those are the gateway's own numbers, so they
 *     describe a model the day QDivZero changes it — before any package update
 *     and with no docs parse — and `context_length` **wins over the committed
 *     snapshot**.
 *
 * Catalog scope: this package registers ONLY the ids the generated catalog
 * declares (the unlimited tier). A live row outside the catalog is reported
 * (`unknown`/`nonChat`) but never registered — pi's `models.json` composes
 * above the provider for anyone who wants a `subscription:` or `public:` model
 * with hand-declared capabilities, and registering 38 placeholder rows would
 * fabricate capability claims (text-only, no reasoning) the endpoint never made.
 *
 * On fetch failure, timeout, or an unusable response, callers fall back to the
 * snapshot so startup is never blocked.
 *
 * The discovered limits are kept in a module-level map because the read-time
 * overlay (issue #19) rebuilds every catalogued model from the snapshot; without
 * it that rebuild would undo the endpoint's numbers on the next read.
 */

import type { ClassifierModel, Model, ModelInputLimits } from "@earendil-works/pi-ai";
import type { ThinkingLevelMap, OpenAICompletionsCompat } from "@earendil-works/pi-ai";
import { withProviderAttribution } from "./attribution.ts";
import { GENERATED_CATALOG_META, QDIV0_GENERATED_MODELS } from "../scripts/models.generated.ts";

export { QDIV0_GENERATED_MODELS };

export type { Model };

/**
 * Serializable model definition in the generated fallback catalog
 * (scripts/models.generated.ts). Lives here so the generator (scripts/) and
 * the runtime share one definition without a circular type alias.
 */
export interface GeneratedModelEntry {
	id: string;
	name: string;
	reasoning: boolean;
	/**
	 * Catalog model type: `"chat"` (the default, omitted on chat entries) or
	 * `"classifier"` (a System One decision model — POST {baseUrl}/systemone,
	 * never chat/completions; served through pi's classifier type). The chat
	 * invariants (openai-completions api, chat baseline registration) do not
	 * apply to classifier entries; only the decider carries this.
	 */
	type?: "chat" | "classifier";
	input: ("text" | "image")[];
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
	};
	contextWindow: number;
	maxTokens: number;
	/**
	 * Reasoning effort values the gateway accepts for this model (measured per
	 * level — see each override's note). An empty array means the parameter is
	 * accepted but depth is not adjustable by the user. An undefined array
	 * means the field was not set.
	 */
	reasoningEffortValues?: string[];
	/**
	 * Mapping from pi-ai's user-facing thinking levels to model-specific effort
	 * strings. `off` supplies the effort value that disables reasoning
	 * (`"none"` on every catalog model); a `null` entry excludes a pi-ai level
	 * from the selector (`minimal` is rejected by the gateway on the Qwen and
	 * Fusion models); `xhigh`/`max` are opt-in and need their own entry.
	 */
	thinkingLevelMap?: ThinkingLevelMap;
	/** Compat applied to every QDivZero model (measured, see scripts/generate-models.ts). */
	compat?: OpenAICompletionsCompat;
	/** Provider input limits (e.g. classifier images maxPerRequest, measured per model). */
	inputLimits?: ModelInputLimits;
	/** Provenance notes; every emitted value traces to one of them. */
	notes?: string[];
}

/** pi-ai streaming API used for every QDivZero-compatible provider. */
export const QDIV0_COMPAT_API = "openai-completions" as const;

/** pi-ai classifier API the generated decider entries serve (System One protocol). */
export const QDIV0_CLASSIFIER_API = "typesafe-system-one" as const;

/** Clef's image form in the shared transport: data URLs, per model inputLimits.images.maxPerRequest. */
export const QDIV0_DECIDER_IMAGE_INPUT = "images" as const;

/** Timeout for the live /models fetch; matches the pi-synthetic-provider precedent (~3s). */
export const DEFAULT_MODELS_TIMEOUT_MS = 3_000;

/**
 * Live endpoint IDs classified as non-chat and excluded from the registered
 * model set, with provenance reasons. EMPTY by design on QDivZero: every live
 * row carries a `capabilities` array (verified 2026-12-09), and `completion`
 * is what marks a chat model — the classification is endpoint-driven, not a
 * hand-maintained list. The map stays as the documented hook for a stale-store
 * entry (issue #32 pattern) that a capabilities parse cannot catch; fill it
 * with `<id>: <reason citing the live row>` if one ever surfaces.
 */
export const NON_CHAT_MODEL_IDS: Readonly<Record<string, string>> = {} as const;

export interface CatalogSource {
	/** Provider id as registered in pi, e.g. "qdiv0". */
	providerId: string;
	/** OpenAI-compatible base URL including version path, e.g. "https://api.qdiv0.com/v1". */
	baseUrl: string;
}

/** Convert a generated catalog entry into a pi-ai Model for the given provider. */
// ── Catalog-built marker (issue #65) ────────────────────────────────────────

/**
 * Bumped whenever the discovered capabilities are replaced or dropped. Models
 * built from the catalog are tagged with the generation they were built under
 * (see `markCatalogBuilt`), so a caps change invalidates every one of them and
 * the next read re-applies the endpoint's numbers.
 */
let liveCapsGeneration = 0;

/**
 * Objects this module built from the generated catalog, tagged with the live-caps
 * generation in force at build time. The read path (issue #65) uses this to know
 * that a served model already carries catalog capability data, so rebuilding it
 * would be a no-op — without ever comparing capability fields, which would drift
 * the day `toModel` grows one.
 */
const catalogBuilt = new WeakMap<object, number>();

function markCatalogBuilt<T extends object>(model: T): T {
	catalogBuilt.set(model, liveCapsGeneration);
	return model;
}

/**
 * True when `model` was built by this module under the live-caps generation
 * still in force, i.e. catalog data (and any discovered limits) is already on
 * it. A persisted entry restored by pi is never tagged, so it always takes the
 * read-time overlay — the issue #19 behaviour this enables keeping.
 */
export function isCatalogCurrent(model: object): boolean {
	return catalogBuilt.get(model) === liveCapsGeneration;
}

/** Defensive deep copy so a shared catalog entry's limits never mutate. */
function cloneInputLimits(limits: ModelInputLimits): ModelInputLimits {
	return {
		...limits,
		...(limits.images
			? {
					images: {
						...limits.images,
						...(limits.images.resize ? { resize: { ...limits.images.resize } } : {}),
					},
				}
			: {}),
	};
}

export function toModel(entry: GeneratedModelEntry, source: CatalogSource): Model<"openai-completions"> {
	const model: Model<"openai-completions"> = {
		id: entry.id,
		name: entry.name,
		api: QDIV0_COMPAT_API,
		provider: source.providerId,
		baseUrl: source.baseUrl,
		reasoning: entry.reasoning,
		input: [...entry.input],
		cost: { ...entry.cost },
		contextWindow: entry.contextWindow,
		maxTokens: entry.maxTokens,
		...(entry.compat ? { compat: { ...entry.compat } } : {}),
		...(entry.thinkingLevelMap ? { thinkingLevelMap: { ...entry.thinkingLevelMap } } : {}),
		...(entry.inputLimits ? { inputLimits: cloneInputLimits(entry.inputLimits) } : {}),
	};
	return markCatalogBuilt(withProviderAttribution(model));
}

/** The generated fallback catalog as pi-ai Models for the given provider. */
export function baselineModels(source: CatalogSource): Model<"openai-completions">[] {
	// Defensive: the generated baseline never contains non-chat ids today,
	// but the invariant must hold on every path (issue #15).
	//
	// Issue #65 correction: a baseline built while endpoint live-caps already
	// exist must carry them — the read path serves a marked-current baseline
	// untouched, so an uncapped build would answer with the snapshot where the
	// pre-change chain applied `applyLiveCapabilities` on every read. With no
	// caps in force this is a no-op (same objects).
	return QDIV0_GENERATED_MODELS.filter((entry) => !NON_CHAT_MODEL_IDS[entry.id] && entry.type !== "classifier").map(
		(entry) => markCatalogBuilt(applyLiveCapabilities(toModel(entry, source))),
	);
}

/**
 * The generated CLASSIFIER catalog as pi-ai ClassifierModels for the given
 * provider (the System One decider). A classifier entry answers typed
 * questions over POST {baseUrl}/systemone — never chat/completions — so it is
 * built with the `typesafe-system-one` api and the classifier type, and it is
 * excluded from every chat surface (`baselineModels`, `toModel`). The compat
 * carries `imageInput: "images"` (Clef's data-URL form) so pi-ai's shared
 * System One transport sends images the way QDivZero's clef-flash expects.
 */
export function baselineClassifierModels(source: CatalogSource): ClassifierModel<"typesafe-system-one">[] {
	return QDIV0_GENERATED_MODELS.filter((entry) => entry.type === "classifier").map((entry) => {
		const model: ClassifierModel<"typesafe-system-one"> = {
			id: entry.id,
			name: entry.name,
			api: QDIV0_CLASSIFIER_API,
			type: "classifier",
			provider: source.providerId,
			baseUrl: source.baseUrl,
			input: [...entry.input],
			cost: { ...entry.cost },
			contextWindow: entry.contextWindow,
			...(entry.inputLimits ? { inputLimits: cloneInputLimits(entry.inputLimits) } : {}),
			compat: {
				imageInput: QDIV0_DECIDER_IMAGE_INPUT,
				sendImageOptInHeader: false,
			},
		};
		return markCatalogBuilt(withProviderAttribution(model));
	});
}

export interface LiveModelListOptions {
	baseUrl: string;
	/** Optional bearer key. QDivZero's /models returns 401 without one. */
	apiKey?: string;
	timeoutMs?: number;
	/** Injectable for tests; defaults to global fetch. */
	fetchImpl?: typeof fetch;
}

/**
 * One row of QDivZero's `GET /models` as far as this provider reads it.
 *
 * Verified 2026-12-09 against the live endpoint: rows carry `id`, `object`,
 * `created`, `owned_by`, `context_length` (missing on some rows) and a
 * `capabilities` string array. These are the gateway's own numbers, so they
 * describe a model the day it is launched — no package release, no docs parse.
 * Rows without the fields stay capability-less; nothing is inferred.
 */
export interface LiveModelCapabilities {
	id: string;
	/** Derived chat classification: `chat` when the row lists `completion`, else the row's own non-modifier capability (e.g. `embedding`). */
	mode?: string;
	contextWindow?: number;
}

/**
 * Capability values that never denote a chat model. A row WITHOUT `completion`
 * is classified by its first non-modifier capability and excluded the same way;
 * `NON_CHAT_MODEL_IDS` remains the manual hook for anything the parse misses.
 */
const NON_CHAT_MODES = new Set(["embedding", "rerank", "audio_speech", "audio_transcription", "decision"]);

/** Capability values that decorate a chat model rather than classify it. */
const CAPABILITY_MODIFIERS = new Set(["completion", "tools", "vision"]);

function positiveTokenCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function parseLiveRow(row: unknown): LiveModelCapabilities | undefined {
	if (typeof row !== "object" || row === null) return undefined;
	const record = row as Record<string, unknown>;
	if (typeof record.id !== "string") return undefined;
	const id = record.id.trim();
	if (id.length === 0) return undefined;
	const contextWindow = positiveTokenCount(record.context_length);

	// QDivZero reports a capabilities array, not a `mode` string. `completion`
	// marks a chat model; `tools`/`vision` decorate it; anything else
	// (embedding, audio_transcription, decision, …) classifies a non-chat row.
	let mode: string | undefined;
	if (Array.isArray(record.capabilities)) {
		const capabilities = record.capabilities.filter((c): c is string => typeof c === "string");
		if (capabilities.includes("completion")) mode = "chat";
		else mode = capabilities.find((c) => !CAPABILITY_MODIFIERS.has(c)) ?? "chat";
	}

	return {
		id,
		...(mode ? { mode } : {}),
		...(contextWindow ? { contextWindow } : {}),
	};
}

/**
 * Fetch `{baseUrl}/models` and keep every capability field the endpoint
 * reports. Rows are de-duplicated by id (first occurrence wins) and keep the
 * server's order.
 *
 * Returns `undefined` on any failure — non-OK status, timeout, malformed or
 * empty body — so callers fall back to the generated catalog instead of
 * failing startup.
 */
export async function listLiveModels(options: LiveModelListOptions): Promise<LiveModelCapabilities[] | undefined> {
	const { baseUrl, apiKey, timeoutMs = DEFAULT_MODELS_TIMEOUT_MS, fetchImpl = fetch } = options;

	const url = `${baseUrl.replace(/\/+$/, "")}/models`;
	const headers: Record<string, string> = { Accept: "application/json" };
	if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchImpl(url, {
			headers,
			signal: controller.signal,
		});
		if (!response.ok) return undefined;

		const payload = (await response.json()) as { data?: unknown };
		if (!Array.isArray(payload?.data)) return undefined;

		const seen = new Set<string>();
		const models: LiveModelCapabilities[] = [];
		for (const row of payload.data) {
			const parsed = parseLiveRow(row);
			if (!parsed || seen.has(parsed.id)) continue;
			seen.add(parsed.id);
			models.push(parsed);
		}
		// An empty live list is indistinguishable from "endpoint unusable":
		// prefer the generated catalog over an empty registration.
		return models.length > 0 ? models : undefined;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timeoutId);
	}
}

/**
 * Fetch live model IDs from `{baseUrl}/models`.
 *
 * Returns `undefined` on any failure — non-OK status, timeout, malformed or
 * empty body — so callers fall back to the generated catalog instead of
 * failing startup. IDs are trimmed, de-duplicated, and order-preserving.
 */
export async function listLiveModelIds(options: LiveModelListOptions): Promise<string[] | undefined> {
	return (await listLiveModels(options))?.map((model) => model.id);
}

// ── Live capability overlay ────────────────────────────────────────────────

/**
 * Capabilities discovered from the last successful `/models` fetch, keyed by
 * model id. Populated by `resolveCatalog`, read by `applyLiveCapabilities` on
 * every provider read path.
 *
 * The read-time overlay (issue #19) rebuilds every catalogued model from the
 * committed snapshot, which would otherwise undo the endpoint's numbers on the
 * very next read. This map lets the two layers compose: limits come from the
 * endpoint, everything else from the catalog.
 */
let liveCapabilities: Map<string, LiveModelCapabilities> = new Map();

/** Replace the discovered capability map (one wholesale swap per refresh). */
export function setLiveCapabilities(models: readonly LiveModelCapabilities[]): void {
	liveCapsGeneration += 1;
	liveCapabilities = new Map(models.map((model) => [model.id, model]));
}

/** Drop the discovered capabilities (refresh failed, or a test boundary). */
export function resetLiveCapabilities(): void {
	liveCapsGeneration += 1;
	liveCapabilities = new Map();
}

/**
 * Apply the endpoint-reported limits to a chat model. Everything else on the
 * model is left untouched: `reasoning`, `input`, `thinkingLevelMap` and
 * `compat` are capabilities `/models` does not report, so they keep coming
 * from the catalog.
 */
export function applyLiveCapabilities<T extends { id: string; api?: string }>(model: T): T {
	if (model.api !== undefined && model.api !== QDIV0_COMPAT_API) return model;
	const live = liveCapabilities.get(model.id);
	if (!live) return model;
	const chat = model as T & { contextWindow?: number };
	if (typeof chat.contextWindow !== "number") return model;
	if (!live.contextWindow) return model;
	return { ...chat, contextWindow: live.contextWindow } as T;
}

export interface MergedCatalog {
	models: Model<"openai-completions">[];
	/** Live IDs resolved against generated capability data — the registered set. */
	matched: string[];
	/**
	 * Live chat IDs OUTSIDE the generated catalog. Reported, never registered:
	 * the `subscription:`/`public:` tiers belong to the credit pool and users
	 * declare them through pi's own `models.json` when they want them.
	 */
	unknown: string[];
	/**
	 * Live model IDs classified as non-chat and excluded from the registered
	 * model set, in live order (issue #15 pattern, capabilities-driven).
	 */
	nonChat: string[];
}

/**
 * Merge live model IDs with the generated capability catalog. Only catalog ids
 * are registered; a live chat id outside the catalog is reported in `unknown`
 * and a non-chat id in `nonChat` (the row's own capabilities classify it —
 * `NON_CHAT_MODEL_IDS` is the manual backstop).
 *
 * `aliases` carried the retired PI WEB alias pairs (short id → physical id);
 * the parameter is GONE: the catalog serves only the physical ids (owner
 * order 2026-12-15 — "deja solo los nombres originales"), so live ids and
 * catalog entries always share one identity.
 */
export function mergeLiveWithGenerated(
	liveIds: readonly string[],
	source: CatalogSource,
	generated: readonly GeneratedModelEntry[] = QDIV0_GENERATED_MODELS,
	liveCaps: readonly LiveModelCapabilities[] = [],
): MergedCatalog {
	const byId = new Map(generated.map((entry) => [entry.id, entry]));
	const capsById = new Map(liveCaps.map((caps) => [caps.id, caps]));
	const models: Model<"openai-completions">[] = [];
	const matched: string[] = [];
	const unknown: string[] = [];
	const nonChat: string[] = [];

	for (const id of liveIds) {
		const liveMode = capsById.get(id)?.mode;
		const nonChatReason =
			NON_CHAT_MODEL_IDS[id] ?? (liveMode !== undefined && liveMode !== "chat" ? `mode: ${liveMode}` : undefined);
		if (nonChatReason) {
			nonChat.push(id);
			continue;
		}
		const entry = byId.get(id);
		if (entry) {
			models.push(withLiveCaps(toModel(entry, source), entry, capsById.get(id)));
			matched.push(id);
		} else {
			// Catalog-scope decision (2026-12-09): live rows outside the generated
			// catalog are NOT registered. Reporting them keeps the diagnostic
			// (a tier the key cannot serve simply does not appear in `liveIds`),
			// and registering placeholders would fabricate capability claims the
			// endpoint never made (every public/subscription row that carries
			// `vision` would be served as text-only).
			unknown.push(id);
		}
	}

	return { models, matched, unknown, nonChat };
}

export interface FetchModelsOptions {
	/** Bearer key for the live fetch, when one is already resolved. */
	apiKey?: string;
	timeoutMs?: number;
	/** Injectable for tests; defaults to global fetch. */
	fetchImpl?: typeof fetch;
}

export interface ResolvedCatalog {
	/** Live IDs × generated capability data; the generated catalog when live fetch fails. */
	models: Model<"openai-completions">[];
	/**
	 * Live model IDs from the provider's /models endpoint when the fetch
	 * succeeded — the authoritative per-key list (what your QDivZero membership
	 * can actually use). `undefined` when the live fetch failed and the
	 * generated fallback was used.
	 */
	liveIds: Set<string> | undefined;
	/** Live chat IDs outside the generated catalog (present only when liveIds is set). */
	unknownIds: string[];
	/**
	 * Live model IDs classified as non-chat and excluded from the registered
	 * model set. Empty when the live fetch failed.
	 */
	nonChatIds: string[];
}

/**
 * Resolve the effective catalog: live `/models` IDs × generated capability
 * data, catalog-scoped. A successful live fetch is authoritative (tier-aware:
 * it reflects exactly what your QDivZero key can use); failure degrades to the
 * generated fallback so startup is never blocked.
 */
export async function resolveCatalog(
	source: CatalogSource,
	options: FetchModelsOptions = {},
): Promise<ResolvedCatalog> {
	const baseline = baselineModels(source);
	try {
		const live = await listLiveModels({
			baseUrl: source.baseUrl,
			apiKey: options.apiKey,
			timeoutMs: options.timeoutMs,
			fetchImpl: options.fetchImpl,
		});
		if (!live) {
			// A failed refresh must not leave stale limits behind.
			resetLiveCapabilities();
			return {
				models: baseline,
				liveIds: undefined,
				unknownIds: [],
				nonChatIds: [],
			};
		}
		setLiveCapabilities(live);
		const liveIds = live.map((model) => model.id);
		const merged = mergeLiveWithGenerated(liveIds, source, QDIV0_GENERATED_MODELS, live);
		return {
			models: merged.models,
			liveIds: new Set(liveIds),
			unknownIds: merged.unknown,
			nonChatIds: merged.nonChat,
		};
	} catch {
		resetLiveCapabilities();
		return {
			models: baseline,
			liveIds: undefined,
			unknownIds: [],
			nonChatIds: [],
		};
	}
}

/**
 * `fetchModels` implementation handed to pi-ai's `createProvider`: live IDs ×
 * generated capability data, falling back to the generated catalog whenever
 * the live endpoint is unreachable, slow, non-OK, malformed, or empty —
 * startup is never blocked by the catalog fetch.
 */
export async function fetchQdiv0CompatibleModels(
	source: CatalogSource,
	options: FetchModelsOptions = {},
): Promise<readonly Model<"openai-completions">[]> {
	return (await resolveCatalog(source, options)).models;
}

/** Metadata of the generated fallback catalog, for diagnostics and docs. */
export function generatedCatalogMeta() {
	return GENERATED_CATALOG_META;
}

// ── Stale catalog overlay (issue #19) ───────────────────────────────────────

/**
 * Build a lookup map from model id to generated catalog entry. Used by
 * `overlayGeneratedCapabilities` so the overlay is a single Map lookup.
 */
export function buildGeneratedCatalogMap(
	generated: readonly GeneratedModelEntry[] = QDIV0_GENERATED_MODELS,
): Map<string, GeneratedModelEntry> {
	return new Map(generated.map((entry) => [entry.id, entry]));
}

/**
 * Pre-built lookup map for generated chat-catalog entries.
 * Built once at module evaluation time so every read is a true O(1) Map.get.
 */
const _generatedCatalogMap: Map<string, GeneratedModelEntry> = buildGeneratedCatalogMap();

/**
 * Overlay generated-catalog capability data onto a stored/restored model when
 * the model id exists in the generated catalog (and the model type matches).
 *
 * Returns the generated catalog entry converted to a pi-ai Model via `toModel`
 * when there is an exact id match with the same api (openai-completions).
 * Models outside the catalog pass through unchanged — the persisted store
 * decides which ids exist, but only the generated catalog decides capability
 * data (issue #19).
 *
 * When `prebuilt` is provided it must be a Map<string, GeneratedModelEntry>
 * keyed by model id for chat entries only. This parameter exists so the
 * provider wrapper can pass a prebuilt map instead of rebuilding it every
 * call (module-level `_generatedCatalogMap` is used when omitted).
 *
 * This function is pure, stateless, and O(1) — a single Map.get lookup.
 */
export function overlayGeneratedCapabilities(
	model: Model<string>,
	generatedOrPrebuilt?: readonly GeneratedModelEntry[] | Map<string, GeneratedModelEntry>,
): Model<string> {
	if (!("reasoning" in model && "contextWindow" in model)) return model;
	const byId: Map<string, GeneratedModelEntry> =
		generatedOrPrebuilt instanceof Map
			? generatedOrPrebuilt
			: Array.isArray(generatedOrPrebuilt)
				? buildGeneratedCatalogMap(generatedOrPrebuilt)
				: _generatedCatalogMap;
	const entry = byId.get(model.id);
	if (entry && model.api === QDIV0_COMPAT_API) {
		return withLiveCaps(toModel(entry, { providerId: model.provider, baseUrl: model.baseUrl }), entry);
	}
	return model;
}

/**
 * Overlay the endpoint's limits on a catalog-built model without touching any
 * other capability. The endpoint always wins: it is the gateway answering for
 * the model it is serving right now, while the snapshot only records what was
 * true the day it was generated.
 */
function withLiveCaps(
	model: Model<"openai-completions">,
	entry: GeneratedModelEntry,
	caps?: LiveModelCapabilities,
): Model<"openai-completions"> {
	const live = caps ?? liveCapabilities.get(model.id);
	if (!live?.contextWindow) return model;
	return markCatalogBuilt({ ...model, contextWindow: live.contextWindow });
}

// ── Combined overlay (issue #19 read path) ──────────────────────────────────

/**
 * Overlay map keyed by model id: every generated chat entry as its `toModel()`
 * result. Built once at factory time and used by both `getModels` and
 * `getAllModels` wrappers so every read path receives generated-catalog
 * capability data.
 */
export type OverlayMap = Map<string, Model<"openai-completions">>;

export function buildOverlayMap(
	source: CatalogSource,
	generated: readonly GeneratedModelEntry[] = QDIV0_GENERATED_MODELS,
): OverlayMap {
	const overlay: OverlayMap = new Map();
	for (const entry of generated) {
		overlay.set(entry.id, toModel(entry, source));
	}
	return overlay;
}

/**
 * Internal model-like shape used by applyOverlay: every model carries id and api.
 */
interface _ModelLike {
	id: string;
	api: string;
	type?: string;
}

/**
 * Apply the overlay to a single model. Looks up the id in the provided map and
 * returns the overlaid entry when present. Non-chat-api models and models the
 * module already built under the current live-caps generation (issue #65) pass
 * through untouched; everything else gets the catalog entry with the endpoint's
 * limits applied on top.
 */
export function applyOverlay<T extends _ModelLike>(model: T, overlay: OverlayMap): T {
	const entry = overlay.get(model.id);
	if (!entry || model.api !== QDIV0_COMPAT_API) return model;
	if (isCatalogCurrent(model)) return model;
	return applyLiveCapabilities(entry as unknown as T);
}
