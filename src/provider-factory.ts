/**
 * Shared factory for OpenAI-compatible providers registered from this package.
 *
 * One implementation, N provider configs. A second provider-specific source
 * file is a smell — add a config entry (see src/providers.ts) and, if needed,
 * catalog data, never a parallel implementation.
 *
 * The resulting provider follows pi-ai's built-in provider shape (see
 * `deepseekProvider()` in pi-ai): `createProvider` + `envApiKeyAuth` + the
 * openai-completions streaming API, with a `fetchModels` overlay that merges
 * the live /models listing (`context_length`, `capabilities`) with the
 * committed catalog snapshot (`scripts/manual-overrides.ts`), catalog-scoped:
 * only the generated unlimited-tier ids are registered.
 *
 * pi-ai import rule (see test/extension-load.test.ts): extensions must
 * statically import ONLY the bare `@earendil-works/pi-ai` root. pi's
 * extension loader maps that specifier to the compat entrypoint on every
 * supported runtime, and compat re-exports every lazy API factory. Subpath
 * specifiers get the alias applied as a prefix and resolve to
 * `<compat.js>/api/...`, which does not exist — the extension then fails to
 * load entirely.
 *
 * Streaming API resolution: bare root under pi's compat alias is the instance
 * anchor; otherwise a file URL from import.meta.resolve; never a bare subpath
 * (loud failure — issue #8). Full logic in src/pi-ai-loader.ts.
 */

