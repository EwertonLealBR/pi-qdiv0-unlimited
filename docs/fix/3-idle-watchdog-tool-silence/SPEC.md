# Issue #3 — idle watchdog must not abort a run whose tool is still executing

https://github.com/gtrabanco/pi-qdiv0-unlimited/issues/3

Baseline: `main` @ `203d39f` (tree clean, package version 1.10.0 — the single
unpublished 1.10.x release). Baseline gates on that commit, run in the
foreground: `bun test` → **726 pass / 0 fail / 4442 expect / 63 files**
(3.33 s); `bun run typecheck` → exit 0 (PE-001).

## Specs

Requirements, verbatim from issue #3, in the order the issue states them.

**S1 — the live instruction.**
> Apply to this repository: issue #3

**S2 — the issue title.**
> Idle watchdog aborts active runs mid-tool-call: sessions abort at ~90s during long bash (idle-watchdog.ts)

**S3 — the summary and the observed signature.**
> The idle watchdog introduced in 8292cbb (fix 4 of the wedged-session class) aborts **active, healthy agent runs** when a single tool call stays silent longer than `DEFAULT_IDLE_ABORT_AFTER_MS` (90 s). Symptom observed across many sessions: a `bash` call sleeping 95–120 s (e.g. watching a local gate) ends, and the next turn dies instantly with:
>
> ```
> stopReason: "aborted"
> durationMs: 1
> errorMessage: "The operation was aborted."
> usage: all zeros (no HTTP request was ever issued to the provider)
> ```
>
> The session stops mid-work and only recovers when the user types "continue".

**S4 — the instrumented evidence (3/3 reproduced 2026-12-13).**
> Patched `Agent.abort()` (`pi-agent-core/dist/agent.js`) and `abortSessionOperations` (`pi-web`) to log callers, reproduced 3/3 times (parent session waiting ~95–120 s while a tracked subsession runs), and captured the stack in journald:
>
> ```
> [ABORT-TRACE] pi-agent-core Agent.abort() activeRun=true
>   at abort (pi-agent-core/dist/agent.js:222)
>   at abort (pi-coding-agent/dist/core/agent-session.js:2142)
>   at abort (pi-coding-agent/dist/core/agent-session.js:2985)   # extension ctx.abort
>   at abort (pi-coding-agent/dist/core/extensions/runner.js:683)
>   at <anonymous> (src/idle-watchdog.ts:559)                     # escalate → ctx?.()
>   at escalate (src/idle-watchdog.ts:337)
>   at tick (src/idle-watchdog.ts:329)
> ```
>
> Note `activeRun=true`: the run was alive; the watchdog misread tool silence as a wedge.

**S5 — the root cause.**
> `ACTIVITY_EVENTS` records `tool_execution_start` once, but nothing arrives during a long-running tool (no `provider_stream_event`, no `tool_execution_end`). `tick()` (30 s cadence) then compares `now - lastActivityAt` against the timeline and escalates to `abort` at 90 s — while the tool is still executing normally and the LLM stream has nothing to report by design.
>
> Timing math that matched every observed abort: tool duration 95–125 s ⇒ `escalate("abort")` fires while the run is active; the abort lands either on the in-flight continuation request or in the toolResult→next-request window, producing the `aborted dur=1` signature. Provider-independent (confirmed on `nan/deepseek-v4-flash` and `qdiv0/unlimited:z.ai/glm-5.3-flash`).

**S6 — why the current design misses it.**
> The watchdog targets the "inter-turn park" wedge, but its idle metric cannot distinguish:
> 1. provider stream genuinely hung (worth aborting),
> 2. a long, healthy local tool call (bash sleep, big test run, local gate) — not hung at all,
> 3. awaiting a subsession/child completion.
>
> Case 2/3 are false positives, and they are common in this setup (gates and suites routinely exceed 90 s).

**S7 — the suggested fix.**
> Escalate to `abort` only when the run is idle **between turns** or the provider stream is stale — e.g. gate the abort branch on `runActive() && pendingToolCalls.size === 0` (the agent state already tracks pending tool calls), or suppress the idle clock while any `tool_execution_start` has no matching `tool_execution_end` (reset `lastActivityAt` on tool start with a tool-scoped budget instead).
>
> Also worth re-considering: 90 s default is below the wall time of ordinary gate/suite commands; either raise it (≥300 s) or make it per-project config.

