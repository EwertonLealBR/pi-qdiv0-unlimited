/**
 * MANUAL_OVERRIDES — the catalog's single source of capability data.
 *
 * `scripts/generate-models.ts` reads this table and emits
 * `scripts/models.generated.ts`; nothing else describes a QDivZero chat model at
 * build time. There is no upstream mirror (models.dev or pi-ai provider data):
 * QDivZero publishes no machine-readable capability feed, so every value here
 * traces to a live measurement or to QDivZero's own docs.
 *
 * The catalog covers the **unlimited tier** — the five `unlimited:*` ids that
 * a QDivZero membership serves at zero AI Credits under fair use
 * (https://qdiv0.com/en/docs/unlimited/, checked 2026-12-09). The `public:` and
 * `subscription:` tiers keep working through pi's own `models.json` mechanism;
 * they are not this package's catalog because their billing and limits belong
 * to the credit pool, which `GET /v1/billing/subscriptions/credits` reports and
 * `/qdiv0-usage` renders — not to a static snapshot.
 *
 * The runtime layer adds what only the live gateway can say: `GET /v1/models`
 * reports `context_length` and `capabilities` per row (measured 2026-12-09:
 * 43 rows, keys `id`, `object`, `created`, `owned_by`, `context_length`,
 * `capabilities`), and `src/fetch-models.ts` applies them over this snapshot —
 * so a limit QDivZero changes tomorrow reaches users before any package update.
 * Everything `/v1/models` does not report (modalities, reasoning, the effort
 * ladder, the max-tokens ceiling, mid-conversation system messages) lives here.
 *
 * Provenance rules (mirrors AGENTS.md):
 * - `note` is REQUIRED and must state where the value was confirmed (URL
 *   and/or who confirmed it, plus the date) — and, when the value contradicts
 *   a public source, that source and its value, so the entry can be
 *   re-verified later.
 * - Never guess a number. The generator fails when a field is missing instead
 *   of inventing one.
 *
 * An entry may also act as a pin — a value a public source already agrees
 * with, kept so an upstream change cannot silently drop a confirmed
 * capability. A pin's note must say it is a pin; never present it as a
 * divergence.
 */

export interface ManualModelOverride {
	/** Display name. */
	name?: string;
	/** Whether the model reasons (pi shows thinking levels). */
	reasoning?: boolean;
	/** pi-representable input modalities. */
	input?: ("text" | "image")[];
	/** Per-token cost (USD/Mtok). QDivZero bills AI Credits from a pool, never per-token USD, and the unlimited tier costs 0 credits — so 0 on every catalog model (measured, see the credits probe in each note). */
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	/** Context window (tokens). */
	contextWindow?: number;
	/** Max output tokens. */
	maxTokens?: number;
	/** Reasoning effort values the gateway accepts for this model. Measured per level, never inferred from a sibling model. */
	reasoningEffortValues?: string[];
	/**
	 * Mapping from pi-ai's user-facing thinking levels to model-specific effort
	 * strings. `off` supplies the effort value that disables reasoning
	 * (QDivZero: `"none"`). A `null` entry EXCLUDES a pi-ai level from the
	 * selector (pi-ai drops levels whose map entry is null) — used for
	 * `minimal`, which QDivZero rejects with HTTP 400 on the Qwen/Fusion
	 * models (measured 2026-12-09). `xhigh`/`max` are opt-in in pi-ai and need
	 * their own non-null entry.
	 */
	thinkingLevelMap?: Partial<Record<string, string | null>>;
	/**
	 * Compat max-tokens request field override, applied over QDIV0_COMPAT.
	 * The default for every QDivZero model is the classic `max_tokens` field
	 * (measured 2026-12-09: the console's own request body uses `max_tokens`,
	 * and `max_tokens: 64` with `reasoning_effort: high` bounded reasoning plus
	 * answer at `completion_tokens: 64` — the field bounds the TOTAL).
	 */
	maxTokensField?: "max_tokens" | "max_completion_tokens";
	/**
	 * Per-model `compat.supportsMidConvoSystemMessages` pin, applied over
	 * QDIV0_COMPAT. The catalog default is `true` — a mid-conversation system
	 * message is sent in place instead of being folded into the leading prompt.
	 * Measured 2026-12-09: a `system` message mid-conversation answers HTTP 200
	 * on the unlimited tier, so the default holds for every catalog model and
	 * no entry pins `false` today.
	 */
	midConvoSystemMessages?: boolean;
	/** Required provenance note; emitted verbatim onto the generated entry. */
	note: string;
}

