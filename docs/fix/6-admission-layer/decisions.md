# Decisions — issue #6 (in-process admission layer)

## D-6-01 — default mode is `shadow`

Issue #6 leaves `QDIV0_ADMISSION_MODE`'s default "pendiente de decidir" with
two candidates: `off` (safe, zero risk) and `shadow` (data from day one
without risk, "recomendado"). The unit picks the recommended `shadow` default:
it never waits or alters a request outcome, it only counts the exact window
and writes bounded local evidence, which is what calibrates the real RPM
threshold and answers the 53 dead-429 `x-should-retry` gap. `off` remains an
explicit, test-pinned passthrough (no wrapper work, no sidecar rows), and
`/qdiv0-settings admission off` persists it.

## D-6-02 — RPM default 60, calibrated by shadow evidence

The issue names ~60 rpm per key as the transient throttle face and leaves the
numeric threshold to shadow measurement. `DEFAULT_ADMISSION_RPM = 60` ships as
the documented provisional default; every shadow decision row records
`window_count_60s` and `rpm`, so the measured threshold can be chosen without
touching wire behaviour. Env/config overrides are honoured, invalid values
fail loud.

## D-6-03 — classification defaults to throttle and stores the text

S13 asks for deterministic classification by headers (`Retry-After`,
`rate_limit-*` IETF) and gateway text, with unknown treated as throttle "en
shadow pero su texto se registra para calibrarlo". `classifyRateLimit` checks
explicit quota/credit/billing headers and quota wording first, then throttle
headers/wording, and defaults to `throttle` with `classified_by: "default"`,
recording a bounded `message_excerpt` (never the whole body) plus
`error_type`/`error_code`, `x_should_retry`, retry-after values and the
classification source.

## D-6-04 — timeout wording avoids pi-ai's retryable vocabulary

`admission_timeout` is the required sidecar classification token, but pi-ai's
`RETRYABLE_PROVIDER_ERROR_PATTERN` matches `timeout`. The thrown error's
message therefore uses the marker `withheld by QDivZero admission` and never
contains `timeout`, `timed out`, `rate limit`, `too many requests`, or status
digits; `AdmissionTimeoutError.errorType` and the response-row `error_type`
carry `admission_timeout`, and the marker maps back to that type in
`http-attempts.ts`. This keeps the failure terminal and zero-fetch, as A-4
requires.

## D-6-05 — attempt-tap field is additive

Issue #6 contract 4 requires `admission_wait_ms` in the #49 attempt record.
The field is added to `HttpAttemptRecord` (0 when admission did not wait),
production attempts always emit it, and the existing key-list pin plus the two
debug-report fixture helpers gain the field. No other issue #49 expectation
changes. The admission wrapper attaches the measured wait to the fetch init
through a shared symbol read by the tap, so the attempt's `started_at` is the
post-wait send time and the wait is separately visible.

## D-6-06 — admission sidecar also carries enforce decisions/timeouts

The issue names the sidecar `qdiv0-admission-shadow.jsonl` for shadow. Enforce
needs a visible timeout record (no fetch attempt exists to carry it), so the
same bounded sidecar records `mode: "enforce"` decision/timeout rows and
`rate_limited` observations. `/qdiv0-debug` embeds window-filtered rows as
`admission_shadow.jsonl` only when the sidecar has rows; the no-admission
artifact file set stays unchanged so existing pinned layouts hold.

## Test corpus changes

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/issue-6-admission.test.ts | P1 | 2026-12-20 | execute-phase | New RED-first acceptance corpus for issue #6 (admission layer): config fail-loud/defaults/off switch, throttle/quota classification, shadow counting + 429 evidence, enforce FIFO wait/timeout/queue-full, Retry-After feedback, attempt-tap admission_wait_ms + timeout response classification, factory wiring, settings admission and /qdiv0-debug visibility. Written before any src/ change; no existing assertion touched.
justification | test/issue-49-http-attempts.test.ts | P3 | 2026-12-20 | execute-phase | Additive issue #6 contract 4: the pinned attempt-record key list gains `admission_wait_ms` (the field the issue requires in the #49 attempt record); no assertion relaxed.
justification | test/issue-49-debug-report.test.ts | P3 | 2026-12-20 | execute-phase | Fixture-only: the typed HttpAttemptRecord helper gains `admission_wait_ms: 0` for the additive issue #6 field; expectations unchanged.
justification | test/issue-67-debug-report-indexing.test.ts | P3 | 2026-12-20 | execute-phase | Fixture-only: the typed HttpAttemptRecord helper gains `admission_wait_ms: 0` for the additive issue #6 field; expectations unchanged.
```

## Test corpus changes (test-budget pass, owner request 2026-12-20 "Can we fix test budget?… Fix it")

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/issue-49-http-attempts.test.ts | P4 | 2026-12-20 | execute-phase | Owner-ordered test-budget fix (2026-12-20, "Look for redundancy… Fix it"): timing-only rescale of the never-closing-body reproducer — it now pays a 50 ms QDIV0_ERROR_BODY_READ_TIMEOUT_MS (the env's documented test-only use) instead of the full 2 000 ms production default. Same hang-path, zero-fetch and null-field assertions; no assertion relaxed, no test removed.
justification | test/issue-78-stream-idle-guard.test.ts | P4 | 2026-12-20 | execute-phase | Owner-ordered test-budget fix (2026-12-20, part 2): timing-only rescale — idle-guard windows/sleeps 60→30, 120→40, 150→75, 80→40 ms, keeping every gap 2–3× above timer jitter and below its window, so the fired/not-fired behaviours assert identically. No assertion relaxed, no test removed.
```
