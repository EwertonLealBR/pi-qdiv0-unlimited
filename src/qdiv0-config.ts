/**
 * `pi-qdiv0-config.json` — the file-based configuration for this package's
 * policy surfaces (the decision router). Searched from the session workspace
 * up to the filesystem root, then in pi's agent dir (`~/.pi/agent/`); the
 * FIRST file found wins, so a project can override a global setup.
 *
 * Vocabulary (every field optional; unknown fields are ignored):
 *
 * ```json
 * {
 *   "defaultModel": "auto" | "<model id>" | "off",
 *   "router": {
 *     "policy": "default" | "always" | "never",
 *     "decider": { "provider": "qdiv0" | "auto", "model": "<model id>" },
 *     "routing": { "complex": "<model id>", "standard": "<model id>" },
 *     "classifyTimeoutMs": 20000
 *   }
 * }
 * ```
 *
 * - `defaultModel` — the model pi recommends for a new session with no saved
 *   choice (pi 1.11 `Provider.getDefaultModelId`). `"auto"` (the default)
 *   recommends the `qdiv0/auto` decision router when it is registered (it is
 *   never registered on a PI WEB host, where virtual models are unavailable);
 *   `"off"` recommends nothing (pi falls back to its own selection); any other
 *   value is an exact catalog id recommended as-is.
 * - `router.policy`
 *   - `"default"` (the default of the default): classify ONCE per session —
 *     only when the router has no state yet — and cache the phase on the
 *     session branch. The measured cheap pattern (~0.07 credits/decision).
 *   - `"always"`: classify on every routed request. Deliberate spend mode.
 *   - `"never"`: the router never classifies; it routes by the fallback rule.
 * - `router.decider` — which classifier answers the complexity question.
 *   `provider: "auto"` (default) resolves the System One provider by
 *   availability precedence: the user's configured decider first, then any
 *   other configured provider that serves `clef-flash`, then this package's
 *   own `subscription:cloudflare/clef-flash`. `provider: "qdiv0"` pins it.
 *   `model` overrides the classifier id.
 * - `router.routing.complex` / `routing.standard` — the physical chat models
 *   the router switches between (full `provider/id` or plain id resolved on
 *   the qdiv0 provider). UNSET by default: the defaults resolve the
 *   credit-free `unlimited:*` ladder at route time — strongest available for
 *   `complex` (GLM 5.3 Flash on Pro, the strongest Qwen on Basic) and Qwen4
 *   35B-A3B for `standard`. A credit-priced id here is owner-authorized
 *   spend; an id the key cannot use fails loudly instead of downgrading.
 * - `router.classifyTimeoutMs` — classify deadline before the silent
 *   fallback applies (default 20000).
 * - `platform` — the gateway-side features the request path injects (the
 *   same surfaces `/qdiv0-settings` toggles; env vars override the file):
 *   - `platform.webSearch: true` — append the gateway's `web_search` tool.
 *   - `platform.vectorDb: "<slug>"` — the Retrieval tool for that database,
 *     with optional `vectorTopK`, `vectorAllowWrite`, `vectorDescription`.
 *   - `platform.paranoid: "off" | "mask" | "redacted"` — the `x-paranoid`
 *     request headers (`"off"` disables them).
 *
 * Precedence: a SET env var overrides its own file field (it can also turn a
 * feature off with `0`/`off`); the file decides when the env is unset. This
 * keeps the documented env behaviour intact while `/qdiv0-settings` gains a
 * persistent place to write that survives sessions.
 *
 * Missing file, unparsable JSON, or unknown values fall back to the defaults
 * with a one-line warning — the router must never fail startup.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** The config file name, resolved from the workspace upward. */
export const QDIV0_CONFIG_FILE = "pi-qdiv0-config.json";

/** Router classification policy. */
export type RouterPolicy = "default" | "always" | "never";

/** Which provider answers the classifier question. */
export type DeciderProvider = "qdiv0" | "auto";

export interface DeciderConfig {
	provider?: DeciderProvider;
	/** Classifier model id override (e.g. another System One provider's decision model). */
	model?: string;
}