**S8 — the reproduction recipe.**
> 1. Parent session spawns a tracked subsession; parent runs `sleep 110` in bash.
> 2. Subsession completes around the parent's toolResult.
> 3. Parent's next turn aborts with `durationMs: 1` and no provider request (see `nan-http-attempts.jsonl` / `qdiv0-http-attempts.jsonl` — zero attempts for that turn).
>
> Observed repeatedly 2026-12-13 (session 01a26dae…, 01a2702d…), and pre-restart in session 01a26dae (8 aborts across 04:34–16:39).

### Assumptions (stated, not requested)

- **A-1** (implements S7, second option): pi's extension context exposes no
  `pendingToolCalls` accessor (PE-003), so the watchdog derives the set from
  the `toolCallId` carried by `tool_execution_start` / `tool_execution_end`
  (and nested-call ids, which are distinct — PE-002).
- **A-2**: the whole ladder suspends while a tool is pending, not only the
  `abort` branch. A `kick` injects a steer mid-tool and the `report` wording
  claims "abort and kick already attempted"; both would be false while the
  run is legitimately busy.
- **A-3**: S7's raise applies to every level, keeping the ladder ordered and
  inside the arming window: window 900 s, abort 300 s, kick 600 s, report
  900 s. `QDIV0_IDLE_WATCHDOG_MS` keeps arming/clamping semantics unchanged.
- **A-4**: a genuinely hung tool (a start with no end) is outside this
  watchdog's contract — pi's bash tool has no default timeout (PE-008) and
  aborting an in-flight tool destroys work the transcript has not recorded.
  No tool-scoped budget is invented; the documented backstops are the
  operator's abort and `scripts/qdiv0-piweb-watchdog.mjs`.
- **A-5**: the host script's transcript-silence window is a separate surface
  with its own 10-minute default at the time this unit was cut (advisory in
  the handoff). CLOSED in the same session's follow-up: the default moved to
  20 minutes, strictly behind the 900 s ladder walk (see ## Log, follow-up
  entry 2).

## Acceptance criteria

- **C1** (S3, S5, S7): with a `tool_execution_start` seen and no matching
  `tool_execution_end`, 120 s of silence inside an active run fires **no**
  level (no abort, no kick, no sidecar row). Check: the `long tool call` group
  in the new suite.
- **C2** (S5, S7): after the matching `tool_execution_end`, the silence
  window restarts at the end event — no abort before
  `DEFAULT_IDLE_ABORT_AFTER_MS` of post-end silence, exactly one after.
  Check: same group.
- **C3** (S6.1): the inter-turn park is still recovered — with no pending
  tool, one silent window escalates `abort` → `kick` → `report`. Check: the
  `park` group plus the issue-81 suite.
- **C4** (S7): parallel tool calls: N starts require N ends before the ladder
  resumes. Check: the `parallel tool calls` group.
- **C5** (S5): `tool_execution_update` (streamed tool output) counts as
  progress and refreshes `lastActivityAt`. Check: the `update is progress`
  test.
- **C6** (S7): the pending set never wedges the watchdog: cleared on
  `agent_settled` and on `agent_start`, and an end for an unknown id removes
  nothing. Check: the `bookkeeping` group.
- **C7** (S7, third paragraph): defaults are `window 900_000`, `abort
  300_000`, `kick 600_000`, `report 900_000`, `tick 30_000`; `windowMs: 0`
  still disables; a tight window still clamps every level. Check: the
  `defaults` group in the new suite and the issue-81 parsing group.
- **C8** (S1): documentation ships with the change: both README mirrors
  (features row + env table + source map), `CHANGELOG.md` under the unreleased
  `[1.10.0]`, the `src/index.ts` registration comment and the `AGENTS.md`
  harness citation. Package version stays 1.10.0 (unreleased release).
- **C9** (S1): `bun test` green with the suite under the 5 s budget,
  `bun run typecheck` exit 0.
