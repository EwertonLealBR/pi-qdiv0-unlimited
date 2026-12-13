/**
 * pi-qdiv0-unlimited — QDivZero unlimited-tier provider for pi.
 *
 * What this extension registers:
 *
 *  1. Provider: the `qdiv0` entry in PROVIDERS via the shared OpenAI-compatible
 *     factory. The generated unlimited-tier catalog (five measured models) is
 *     available immediately at startup; pi's Models runtime calls fetchModels
 *     (live /models availability × generated catalog) on network refreshes,
 *     and filterModels prunes the models your membership cannot actually use
 *     (e.g. the GLM unlimited model needs Unlimited Pro). On pi versions
 *     without the native Provider overload, registration falls back to the
 *     legacy (name, config) form with the same baseline catalog.
 *
 *     The entrypoint is async: pi awaits extension factories, and the
 *     openai-completions streaming implementation is resolved dynamically —
 *     see provider-factory.ts for why.
 *
 *  2. Virtual models (pi >= 0.99): short ids for the unlimited tier
 *     (`qdiv0/glm-5.3-flash` → `unlimited:z.ai/glm-5.3-flash`), each routing
 *     1:1 to its physical catalog model — see src/virtual-models.ts.
 *
 * Platform features ride the request path (src/platform-features.ts):
 * `QDIV0_WEB_SEARCH=1` and `QDIV0_VECTOR_DB=<slug>` append QDivZero's
 * server-side tools, and `QDIV0_PARANOID=mask|redacted` sends the platform's
 * paranoid-mode headers. All off by default.
 */

import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import type { Provider } from "@earendil-works/pi-ai";
import { configureProviderAttribution, resolveProviderAttributionEnabled } from "./attribution.ts";
import { registerQdiv0UsageCommand } from "./usage.ts";
import { registerQdiv0DebugCommand } from "./debug-command.ts";
import { baselineModels } from "./fetch-models.ts";
import { createQdiv0CompatibleProvider, type OpenAICompatibleProviderConfig } from "./provider-factory.ts";
import { registerQdiv0VirtualModels } from "./virtual-models.ts";
import { registerQdiv0AutoRouter } from "./auto-router.ts";
import { registerQdiv0IdleWatchdog } from "./idle-watchdog.ts";
import { qdiv0MultimodalTools } from "./qdiv0-tool-defs.ts";
import { isPiWebHost } from "./pi-web-host.ts";
import { PROVIDERS } from "./providers.ts";
import { QDIV0_API_KEY_ENV } from "./api-key.ts";

/**
 * Register a provider on any pi version: the native full-Provider overload
 * where supported, else the documented legacy (name, config) form with
 * env-var auth. The fallback loses stored-credential auth (env only) — a
 * documented limitation of the legacy path, never a silent auth invention.
 */
async function registerProviderCompat(
	pi: ExtensionAPI,
	config: OpenAICompatibleProviderConfig,
): Promise<void> {
	let native: Provider<"openai-completions"> | undefined;
	try {
		// PI WEB rejects virtual-model registration (jmfederico/pi-web#549), so
		// there the provider itself serves the short ids as plain alias models.
		// The legacy config fallback below keeps the physical ids only: pi-ai's
		// config-built catalog has no alias layer, and a PI WEB host that lands
		// here still has every physical id.
		native = await createQdiv0CompatibleProvider(config, { shortIdAliases: isPiWebHost() });
		pi.registerProvider(native);
		return;
	} catch (error) {
		console.warn(
			`[pi-qdiv0-unlimited] native provider path failed (${error instanceof Error ? error.message : String(error)}); ` +
				"falling back to legacy config form (env-var auth only).",
		);
	}
	const legacy: ProviderConfig = {
		name: config.name,
		baseUrl: config.baseUrl,
		// Legacy config syntax: one env-var reference; first configured var wins.
		...(config.envVars.length > 0 ? { apiKey: `$${config.envVars[0]}` } : {}),
		api: "openai-completions",
		models: baselineModels({ providerId: config.id, baseUrl: config.baseUrl }).map((model) => ({
			id: model.id,
			name: model.name,
			reasoning: model.reasoning,
			input: [...model.input],
			cost: { ...model.cost },
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
			...(model.compat ? { compat: { ...model.compat } } : {}),
			...(model.thinkingLevelMap ? { thinkingLevelMap: { ...model.thinkingLevelMap } } : {}),
		})),
	};
	pi.registerProvider(config.id, legacy);
}

// ── Extension entrypoint ─────────────────────────────────────────────────