export interface RoutingConfig {
	/** Model for complex work. Default: `glm-5.3-flash` (0 credits, strong). */
	complex?: string;
	/** Model for standard work. Default: `gpt-6-luna` (the plan's cheap workhorse). */
	standard?: string;
}

export interface RouterConfig {
	policy?: RouterPolicy;
	decider?: DeciderConfig;
	routing?: RoutingConfig;
	classifyTimeoutMs?: number;
}

/** Paranoid-mode value. `"off"` disables the `x-paranoid` headers. */
export type ParanoidMode = "off" | "mask" | "redacted";

/** Admission-layer mode (issue #6). */
export type AdmissionMode = "off" | "shadow" | "enforce";

const ADMISSION_MODE_VALUES: readonly AdmissionMode[] = ["off", "shadow", "enforce"];

/** The `admission` section of the config file (all fields optional). */
export interface AdmissionFileConfig {
	mode?: AdmissionMode;
	rpm?: number;
	maxWaitMs?: number;
	maxQueued?: number;
}

interface PlatformRawConfig {
	webSearch?: unknown;
	vectorDb?: unknown;
	vectorTopK?: unknown;
	vectorAllowWrite?: unknown;
	vectorDescription?: unknown;
	paranoid?: unknown;
}

/** The `platform` section of the config file, after field-by-field pruning. */
export interface PlatformFileConfig {
	webSearch?: boolean;
	vectorDb?: string;
	vectorTopK?: number;
	vectorAllowWrite?: boolean;
	vectorDescription?: string;
	paranoid?: ParanoidMode;
}

export interface Qdiv0Config {
	/**
	 * Recommended default chat model for pi's account-default resolution:
	 * `"auto"` (default: the `qdiv0/auto` router when registered), `"off"`
	 * (no recommendation), or an exact catalog model id.
	 */
	defaultModel?: string;
	router?: RouterConfig;
	/** Gateway-side features shared with the `QDIV0_*` env gates. */
	platform?: PlatformFileConfig;
	/** In-process admission layer configuration (issue #6). */
	admission?: AdmissionFileConfig;
}

export interface ResolvedRouterConfig {
	policy: RouterPolicy;
	deciderProvider: DeciderProvider;
	deciderModel: string | undefined;
	/** Explicit complex-phase target; undefined resolves the credit-free unlimited ladder. */
	complexModel: string | undefined;
	/** Explicit standard-phase target; undefined resolves the credit-free unlimited ladder. */
	standardModel: string | undefined;
	classifyTimeoutMs: number;
}

const ROUTER_POLICY_VALUES: readonly RouterPolicy[] = ["default", "always", "never"];
const DECIDER_PROVIDER_VALUES: readonly DeciderProvider[] = ["qdiv0", "auto"];
export const PARANOID_MODE_VALUES: readonly ParanoidMode[] = ["off", "mask", "redacted"];