- **C10** (S1, §6 differential): driving the base commit and this tree with
  the same silent-run matrix leaves the quiet run and the settled run
  byte-identical, moves the no-tool park to the raised thresholds (the
  requested S7 change) and removes the mid-tool escalation (base aborts at
  90 s of tool silence, head not before a real 300 s post-end silence). Check:
  `bench/3-idle-watchdog-tool-silence/diff-probe.ts`.

## Risk tier

Computed, not chosen (`ceremony tier classify --paths src/idle-watchdog.ts,
src/index.ts,test/issue-3-idle-watchdog-tool-silence.test.ts,README.md,
README.es.md,CHANGELOG.md`):

```json
{
  "contract": "risk-tier-verdict@1",
  "tier": "standard",
  "reason": "3 path(s) carry executable content: src/idle-watchdog.ts, src/index.ts, test/issue-3-idle-watchdog-tool-silence.test.ts",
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
    "changed": ["src/idle-watchdog.ts", "test/issue-3-idle-watchdog-tool-silence.test.ts", "src/index.ts", "README.md", "README.es.md", "CHANGELOG.md"],
    "escalating": ["src/idle-watchdog.ts", "src/index.ts", "test/issue-3-idle-watchdog-tool-silence.test.ts"],
    "inert": ["CHANGELOG.md", "README.es.md", "README.md"]
  }
}
```

## Impact

- **Consumers of the watchdog module**: `src/index.ts` registers it on
  startup; its exported surface grows by `pendingToolCalls()` on the control
  and the registered return value, and `IdleWatchdogEvents.record` takes the
  event payload. Nothing else in this package imports `src/idle-watchdog.ts`.
- **What stops being true**: every comment, doc row and README line naming
  "abort (90 s) → kick (180 s) → report (300 s)" without the tool gate — swept
  in this change (module header, `src/index.ts`, both READMEs' features row /
  env table / source map, the CHANGELOG `[1.10.0]` Added bullet) plus the
  issue-81 suite header comment.
- **Operators**: `QDIV0_IDLE_WATCHDOG_MS` keeps its meaning, so an existing
  override still arms the watchdog; a window below the new abort threshold
  clamps the ladder down exactly as before.
- **The host backstop** (`scripts/qdiv0-piweb-watchdog.mjs`) keeps its own
  window; it is not re-tuned here, so a tool that runs longer than its
  transcript-silence window can still be stopped by that script. Flagged to
  the owner as an advisory rather than silently changed.
- **No live gateway call** is needed or made; the network guard stays armed.

## Non-goals

- Detecting, timing out or aborting a *hung* tool: out of contract by design
  (A-4, PE-008). This unit removes a false positive; it does not add a tool
  supervisor.
- Reworking the escalation semantics (fire-and-forget abort, the kick
  delivery mode, the report sink). Only the gate, the activity set and the
  defaults move.
- The host script's transcript-silence window (A-5).
- Any provider, catalog, router or billing behaviour.

## Future cost

- The watchdog now owns a second piece of state (the pending id set). Anyone
  adding a new tool-execution event to pi must decide whether it starts or
  ends a call; the module documents the two events it keys on and clears the
  set on run boundaries so a missed end decays instead of wedging.
- The raised defaults bind future wedged-session tuning: an incident report
  measured against the old 90 s ladder is not comparable, and the CHANGELOG
  records the move.
- The differential harness under `bench/3-idle-watchdog-tool-silence/` is
  cited by `AGENTS.md`; renaming or deleting it must update that citation or
  `test/repo-layout.test.ts` fails on the orphan check.

## Applicable tests

- `test/issue-3-idle-watchdog-tool-silence.test.ts` — new RED-first acceptance
  corpus (C1–C7).
- `test/issue-81-idle-watchdog.test.ts` — the existing contract suite; only
  its defaults literal updated (C3, C7, C9).
- `test/issue-72-readme-heading-parity.test.ts` — README mirror structure (C8).
- `test/repo-layout.test.ts` — the bench harness citation (C8).
- `bench/3-idle-watchdog-tool-silence/diff-probe.ts` — the differential driver
  (C10), not part of `bun test`.

## Known pre-existing issues

- `test/issue-3-model-switch-overflow.test.ts` shares the issue *number* three
  from the pre-port (NaN-era) issue list and is unrelated; it is untouched and
  green — does not affect this unit.
