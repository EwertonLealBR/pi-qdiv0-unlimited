# Issue #6 — admission layer in-process: cola de espera ante el throttle por minuto (429 burst), shadow + enforce, solo-QDiv0, nunca ocultar errores

https://github.com/gtrabanco/pi-qdiv0-unlimited/issues/6

Baseline: `main` @ `93fe5d1` (tree clean, package version 1.10.4). Baseline
gates on that commit, run in the foreground: `bun test` → **801 pass / 0 fail /
5322 expect / 68 files** (5.97 s); `bun run check` → 0 type errors; `bun run
typecheck` → exit 0 (PE-001).

## Specs

Requirements, verbatim from issue #6, in the order the issue states them.

**S1 — the live instruction.**
> Apply to this repository: issue #6

**S2 — the issue title.**
> admission layer in-process: cola de espera ante el throttle por minuto (429 burst), shadow + enforce, solo-QDiv0, nunca ocultar errores

**S3 — motivation measured with the sidecars.**
> ## Motivación (medida con nuestros propios sidecars)
>
> Análisis de `qdiv0-http-attempts.jsonl` del usuario (2026-12-17 → 2026-12-19, 22.967 requests):
>
> - 100 requests vieron un 429 (0,43 %); **53 murieron definitivos** sin reintento de pi-ai; 47 se recuperaron en el intento 2.
> - **No es concurrencia**: p50 = 0 peticiones en vuelo al iniciar el intento, máx 2-3.
> - **Es burst por minuto**: los 429 llegan con p50 = 48 y p90 = 63 POSTs en la ventana de 60 s previa; el pico real del tráfico fue 70/min.
> - `deepseek-v4-flash` concentra 151/153 de los 429.
> - Hueco abierto: 53 requests con 429 no registraron reintento de pi-ai (los otros 47 sí, `attempt_n: 2`). No sabemos aún con qué criterio el gateway marcó cuáles merecían `x-should-retry` — la fase shadow debe responderlo.

