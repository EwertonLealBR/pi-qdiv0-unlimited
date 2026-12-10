# Issue #79 — request-size guard (the deterministic-503 wedge)

## Verbatim request (frozen)

Owner, 2026-12-10 (chat, translated structure preserved):

- The QDivZero gateway answers oversized `/chat/completions` payloads with a
  deterministic HTTP 503 ("503 · Service unavailable | Valendra" HTML page).
  Measured with a repro script: 5.25 MB → 503 in ~5 s; 1.5–4.5 MB → 200.
- pi-ai's `retryProviderRequest` retries every 5xx, and the owner's settings
  amplify it (agent `retry.maxRetries: 200`, `baseDelayMs: 5000`; provider
  `maxRetries: 50`), so the session wedges on `isStreaming: true` for hours.
- Fix 1 (obligatorio): measure the FULL serialized request body (after strict
  sanitizer + platform extensions) and add a size guard to the wrapper
  composition in `src/provider-factory.ts`.
- Fix 2 (obligatorio): throw a dedicated `RequestSizeLimitError` BEFORE the
  request reaches the gateway; classified non-retryable so pi-ai does NOT
  retry it; record `error_type: "request_size_limit"` in the http-attempts
  sidecar.
- Fix 3 (recomendado): when the oversize comes from a user message, spill the
  text verbatim and expose the path in the error.
- Fix 4 (obligatorio): regression tests — 6 MB payload fails with
  `RequestSizeLimitError` and zero real fetch calls; `isRetryableAssistantError`
  returns false; spill integrity; anti-freeze smoke test with two mocked
  Valendra 503s.
- Threshold constant 4_500_000 with env override, following the
  `resolveTimeoutMs` pattern of `src/stream-idle-guard.ts`.

## Acceptance criteria

- `DEFAULT_QDIV0_MAX_REQUEST_BYTES` is 4_500_000; `QDIV0_MAX_REQUEST_BYTES_ENV`
  is `"QDIV0_MAX_REQUEST_BYTES"`; resolution order option → env (finite, ≥ 0)
  → default.
- `withRequestSizeGuard` wraps `onPayload` on both `stream` and `streamSimple`;
  an oversize payload throws `RequestSizeLimitError` with zero fetch calls.
- The terminal message is rejected by `isRetryableAssistantError` and by every
  `isContextOverflow` pattern (probed against pi-ai 1.9.0's pattern lists).
- A dominant user text message (≥ half the limit) is spilled verbatim before
  the throw; the error carries the path; the file name carries no 3+ digit run.
- The http-attempts response record carries `error_type: "request_size_limit"`
  for a zero-attempt size-limit turn; `/qdiv0-debug` classifies the message as
  `size_limit`.
- The composition in `src/provider-factory.ts` orders the guard outside the
  platform features and inside the attempt tap.
- `bun test` green, `bun run typecheck` clean.

## Scope notes

- The pi-ai-side fix (`retryProviderRequest` must not `await onErrorResponse`
  unboundedly) belongs to `@earendil-works/pi-ai`, NOT this repo. The
  extension-side guard makes the turn terminal before any retry helper runs.
- Smaller 503s (~1.35 MB) co-occur with high inflight counts and are NOT
  size-caused; the guard fires only on the byte condition, so those stay
  retryable as designed.
- The spill dir is gitignored (`.qdiv0/`); the default resolves from pi's
  workspace (`process.cwd()` for extensions).

## Evidence

| what | where |
| :--- | :--- |
| Acceptance suite (RED-first) | `test/issue-79-request-size-guard.test.ts` |
| Guard implementation | `src/request-size-guard.ts` |
| Composition wiring | `src/provider-factory.ts` (withRequestSizeGuard layer) |
| Sidecar signal | `src/http-attempts.ts` (terminal-message recognizer) |
| Report class | `src/debug-report.ts` (`size_limit`) |
| Measurements cited | owner's repro script + `~/.pi/agent/qdiv0-http-attempts.jsonl` (2026-12-10) |

## Log

- 2026-12-10: RED corpus written first (8 failing cases on the unmodified
  tree), then `src/request-size-guard.ts`, the factory wiring, the tap signal
  and the report class. Full suite green (669), typecheck clean.
- 2026-12-10: suite budget verified interleaved against the baseline across
  the host's load swings — +0.2 s at quiet load (2.9–3.2 s vs 2.8–3.0 s);
  D-79-05 in decisions.md.