import * as piAi from "@earendil-works/pi-ai";
import type {
	ClassifierModel,
	Model,
	Provider,
	ProviderClassifier,
	ProviderStreams,
	RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { providerAttributionEnabled, stripProviderAttribution } from "./attribution.ts";
import { withContextOverflowClassification } from "./context-overflow-classifier.ts";
import { isObject } from "./value-utils.ts";
import { createCacheAnomalyFileSink, withCacheAnomalyCapture, type CacheAnomalySink } from "./cache-anomaly.ts";
import { createResponseRayFileSink, type ResponseRaySink } from "./response-rays.ts";
import { createHttpAttemptFileSink, withHttpAttemptCapture, type HttpAttemptSink } from "./http-attempts.ts";
import { withStreamIdleGuard } from "./stream-idle-guard.ts";
import { withRequestSizeGuard } from "./request-size-guard.ts";
import { withContextCeilingGuard } from "./context-ceiling-guard.ts";
import { withQdiv0PlatformFeatures } from "./platform-features.ts";
import {
	baselineClassifierModels,
	baselineModels,
	DEFAULT_MODELS_TIMEOUT_MS,
	resolveCatalog,
	type CatalogSource,
	buildOverlayMap,
	applyOverlay,
	type OverlayMap,
	QDIV0_GENERATED_MODELS,
	NON_CHAT_MODEL_IDS,
} from "./fetch-models.ts";
import { resolveOpenAICompletionsApi, resolveTypesafeSystemOneApi } from "./pi-ai-loader.ts";
import { sanitizeOpenAICompatPayload } from "./openai-compat-sanitizer.ts";
import { aliasIdOf, QDIV0_VIRTUAL_MODEL_IDS } from "./virtual-models.ts";

export interface OpenAICompatibleProviderConfig {
	/** Provider id as registered in pi, e.g. "qdiv0". */
	id: string;
	/** Display name shown in /login and the model selector, e.g. "QDivZero". */
	name: string;
	/** OpenAI-compatible base URL including version path, e.g. "https://api.qdiv0.com/v1". */
	baseUrl: string;
	/** Env vars consulted (in order) when no credential is stored, e.g. ["QDIV0_API_KEY"]. */
	envVars: readonly string[];
}

export interface Qdiv0CompatibleProviderOptions {
	/** Timeout for the live /models fetch. Default: 3000ms. */
	timeoutMs?: number;
	/** Injectable for tests; defaults to global fetch. */
	fetchImpl?: typeof fetch;
	/** Sink for the issue #35 cache-anomaly evidence; defaults to the agent-dir JSONL file. */
	cacheAnomalySink?: CacheAnomalySink;
	/** Sink for the per-response cf-ray sidecar (issue #35 S11); defaults to the agent-dir JSONL file. */
	responseRaySink?: ResponseRaySink;
	/** Sink for the HTTP attempt sidecar (issue #49); defaults to the agent-dir JSONL file. */
	httpAttemptSink?: HttpAttemptSink;
	/**
	 * Serve each mapped short id (`QDIV0_VIRTUAL_MODEL_IDS`) as a plain provider
	 * model next to its physical catalog entry — the PI WEB fallback for pi's
	 * rejected `registerVirtualModel` (jmfederico/pi-web#549). Aliases follow
	 * their physical twin everywhere: live-verified keys only (filterModels),
	 * live context windows, attribution strip, stale-catalog overlay.
	 */
	shortIdAliases?: boolean;
	/** Directory for issue #79 oversize spill files; defaults to `<workspace>/.qdiv0/spill`. */
	spillDir?: string;
}

/**
 * Wrap an api so every outgoing `/chat/completions` payload is made conformant
 * to the strict OpenAI Chat Completions schema. QDivZero's gateway rejects
 * payloads that violate it — including a replayed assistant message with a
 * `toolCall` block inside `content`, a `reasoning_details` field, or the
 * undocumented top-level `store` field. Sanitizing via the `onPayload` hook
 * works regardless of which pi-ai version the runtime bundles.
 *
 * `stream_options` is the one field whose removal is conditional: when the
 * model's effective `compat.supportsUsageInStreaming` is true (the catalog
 * default since issue #7, or a user `models.json` override), pi-ai requested
 * usage and the gateway will return it — stripping the field would silently
 * zero `message.usage` (issue #4). Every other model keeps the strict payload.
 *
 * Any caller-supplied `onPayload` (e.g. pi's own debug/passthrough hook) is
 * preserved and chained AFTER sanitization, so the final payload is always
 * schema-valid. The platform-features wrapper (QDivZero web search / vector
 * database tools) installs its own `onPayload` here too, so its gateway-
 * extension tool types survive this strict pass.
 */
/**
 * Whether the model's effective compat asks pi-ai for streaming usage. pi-ai
 * emits `stream_options: { include_usage: true }` when this is not false, and
 * `models.json` overrides compose above the registered catalog, so this reads
 * the user's confirmed value rather than the generated default.
 */
function modelSupportsUsageInStreaming(model: unknown): boolean {
	if (!isObject(model)) return false;
	const compat = model.compat;
	return isObject(compat) && compat.supportsUsageInStreaming === true;
}

/**
 * Whether the model's effective compat sends the `max_completion_tokens`
 * request field instead of the classic `max_tokens`. The QDivZero catalog
 * declares no such model (measured 2026-12-09: `max_tokens` bounds the total),
 * but a `models.json` compat override can still declare one per model, and the
 * sanitizer must exempt it from the classic-field rename in that case.
 */
function modelSendsMaxCompletionTokens(model: unknown): boolean {
	if (!isObject(model)) return false;
	const compat = model.compat;
	return isObject(compat) && compat.maxTokensField === "max_completion_tokens";
}

/**
 * The physical gateway id behind a host-facing model selection. The PI WEB
 * alias fallback (jmfederico/pi-web#549) serves short ids as plain provider
 * models, and pi-ai builds the wire payload from the selected id — without
 * this mapping the gateway would receive the short id, which it does not
 * serve (empty 200s, measured 2026-12-15). Unknown or absent ids map to
 * undefined: the payload's model field is left untouched, so physical
 * selections and the bare-pi path never change.
 */
function wireModelIdFor(
	model: unknown,
	wireModelIds: Readonly<Record<string, string>> | undefined,
): string | undefined {
	if (wireModelIds === undefined || !isObject(model)) return undefined;
	const id = (model as { id?: unknown }).id;
	if (typeof id !== "string" || id.length === 0) return undefined;
	return wireModelIds[id];
}

export function wrapApiForStrictSanitization(
	api: ProviderStreams,
	wireModelIds?: Readonly<Record<string, string>>,
): ProviderStreams {
	const withSanitizer = <TOptions extends object | undefined>(options: TOptions): TOptions => {
		const userOnPayload = isObject(options) ? (options.onPayload as unknown) : undefined;
		return {
			...((options ?? {}) as Record<string, unknown>),
			onPayload: async (payload: unknown, model: unknown) => {
				const wireModelId = wireModelIdFor(model, wireModelIds);
				const sanitized = sanitizeOpenAICompatPayload(payload, {
					preserveStreamOptions: modelSupportsUsageInStreaming(model),
					preserveMaxCompletionTokens: modelSendsMaxCompletionTokens(model),
					...(wireModelId !== undefined ? { wireModelId } : {}),
				});
				if (typeof userOnPayload === "function") {
					const userResult = await (userOnPayload as (p: unknown, m: unknown) => unknown)(sanitized, model);
					return userResult ?? sanitized;
				}
				return sanitized;
			},
		} as TOptions;
	};

	return {
		...api,
		stream: (model, context, options) => api.stream(model, context, withSanitizer(options)),
		streamSimple: (model, context, options) => api.streamSimple(model, context, withSanitizer(options)),
	};
}

/**
 * Stale-catalog overlay (issue #19): pi-ai's `createProvider` builds an
 * internal `refreshModels` where phase 1 restores `context.stored.models`
 * verbatim. When pi restores a persisted store entry written by an older
 * version of this package, that stale copy is used as-is and never refreshed.
 *
 * The fix: wrap `getModels` and `getAllModels` on the returned provider so
 * every call re-checks the generated catalog and applies capability data when
 * the id exists there. The store decides which ids exist; the generated
 * catalog decides capability data. Read-time overlay is the only provider-side
 * hook that wins over the stale restore.
 *
 * The same read-time position carries the attribution strip: when attribution
 * is disabled, the package header is removed from every served entry.
 *
 * Issue #65 turned the per-model chain into ONE pass per served set: see
 * `createServedSetComposer` for the composer this wrapper installs.
 */
function withStaleCatalogOverlay(
	provider: Provider<"openai-completions">,
	overlayMap: OverlayMap,
	servedSetDeps: ServedSetDeps = DEFAULT_SERVED_SET_DEPS,
): Provider<"openai-completions"> {
	const compose = createServedSetComposer(overlayMap, servedSetDeps);
	return {
		...provider,
		getModels: () => compose(provider.getModels()),
		getAllModels: () => {
			const all = provider.getAllModels?.();
			if (!all) return [];
			return compose(all);
		},
	};
}

/**
 * Read-time controls the served-set composer resolves once per read. Real
 * implementations are the defaults; they are injectable so a test can count
 * resolutions instead of reading `process.env` (issue #65, C3).
 */
export interface ServedSetDeps {
	/** Attribution privacy gate, evaluated fresh on every read. */
	attributionEnabled(): boolean;
	/** PI WEB alias rows (jmfederico/pi-web#549): enabled only for this package's providers. */
	aliasIdOf(modelId: string): string | undefined;
}

const DEFAULT_SERVED_SET_DEPS: ServedSetDeps = {
	attributionEnabled: providerAttributionEnabled,
	aliasIdOf: () => undefined,
};

/**
 * Append the PI WEB alias rows to a served set (jmfederico/pi-web#549). One
 * alias per physical model present in the set, placed after the physical rows
 * so the picker reads physical-first. The alias copies every served field of
 * its twin — id, name, live-applied contextWindow, headers, cost — so both
 * entries always agree on what the gateway will answer.
 */
function withAliasRows<T extends ServedModel>(
	base: readonly T[],
	deps: Pick<ServedSetDeps, "aliasIdOf">,
): T[] {
	const physicalIds = new Set<string>();
	for (const model of base) {
		if (deps.aliasIdOf(model.id) !== undefined) physicalIds.add(model.id);
	}
	if (physicalIds.size === 0) return base as T[];

	const out: T[] = [...base];
	for (const model of base) {
		const shortId = deps.aliasIdOf(model.id);
		if (!shortId) continue;
		if (!physicalIds.has(model.id)) continue; // twin not served: no alias row
		if (base.some((entry) => entry.id === shortId)) continue; // user already defines this id
		if (out.some((entry) => entry.id === shortId)) continue;
		out.push({ ...model, id: shortId });
	}
	return out;
}

/** Served entry shape: every served model carries at least these. */
type ServedModel = { id: string; api: string; type?: string } & {
	headers?: Record<string, string>;
};

/**
 * Build the read-time composer for one served set (issue #65).
 *
 * One pass per model applies the documented precedence — overlay (which
 * already owns the live capabilities) → attribution strip — and both controls
 * are resolved ONCE per read. A set that needs no work is returned as the
 * provider's own array: no allocation, no rebuild (the healthy-session case).
 *
 * A stage that would change nothing returns its input, so a model is copied
 * only when a stage actually acts on it.
 */
export function createServedSetComposer(
	overlayMap: OverlayMap,
	deps: ServedSetDeps = DEFAULT_SERVED_SET_DEPS,
): <T extends ServedModel>(base: readonly T[]) => T[] {
	// Issue #32 pattern: a pre-catalog models-store.json could persist
	// non-chat endpoint ids (embedding, whisper, decision) as CHAT entries.
	// The #19 overlay corrects capabilities but cannot drop ids, so those
	// entries would surface as chat models. Drop them on the read paths, keyed
	// on NON_CHAT_MODEL_IDS. Healthy paths are already clean (baselineModels
	// and mergeLiveWithGenerated exclude non-chat ids), so this filter is a
	// no-op outside the stale-restore scenario.
	const isStoredNonChatChatEntry = (model: ServedModel): boolean =>
		NON_CHAT_MODEL_IDS[model.id] !== undefined;

	return <T extends ServedModel>(base: readonly T[]): T[] => {
		const attributionEnabled = deps.attributionEnabled();

		let out: T[] | undefined;
		for (let index = 0; index < base.length; index += 1) {
			const model = base[index] as T;
			if (isStoredNonChatChatEntry(model)) {
				out ??= base.slice(0, index);
				continue;
			}

			let served: T = model;
			const overlaid = applyOverlay(model as never, overlayMap) as T;
			if (overlaid !== served) served = overlaid;

			if (!attributionEnabled) {
				const stripped = stripProviderAttribution(served) as T;
				if (stripped !== served) served = stripped;
			}

			if (out) out.push(served);
			else if (served !== model) {
				out = base.slice(0, index);
				out.push(served);
			}
		}

		// Nothing changed: hand back the provider's own array (issue #65, C2).
		const composed = out ?? (base as T[]);
		// Alias stage only when a real resolver is installed: absent (older deps
		// shapes) or the default noop both mean the healthy allocation-free path.
		const aliasIdOf = deps.aliasIdOf;
		if (typeof aliasIdOf !== "function" || aliasIdOf === DEFAULT_SERVED_SET_DEPS.aliasIdOf) {
			return composed;
		}
		return withAliasRows(composed, { aliasIdOf });
	};
}

/**
 * Build a complete pi-ai Provider for an OpenAI-compatible endpoint:
 *
 * - auth: stored credential key wins, then the first set env var resolves;
 *   `/login <id>` prompts for the key (pi's `envApiKeyAuth` semantics — the
 *   same precedence the built-in providers use). No prompt is needed when the
 *   env var is set.
 * - models: the generated unlimited-tier chat catalog as static baseline, so
 *   all models are available with zero network.
 * - fetchModels: live `/models` availability × generated capability data,
 *   catalog-scoped; falls back to the baseline when the endpoint is
 *   unreachable. pi's Models runtime drives refreshes (startup/periodic) and
 *   persists the overlay.
 * - api: the openai-completions streaming implementation resolved via
 *   `resolveOpenAICompletionsApi` (bare root under pi's compat alias as the
 *   instance anchor; otherwise a file URL from import.meta.resolve; never a
 *   bare subpath — loud failure if unresolved). Issue #8.
 */
export async function createQdiv0CompatibleProvider(
	config: OpenAICompatibleProviderConfig,
	options: Qdiv0CompatibleProviderOptions = {},
): Promise<Provider<"openai-completions">> {
	const apiFactory = await resolveOpenAICompletionsApi();
	const source: CatalogSource = { providerId: config.id, baseUrl: config.baseUrl };

	// Last successful live /models result, shared between fetchModels (writes)
	// and filterModels (reads). When set it is authoritative for what your key
	// can use: QDivZero lists exactly the models your key can call, so models
	// absent from the live list are filtered out of `available` (e.g. the GLM
	// unlimited model needs the Pro membership).
	let liveIds: Set<string> | undefined;

	const overlayMap = buildOverlayMap(source, QDIV0_GENERATED_MODELS);
	// PI WEB fallback (jmfederico/pi-web#549): when the option is on, the served
	// set carries each mapped short id next to its physical entry. The resolver
	// is the shared mapping, but a custom ServedSetDeps.aliasIdOf keeps the
	// alias rows OFF unless the factory created this provider.
	const servedSetDeps: ServedSetDeps = options.shortIdAliases
		? { ...DEFAULT_SERVED_SET_DEPS, aliasIdOf }
		: DEFAULT_SERVED_SET_DEPS;

	// The classifier catalog (the System One decider) rides the same provider:
	// pi serves classifier entries through `getAllModels()`/`findOfType`, and
	// `Models.classify()` dispatches on `model.api` to the implementation below.
	// The lazy factory is resolved once at factory time; a pi-ai instance
	// without it (or a resolution failure) leaves `classifiers` unset — the
	// decider stays listed but the router falls back, never a startup failure.
	const classifierModels = baselineClassifierModels(source);
	let classifierFactory: ProviderClassifier | undefined;
	if (classifierModels.length > 0) {
		const factory = await resolveTypesafeSystemOneApi();
		if (factory) classifierFactory = factory() as ProviderClassifier;
	}

	return withStaleCatalogOverlay(
		piAi.createProvider({
			id: config.id,
			name: config.name,
			baseUrl: config.baseUrl,
			auth: { apiKey: piAi.envApiKeyAuth(`${config.name} API key`, config.envVars) },
			models: classifierModels.length > 0 ? [...baselineModels(source), ...classifierModels] : [...baselineModels(source)],
			fetchModels: async (context: RefreshModelsContext) => {
				const credential = context.credential;
				const resolved = await resolveCatalog(source, {
					apiKey: credential?.type === "api_key" ? credential.key : undefined,
					timeoutMs: options.timeoutMs ?? DEFAULT_MODELS_TIMEOUT_MS,
					fetchImpl: options.fetchImpl,
				});
				liveIds = resolved.liveIds;
				return resolved.models;
			},
			filterModels: (models) => {
				// Snapshot: TS can't prove `liveIds` unchanged across the closure boundary.
				const current = liveIds;
				if (!current) return models;
				if (options.shortIdAliases) {
					// PI WEB aliases (jmfederico/pi-web#549): an alias row survives when
					// its physical twin is live-verified — the key decides, an alias
					// never widens what the key can call.
					return models.filter((model) => {
						const physical = QDIV0_VIRTUAL_MODEL_IDS[model.id];
						return current.has(model.id) || (physical !== undefined && current.has(physical));
					});
				}
				return models.filter((model) => current.has(model.id));
			},
			// Composition order, outermost → innermost:
			// - HTTP attempt tap (issue #49): injects `options.fetch` and observes
			//   every attempt, including retries and errors that never reach onResponse.
			// - Streaming idle guard (issue #78): wraps the body of every response so
			//   a gateway 200 that never emits a byte cannot wedge the turn; it sits
			//   INSIDE the attempt tap so evidence still records the raw attempts, and
			//   the idle abort arrives at pi-ai with retryable transport wording.
			// - Request-size guard (issue #79): measures the FINAL serialized payload
			//   (after sanitizer + platform extensions — the wire bytes) and fails
			//   fast with a terminal, non-retryable RequestSizeLimitError when the
			//   request exceeds the gateway's payload limit. It sits OUTSIDE the
			//   platform features so the measurement covers their tool extensions,
			//   and inside the attempt tap so a size-limit turn is attributable.
			// - Context-ceiling guard (2026-12-11 wedge fix): the third measured
			//   wedged-session cause. A request estimated over the configured share
			//   of the model's context window (default 40%, hard max 60%) never
			//   reaches the network — its overflow-worded error drives pi's own
			//   compact-and-retry recovery instead of the capacity-503 retry spin.
			//   It sits OUTSIDE the size guard (a smaller threshold, same lazy
			//   chain) and INSIDE the attempt tap so a ceiling turn is attributable.
			// - Cache-anomaly evidence capture (issue #35): id/created/ray observation
			//   and the response-ray sidecar.
			// - Context-overflow classifier: rewrites QDivZero's over-capacity 400
			//   ("GPU selection or capacity is unavailable.") into a pi-recognizable
			//   overflow when the request was over the model's window, and the
			//   capacity-503 HTML page when the estimate is over the measured edge.
			// - Platform features: appends the env-gated QDivZero platform tools
			//   (web search / vector database) and paranoid-mode headers. It sits
			//   INSIDE the sanitizer on purpose: the strict pass sees the base
			//   payload first, then the gateway-extension tool types are appended.
			// - Strict sanitizer (innermost): schema conformance of the wire payload,
	//   plus the PI WEB alias wire-id rewrite. The alias map is passed
	//   unconditionally: on bare pi, pi core resolves virtual models to physical
	//   ids before the provider's stream ever runs, so the rewrite is a no-op
	//   there; on a PI WEB host it keeps the short host-facing ids off the wire
	//   (the gateway answers those with empty 200s — measured 2026-12-15).
			api: withHttpAttemptCapture(
				withStreamIdleGuard(
					withRequestSizeGuard(
						withContextCeilingGuard(
							withCacheAnomalyCapture(
								withContextOverflowClassification(
									withQdiv0PlatformFeatures(wrapApiForStrictSanitization(apiFactory(), QDIV0_VIRTUAL_MODEL_IDS)),
								),
								{
									sink: options.cacheAnomalySink ?? createCacheAnomalyFileSink(),
									raySink: options.responseRaySink ?? createResponseRayFileSink(),
								},
							),
						),
						{ spillDir: options.spillDir },
					),
				),
				{ sink: options.httpAttemptSink ?? createHttpAttemptFileSink() },
			),
			...(classifierFactory ? { classifiers: { "typesafe-system-one": classifierFactory } } : {}),
		}),
		overlayMap,
		servedSetDeps,
	);
}