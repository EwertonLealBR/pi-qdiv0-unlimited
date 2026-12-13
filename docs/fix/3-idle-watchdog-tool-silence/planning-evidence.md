# Planning evidence — issue #3 (idle watchdog: a pending tool is not silence)

Shape: `id | authority-kind | claim | source | freshness | affected-decision-or-obligation`.

| id | authority-kind | claim | source | freshness | affected-decision-or-obligation |
| :--- | :--- | :--- | :--- | :--- | :--- |
| PE-001 | measurement | Baseline gates on `203d39f`: `bun test` → 726 pass / 0 fail / 4442 expect / 63 files in 3.33 s; `bun run typecheck` → exit 0; `package.json` 1.10.0 | this tree at `203d39f`, run in the foreground (`env -u BUN_INSPECT bun test`: the inherited `BUN_INSPECT=127.0.0.1:9229` collides with the host debugger) | 2026-12-13 (this unit) | O9 |
| PE-002 | pinned-code | The extension events the watchdog taps carry the tool-call identity: `ToolExecutionStartEvent` / `ToolExecutionEndEvent` both expose `toolCallId` (and `parentToolCallId` for nested calls); `tool_execution_update` exists and carries `partialResult` | `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:897-921` (1.10.0) | 2026-12-13 (pinned 1.10.0) | O1, O4, O5, O6 |
| PE-003 | pinned-code | `ExtensionContext` exposes `isIdle()`, `signal`, `abort()` and no pending-tool-call accessor, so the host cannot be asked "is a tool running?" | `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:232-283` (1.10.0) | 2026-12-13 (pinned 1.10.0) | O1 (A-1) |
| PE-004 | pinned-code | `AgentSession.isIdle` is `!_isAgentRunActive && !isCompacting`, and the run stays active while a tool executes, so the existing `ctx.isIdle()` gate is `false` during a long tool and cannot prevent the false abort | `node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1148-1150` (1.10.0) | 2026-12-13 (pinned 1.10.0) | O1, O8 |
| PE-005 | pinned-code | The agent core tracks `pendingToolCalls` as a `ReadonlySet<string>` updated on start/end, which is the semantics the watchdog mirrors (ids, not names) | `node_modules/@earendil-works/pi-agent-core/dist/types.d.ts:365`; `dist/agent.js:413-421` (pinned 1.10.0) | 2026-12-13 (pinned 1.10.0) | O1, O4 |
| PE-006 | measurement | The reported abort is reproducible at 90 s of tool silence: the issue's instrumented trace names `src/idle-watchdog.ts:329` (`tick`) → `:337` (`escalate`) → `ctx.abort()` at `:559`, which is exactly this tree's ladder shape (`tick` compares `now - lastActivityAt`) | issue #3 §Live evidence; this tree's `src/idle-watchdog.ts` | 2026-12-13 (issue), 2026-12-13 (tree) | O1, O12 |
| PE-007 | pinned-code | A long healthy tool emits **no** event between `tool_execution_start` and its end unless the tool streams partial output (`tool_execution_update`), so the idle clock has nothing to observe — `ACTIVITY_EVENTS` does not even list `tool_execution_update` today | `src/idle-watchdog.ts:76-110`; `types.d.ts:905-914` | 2026-12-13 | O6 |
| PE-008 | pinned-code | pi's bash tool has **no default timeout** (`timeout` is `Type.Optional(... "optional, no default timeout")`), so a hung tool cannot be relied on to end by itself | `node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js:30` (1.10.0) | 2026-12-13 (pinned 1.10.0) | A-4, O3 |
| PE-009 | pinned-code | The existing suite pins the current defaults (`90_000`/`180_000`/`300_000`/`240_000`) and the ladder timings through the exported constants, so raising them is a visible, reviewable expectation change and the timing tests adapt through the constants | `test/issue-81-idle-watchdog.test.ts:212-217,255-300` | 2026-12-13 | O7, O8 |
| PE-010 | pinned-doc | Every code-changing PR bumps the version, but the 1.10.0 release is still unpublished (the last commit folds 1.10.0/1.10.1/1.10.2 into it), so this fix folds into 1.10.0 like the watchdog itself did | `AGENTS.md` §Version policy; `CHANGELOG.md` `## [1.10.0] - 2026-12-12`; `git log -1` | 2026-12-13 | O10 |
| PE-011 | pinned-doc | The documentation surface for this feature is the features row, the env table and the source map in both README mirrors plus the CHANGELOG `[1.10.0]` block; heading parity is pinned by `test/issue-72-readme-heading-parity.test.ts` | `README.md:28,119,189`; `README.es.md:28,119,187`; `CHANGELOG.md:28`; `test/issue-72-readme-heading-parity.test.ts` | 2026-12-13 | O10 |
| PE-012 | inference | A >90 s provider prefill (large context, first stream event not yet received) is indistinguishable from a stale stream at the watchdog; raising the abort default to 300 s keeps such a request alive while still recovering an hours-long park quickly. Not measured on this gateway — stated, not claimed | — (owner judgement, `S7` third paragraph) | 2026-12-13 | O7 |

## Notes

- PE-002/PE-005 are the two rows the design rests on: the ids come from the
  event payloads (not from names), which is also how the agent core counts
  in-flight calls.
- PE-004 is the row that rules out the "just ask the host" shortcut: `isIdle()`
  is false for the whole tool duration.
- PE-012 is deliberately `inference`: no measurement in this unit depends on
  it — the tool gate is the fix; the raise is the owner-requested margin.
