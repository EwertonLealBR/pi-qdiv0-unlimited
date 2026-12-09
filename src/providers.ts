/**
 * Provider registry for this package. Each entry is registered through the
 * shared factory in src/provider-factory.ts — adding a provider is one entry
 * here (plus catalog data), never a second implementation file.
 */

import type { OpenAICompatibleProviderConfig } from "./provider-factory.ts";

/**
 * QDivZero — https://qdiv0.com — OpenAI-compatible API gateway (api.qdiv0.com).
 *
 * Base URL and env var confirmed against the live gateway and QDivZero's
 * docs (https://qdiv0.com/en/docs/getting-started/quickstart/, checked
 * 2026-12-09). Compat is measured, not copied from a docs example: the
 * gateway takes the "system" role and the classic `max_tokens` field
 * (see QDIV0_COMPAT in scripts/generate-models.ts).
 */
export const QDIV0_PROVIDER: OpenAICompatibleProviderConfig = {
	id: "qdiv0",
	name: "QDivZero",
	baseUrl: "https://api.qdiv0.com/v1",
	envVars: ["QDIV0_API_KEY"],
};

/**
 * A second provider is one entry here (same shape as QDIV0_PROVIDER) plus its
 * catalog data — the shared factory covers it with zero new code, guarded by
 * the factory test that registers a second provider through the same path.
 * No unconfirmed endpoint is registered: fabricating a base URL or a
 * capability source is against this repo's rules.
 */
export const PROVIDERS: readonly OpenAICompatibleProviderConfig[] = [QDIV0_PROVIDER];
