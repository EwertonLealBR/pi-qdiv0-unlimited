# Decisions — issue #3 (idle watchdog: a pending tool is not silence)

## Test corpus changes

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/issue-3-idle-watchdog-tool-silence.test.ts | P1 | 2026-12-13 | execute-phase | New RED-first acceptance corpus for issue #3 (the measured false abort at 90 s of tool silence). Coverage: 120 s of silence with a pending tool fires no level, the window restarts at tool_execution_end with both boundaries (270 s nothing, 300 s one abort), parallel calls need every end, bookkeeping (ghost end removes nothing; agent_start/agent_settled clear the set), tool_execution_update is activity, the pending set is observable, the raised defaults stay ordered, and the no-tool park still escalates abort → kick → report. Written before any src/ change; no existing assertion touched.
justification | test/issue-81-idle-watchdog.test.ts | P3 | 2026-12-13 | execute-phase | One assertion updated, not relaxed: the constants test pinned the pre-fix literal defaults (240 s / 90 s / 180 s / 300 s) that issue #3 §Suggested fix asks to re-consider ("90 s default is below the wall time of ordinary gate/suite commands; either raise it (≥300 s)"). The raised values (900 s / 300 s / 600 s / 900 s) are the requested change; every other case in that suite reads its timings from the exported constants and stays byte-identical, so the ladder subject (abort → kick → report, once per window, reset on activity, containment, disable, clamp, unref) is unchanged.
```

## D-3-01 — the gate is derived from event ids, not from the agent state

pi's extension context exposes `isIdle()`, `signal` and `abort()`, and nothing
about pending tool calls (PE-003). `AgentSession.isIdle` is
`!_isAgentRunActive && !isCompacting`, and the run stays active while a tool
executes (PE-004), so the existing idle gate is `false` for the whole tool
duration and cannot prevent the false abort. The watchdog therefore mirrors the
agent core's own shape (PE-005): a `Set<string>` of `toolCallId`s, added on
`tool_execution_start`, deleted on `tool_execution_end`, cleared on
`agent_start`/`agent_settled`. Issue #3 §Suggested fix names exactly this
option ("suppress the idle clock while any `tool_execution_start` has no
matching `tool_execution_end`").

## D-3-02 — all three levels suspend, not only `abort`

The issue suggests gating the abort branch. A kick would inject a steering
message while the tool is still running (a false recovery claim, and the host
queues it into the same busy turn), and the report wording states "abort and
kick already attempted" — false while the ladder is suspended. Suspending the
whole ladder keeps every emitted artefact truthful. The park target of this
watchdog (no tool pending) is untouched.

## D-3-03 — no tool-scoped budget is invented

A start without an end can be a genuinely hung tool, but pi's bash tool has no
default timeout (PE-008) and this watchdog must not abort an in-flight tool:
dropping the runtime mid-tool destroys work the transcript has not recorded —
the same reason this module never calls `process.exit()`. Issue #3 does not ask
for a tool budget, and no measurement fixes one; the documented backstops are
the operator's abort and `scripts/qdiv0-piweb-watchdog.mjs`. Recorded as an
explicit boundary (A-4), not a silent gap.

## D-3-04 — defaults raised to window 900 s / abort 300 s / kick 600 s / report 900 s

Issue #3's third bullet asks for ≥300 s (or per-project config) because
ordinary gates exceed 90 s. The tool gate removes the reported false positive;
the raise also protects a slow provider prefill (>90 s on a large context,
PE-012 inference) that looks like silence to a timer. The ladder stays ordered
and clamped inside the window, and `QDIV0_IDLE_WATCHDOG_MS` keeps its existing
meaning, so the operator still has the one documented knob. The report level
lands at the window boundary; the host backstop sits at 10 minutes by default,
so the in-provider ladder still fires first.

## D-3-05 — `tool_execution_update` joins the activity set

A long tool that streams partial output (`tool_execution_update`) was invisible
to the watchdog (PE-007): the event existed but was not in `ACTIVITY_EVENTS`.
It is genuine progress in exactly the interval the watchdog measures, so it
now refreshes `lastActivityAt` like every other event.

## D-3-06 — version stays 1.10.0

`AGENTS.md` §Version policy requires a bump per code-changing PR, but the
1.10.0 release is still unpublished (the last commit folds 1.10.0/1.10.1/1.10.2
into it) and this fix folds into the same release, the way the watchdog itself
did (PE-010). The CHANGELOG entry lives under `[1.10.0]`; the badge and
`package.json` stay at 1.10.0.

## D-3-07 — the ladder intercedes only on sessions whose model is qdiv0

Owner directive (2026-12-13, follow-up to the issue #3 verify): "hay que
limitarlo a sesiones con modelos qdiv0, este paquete no debe interceder en pi
cuando se usan modelos que no están en qdiv0". The watchdog is a session-level
timer, so without a gate it would run against ANY provider's session. pi
1.10.0's event context carries `ctx.model` (types.d.ts:253) and pi-ai's
`Model` carries `model.provider` (types.d.ts:675), so:

- The tick resolves the active provider from the latest event ctx and stays
  silent unless it is one of this package's registered ids (`src/providers.ts`
  `PROVIDERS`, currently exactly `qdiv0`) — unknown providers, foreign
  providers and models missing the provider field never fire.
- Fail-open on hosts that cannot answer: `ctx.model` undefined or a ctx
  without the field (pi <= 1.9, narrow test doubles) keeps the historical
  behaviour — those hosts have no other recovery path registered by this
  package.

A mid-session model switch takes effect at the next event (pi passes the live
ctx to event handlers, the same capture the abort hook already rides).

## Test corpus changes (provider-gate unit — same session, 2026-12-13)

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/issue-3-watchdog-provider-gate.test.ts | P1 | 2026-12-13 | execute-phase | New RED-first corpus for the owner directive: a ctx.model from a foreign provider never fires any level, a qdiv0 ctx still recovers the park, undefined/absent ctx.model keeps the historical behaviour, a provider-less model is conservatively silent, and a mid-session model switch re-arms through the latest event ctx. Written before the src/ gate; no existing assertion touched.
justification | test/issue-3-idle-watchdog-tool-silence.test.ts | P3 | 2026-12-13 | execute-phase | fixture-only edit: the suite's fake ctx gains a `model` field so its scenarios exercise the provider gate under the new predicate. Coverage and timings unchanged.
justification | test/issue-81-idle-watchdog.test.ts | P3 | 2026-12-13 | execute-phase | fixture-only edit: the suite's fake ctx gains a `model` field (same reason as above). No assertion relaxed.
justification | src/idle-watchdog.ts | P2 | 2026-12-13 | execute-phase | Implements the owner directive: provider resolution on every tick, ladder suspended unless the active model belongs to this package's providers, fail-open only when the host reports no model at all.
justification | bench/3-idle-watchdog-tool-silence/diff-probe.ts | P3 | 2026-12-13 | execute-phase | The differential driver's fake ctx gains a `model` field so the QC runs prove the gate behaviour across base and head trees.

## D-3-08 — the host backstop's window sits strictly behind the ladder walk (A-5 closed)

The verify receipt left advisory A-5 open: `scripts/qdiv0-piweb-watchdog.mjs`
defaulted to a 10-minute transcript-silence window while the in-provider
ladder now walks to 900 s (15 min) — a session inside its recovery walk (or a
single healthy tool the script cannot see, since pi's pending tool set is not
visible over the socket) could be stopped from outside mid-recovery. Owner
order 2026-12-13: "Arregla todo". The script default moves to 20 minutes:
strictly greater than `DEFAULT_IDLE_REPORT_AFTER_MS` (pinned by
`test/issue-3-piweb-watchdog-window.test.ts`), `WATCHDOG_IDLE_MINUTES` and
`--idle-minutes` keep their meaning, and an operator wanting the old
aggressive window sets it explicitly.
