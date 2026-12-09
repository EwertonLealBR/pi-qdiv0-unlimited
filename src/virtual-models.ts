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
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { QDIV0_GENERATED_MODELS, toModel, type CatalogSource, type GeneratedModelEntry } from "./fetch-models.ts";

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

/**
 * Register the short-id virtual models for one provider. Returns the number
 * registered (0 when pi is too old for virtual models or the catalog is empty).
 */
export function registerQdiv0VirtualModels(pi: ExtensionAPI, source: CatalogSource): number {
	if (typeof pi.registerVirtualModel !== "function") {
		console.warn(
			"[pi-qdiv0-provider] this pi build has no registerVirtualModel — short model ids are unavailable; " +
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
						`[pi-qdiv0-provider] virtual model "${shortId}" cannot route: physical model ` +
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