- The inherited shell exports `BUN_INSPECT=127.0.0.1:9229`, which collides
  with the host debugger and makes `bun test` exit with `EADDRINUSE` before
  running anything; every gate here ran as `env -u BUN_INSPECT bun test` —
  does not affect this unit (environment, not the code).
- The host watchdog script's ten-minute transcript window (A-5) can stop a
  session whose single tool outlives it — does not affect this unit's
  correctness, recorded as an advisory for the owner.

## Tasks

- **P1** — Red corpus: `test/issue-3-idle-watchdog-tool-silence.test.ts` with
  the issue's reproducer and the boundary/bookkeeping cases (O12).
- **P2** — Gate: pending `toolCallId` set from the event payloads, whole-ladder
  suspension, window restart at the end event, `tool_execution_update` as
  activity, `pendingToolCalls()` on the control surface (O1, O2, O4, O5, O6,
  O8).
- **P3** — Raise the defaults, sweep the documentation surface, run the
  differential and both gates (O3, O7, O9, O10, O11).

## Findings

None open. Two ledger rows were amended at P3 for accuracy (O9's validator
cell and the C10/O11 differential predicate) — the amendment and its reason
are recorded in `## Log`, not silent.

## Log

- 2026-12-13 12:30 — unit cut; planning ledgers frozen (12 PE rows, 12
  obligations), baseline gates recorded → evidence: `bun test` 726 pass / 0
  fail / 3.33 s, `bun run typecheck` exit 0 at `203d39f` — next: write the RED
  corpus.
- 2026-12-13 13:05 — RED corpus written before any `src/` change →
  evidence: `bun test test/issue-3-idle-watchdog-tool-silence.test.ts` on the
  unmodified tree: 0 pass / 7 fail, the reproducer failing `Expected [] /
  Received [90000]` — next: implement the gate.
- 2026-12-13 14:10 — implementation: pending tool-call ids, whole-ladder
  suspension, window restart at the end event, `tool_execution_update` as
  activity, defaults raised to 900/300/600/900 s, `pendingToolCalls()`
  exposed, `ctxOverride` typed with the `isIdle` the runtime already honoured
  → evidence: new suite 7 pass / 0 fail, issue-81 15 pass / 0 fail after the
  constants-literal update — next: docs sweep and gates.
- 2026-12-13 15:20 — docs staged in the same change (both README mirrors,
  CHANGELOG `[1.10.0]` Fixed + Added, `src/index.ts` comment, `AGENTS.md`
  harness citation) → evidence: README heading parity empty diff, version
  still 1.10.0 — next: differential and full gates.
- 2026-12-13 15:50 — ledger amendments at P3 (recorded, not silent): O9's
  validator named only the new suite, but the requested default raise also
  updates the defaults literal in `test/issue-81-idle-watchdog.test.ts`; C10
  and O11 were cut with a narrower differential predicate than the measured
  result (the park legitimately moves by the requested raise); the
  differential harness lives under `bench/3-idle-watchdog-tool-silence/`
  because `docs/` never holds runnable code (`AGENTS.md`,
  `test/repo-layout.test.ts`) → evidence: the amended rows above — next: hand
  the diff to the owner.
- 2026-12-13 16:00 — gates and differential run in the foreground → evidence:
  `bun test` 733 pass / 0 fail / 4482 expect / 64 files in 3.31 s;
  `bun run typecheck` exit 0; differential `quiet-run`/`settled` identical,
  `park` 120000 → 330000, `tool-pending` `[abort,kick,report]` mid-tool →
  one abort at 450000 — next: owner verdict.

- 2026-12-13 (follow-up, owner directive post-verify) — provider gate (D-3-07): the ladder now
  intercedes only on sessions whose current model's provider is one of this package's
  registered ids; foreign providers and provider-less models never fire, no-model hosts keep
  the historical behaviour, a mid-session switch re-arms at the next event → evidence: `bun
  test` 740 pass / 0 fail / 4502 expect / 65 files in 3.25 s (adds
  `test/issue-3-watchdog-provider-gate.test.ts`, RED-first); `bun run typecheck` exit 0;
  differential (probe fixture ctx now carries a qdiv0 model) unchanged: `park` 330000,
  `tool-pending` one abort at 450000.