/**
 * Reasoning effort values are NOT a separate table: every model declares its own
 * `reasoningEffortValues` (and `thinkingLevelMap`) inside MANUAL_OVERRIDES below,
 * next to the provenance note that justifies the list. QDivZero publishes no
 * per-model effort ladder, so each list is a MEASUREMENT: one request per level
 * (`none|minimal|low|medium|high|xhigh|max`), recording HTTP status and
 * `usage.completion_tokens_details.reasoning_tokens` (probe: /tmp/qdiv0-probe/ladder.ts, 2026-12-09).
 *
 * `off` is the load-bearing level: pi maps `reasoning: "off"` to
 * `reasoningEffort: undefined`, and pi-ai only emits `reasoning_effort` when the
 * map supplies a value — QDivZero understands `"none"` as "no reasoning"
 * (measured: 0 reasoning tokens at `none` on every reasoning model), so every
 * reasoning model maps `off → "none"`.
 *
 * `xhigh` and `max` need an entry of their own. pi-ai treats both as OPT-IN:
 * `getSupportedThinkingLevels()` only lists them when the map carries a non-null
 * entry. Without it pi clamps a requested `max` down to `high` and the gateway
 * never sees it, even though QDivZero accepts it.
 */

/**
 * Shared provenance fragments, spelled out in every note so each generated
 * entry stays self-contained (the notes are the audit trail).
 */
const MEASURED_2026_12_09 =
	"measured live against https://api.qdiv0.com/v1 with the maintainer's key on 2026-12-09 (probe scripts in /tmp/qdiv0-probe, reproduced by hand per the AGENTS.md probing procedure)";

/** Detail notes for the generated catalog (MODEL_DETAIL_NOTES), one per catalog model. */
export const MODEL_DETAIL_NOTES: Record<string, string> = {};

