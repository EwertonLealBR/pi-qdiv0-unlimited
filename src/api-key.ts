import { readStoredCredential } from "@earendil-works/pi-coding-agent";

/**
 * QDivZero API key resolution — shared across every surface (provider auth,
 * /qdiv0-usage, /qdiv0-debug).
 *
 * Strategy: pi's stored credential (auth.json) wins → env var fallback.
 * Never logs or embeds the key beyond the Authorization header.
 */

/** The QDivZero API key env var used everywhere. */
export const QDIV0_API_KEY_ENV = "QDIV0_API_KEY";
/** QDivZero provider id used for stored-credential lookup. */
const QDIV0_PROVIDER_ID = "qdiv0";

/**
 * Resolve the QDivZero API key through pi's stored credential (auth.json).
 * Reads synchronously via `readStoredCredential("qdiv0")` — the factory-time
 * ExtensionAPI has NO modelRegistry; stored credentials must be resolved at
 * load time through the coding-agent API.
 *
 * Guards the credential shape: only accepts `{ type: "api_key", key: "..." }`
 * with a non-empty string key. Wraps in try/catch → undefined on any error.
 */
export function resolveStoredQdiv0ApiKey(): string | undefined {
	try {
		const credential = readStoredCredential(QDIV0_PROVIDER_ID);
		if (
			credential != null &&
			typeof credential === "object" &&
			"type" in credential &&
			credential.type === "api_key" &&
			"key" in credential &&
			typeof credential.key === "string" &&
			credential.key.length > 0
		) {
			return credential.key;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/** Resolve the key: stored credential first, then the env var. */
export function resolveQdiv0ApiKey(registryKey: string | undefined): string | undefined {
	if (registryKey) return registryKey;
	return process.env[QDIV0_API_KEY_ENV] || undefined;
}

/**
 * Attempt to resolve the API key through pi's model registry.
 * Catches any error and returns undefined so the caller can fall back to env.
 */
export async function tryResolveQdiv0ApiKeyViaRegistry(
	modelRegistry: { getApiKeyForProvider(provider: string): Promise<string | undefined> } | undefined,
): Promise<string | undefined> {
	try {
		return await modelRegistry?.getApiKeyForProvider(QDIV0_PROVIDER_ID);
	} catch {
		// Registry unavailable — caller falls back to env.
		return undefined;
	}
}
