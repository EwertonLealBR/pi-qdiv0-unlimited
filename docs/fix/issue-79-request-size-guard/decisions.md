# Decisions — issue #79 (request-size guard, the deterministic-503 wedge)

The unit applies the owner's diagnosed fix: QDivZero's gateway answers oversized
`/chat/completions` payloads with a deterministic HTTP 503 (Valendra HTML page,
measured 2026-12-10) that pi-ai's `retryProviderRequest` retries forever. The
guard measures the serialized request and fails fast with a terminal,
non-retryable error before any byte leaves the process.

## Path protection records

`test/issue-79-request-size-guard.test.ts` is a new protected path
(`**/*.test.*`), authored RED-first before any implementation.

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/issue-79-request-size-guard.test.ts | P1 | 2026-12-10 | execute-phase | The unit's acceptance suite (RED-first, failed on the unmodified tree because src/request-size-guard.ts did not exist): threshold constants and env override, terminal-error wording against every pi-ai 1.9.0 retryable/overflow pattern, fail-fast with zero fetch calls, spillover integrity and pointer contract, the Valendra-503 anti-freeze scenario, sidecar error_type propagation, debug-report size_limit class, record-shape pinning and no-content/no-credential contract. Written before any src/ change; no existing assertion touched.
approval | test/issue-79-request-size-guard.test.ts | P1 | 2026-12-10 | human-owner | Owner instruction 2026-12-10 ("continue the task") authorizes implementing the diagnosed request-size guard with tests first, per the repo's test-first rule.
justification | test/issue-44-qdiv0-debug-interval.test.ts | P1 | 2026-12-10 | execute-phase | Issue #79 S-class extension: the B2 frozen-failure assertions gain the new "size_limit" error class in the exhaustive byClass shapes (schema grew; fixture data unchanged — zeros added, never relaxed). Recorded per the issue-49 S19/S23 precedent for schema-growth adjustments.
```

## D-79-01 — The guard throws; it never rewrites the payload

The owner's Fix 2 is mandatory and Fix 3 is advisory, so the guard ALWAYS fails
fast when the payload exceeds the limit — the spill happens BEFORE the throw
(content preserved, path carried in the error and in `pointerMessage`), but the
turn ends terminal either way. A "spill and retry with the pointer payload"
behavior was rejected: it would change the request without the model seeing the
error, and the mandatory zero-fetch contract would break on any residual
oversize. The pointer message exists so a follow-up turn (or the user) can
re-include the content in bounded pieces.

## D-79-02 — The error wording is terminal by pattern-non-match

Verified against pi-ai 1.9.0's pattern lists: `RETRYABLE_PROVIDER_ERROR_PATTERN`
(matching would spin the retry chain — the owner's 200×50 config amplifies it),
the `retry delay` phrasing of `validateServerRetryDelayMs`, and every
`isContextOverflow` OVERFLOW_PATTERN (matching would send pi into
compaction-retry). No status number appears in the message (the pattern matches
bare 5xx codes and `formatProviderError` prepends statuses); byte counts are
contiguous digit runs and the spill label collapses every 3+ digit run, so the
path can never read as a retryable status. The suite pins all of this against
the real imported patterns.

## D-79-03 — Measurement rides `onPayload`, after sanitizer + platform features

The guard wraps the same hook pi-ai calls with the final request params right
before `retryProviderRequest` (`openai-completions.js:127`), measuring with the
sidecar's own `Buffer.byteLength(JSON.stringify(payload))`. In the factory
composition it sits OUTSIDE `withQdiv0PlatformFeatures(wrapApiForStrictSanitization(...))`
so the measured bytes are the wire bytes (platform tool extensions included) and
INSIDE `withHttpAttemptCapture` so a size-limit turn stays attributable in the
sidecar (the response record gains `error_type: "request_size_limit"` from the
terminal message, since no fetch — and therefore no stream error chunk — ever
happened). The suite pins the composition order by source inspection.

## D-79-04 — Spill: one dominant user message, hashed name, tmp-free

Only a single user TEXT message whose bytes are ≥ half the limit is spilled —
the only case where preserving one message verbatim plausibly explains the
oversize. The file is `<workspace>/.qdiv0/spill/<label>-<sha256[0..10]>.log`
(gitignored), written with flag "wx" so a repeat spill of the same content
reuses the file; an unwritable dir degrades to a pointer without a path (never
blocks the fail-fast). The session id rides the stream options' `sessionId`
(pi-ai forwards it for cache routing) or the factory's `spillDir` option; the
label sanitizes non-word chars and collapses 3+ digit runs (D-79-02).

## D-79-05 — Suite-budget measurement (issue #77 gate)

`bun test` measured interleaved (with-guard ↔ baseline) while the host's load
average swung between 2 and 10: at load ≈ 2–3 the baseline runs 2.8–3.0 s and
the tree with the guard 2.9–3.2 s (27 new tests, including the mandated 6 MB
fail-fast case, +0.2 s). Every run above 5 s coincided with load 5–10, where
the baseline alone measures 4.4–5.0 s. The budget gate (`≤ 5 s without
exceptional load`) holds for this change; the big-text payloads are memoized
and the oversize fixtures sit just over the limit where the contract allows, so
the guard's own serialization cost stays one pass.
