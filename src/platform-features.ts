/**
 * QDivZero platform features: server-side tools and paranoid mode.
 *
 * QDivZero's gateway accepts two request-level capabilities that the stock
 * had (both reverse-engineered from the platform console and verified live on
 * 2026-12-09):
 *
 * 1. **Platform tools** — a `tools` entry the gateway resolves server-side:
 *    - `{ type: "web_search" }` — measured: the gateway recognises the type
 *      (the prompt grew by ~170 tokens: the server-side tool definition is
 *      injected) and the console sends exactly this shape.
 *    - `{ type: "flexible_vector_database_search", vector_database, top_k,
 *      allow_write, description }` — the Retrieval (vector database) tool the
 *      console posts; requires a pre-created vector database in the account
 *      (the UI errors with "Selecciona una base de Retrieval" otherwise).
 *
 *    Both are OFF by default — injecting a tool the account cannot serve would
 *    spend a request on a guaranteed 400. Environment gates:
 *    - `QDIV0_WEB_SEARCH=1` — append `{ type: "web_search" }`.
 *    - `QDIV0_VECTOR_DB=<slug>` — append the retrieval tool for that database.
 *    - `QDIV0_VECTOR_TOP_K=<n>` (optional, positive integer).
 *    - `QDIV0_VECTOR_ALLOW_WRITE=1` (optional) — let the model write to the DB.
 *    - `QDIV0_VECTOR_DESCRIPTION=<text>` (optional) — tool description hint.
 *
 * 2. **Paranoid mode** — request headers the platform console sends
 *    (`x-paranoid: true` plus `x-paranoid-mode: mask` for synthetic data or
 *    `redacted` to hide content; both verified live on 2026-12-09, HTTP 200).
 *    Gate: `QDIV0_PARANOID=mask|redacted`.
 *
 * Injection happens on the request path, never the wire silently:
 * - tools are appended in an `onPayload` hook INSIDE the strict sanitizer
 *   (the sanitizer sees the pre-injection payload; the platform tool types are
 *   gateway extensions the strict OpenAI schema would otherwise strip);
 * - headers ride pi-ai's `StreamOptions.headers`, which the OpenAI client
 *   merges over its defaults.
 *
 * The env is re-read per request (cheap string reads), so a toggle applies
 * without restarting pi.
 */

import type { ProviderStreams } from "@earendil-works/pi-ai";
import { isObject } from "./value-utils.ts";

/** Paranoid-mode values the platform console sends (measured 2026-12-09). */
export type Qdiv0ParanoidMode = "mask" | "redacted";

/** The gateway tool entry shapes (measured from the console's own requests). */
export interface PlatformTool {
	type: "web_search" | "flexible_vector_database_search";
	vector_database?: string;
	top_k?: number;
	allow_write?: boolean;
	description?: string;
}

/** Resolved platform-tool configuration for one request. */
export interface PlatformToolConfig {
	tools: PlatformTool[];
}

function parsePositiveInt(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const n = Number.parseInt(value, 10);
	return Number.isInteger(n) && n > 0 ? n : undefined;
}

function isTruthy(value: string | undefined): boolean {
	if (!value) return false;
	return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

/**
 * Resolve the platform tools the environment asks for. An empty array means
 * "no platform tools" — the default.
 */
export function resolvePlatformToolConfig(env: Record<string, string | undefined> = process.env): PlatformToolConfig {
	const tools: PlatformTool[] = [];
	if (isTruthy(env.QDIV0_WEB_SEARCH)) {
		tools.push({ type: "web_search" });
	}
	const vectorDb = env.QDIV0_VECTOR_DB?.trim();
	if (vectorDb) {
		const tool: PlatformTool = { type: "flexible_vector_database_search", vector_database: vectorDb };
		const topK = parsePositiveInt(env.QDIV0_VECTOR_TOP_K);
		if (topK !== undefined) tool.top_k = topK;
		if (isTruthy(env.QDIV0_VECTOR_ALLOW_WRITE)) tool.allow_write = true;
		const description = env.QDIV0_VECTOR_DESCRIPTION?.trim();
		if (description) tool.description = description;
		tools.push(tool);
	}
	return { tools };
}

/**
 * Resolve the paranoid-mode headers the environment asks for. `undefined`
 * means "off" (no headers are sent). An unrecognised value is ignored — the
 * gateway only documents `mask` and `redacted`.
 */
export function resolveParanoidHeaders(env: Record<string, string | undefined> = process.env): Record<string, string> | undefined {
	const mode = env.QDIV0_PARANOID?.trim().toLowerCase();
	if (mode !== "mask" && mode !== "redacted") return undefined;
	return { "x-paranoid": "true", "x-paranoid-mode": mode };
}

/**
 * Append the platform tools to an outgoing request payload, de-duplicated by
 * type (+ database for retrieval tools). The payload is pi-ai's request params
 * object; a missing `tools` array is created. Returns the payload unchanged
 * when there is nothing to append.
 */
export function appendPlatformTools(payload: unknown, config: PlatformToolConfig): unknown {
	if (config.tools.length === 0 || !isObject(payload)) return payload;
	const existing = Array.isArray((payload as Record<string, unknown>).tools)
		? ((payload as Record<string, unknown>).tools as unknown[])
		: [];
	const missing = config.tools.filter(
		(tool) =>
			!existing.some(
				(entry) =>
					isObject(entry) &&
					(entry as Record<string, unknown>).type === tool.type &&
					(tool.vector_database === undefined ||
						(entry as Record<string, unknown>).vector_database === tool.vector_database),
			),
	);
	if (missing.length === 0) return payload;
	return { ...(payload as Record<string, unknown>), tools: [...existing, ...missing] };
}

/**
 * Wrap a provider api so every request carries the platform tools and
 * paranoid-mode headers the environment enables. The wrapper only rewrites
 * `options` (headers + an `onPayload` chain); the stream itself is untouched.
 *
 * Place it INSIDE `wrapApiForStrictSanitization` in the factory chain: the
 * sanitizer's `onPayload` runs first (strict schema), then this appends the
 * gateway-extension tool types, then any caller-supplied hook.
 */
export function withQdiv0PlatformFeatures(api: ProviderStreams): ProviderStreams {
	const withFeatures = <TOptions extends object | undefined>(options: TOptions): TOptions => {
		const paranoidHeaders = resolveParanoidHeaders();
		const platformConfig = resolvePlatformToolConfig();
		const merged: Record<string, unknown> = { ...((options ?? {}) as Record<string, unknown>) };

		if (paranoidHeaders) {
			const existing = isObject(merged.headers) ? (merged.headers as Record<string, string>) : {};
			merged.headers = { ...existing, ...paranoidHeaders };
		}

		if (platformConfig.tools.length > 0) {
			const userOnPayload = merged.onPayload;
			merged.onPayload = async (payload: unknown, model: unknown) => {
				const withTools = appendPlatformTools(payload, platformConfig);
				if (typeof userOnPayload === "function") {
					const userResult = await (userOnPayload as (p: unknown, m: unknown) => unknown)(withTools, model);
					return userResult ?? withTools;
				}
				return withTools;
			};
		}

		return merged as TOptions;
	};

	return {
		...api,
		stream: (model, context, options) => api.stream(model, context, withFeatures(options)),
		streamSimple: (model, context, options) => api.streamSimple(model, context, withFeatures(options)),
	};
}