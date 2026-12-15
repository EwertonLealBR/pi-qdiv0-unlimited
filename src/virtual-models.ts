/**
 * Short model ids for the QDivZero unlimited tier.
 *
 * The wire ids carry their tier and vendor segment (`unlimited:z.ai/glm-5.3-flash`),
 * which is what the gateway routes on — but that string is painful to select and
 * type. Pi's virtual models (pi >= 0.99) solve this without touching the wire:
 * a virtual catalog entry with a short id routes every request to the physical
 * catalog model, and pi records the selection as the virtual entry while the
 * assistant messages name the physical model that answered.
 *
 * ```
 * qdiv0/glm-5.3-flash   →  unlimited:z.ai/glm-5.3-flash
 * qdiv0/glm-5.3         →  subscription:z.ai/glm-5.3
 * qdiv0/qwen-3.8-27b    →  unlimited:qwen/qwen-3.8-27b
 * qdiv0/qwen3.6-35b     →  unlimited:qwen/qwen3.6-35b
 * qdiv0/qwen4-35b       →  unlimited:qwen/qwen4-35b
 * qdiv0/fusion          →  unlimited:fusion
 * ```
 *
 * The route is a 1:1 sticky-free mapping: no router state, no cross-model
 * routing, no virtual-to-virtual hops. Limits and the thinking ladder shown in
 * the selector come from the generated catalog entry (the same measured data the
 * physical model carries), so the selector never offers a level the gateway
 * rejects (`minimal` is excluded on the Qwen models, `xhigh`/`max` appear only
 * where the map declares them).
 *
 * Registration is idempotent: a previous virtual model under the same
 * provider+id is unregistered first, so `/reload` does not duplicate entries.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	QDIV0_GENERATED_MODELS,
	toModel,
	baselineModels,
	type CatalogSource,
	type GeneratedModelEntry,
} from "./fetch-models.ts";
import { isPiWebHost } from "./pi-web-host.ts";
import { QDIV0_API_KEY_ENV } from "./api-key.ts";

/** Virtual (short) id → physical catalog id. The physical id is what the wire carries. */
export const QDIV0_VIRTUAL_MODEL_IDS: Readonly<Record<string, string>> = {
	"qwen-3.8-27b": "unlimited:qwen/qwen-3.8-27b",
	"qwen3.6-35b": "unlimited:qwen/qwen3.6-35b",
	"qwen4-35b": "unlimited:qwen/qwen4-35b",
	fusion: "unlimited:fusion",
	"glm-5.3-flash": "unlimited:z.ai/glm-5.3-flash",
	"glm-5.3": "subscription:z.ai/glm-5.3",
	"deepseek-v4.1-flash": "subscription:deepseek/deepseek-v4.1-flash",
	"deepseek-v4-flash-0731": "subscription:deepseek/deepseek-v4-flash-0731",
	"deepseek-v4.1-flash-1017": "subscription:deepseek/deepseek-v4.1-flash-1017",
	"kimi-k3": "subscription:moonshotai/kimi-k3",
	"kimi-k3.1-pro": "subscription:moonshotai/kimi-k3.1-pro",
	"gpt-6.1-sol": "subscription:openai/gpt-6.1-sol",
	"gpt-6.1-terra": "subscription:openai/gpt-6.1-terra",
	"gpt-6-astra": "subscription:openai/gpt-6-astra",
	"gpt-6-luna": "subscription:openai/gpt-6-luna",
	"ergo-1.0": "subscription:amazon/ergo-1.0",
} as const;

/** The generated entry behind a physical id, or undefined when the catalog lacks it. */
function catalogEntry(physicalId: string): GeneratedModelEntry | undefined {
	return QDIV0_GENERATED_MODELS.find((entry) => entry.id === physicalId);
}

/** The short id that maps to a physical id, or undefined when none does. */
export function aliasIdOf(physicalId: string): string | undefined {
	for (const [shortId, mapped] of Object.entries(QDIV0_VIRTUAL_MODEL_IDS)) {
		if (mapped === physicalId) return shortId;
	}
	return undefined;
}

