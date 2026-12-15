# Decisions — pi-web alias wire-model-id (the short-id leak on the wire)

The unit fixes the diagnosed 2026-12-15 failure: on a PI WEB host every model
except GLM answered the user with empty completions. PI WEB shadow-stubs
`registerVirtualModel` (jmfederico/pi-web#549), so the package serves the short
ids as plain provider alias rows (`shortIdAliases`). pi-ai builds the wire
payload from the SELECTED model's id (`openai-completions.js`: `model:
model.id`), so the gateway received the SHORT id — which QDivZero does not
serve. Measured against `~/.pi/agent/qdiv0-http-attempts.jsonl`: every request
carrying a short id answered HTTP 200 with `finish: "stop"` and ZERO usage
(`qwen4-35b` 2026-12-13; `deepseek-v4.1-flash-1017`, `kimi-k3.1-pro`
2026-12-15), while the same prompts on full physical ids answered normally.
GLM "worked" only because its sessions always carried the full id — no short-id
request was ever made for it.

## D-WIRE-01 — The wire carries the physical id; the selection keeps the short form

The strict sanitizer gains a `wireModelId` option and the factory passes the
alias map into `wrapApiForStrictSanitization`, so the payload's `model` field
is rewritten to the physical gateway id behind the selection. Rejected
alternatives: (a) serving the physical id as the alias row's `id` — that would
defeat the short-id UX the alias rows exist for; (b) rewriting inside
`qdiv0AliasModels` — the alias rows are catalog objects, not payload builders,
and the rewrite belongs at the single point where the wire payload is formed.
The attempt sidecar keeps attributing by the SELECTED (short) id (the tap reads
`model.id` at the stream boundary); the 1:1 map makes sidecar ↔ gateway
cross-referencing exact.

## Path protection records

`test/pi-web-alias-wire-id.test.ts` is a new protected path (`**/*.test.*`),
authored RED-first before any `src/` change.

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/pi-web-alias-wire-id.test.ts | P1 | 2026-12-15 | execute-phase | The unit's acceptance suite (RED-first, fails on the unmodified tree because SanitizerOptions.wireModelId does not exist): the short→physical rewrite for every catalogued alias, the untouched-when-absent control, the wrapper-level alias-map wiring, and end-to-end turns through the real pi-ai adapter against a mock gateway pinning that a PI WEB alias selection sends the physical id on the wire, that physical and bare-pi selections are untouched, and that the attempt sidecar still attributes by the selected short id. Written before any src/ change; no existing assertion touched.
```
## D-WIRE-02 — Owner retirement: the alias layer goes entirely (2026-12-15)

The owner ordered "deja solo los nombres originales, nada más" after the fix
landed: keep only the original names. The whole short-id mechanism is removed
rather than fixed-and-switched-off — `src/virtual-models.ts` (pi virtual-model
registration), the factory's `shortIdAliases` option and alias served-set
stage, `filterModels` alias handling, `mergeLiveWithGenerated`'s aliases
parameter, and this unit's own `wireModelId` sanitizer rewrite. The `qdiv0/auto`
decision router survives with strictly physical routing targets
(`resolvePhaseModels` lost its alias-map fallthrough); `src/pi-web-host.ts`
survives only for the auto-router's host check. Nomenclature is now 1:1 with
the subscription page, and the measured contract (official id in → real
completion; short id in → empty 200) is recorded here and in both READMEs as
the reason never to reintroduce a truncated id.
