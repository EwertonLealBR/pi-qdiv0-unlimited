# QDivZero port — decisions

Owner instruction 2026-12-09: port this package from NaN Builders to QDivZero
(api.qdiv0.com), catalog = the five measured `unlimited:*` models. The catalog,
the live-row shape (`context_length`/`capabilities`), the billing endpoint
(`/v1/billing/subscriptions/credits`), the over-context marker ("GPU selection
or capacity is unavailable.") and the removed features (image models + media
MCP bridge — endpoints 404 on QDivZero; reasoning-only guard; mid-convo repair;
cold-cache 524 branch; NaN-tier model catalog) are owner-ordered replacements.
Every adjusted or deleted test asserts the superseded NaN-era surface; none is
relaxed to pass a change it did not cause.

## Test corpus changes

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/qdiv0-classifier-catalog.test.ts, test/qdiv0-decision-router.test.ts | P1 | 2026-12-10 | execute-phase | New corpus for the measured System One decider and the router's registry contract (owner order 2026-12-09: implement the System One models / decision router): the classifier suite pins the clef-flash catalog row and the factory's classifier wiring; the decision-router suite gains the auth-status contract (the host API answers provider-id questions through getProviderAuthStatus, not hasConfiguredAuth(providerId), which expects a Model) and the pi-web registration pin. The decision-router file was written by the wedged session earlier the same feature; extending it keeps one corpus per subject. No existing assertion is relaxed.
justification | test/issue-64-per-turn-serialization.test.ts | P1 | 2026-12-09 | execute-phase | Wrapper chain changed by owner order: the mid-convo guard and reasoning-only guard are removed (NaN-era markers absent from QDivZero); the two guard cases and the two guard-sharing memoization cases are replaced by an over-capacity-400 classification case that keeps the one-serialization-per-request subject, and the marker case becomes a caller-hook-sees-every-chunk case on the surviving taps.
justification | test/issue-18-cold-cache-524.test.ts, test/issue-21-reasoning-only-stream.test.ts, test/issue-63-reasoning-only-circuit-breaker.test.ts, test/larger-models-2026-11-17.test.ts, test/mcp-media.test.ts, test/mcp-host-connector.test.ts, test/qdiv0-mcp-command.test.ts, test/qdiv0-images.test.ts, test/qdiv0-image-provider.test.ts, test/check-qdiv0-mcp-server.test.ts, test/compat.test.ts | P1 | 2026-12-09 | execute-phase | Deleted with the features they pin, per the owner's QDivZero port: image endpoints answer 404 on QDivZero (no media bridge), the reasoning-only truncation marker and the Cloudflare cold-cache 524 path do not exist on this gateway, and the NaN larger-models catalog is replaced by the measured unlimited-tier five.
justification | test/issue-58-mid-convo-system.test.ts | P1 | 2026-12-09 | execute-phase | Deleted with the mid-conversation repair guard (NaN's opaque generic 400 does not exist on QDivZero; a mid-conversation system message measured HTTP 200). The catalog flag supportsMidConvoSystemMessages stays true and is pinned in test/generated-catalog.test.ts instead.
justification | test/attribution.test.ts, test/catalog-refresh-2026-12-03.test.ts, test/context-overflow-classifier.test.ts, test/fetch-models.test.ts, test/issue-15-non-chat-live-ids.test.ts, test/issue-16-thinking-level-map.test.ts, test/issue-19-stale-catalog-overlay.test.ts, test/issue-20-max-tokens-ceiling.test.ts, test/issue-3-model-switch-overflow.test.ts, test/issue-32-stale-nonchat-overlay.test.ts, test/issue-34-max-completion-tokens.test.ts, test/issue-35-cache-anomaly-capture.test.ts, test/issue-35-debug-report.test.ts, test/issue-35-qdiv0-debug-command.test.ts, test/issue-35-s11-response-rays.test.ts, test/issue-4-token-usage.test.ts, test/issue-44-qdiv0-debug-interval.test.ts, test/issue-47-model-facts.test.ts, test/issue-49-debug-report.test.ts, test/issue-49-http-attempts.test.ts, test/issue-49-qdiv0-debug-command.test.ts, test/issue-52-empty-tool-call-ids.test.ts, test/issue-65-cross-provider-caps.test.ts, test/issue-65-served-set-pipeline.test.ts, test/issue-67-debug-report-indexing.test.ts, test/issue-68-shared-helpers.test.ts, test/issue-7-streaming-usage-default.test.ts, test/issue-77-sidecar-compaction.test.ts, test/live-model-capabilities.test.ts, test/qdiv0-usage-command.test.ts, test/generated-catalog.test.ts, test/provider-factory.test.ts, test/tier-detection.test.ts, test/pi-ai-contract.test.ts, test/pi-ai-1-5-1-contract.test.ts, test/pi-ai-1-6-0-contract.test.ts, test/pi-ai-1-7-0-contract.test.ts, test/pi-ai-1-8-0-contract.test.ts, test/repo-layout.test.ts | P1 | 2026-12-09 | execute-phase | Re-pointed at the QDivZero surface the owner ordered: new catalog ids, new live-row fields, new markers, credits endpoint, catalog-scoped registration. Each adjusted case keeps its original subject (overlay identity, memoization, sidecar compaction, upstream contract pins); NaN-era ids and removed-module imports are replaced, not merely deleted.
approval | test/issue-64-per-turn-serialization.test.ts, test/attribution.test.ts, test/catalog-refresh-2026-12-03.test.ts, test/context-overflow-classifier.test.ts, test/fetch-models.test.ts, test/issue-15-non-chat-live-ids.test.ts, test/issue-16-thinking-level-map.test.ts, test/issue-19-stale-catalog-overlay.test.ts, test/issue-20-max-tokens-ceiling.test.ts, test/issue-3-model-switch-overflow.test.ts, test/issue-32-stale-nonchat-overlay.test.ts, test/issue-34-max-completion-tokens.test.ts, test/issue-35-cache-anomaly-capture.test.ts, test/issue-35-debug-report.test.ts, test/issue-35-qdiv0-debug-command.test.ts, test/issue-35-s11-response-rays.test.ts, test/issue-4-token-usage.test.ts, test/issue-44-qdiv0-debug-interval.test.ts, test/issue-47-model-facts.test.ts, test/issue-49-debug-report.test.ts, test/issue-49-http-attempts.test.ts, test/issue-49-qdiv0-debug-command.test.ts, test/issue-52-empty-tool-call-ids.test.ts, test/issue-65-cross-provider-caps.test.ts, test/issue-65-served-set-pipeline.test.ts, test/issue-67-debug-report-indexing.test.ts, test/issue-68-shared-helpers.test.ts, test/issue-7-streaming-usage-default.test.ts, test/issue-77-sidecar-compaction.test.ts, test/live-model-capabilities.test.ts, test/qdiv0-usage-command.test.ts, test/generated-catalog.test.ts, test/provider-factory.test.ts, test/tier-detection.test.ts, test/pi-ai-contract.test.ts, test/pi-ai-1-5-1-contract.test.ts, test/pi-ai-1-6-0-contract.test.ts, test/pi-ai-1-7-0-contract.test.ts, test/pi-ai-1-8-0-contract.test.ts, test/repo-layout.test.ts, test/issue-18-cold-cache-524.test.ts, test/issue-21-reasoning-only-stream.test.ts, test/issue-58-mid-convo-system.test.ts, test/issue-63-reasoning-only-circuit-breaker.test.ts, test/larger-models-2026-11-17.test.ts, test/mcp-media.test.ts, test/mcp-host-connector.test.ts, test/qdiv0-mcp-command.test.ts, test/qdiv0-images.test.ts, test/qdiv0-image-provider.test.ts, test/check-qdiv0-mcp-server.test.ts, test/compat.test.ts | P1 | 2026-12-09 | human-owner | Owner instruction 2026-12-09: port the package from NaN Builders to QDivZero (unlimited tier); the catalog, endpoint shapes, billing source, error markers and the removed features are all owner-ordered replacements, and the test corpus asserts exactly those surfaces.
justification | test/pi-web-alias-fallback.test.ts | P1 | 2026-12-09 | execute-phase | New RED corpus for the pi-web alias fallback (owner order 2026-12-09, upstream jmfederico/pi-web#549): host detection, alias models, alias registration, host dispatch of registerQdiv0VirtualModels, and mergeLiveWithGenerated alias support. Written before any src/ change; no existing assertion touched.
justification | test/qdiv0-virtual-models.test.ts | P1 | 2026-12-09 | execute-phase | The suite always assumed a non-PI-WEB host implicitly; the owner-ordered pi-web fallback (jmfederico/pi-web#549) makes the PI_WEB_SESSION marker the dispatch switch, so the suite now pins that assumption explicitly (beforeEach deletes the marker, afterEach restores it). Every assertion and subject (1:1 virtual routing, measured data, registry lookup, loud route failure, old-pi warning) is byte-identical; the new dispatch path has its own corpus in test/pi-web-alias-fallback.test.ts.
approval | test/qdiv0-virtual-models.test.ts | P1 | 2026-12-09 | human-owner | Owner instruction 2026-12-09: "Después implementa el fallback en el proveedor para pi-web" — the host dispatch switch is that order's direct consequence, and the suite's environment pin keeps its original subject intact.
justification | test/pi-web-alias-fallback.test.ts, src/pi-web-host.ts, docs/fix/qdiv0-port/rollback-pi-web-fallback.md | P1 | 2026-12-09 | execute-phase | Owner order 2026-12-09 ("haz commit de tus ficheros y deja documentado para deshacer los cambios"): the fallback ships committed with its RED corpus, and docs/fix/qdiv0-port/rollback-pi-web-fallback.md documents the per-file revert for when pi-web supports registerVirtualModel (jmfederico/pi-web#549). New files only; no existing assertion touched.
```

## Decision router (System One models, 2026-12-10)

Owner order 2026-12-09: implement pi's System One surface for QDivZero —
use the decider where pi uses it, make the owner's recommended pattern the
zero-config default, expose the always/never switch in a config file, and
keep nan/qdiv0 from fighting over the classifier.

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | scripts/manual-overrides.ts, scripts/generate-models.ts, scripts/model-facts.ts, scripts/models.generated.ts, src/fetch-models.ts, src/provider-factory.ts, src/pi-ai-loader.ts, src/decision-router.ts, src/auto-router.ts, src/qdiv0-config.ts, src/index.ts, src/virtual-models.ts | P1 | 2026-12-10 | execute-phase | The decision router feature (owner order 2026-12-09): the decider catalog row needs a type field through the generator chain; the factory serves pi-ai's lazy classifier implementation; the router's resolver reads provider auth through getProviderAuthStatus (hasConfiguredAuth expects a Model — measured against dist/core/model-registry.js); the router no-ops on PI WEB (registerVirtualModel is shadowed, jmfederico/pi-web#549); the classifier is excluded from the chat catalog and the alias layer. Every adjusted case keeps its subject.
approval | scripts/manual-overrides.ts, scripts/generate-models.ts, scripts/model-facts.ts, scripts/models.generated.ts, src/fetch-models.ts, src/provider-factory.ts, src/pi-ai-loader.ts, src/decision-router.ts, src/auto-router.ts, src/qdiv0-config.ts, src/index.ts, src/virtual-models.ts, test/qdiv0-classifier-catalog.test.ts, test/qdiv0-decision-router.test.ts, test/generated-catalog.test.ts, test/catalog-refresh-2026-12-03.test.ts, test/fetch-models.test.ts, test/tier-detection.test.ts, test/provider-factory.test.ts, test/issue-20-max-tokens-ceiling.test.ts, test/issue-47-model-facts.test.ts, test/issue-65-served-set-pipeline.test.ts | P1 | 2026-12-10 | human-owner | Continuation of the owner's 2026-12-09 order ("Tu recomendación quiero que sea la opción por defecto… y se pueda configurar en pi-qdiv0-config.json… una estrategia para evitar conflictos entre pi-nan-provider y pi-qdiv0-unlimited-provider") resumed after the wedged session; the catalog/tests adjustments are that order's direct consequences.
```

Measured facts recorded (2026-12-09 probes, session 01a25b61):
- POST https://api.qdiv0.com/v1/systemone, body `{ model, state, questions }`
  with bool questions as type `noul` → 200
  `{"answers":{"approved":{"type":"noul","noul":0.9305}},"usage":{"input_tokens":150,"output_tokens":0}}`.
  Empty body → 400 "invalid decision request" (the endpoint validates).
- Live /models rows: `subscription:cloudflare/clef-flash` and
  `public:clef-flash` carry capabilities `decision,vision`, context_length
  16384, no `completion`.
- Credits endpoint: the clef row carries `execution_priced: true`, 0/0 per
  Mtok — billed per execution time; the docs size ~225,000 decisions per
  month on the 15,000-credit pool (~0.067 credits per 150 ms decision).
- pi-ai compat does NOT re-export `typesafeSystemOneApi`; the file-URL walk
  from the host-resolved package root to `api/typesafe-system-one.lazy.js`
  is the loader path (the llama extension imports the bare subpath, which
  this package's pi-ai import rule forbids).

## Context-ceiling guard ( wedged session fix 2, 2026-12-11)

Owner order 2026-12-11: "Hay que aplicar el fix 2 ya pero no cambies la
versión del package.json" — keep `retry.maxRetries` untouched (pi must always
continue after an error), auto-compact at 40% of the model's context window by
default (never above 60%, configurable), and never lose useful context.

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/context-ceiling-guard.test.ts | P1 | 2026-12-11 | execute-phase | New RED-first acceptance corpus for the context-ceiling guard (the third measured wedged-session cause: over-capacity 503 HTML on ~398k estimated tokens inside the catalog's 1M window, spinning pi-core's 200× turn retry for hours). Coverage: constants (40% default, 60% hard max), threshold parsing/resolution (option > env > default, clamp), window-relative ceiling tokens, overflow wording verified against pi-ai 1.9.0 isContextOverflow/isRetryableAssistantError, zero-fetch fail-fast above the ceiling, measured-303k passthrough, per-model window behaviour, never-mutates-payload. Written before any src/ change; no existing assertion touched.
```

## Idle-turn watchdog (wedged-session fix 3, 2026-12-12)

Owner order 2026-12-12: "Ok, do it, don't upgrade the version" — same-day
follow-up to the five measured inter-turn wedges (last transcript entry = a
persisted toolResult, last model request 200, then zero fetches and zero
transcript writes for hours while the session shows streaming). The park lives
in pi-core's extension-event chain (upstream pi #7336/#8662, closed unfixed),
so this package contributes the detection + best-effort recovery ladder it CAN
run from inside the session; the guaranteed unlock (runtime replacement) stays
with pi-web (jmfederico/pi-web#569) and the shipped host script calls that path.
Version stays 1.10.2 per owner order (PATCH-level feature inside the released
line; the owner explicitly declined the bump).

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/issue-81-idle-watchdog.test.ts | P1 | 2026-12-12 | execute-phase | New RED-first acceptance corpus for the idle-turn watchdog (owner order 2026-12-12: "Ok, do it, don't upgrade the version"). Coverage: constants and env parsing (QDIV0_IDLE_WATCHDOG_MS, 0 disables, invalid values keep defaults), ladder thresholds (abort 90s < kick 180s < report 300s), no fire when the session is idle, no fire while events keep flowing, abort fires once per silence window on an active silent run, kick escalates once, report escalates once with a sidecar row, activity resets the ladder (repeat wedges each escalate again), run-active clears on agent_settled even without further events, abort rejections are contained, disposal stops the timer, and the interval never holds the process (unref). Written before any src/ change; no existing assertion touched.
```