- 2026-12-13 (follow-up 2, owner: "Arregla todo") — advisory A-5 closed: the host
  backstop's transcript-silence default moves 10 → 20 minutes (`scripts/qdiv0-piweb-watchdog.mjs`),
  strictly behind the in-provider watchdog's 900 s full ladder walk, so the script can no longer
  stop a session the ladder is still recovering or a healthy single tool it cannot see →
  evidence: `test/issue-3-piweb-watchdog-window.test.ts` pins the contract (RED-first: 2 failed
  before the change); full gates green (742 pass / 0 fail); README mirrors env rows name 20
  minutes; CHANGELOG `[1.10.0]` records the move.

### Evidence receipts

| obligation | validator (foreground, 2026-12-13) | observed |
| :--- | :--- | :--- |
| O1 | `bun test test/issue-3-idle-watchdog-tool-silence.test.ts` | exits 0 — 7 pass / 0 fail / 40 expect; `long tool call`: `aborts []`, `kicks []`, `rows []`, `fired []` across 120 s of tool silence |
| O2 | same suite | 0 aborts at end + 270 s, exactly 1 at end + 300 s (`endedAt + DEFAULT_IDLE_ABORT_AFTER_MS`) |
| O3 | `bun test test/issue-81-idle-watchdog.test.ts test/issue-3-idle-watchdog-tool-silence.test.ts` | exits 0 — 22 pass / 0 fail / 95 expect; `park` fires `["abort","kick","report"]`, 1 kick, 1 row |
| O4 | new suite | `parallel tool calls`: 0 aborts after one of two ends, 1 after the second |
| O5 | new suite | `bookkeeping`: ghost end leaves `["call-1"]`, `agent_settled` empties the set, the next run still aborts at the budget |
| O6 | new suite | `update is progress`: `events.lastActivityAt()` equals the update timestamp |
| O7 | new suite | `defaults`: `900_000 / 300_000 / 600_000 / 900_000 / 30_000` + ordering invariant |
| O8 | `bun test test/issue-81-idle-watchdog.test.ts` | exits 0 — 15 pass / 0 fail; parse/clamp/disable/unref/containment green |
| O9 | `bun test`; `bun run typecheck`; `git status --porcelain test/` | 733 pass / 0 fail / 4482 expect / 64 files in 3.31 s; exit 0; `M test/issue-81-idle-watchdog.test.ts`, `?? test/issue-3-idle-watchdog-tool-silence.test.ts` |
| O10 | version / heading parity / `rg` docs checks | `1.10.0`; empty parity diff; `rg -c "tool_execution_start" README.md README.es.md` → 1 per file; `rg -c "300 s\|300_000" README.md README.es.md` → 2 per file |
| O11 | `bun bench/3-idle-watchdog-tool-silence/diff-probe.ts <tree>` on `git archive 203d39f` and this tree | `quiet-run`/`settled` byte-identical; `park` → single abort 330000; `tool-pending` → single abort 450000; `tool-updates` base `[abort,kick,report]` → head `[]` |
| O12 | new suite on the unmodified tree | RED: 0 pass / 7 fail, reproducer `Expected [] / Received [90000]` |
| O13 (follow-up) | `bun test test/issue-3-watchdog-provider-gate.test.ts`; `bun test`; differential | gate corpus 7 pass / 0 fail (RED-first: 6 failed before the src/ gate); full gates green (740/0/4502/65); differential predicates unchanged |
| O14 (follow-up 2) | `bun test test/issue-3-piweb-watchdog-window.test.ts`; `bun test` | backstop contract 2 pass / 0 fail (RED-first: 2 failed before the default moved); full gates green |

## Next

Owner (external verifier) reviews the diff and the receipts above; no further
work is queued in this unit.

## References

- Issue #3 — https://github.com/gtrabanco/pi-qdiv0-unlimited/issues/3
- The watchdog's own corpus and release note:
  `test/issue-81-idle-watchdog.test.ts` and the CHANGELOG `[1.10.0]` Added
  bullet.
- `jmfederico/pi-web#569` (the proposed host watchdog) and upstream
  `pi#7336` / `pi#8662` (the inter-turn park this module recovers).
- Planning ledgers: `planning-evidence.md`, `planning-obligations.md`,
  `decisions.md` (D-3-01…D-3-06).