export const DEFAULT_ROUTER_CONFIG: ResolvedRouterConfig = {
	policy: "default",
	deciderProvider: "auto",
	deciderModel: undefined,
	// undefined = resolve the credit-free unlimited ladder at route time
	// (owner order 2026-12-10: the router never spends AI Credits by default;
	// a credit-priced target is opt-in through explicit routing config).
	complexModel: undefined,
	standardModel: undefined,
	// Measured 2026-12-10 against the live /v1/systemone: the complexity
	// choice answered in 1.7 s–21 s across the day (bool ~1.5 s). The
	// original 2000 ms default timed out on every real decision; 15000 still
	// lost to the observed p95 (21 s), sending real sessions to the silent
	// fallback. 20000 ms covers the measured range; the fallback stays for
	// anything beyond it.
	classifyTimeoutMs: 20_000,
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Prune the parsed `platform` section field by field: unknown shapes are
 * dropped (falling back to the env gates), never an error — the platform
 * toggles must not break startup any more than the router ones.
 */
export function parsePlatformConfig(raw: unknown): PlatformFileConfig | undefined {
	if (!isRecord(raw)) return undefined;
	const input = raw as PlatformRawConfig;
	const platform: PlatformFileConfig = {};
	if (typeof input.webSearch === "boolean") platform.webSearch = input.webSearch;
	if (typeof input.vectorDb === "string" && input.vectorDb.trim().length > 0) platform.vectorDb = input.vectorDb.trim();
	if (typeof input.vectorTopK === "number" && Number.isInteger(input.vectorTopK) && input.vectorTopK > 0) {
		platform.vectorTopK = input.vectorTopK;
	}
	if (typeof input.vectorAllowWrite === "boolean") platform.vectorAllowWrite = input.vectorAllowWrite;
	if (typeof input.vectorDescription === "string" && input.vectorDescription.trim().length > 0) {
		platform.vectorDescription = input.vectorDescription.trim();
	}
	if (
		typeof input.paranoid === "string" &&
		input.paranoid !== "off" &&
		(PARANOID_MODE_VALUES as readonly string[]).includes(input.paranoid)
	) {
		platform.paranoid = input.paranoid as ParanoidMode;
	}
	return Object.keys(platform).length > 0 ? platform : undefined;
}

/**
 * Prune the parsed `admission` section field by field: invalid shapes are
 * dropped and the env/default resolution applies.
 */
export function parseAdmissionConfig(raw: unknown): AdmissionFileConfig | undefined {
	if (!isRecord(raw)) return undefined;
	const admission: AdmissionFileConfig = {};
	if (typeof raw.mode === "string" && (ADMISSION_MODE_VALUES as readonly string[]).includes(raw.mode)) {
		admission.mode = raw.mode as AdmissionMode;
	}
	if (typeof raw.rpm === "number" && Number.isFinite(raw.rpm) && Number.isInteger(raw.rpm) && raw.rpm > 0) {
		admission.rpm = raw.rpm;
	}
	if (
		typeof raw.maxWaitMs === "number" &&
		Number.isFinite(raw.maxWaitMs) &&
		Number.isInteger(raw.maxWaitMs) &&
		raw.maxWaitMs >= 0
	) {
		admission.maxWaitMs = raw.maxWaitMs;
	}
	if (
		typeof raw.maxQueued === "number" &&
		Number.isFinite(raw.maxQueued) &&
		Number.isInteger(raw.maxQueued) &&
		raw.maxQueued >= 0
	) {
		admission.maxQueued = raw.maxQueued;
	}
	return Object.keys(admission).length > 0 ? admission : undefined;
}

/**
 * Parse one file's contents into a `Qdiv0Config`, ignoring unknown fields and
 * wrong-typed values (each falls back to its default). Returns undefined when
 * the JSON is unparsable.
 */
export function parseQdiv0Config(text: string): Qdiv0Config | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed)) return undefined;
	const config: Qdiv0Config = {};
	if (typeof parsed.defaultModel === "string" && parsed.defaultModel.trim().length > 0) {
		config.defaultModel = parsed.defaultModel.trim();
	}
	const router = parsed.router;
	if (isRecord(router)) {
		const resolved: RouterConfig = {};
		if (typeof router.policy === "string" && (ROUTER_POLICY_VALUES as readonly string[]).includes(router.policy)) {
			resolved.policy = router.policy as RouterPolicy;
		}
		if (isRecord(router.decider)) {
			const decider: DeciderConfig = {};
			if (
				typeof router.decider.provider === "string" &&
				(DECIDER_PROVIDER_VALUES as readonly string[]).includes(router.decider.provider)
			) {
				decider.provider = router.decider.provider as DeciderProvider;
			}
			if (typeof router.decider.model === "string" && router.decider.model.trim().length > 0) {
				decider.model = router.decider.model.trim();
			}
			if (decider.provider !== undefined || decider.model !== undefined) resolved.decider = decider;
		}
		if (isRecord(router.routing)) {
			const routing: RoutingConfig = {};
			if (typeof router.routing.complex === "string" && router.routing.complex.trim().length > 0) {
				routing.complex = router.routing.complex.trim();
			}
			if (typeof router.routing.standard === "string" && router.routing.standard.trim().length > 0) {
				routing.standard = router.routing.standard.trim();
			}
			if (routing.complex !== undefined || routing.standard !== undefined) resolved.routing = routing;
		}
		if (
			typeof router.classifyTimeoutMs === "number" &&
			Number.isFinite(router.classifyTimeoutMs) &&
			router.classifyTimeoutMs > 0
		) {
			resolved.classifyTimeoutMs = router.classifyTimeoutMs;
		}
		if (Object.keys(resolved).length > 0) config.router = resolved;
	}
	const platform = parsePlatformConfig(parsed.platform);
	if (platform) config.platform = platform;
	const admission = parseAdmissionConfig(parsed.admission);
	if (admission) config.admission = admission;
	return config;
}