export const MANUAL_OVERRIDES: Record<string, ManualModelOverride> = {
	"unlimited:qwen/qwen-3.8-27b": {
		name: "Qwen 3.8 27B",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 262_144,
		maxTokens: 262_144,
		reasoningEffortValues: ["none", "low", "medium", "high", "xhigh"],
		thinkingLevelMap: { off: "none", minimal: null, xhigh: "xhigh" },
		note:
			"Unlimited-tier Qwen 3.8 27B (https://qdiv0.com/en/docs/unlimited/, checked 2026-12-09). " +
			`contextWindow 262144 from the live GET /v1/models row (context_length), ${MEASURED_2026_12_09}. ` +
			"maxTokens 262144 MEASURED: max_tokens 65536/131072/262144 all answered HTTP 200 (the ceiling was not probed higher; 262144 is the largest verified value and equals the context window). " +
			"max_tokens bounds reasoning PLUS answer (measured: max_tokens 64 with reasoning_effort high → finish_reason length, completion_tokens 64, empty content). " +
			"Effort ladder MEASURED: none→0 reasoning tokens, low/medium/high/xhigh all reasoned (102–147), minimal and max → HTTP 400 'GPU selection or capacity is unavailable.' — so minimal is excluded (null map entry) and max is not offered. " +
			"input text+image MEASURED: a 1×1 red PNG as an image_url data URL made the model answer 'Rojo'. " +
			"reasoning true: reasoning tokens measured at every level except none. cost 0: the unlimited tier bills no AI Credits (GET /v1/billing/subscriptions/credits lists this id with 0 cost, membership fair use).",
	},

	"unlimited:qwen/qwen3.6-35b": {
		name: "Qwen3.6 35B",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 256_000,
		maxTokens: 262_144,
		reasoningEffortValues: ["none", "low", "medium", "high", "xhigh"],
		thinkingLevelMap: { off: "none", minimal: null, xhigh: "xhigh" },
		note:
			"Unlimited-tier Qwen3.6 35B (https://qdiv0.com/en/docs/unlimited/, checked 2026-12-09). " +
			`contextWindow 256000 from the live GET /v1/models row (context_length — note the gateway's own 256000, not the 262144 the sibling Qwen models report), ${MEASURED_2026_12_09}. ` +
			"maxTokens 262144 MEASURED: answered HTTP 200 like every other unlimited model. " +
			"Effort ladder MEASURED: none→0 reasoning tokens, low/medium/high/xhigh reasoned (92–202), minimal and max → HTTP 400 'GPU selection or capacity is unavailable.' — minimal excluded, max not offered. " +
			"input text+image MEASURED: red-PNG probe answered 'Rojo'. " +
			"cost 0: unlimited tier, no AI Credits (GET /v1/billing/subscriptions/credits).",
	},

	"unlimited:qwen/qwen4-35b": {
		name: "Qwen4 35B-A3B",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 262_144,
		maxTokens: 262_144,
		reasoningEffortValues: ["none", "low", "medium", "high", "xhigh"],
		thinkingLevelMap: { off: "none", minimal: null, xhigh: "xhigh" },
		note:
			"Unlimited-tier Qwen4 35B-A3B — the credits endpoint names it 'Qwen4 35B-A3B' " +
			"(GET /v1/billing/subscriptions/credits, 2026-12-09). " +
			`contextWindow 262144 from the live GET /v1/models row (context_length), ${MEASURED_2026_12_09}. ` +
			"maxTokens 262144 MEASURED: answered HTTP 200. " +
			"Effort ladder MEASURED: none→0 reasoning tokens, low/medium/high/xhigh reasoned (102–145), minimal and max → HTTP 400 'GPU selection or capacity is unavailable.' — minimal excluded, max not offered. " +
			"input text+image MEASURED: red-PNG probe answered 'Rojo'. " +
			"cost 0: unlimited tier, no AI Credits.",
	},

	"unlimited:fusion": {
		name: "Fusion",
		reasoning: false,
		input: ["text", "image"],
		contextWindow: 262_144,
		maxTokens: 262_144,
		note:
			"Unlimited-tier Fusion (https://qdiv0.com/en/docs/unlimited/, checked 2026-12-09). " +
			`contextWindow 262144 from the live GET /v1/models row (context_length), ${MEASURED_2026_12_09}. ` +
			"maxTokens 262144 MEASURED: answered HTTP 200. " +
			"reasoning FALSE — MEASURED: the gateway accepts reasoning_effort (none/low/high/xhigh and no parameter at all) but reports 0 reasoning tokens at every level, so the model does not reason and pi gets only the 'off' level; no effort ladder and no thinkingLevelMap are declared (nothing to send: pi-ai emits no reasoning_effort for a non-reasoning model without a map). " +
			"input text+image MEASURED: red-PNG probe answered 'Rojo'. " +
			"cost 0: unlimited tier, no AI Credits.",
	},

	"unlimited:z.ai/glm-5.3-flash": {
		name: "GLM 5.3 Flash",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 262_144,
		reasoningEffortValues: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
		thinkingLevelMap: { off: "none", xhigh: "xhigh", max: "max" },
		note:
			"Unlimited-tier GLM 5.3 Flash (Pro membership; https://qdiv0.com/en/docs/unlimited/, checked 2026-12-09 — the Unlimited Pro plan adds it). " +
			`contextWindow 1000000 from the live GET /v1/models row (context_length), ${MEASURED_2026_12_09}; the live row also carries the 'vision' capability. ` +
			"maxTokens 262144 MEASURED: answered HTTP 200. " +
			"Effort ladder MEASURED: the FULL ladder none|minimal|low|medium|high|xhigh|max answers HTTP 200 (none and minimal → 0 reasoning tokens, default → 245, xhigh/max → 227 reasoning tokens) — the only unlimited model that accepts minimal and max, so all seven levels are declared and xhigh/max carry their opt-in entries. " +
			"input text+image MEASURED: red-PNG probe answered 'Rojo'. " +
			"cost 0: unlimited tier, no AI Credits.",
	},
};

/** Chat models with a detail note — derived so tests assert the same keys the generator sees. */
export const DETAILED_MODELS: Record<string, ManualModelOverride> = Object.fromEntries(
	Object.entries(MANUAL_OVERRIDES).filter(([id]) => MODEL_DETAIL_NOTES[id] !== undefined),
);