export default async function qdiv0ProviderExtension(pi: ExtensionAPI): Promise<void> {
	// Attribution privacy gate: the header identifies this package, so it
	// follows `QDIV0_NO_ATTRIBUTION` and, on hosts that still have it (pi <= 1.6),
	// pi's install-telemetry setting. pi 1.7 removed telemetry entirely, so
	// there the header is sent unless the environment opts out — the same
	// choice pi makes for its own client identity. Evaluated fresh on every
	// read (model reads, /qdiv0-usage fetch) so a mid-session change applies
	// without a restart.
	configureProviderAttribution(() =>
		resolveProviderAttributionEnabled(pi.getSettings()),
	);
	for (const config of PROVIDERS) {
		await registerProviderCompat(pi, config);
		// Short-id virtual models route 1:1 to the physical catalog entries.
		registerQdiv0VirtualModels(pi, { providerId: config.id, baseUrl: config.baseUrl });
	}
	// The decision router (`qdiv0/auto`): classifies the opening prompt once
	// per session branch (policy `default`) and routes complex/standard work.
	// Behaviour is file-configurable — pi-qdiv0-config.json, see
	// src/qdiv0-config.ts for the vocabulary and the search order. A PI WEB
	// host no-ops inside (registerVirtualModel is shadowed there).
	registerQdiv0AutoRouter(pi);
	// Native multimodal tools (the pi-nan-provider #85 pattern): image
	// generation/edit (H3 Image), video (H3 Lite) and document staging for the
	// chat `file` part. Deferred by default — they spend credits per call —
	// except attach_document, which only stages locally.
	if (typeof pi.registerTool === "function") {
		for (const tool of qdiv0MultimodalTools()) {
			pi.registerTool(tool);
		}
	} else {
		console.warn("[pi-qdiv0-unlimited] pi lacks registerTool — native multimodal tools skipped; upgrade pi for image/video/document tools.");
	}
	if (typeof pi.registerCommand === "function") {
		registerQdiv0UsageCommand(pi);
		registerQdiv0DebugCommand(pi);
	}
	// Idle-turn watchdog (wedged-session fix 4): detects the measured
	// inter-turn park (last event a persisted tool result, then silence during
	// a run) and escalates abort → steering kick → report. A tool execution in
	// flight suspends the ladder (issue #3): a long bash call, gate or suite is
	// work in flight, not silence, and the window restarts at the tool's end.
	// QDIV0_IDLE_WATCHDOG_MS=0 disables it entirely.
	registerQdiv0IdleWatchdog(pi);
}

/** Exposed for tests: the env var this package uses for every QDivZero surface. */
export { QDIV0_API_KEY_ENV };

/** The native multimodal tool definitions (image/video/document). */
export {
	MAX_ATTACHMENTS_PER_REQUEST,
	MAX_ATTACHMENT_TOTAL_BYTES,
	qdiv0MultimodalTools,
	stagedAttachmentCount,
	takeStagedAttachments,
	type StagedAttachment,
} from "./qdiv0-tool-defs.ts";
export { appendStagedAttachments } from "./platform-features.ts";

/**
 * The model-facts catalog (issue #47 pattern): a frozen, provenance-carrying
 * record of what each QDivZero unlimited model is. Plain data — no pi-ai Model
 * objects and no policy — so a consumer can plan context and spend from it
 * without reading this package's internals.
 */
export {
	QDIV0_ENDPOINT_FACTS,
	QDIV0_FACT_SOURCES,
	QDIV0_MODEL_FACTS,
	QDIV0_MODEL_FACTS_META,
	type ModelFactsDeclaration,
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
} from "./model-facts.ts";

/** Exposed for advanced consumers that want the typed provider factory directly. */
export { createQdiv0CompatibleProvider, type OpenAICompatibleProviderConfig } from "./provider-factory.ts";
export {
	DEFAULT_QDIV0_MAX_REQUEST_BYTES,
	QDIV0_MAX_REQUEST_BYTES_ENV,
	REQUEST_SIZE_LIMIT_ERROR_TYPE,
	RequestSizeLimitError,
	requestSizeLimitErrorMessage,
	resolveMaxRequestBytes,
	spillOversizeUserMessage,
	withRequestSizeGuard,
} from "./request-size-guard.ts";
export {
	CONTEXT_CEILING_ERROR_TYPE,
	ContextCeilingError,
	DEFAULT_QDIV0_COMPACT_THRESHOLD_PCT,
	MAX_QDIV0_COMPACT_THRESHOLD_PCT,
	QDIV0_COMPACT_THRESHOLD_PCT_ENV,
	contextCeilingGuardErrorMessage,
	contextCeilingTokens,
	isContextCeilingMessage,
	parseCompactThresholdPct,
	resolveCompactThresholdPct,
	withContextCeilingGuard,
	type ContextCeilingGuardOptions,
} from "./context-ceiling-guard.ts";
export { PROVIDERS, QDIV0_PROVIDER } from "./providers.ts";
export { QDIV0_VIRTUAL_MODEL_IDS, registerQdiv0VirtualModels, qdiv0AliasModels, aliasIdOf } from "./virtual-models.ts";
export {
	resolveParanoidHeaders,
	resolvePlatformToolConfig,
	appendPlatformTools,
	withQdiv0PlatformFeatures,
	type PlatformTool,
	type PlatformToolConfig,
	type Qdiv0ParanoidMode,
} from "./platform-features.ts";