/** Keyword values of the `defaultModel` config field. */
export const DEFAULT_MODEL_AUTO = "auto";
export const DEFAULT_MODEL_OFF = "off";

/**
 * Resolve the provider's `getDefaultModelId` recommendation from the config.
 * Omitted/`"auto"` recommends the `qdiv0/auto` router model id when the router
 * is available in this host (bare pi); `"off"` recommends nothing; any other
 * value is an explicit catalog id and returned as-is. `routerAvailable` is
 * false where pi rejects virtual models (a PI WEB host).
 */
export function resolveRecommendedDefaultModel(
	config: Qdiv0Config | undefined,
	options: { routerAvailable: boolean },
): string | undefined {
	const raw = config?.defaultModel;
	if (raw === undefined || raw === DEFAULT_MODEL_AUTO) return options.routerAvailable ? DEFAULT_MODEL_AUTO : undefined;
	if (raw === DEFAULT_MODEL_OFF) return undefined;
	return raw;
}

/** Merge a parsed config over the defaults; only present, valid fields apply. */
export function resolveRouterConfig(config: Qdiv0Config | undefined): ResolvedRouterConfig {
	const router = config?.router;
	if (!router) return { ...DEFAULT_ROUTER_CONFIG };
	return {
		policy: router.policy ?? DEFAULT_ROUTER_CONFIG.policy,
		deciderProvider: router.decider?.provider ?? DEFAULT_ROUTER_CONFIG.deciderProvider,
		deciderModel: router.decider?.model,
		complexModel: router.routing?.complex ?? DEFAULT_ROUTER_CONFIG.complexModel,
		standardModel: router.routing?.standard ?? DEFAULT_ROUTER_CONFIG.standardModel,
		classifyTimeoutMs: router.classifyTimeoutMs ?? DEFAULT_ROUTER_CONFIG.classifyTimeoutMs,
	};
}

/**
 * Candidate paths in resolution order: every ancestor of the workspace root
 * (workspace first, then upward to the filesystem root), then pi's agent dir.
 * The first existing file wins.
 */
export function configSearchPaths(workspaceRoot: string, agentDir: string | undefined): string[] {
	const paths: string[] = [];
	let current = resolve(workspaceRoot);
	// Walk up to the filesystem root, workspace first.
	for (;;) {
		paths.push(join(current, QDIV0_CONFIG_FILE));
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	if (agentDir && isAbsolute(agentDir)) paths.push(join(agentDir, QDIV0_CONFIG_FILE));
	return paths;
}

/**
 * Read the first `pi-qdiv0-config.json` on the search path. Missing file →
 * undefined (defaults). Unparsable JSON → undefined plus a warning (the
 * router never blocks startup over its own config).
 */
export function loadQdiv0Config(
	workspaceRoot: string,
	agentDir?: string,
): { config: Qdiv0Config | undefined; path?: string; warning?: string } {
	for (const candidate of configSearchPaths(workspaceRoot, agentDir)) {
		if (!existsSync(candidate)) continue;
		try {
			return {
				config: parseQdiv0Config(readFileSync(candidate, "utf8")),
				path: candidate,
			};
		} catch (error) {
			return {
				config: undefined,
				path: candidate,
				warning: `[pi-qdiv0-unlimited] ${QDIV0_CONFIG_FILE} at ${candidate} could not be read (${error instanceof Error ? error.message : String(error)}); using defaults`,
			};
		}
	}
	return { config: undefined };
}