/**
 * Short ids a PI WEB host can serve without virtual models (jmfederico/pi-web#549):
 * each mapped physical catalog entry re-served under its short id as a plain
 * provider model — a 1:1 alias, so the wire keeps the physical gateway id while
 * selection shows the short form. A physical id missing from the generated
 * catalog never yields an alias (the catalog decides what exists).
 *
 * The wire rewrite itself lives in the provider factory: pi-ai builds the
 * payload from the selected row's id, so the strict sanitizer maps the alias
 * row's short id back to its physical twin (`wireModelId`) before the request
 * leaves — the gateway answers short-id requests with empty 200s (measured
 * 2026-12-15), so the short form must never reach it.
 */
export function qdiv0AliasModels(source: CatalogSource): Model<"openai-completions">[] {
	const aliases: Model<"openai-completions">[] = [];
	for (const physicalId of Object.values(QDIV0_VIRTUAL_MODEL_IDS)) {
		const entry = catalogEntry(physicalId);
		// Classifier entries (the decider) are not chat models and never get a
		// selection alias: the router resolves the physical id itself.
		if (!entry || entry.type === "classifier") continue;
		const aliasId = aliasIdOf(physicalId);
		if (!aliasId) continue;
		const physical = toModel(entry, source);
		aliases.push({
			...physical,
			id: aliasId,
			name: `${entry.name} (unlimited)`,
		});
	}
	return aliases;
}

/**
 * Register the short model ids for one provider, choosing the mechanism the
 * host supports:
 *
 * - PI WEB host → nothing to register here: the daemon rejects virtual-model
 *   registration by policy (jmfederico/pi-web#549), and the alias rows are
 *   served by the provider factory through its `shortIdAliases` option — a
 *   second `registerProvider` pass would replace the native provider and
 *   discard the served-set pipeline. A one-line warning explains the state.
 * - Any other host → pi virtual models when the build offers them; a build
 *   without the API warns and registers nothing.
 *
 * Returns the number of short ids made available (0 on PI WEB; the provider
 * factory serves the same ids there).
 */
export function registerQdiv0VirtualModels(pi: ExtensionAPI, source: CatalogSource): number {
	if (isPiWebHost()) {
		console.warn(
			"[pi-qdiv0-unlimited] PI WEB host: virtual models are unsupported here — short ids are served " +
				"as provider alias models (shortIdAliases) instead.",
		);
		return 0;
	}

	if (typeof pi.registerVirtualModel !== "function") {
		console.warn(
			"[pi-qdiv0-unlimited] this pi build has no registerVirtualModel — short model ids are unavailable; " +
				"select the full ids (e.g. unlimited:z.ai/glm-5.3-flash) instead.",
		);
		return 0;
	}

	let registered = 0;
	for (const [shortId, physicalId] of Object.entries(QDIV0_VIRTUAL_MODEL_IDS)) {
		const entry = catalogEntry(physicalId);
		if (!entry) continue; // catalog drift: never register a virtual model without its physical twin

		const physical = toModel(entry, source);
		const thinkingLevels = getSupportedThinkingLevels(physical);

		try {
			pi.unregisterVirtualModel(source.providerId, shortId);
		} catch {
			// Not previously registered — the common case.
		}

		pi.registerVirtualModel({
			provider: source.providerId,
			id: shortId,
			name: `${entry.name} (unlimited)`,
			thinkingLevels,
			contextWindow: entry.contextWindow,
			maxTokens: entry.maxTokens,
			input: [...entry.input],
			route(request, ctx) {
				const model = ctx.modelRegistry.find(source.providerId, physicalId);
				if (!model) {
					throw new Error(
						`[pi-qdiv0-unlimited] virtual model "${shortId}" cannot route: physical model ` +
							`"${physicalId}" is not in the ${source.providerId} catalog (tier unavailable for this key?).`,
					);
				}
				return { model, thinkingLevel: request.thinkingLevel };
			},
		});
		registered += 1;
	}
	return registered;
}