**S4 — what is proposed.**
> ## Qué se propone
>
> Un **admission layer in-process** en la frontera del provider (no un proxy externo): una ventana deslizante exacta por fingerprint de API key + cola de espera acotada que pospone el throttle por minuto en vez de morir con 429. Inspirado en [`Javi3Code/jai-inference`](https://github.com/Javi3Code/jai-inference) (rate-limiter-adapter R2/R5/R6/R10 + qdiv0-provider; crédito en el footer del README — Obligatorio).

**S5 — where it lives.**
> ### Dónde vive
>
> `src/admission.ts` (nuevo) + wiring en `src/provider-factory.ts` dentro de la cadena de wrappers existente (attempt tap #49 → anomaly capture #35 → **[NUEVO: admission]** → overflow #3/#18 → mid-convo repair #58 → reasoning-only guard #63/#73 → sanitizer #52/#89).

**S6 — contract 1: postpone, never hide.**
> 1. **La admisión solo retrasa, jamás altera el desenlace.** Si aun colando por nuestra cola el gateway responde 429, llega al caller *exactamente como hoy*: sidecars completos en `qdiv0-http-attempts.jsonl`, anomalías, `/qdiv0-debug`, feedback al proveedor remote. Cero reintentos ocultos adicionales.

**S7 — contract 2: multi-key out of scope.**
> 2. **Multi-key / rotación de credenciales: FUERA de alcance** — rotar para enmascarar un 429 oculta el error de la cuenta original, que el gateway debería poder medir y oír. La decisión del owner lo cierra (2026-12-20).

**S8 — contract 3: throttle vs quota split.**
> 3. **Distinción por texto/headers entre throttle y cuota YA EN SHADOW**: solo el throttle por minuto (Retry-After transitorio) es candidato a espera; los 429 de cuota/agotamiento pasan al momento, intactos y visibles (decisión del owner, 2026-12-20).

**S9 — contract 4: every wait is evidence.**
> 4. **Toda espera queda registrada**: `admission_wait_ms` en el registro del intento (#49). Una espera sin evidencia sería otra forma de ocultar.

**S10 — contract 5: fail-loud config.**
> 5. **Fail-loud** en env vars mal puestas (disciplina audit #8 ya del repo); off-switch explícito.

**S11 — contract 6: QDivZero-only scope.**
> 6. **Alcance solo-QDiv0**: el wrapper solo actúa en los modelos registrados por este provider. No se empaqueta como paquete externo genérico (decisión del owner: un paquete externo funcionaría con todos los proveedores pero aquí no tiene sentido).

**S12 — the two 429 faces.**
> ### Doble cara del 429 (a distinguir)
>
> - **Throttle por minuto** (~60 rpm por API key, transitorio, Retry-After corto): candidato a espera en cola.
> - **Cuota/agotamiento** (mensual/credits, pi-ai lo clasifica no-reintentable): pasa al momento, visible.

**S13 — deterministic classification.**
> Clasificación determinista por cabeceras (`Retry-After`, `rate_limit-*` de IETF si aparecen) y por el texto del mensaje del gateway; lo que no se pueda clasificar con seguridad se trata como throttle (a esperar) en shadow pero su texto se registra para calibrarlo.

**S14 — phase 1 shadow.**
> ### Fase 1 — shadow (cero cambio de comportamiento)
>
> - Cada POST suma a la ventana por fingerprint; en shadow NO se espera: se computa si habría esperado, cuántos ms, y se registra en el sidecar.
> - Con cada 429 real recibido, clasificarlo (throttle vs cuota) y registrar si la no-espera fue la decisión correcta.
> - Sirve para: calibrar el umbral real (¿60 rpm confirmado?), medir cuántos de los 53 muertos la cola los habría salvado, y entender el criterio del gateway con `x-should-retry`.
> - Nuevo sidecar acotado reutilizando `src/jsonl-sink.ts` (#77): p. ej. `qdiv0-admission-shadow.jsonl`.

**S15 — phase 2 enforce.**
> ### Fase 2 — enforce (opt-in tras validar datos de shadow)
>
> - La cola activa: espera acotada (`QDIV0_ADMISSION_MAX_WAIT_MS`, default propuesto 30 s) con orden de llegada FIFO; expira → error ANTES de gastar la petición (clasificado `admission_timeout`, visible en sidecars y /qdiv0-debug, nunca convertido en 429.gateway falsos).
> - Re-atribución honesta del Retry-After: si el gateway aún responde 429 con la cola activa, su Retry-After alimenta la ventana — feedback medido, no inventado.

**S16 — configuration table.**
> ## Configuración (borrador, fail-loud)
>
> | Variable / setting | Default (a decidir) | Semántica |
> | --- | --- | --- |
> | `QDIV0_ADMISSION_MODE` / `/qdiv0-settings admission` | **pendiente de decidir** — candidatos: `off` (seguro, cero riesgo) vs `shadow` (datos desde día uno sin riesgo, recomendado) | `off \| shadow \| enforce` |
> | `QDIV0_ADMISSION_RPM` | (la medición de shadow fija el real) | Umbral por fingerprint de key |
> | `QDIV0_ADMISSION_MAX_WAIT_MS` | 30000 | Tope de espera en cola (solo enforce) |
> | `QDIV0_ADMISSION_MAX_QUEUED` | 32 | Tope de encolados simultáneos (solo enforce) |

**S17 — evidence and regression.**
> ## Evidencia y regresión
>
> - Suite RED primero: `test/issue-<n>-admission.test.ts` (admitir, esperar y salir, expirar por timeout, clasificación throttle/cuota por texto y headers, shadow solo-cuenta, off-switch, interacción con el tap #49).
> - README dual (EN/ES) + **crédito a jai-inference en el footer** (obligatorio).
> - Cambioset correspondiente.

**S18 — out of scope.**
> ## Fuera de alcance
>
> - Rotación / pool de credenciales (multi-key) — enmascararía errores que el gateway debería ver.
> - Semáforo de concurrencia por slots (medido: no es nuestro problema) — si algún día lo hace falta sería otra unidad.
> - Un paquete externo genérico para otros proveedores.

### Assumptions (stated, not requested)

- **A-1** (implements S16's pending default decision): mode defaults to
  `shadow` — the issue marks it "recomendado" and it changes no request
  outcome; `off` stays the explicit off-switch (`QDIV0_ADMISSION_MODE=off`
  or `/qdiv0-settings admission off`).
- **A-2** (implements S16's pending RPM default): `DEFAULT_ADMISSION_RPM = 60`
  — the only threshold the issue names ("~60 rpm por API key", "¿60 rpm
  confirmado?"). Shadow rows record the real 60 s window counts so the
  threshold can be recalibrated without changing the wire behaviour.
- **A-3**: the admission wrapper owns a per-key fingerprint state (SHA-256
  truncated hash, never the key) with an exact 60 s sliding window of admitted
  POST timestamps. Enforce waits FIFO until a slot opens or the bounded wait
  expires; queue depth is capped by `QDIV0_ADMISSION_MAX_QUEUED`.
- **A-4**: on enforce timeout or full queue the request is withheld before any
  fetch call. The thrown error carries a non-retryable wording (verified
  against pi-ai's pattern lists) and maps to `error_type: "admission_timeout"`
  in the attempt response sidecar; a synthetic 429 is never fabricated.
- **A-5**: a real 429 throttle response in enforce feeds its measured
  `Retry-After` (parsed from `retry-after-ms` / `retry-after`, and IETF
  `ratelimit-reset` when present) into the key's `blockedUntil`; a quota 429
  does not block the queue and reaches the caller intact.
- **A-6**: `/qdiv0-settings admission off|shadow|enforce` persists
  `admission.mode` in `pi-qdiv0-config.json`; env vars remain fail-loud and
  win over the file.
- **A-7**: the phase-1 sidecar keeps the issue's example name
  `qdiv0-admission-shadow.jsonl`; enforce decisions/timeouts are recorded in
  the same bounded sidecar with `mode: "enforce"`, and `/qdiv0-debug` embeds
  window-filtered rows as `admission_shadow.jsonl` only when rows exist (the
  no-admission artifact keeps the existing file set byte-identical).
- **A-8**: the existing issue #49 attempt shape gains `admission_wait_ms`
  (0 when admission did not wait); the pinned shape test and fixture helpers
  are updated for that additive field only.

## Acceptance criteria

- **C1** (S10, S16): `off` is a true passthrough (no wait, no sidecar row);
  invalid `QDIV0_ADMISSION_MODE`, `QDIV0_ADMISSION_RPM`,
  `QDIV0_ADMISSION_MAX_WAIT_MS`, `QDIV0_ADMISSION_MAX_QUEUED` throw a loud
  configuration error; defaults are `shadow / 60 rpm / 30000 ms / 32`.
  Check: `config & off-switch` group in `test/issue-6-admission.test.ts`.
- **C2** (S8, S12, S13): 429 classification is deterministic by headers and
  gateway text; quota wording/headers classify `quota`, throttle wording
  classifies `throttle`, and an unknown body defaults to `throttle` while its
  bounded text is recorded. Check: `classification` group.
- **C3** (S14): shadow never waits, counts each POST in the exact per-key
  60 s window, computes `would_wait`/`would_wait_ms` and appends one bounded
  JSONL row per POST. Check: `shadow` group.
- **C4** (S14): every real 429 in shadow is classified and recorded with
  `non_wait_correct`, `x_should_retry`, retry-after and body text evidence.
  Check: `shadow 429` group.
- **C5** (S15): enforce admits immediately under RPM and waits FIFO when the
  window is full; after waiting below the cap the request proceeds with
  `admission_wait_ms` equal to the measured wait. Check: `enforce` group.
- **C6** (S15, A-4): exceeding `maxWaitMs` or a full queue throws
  `AdmissionTimeoutError` (`error_type: admission_timeout`) BEFORE the inner
  fetch is called; wording matches no pi-ai retryable/overflow pattern; the
  timeout row is written to the admission sidecar and the response row carries
  `error_type: "admission_timeout"`. Check: `timeout` group.
- **C7** (S6): a 429 that still arrives under enforce reaches the caller
  untouched, records full attempt evidence, adds no hidden retry, and a quota
  429 bypasses the queue. Check: `enforce 429` group.
- **C8** (S15, A-5): a throttle 429's measured Retry-After delays the next
  request in enforce; the delay is evidence-driven (no header → no invented
  block). Check: `Retry-After feedback` group.
- **C9** (S9): the #49 attempt row carries `admission_wait_ms`; wired through
  the provider wrapper the wait is recorded on the attempt row and the
  attempt's start timestamp is the post-wait send time. Check: `attempt tap`
  group plus updated shape pin.
- **C10** (S5, S11): `createQdiv0CompatibleProvider` wires `withAdmission`
  in the wrapper chain between cache-anomaly capture and over-context
  classification; the wrapper only acts inside this provider's API. Check:
  `factory wiring` group in the new suite and `test/provider-factory.test.ts`.
- **C11** (S16, A-6): `/qdiv0-settings admission <mode>` writes
  `admission.mode` in the resolved config and the admission resolver reads
  it (env still overrides); existing platform settings keep working. Check:
  `settings admission` group in the new suite plus
  `test/qdiv0-settings-command.test.ts`.
- **C12** (S15, A-7): `/qdiv0-debug` reads the admission sidecar, embeds
  window-filtered rows as `admission_shadow.jsonl` and reports admission
  summary/timeout counts in metadata/preview; no admission rows → existing
  artifact file set unchanged. Check: `debug report` group.
- **C13** (S17): README.md/README.es.md mirrors document the feature, env
  table, settings key, architecture source map, sidecar and the mandatory
  `Javi3Code/jai-inference` credit in the footer; heading parity holds;
  package version stays 1.10.4 with one changeset fragment for issue #6.
  Check: heading parity test, `rg` docs checks, changeset file exists.
- **C14** (S1, S17): deterministic gates stay green with no network; `bun
  test` passes (existing suites included) and `bun run typecheck` exits 0.
  Check: foreground runs recorded in the evidence receipts.

## Risk tier

Computed, not chosen (`ceremony tier classify --paths src/admission.ts,
src/provider-factory.ts, src/http-attempts.ts, src/debug-report.ts,
src/qdiv0-config.ts, src/settings-command.ts, src/index.ts,
test/issue-6-admission.test.ts, test/issue-49-http-attempts.test.ts,
test/issue-49-debug-report.test.ts, test/issue-67-debug-report-indexing.test.ts,
README.md, README.es.md, .changesets/2026-12-20-feature-b6adf158.md,
docs/fix/6-admission-layer/SPEC.md`):

```json
{
  "contract": "risk-tier-verdict@1",
  "tier": "standard",
  "reason": "11 path(s) carry executable content: src/admission.ts, src/debug-report.ts, src/http-attempts.ts, …",
  "reason_kind": "executable-content",
  "task_size": {
    "understood": true,
    "contained_risk": "contained",
    "resumable_from_diff": true,
    "ceremony": "unit-doc",
    "verification": "gates"
  },
  "signals": [],
  "paths": {
    "changed": [
      "src/admission.ts",
      "src/provider-factory.ts",
      "src/http-attempts.ts",
      "src/debug-report.ts",
      "src/qdiv0-config.ts",
      "src/settings-command.ts",
      "src/index.ts",
      "test/issue-6-admission.test.ts",
      "test/issue-49-http-attempts.test.ts",
      "test/issue-49-debug-report.test.ts",
      "test/issue-67-debug-report-indexing.test.ts",
      "README.md",
      "README.es.md",
      ".changesets/2026-12-20-feature-b6adf158.md",
      "docs/fix/6-admission-layer/SPEC.md"
    ],
    "escalating": [
      "src/admission.ts",
      "src/debug-report.ts",
      "src/http-attempts.ts",
      "src/index.ts",
      "src/provider-factory.ts",
      "src/qdiv0-config.ts",
      "src/settings-command.ts",
      "test/issue-49-debug-report.test.ts",
      "test/issue-49-http-attempts.test.ts",
      "test/issue-6-admission.test.ts",
      "test/issue-67-debug-report-indexing.test.ts"
    ],
    "inert": [
      ".changesets/2026-12-20-feature-b6adf158.md",
      "README.es.md",
      "README.md",
      "docs/fix/6-admission-layer/SPEC.md"
    ]
  }
}
```

## Impact

- **New module** `src/admission.ts`: `withAdmission(api, options)` plus config
  resolver, fingerprint, 429 classifier, timeout error, bounded sidecar
  reader/writer. No other provider implementation is changed.
- **Wrapper chain** `src/provider-factory.ts`: admission sits after
  cache-anomaly capture and before over-context classification, inside the
  HTTP attempt tap so an enforcement timeout produces a response row (with
  `error_type: admission_timeout`) and zero attempt rows.
- **Attempt record** `src/http-attempts.ts`: additive `admission_wait_ms`
  field read from the admission metadata attached to the fetch init; the
  response row recognizes the admission-timeout marker.
- **Evidence** `src/debug-report.ts`: reads `qdiv0-admission-shadow.jsonl`,
  carries window-filtered rows as `admission_shadow.jsonl` when present and
  adds admission summary counts; existing artifact shape is unchanged when no
  admission rows exist.
- **Config** `src/qdiv0-config.ts`, `src/settings-command.ts`:
  `admission.mode` parse/resolve and `/qdiv0-settings admission <mode>`.
- **Docs**: both README mirrors (features, commands, env table, architecture,
  footer credit) and one `.changesets/` fragment; package.json version is
  untouched.

## Non-goals

- Credential rotation / key pooling (S7, S18).
- Concurrency semaphore by slots (S18; the measured concurrency was not the
  cause).
- A generic standalone provider package (S11, S18).
- Hiding or rewriting any gateway 429 response (S6).
- Live network probing: all evidence is local/synthetic, the network guard
  stays armed.

## Applicable tests

- `test/issue-6-admission.test.ts` — new RED-first acceptance corpus
  (C1–C12).
- `test/issue-49-http-attempts.test.ts` — additive `admission_wait_ms` shape
  pin (C9).
- `test/issue-49-debug-report.test.ts`, `test/issue-67-debug-report-indexing.test.ts`
  — fixture helpers gain the additive field (C9), no expectation relaxed.
- `test/qdiv0-settings-command.test.ts`, `test/qdiv0-config.test.ts`,
  `test/provider-factory.test.ts` — existing contracts stay green (C10, C11).
- `test/issue-72-readme-heading-parity.test.ts` — README mirror structure
  (C13).

## Tasks

- **P1** — Red corpus: `test/issue-6-admission.test.ts` covering config
  fail-loud/off-switch, classification, shadow counting + 429 evidence,
  enforce FIFO wait + timeout + max-queued, Retry-After feedback, attempt-tap
  wait field, factory wiring, settings and debug report (O17). Pour the
  additive fixture updates in place only after the new behavior exists.
- **P2** — Implement `src/admission.ts` (config, fingerprint, classifier,
  sliding-window shadow/enforce queue, timeout error, sidecar sink) and wire
  it into `src/provider-factory.ts` (O1–O10, O15).
- **P3** — Integrate evidence and config surfaces: `admission_wait_ms` in
  `src/http-attempts.ts`, admission reads/summary in `src/debug-report.ts`,
  config parse + `/qdiv0-settings admission` (O7, O11, O12).
- **P4** — Documentation, changeset, gates and ledger close: README EN/ES
  with jai-inference credit, changeset fragment, full gates, differential
  against `93fe5d1` for untouched provider paths (O13, O14, O16).

## Log

- 2026-12-20 16:30 — unit cut; planning ledgers frozen (15 PE rows, 17
  obligations), baseline gates recorded (`bun test` 801 pass / 0 fail / 5322
  expect / 68 files in 5.97 s; `bun run check` clean; `bun run typecheck` exit
  0 at `93fe5d1`) — next: P1 RED corpus.
- 2026-12-20 16:36 — P1 RED corpus written before any `src/` change →
  evidence: `bun test test/issue-6-admission.test.ts` on the unmodified tree:
  0 pass / 1 fail / 1 error — `Cannot find module '../src/admission.ts'` —
  next: implement the admission module and wiring.
- 2026-12-20 16:44 — P2/P3 implementation: `src/admission.ts` (config
  fail-loud, fingerprint, deterministic 429 classifier, shadow window +
  bounded sidecar, enforce FIFO queue + timeout, Retry-After window feedback,
  attempt metadata), factory wiring, `admission_wait_ms` in the #49 attempt
  row, `/qdiv0-settings admission` and `/qdiv0-debug` admission
  rows/summary → evidence: `bun test test/issue-6-admission.test.ts` 33
  pass / 0 fail / 125 expect; `bun run check` no type errors in 125 files —
  next: docs, changeset and full gates.
- 2026-12-20 16:50 — P4 documentation in the same change: README.md and
  README.es.md feature row, commands, env table, architecture map and
  `Javi3Code/jai-inference` footer credit; changeset
  `.changesets/2026-12-20-feature-b6adf158.md`; package version stays 1.10.4
  → evidence: heading parity empty diff; both mirrors credit count 1; version
  printed `1.10.4` — next: gates, differential and owner handoff.
- 2026-12-20 16:53 — gates and differential run in the foreground → evidence:
  `bun test` 834 pass / 0 fail / 5447 expect / 69 files in 6.73 s (a later
  re-run under host load average 9.61 from concurrent repositories measured
  834/0 in 9.28 s; own test file 33 pass / 0 fail in 0.70 s); `bun run check`
  no type errors in 125 files; `bun run fmt:check` all 133 files formatted;
  `bun run typecheck` exit 0; differential probe base `93fe5d1` vs head with
  `QDIV0_ADMISSION_MODE=off`: identical outcome/body/attempts (normalizing
  timestamp/uuid/latency and the additive `admission_wait_ms` field) with zero
  admission rows.

### Evidence receipts

| obligation | validator (foreground, 2026-12-20) | observed |
| :--- | :--- | :--- |
| O1 | `bun test test/issue-6-admission.test.ts` | exits 0 — 33 pass / 0 fail / 125 expect; `config & off-switch` asserts defaults `shadow/60/30000/32`, every malformed env throws `AdmissionConfigError`, off is the same api object and writes no row |
| O2 | same suite | `classification`: header throttle, quota headers, quota text, throttle text, unknown→throttle with bounded excerpt, retry-after-ms/HTTP-date parsing all pass |
| O3 | same suite | `shadow`: per-key isolation, exact window expiry at 999/1000 ms, `would_wait`/`would_wait_ms`, zero wait, one decision row per POST |
| O4 | same suite | `shadow 429`: throttle row `non_wait_correct: false` when would-wait, quota row `non_wait_correct: true`, x-should-retry/retry-after/message recorded |
| O5 | same suite | `enforce`: immediate admit, FIFO m1→m2→m3, waited_ms 100, queue full refuses m3 immediately, queued m2 exits at its slot |
| O6 | same suite + `http-attempts` response row | `timeout`: zero fetch for withheld request, `AdmissionTimeoutError.errorType = admission_timeout`, message has no `timeout`/retryable/overflow match, timeout sidecar row, response row `error_type: admission_timeout` with 0 attempts |
| O7 | `bun test test/issue-6-admission.test.ts test/issue-49-http-attempts.test.ts` | attempt rows show `admission_wait_ms` 0 then 100 and second `started_at` = post-wait time; #49 shape pin includes additive field |
| O8 | new suite | `Retry-After feedback`: throttle 429 delays next request 2000 ms; quota 429 with retry-after 30 does not block; throttle without header invents no block; real 429 response untouched with one fetch |
| O9 | new suite | `enforce 429` + `factory wiring`: no hidden retry, same response status/headers, provider stream path records admission decisions |
| O10 | new suite | `sidecar`: 5 records + maxLines 3 keeps m3–m5; unwritable path warns once and does not throw; reader skips corrupt/incomplete rows |
| O11 | new suite + `test/issue-49-debug-report.test.ts` + `test/issue-67-debug-report-indexing.test.ts` | `admission_shadow.jsonl` embedded with 3 window-filtered rows, old row excluded, summary decisions 2/timeouts 1/rate_limited 1/throttle 1/quota 0, preview line present; no rows → file set unchanged |
| O12 | new suite + `test/qdiv0-settings-command.test.ts` + `test/qdiv0-config.test.ts` | `admission.mode` parse/prune; `writeSetting admission enforce` persists while preserving router/platform; resolver reads file and env overrides; invalid value refused |
| O13 | RG/docs checks + heading parity | empty heading diff; `rg -c` credit 1 in each mirror; admission feature row present in both; version `1.10.4` |
| O14 | changeset file + `test/release-changesets.test.ts` | `.changesets/2026-12-20-feature-b6adf158.md` type feature issue 6; full gates green; version untouched |
| O15 | new suite + `test/provider-factory.test.ts` + `test/extension-load.test.ts` | factory group: two real provider turns produce two shadow decisions (second would-wait true) and two attempt rows with `admission_wait_ms` 0; existing factory/extension tests pass |
| O16 | `bun test`; `bun run check`; `bun run fmt:check`; `bun run typecheck` | 834 pass / 0 fail / 5447 expect / 69 files (6.73 s clean run; 9.28 s under host load 9.61); check no type errors in 125 files; fmt all 133 formatted; typecheck exit 0 |
| O17 | `bun test test/issue-6-admission.test.ts` RED then GREEN | RED on baseline: 0 pass / 1 fail / 1 error (`Cannot find module '../src/admission.ts'`); GREEN after P2–P3: 33 pass / 0 fail / 125 expect |
