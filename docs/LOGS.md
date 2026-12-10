# Session log

Chronological, append-only journal of working sessions on this repository.

## 2026-12-10T17:06:05Z — main — manual
- **Commits:** 0
- **Files:** —
- **Summary:** Closed out the pi-qdiv0-provider session: verified and pushed the System One decision-router work (the previous session had ended with commit 447995f unpushed because issue #78's tests were RED mid-flight; on HEAD they were green, so 83f2ead landed), then adopted the pi SDK 1.9.0 baseline mirroring pi-nan-provider #84/#86 — tarball diff verified byte-identical for everything the package consumes (overflow, transcript, openai-completions +lazy, typesafe-system-one lazy, deepseek.json, provider-composer, extensions loader); only retry.js (+3 Google AI Ultra allowance patterns) and version pins moved. New RED-first contract suite test/pi-ai-1-9-0-contract.test.ts; the 1.8.0 suite kept every QDivZero pin and only its two version pins became floor checks. Deps 1.9.0, no src/ or scripts/ change. Final owner order: release as 1.9.0 (the git 1.9.0/1.9.1 tags were never published to npm, verified 404 on the registry), changelog single [1.9.0] entry.
- **Decisions:** rank/label NOT adopted (cosmetic, no secondary catalog entry to demote, D-SDK19-04); peer range stays ^1.4.0; package stays version 1.9.0 because the prior commits were never npm-published (owner order, registry 404 check); contract test corrected once while authoring: two hypothetical QDivZero quota texts measured NOT retryable on both 1.8.0 and 1.9.0 and replaced by the texts the patterns actually match (recorded in the unit ledger); learned the path-protection guard parses only fenced path-protection-records@1 blocks in docs/fix/<unit>/decisions.md.
- **Next:** Nothing open on this thread: main is at dc721e9 with gates green. Resume points: publish to npm when the maintainer decides, and re-run the live /v1/systemone probe only if AGENTS.md's re-verification trigger fires (transcript.js/openai-completions.js changing).

---

## 2026-12-10 17:15 — Credit-free decision routing + final e2e re-verification

- **Branch:** main
- **Commits:** 3 in-thread (9c2e760 credit-free defaults, 8de0e39 stale-doc fix; 447995f was the previous segment), interleaved with the parallel session's #78/SDK work (83f2ead, ea56015, dc721e9)
- **Files:** src/decision-router.ts, src/qdiv0-config.ts, src/auto-router.ts, test/qdiv0-decision-router.test.ts, test/qdiv0-config.test.ts, README.md, README.es.md, CHANGELOG.md, docs/LOGS.md
- **Summary:** Owner order executed: the decision router must never spend AI Credits by default. The unset routing defaults now resolve the credit-free unlimited ladder at route time — complex: glm-5.3-flash → qwen4-35b → qwen3.6-35b → qwen-3.8-27b → fusion (tier-aware because the live /models filter already hides glm from Basic keys); standard: qwen4-35b → qwen3.6-35b → qwen-3.8-27b → fusion. An explicit router.routing id (including a credit-priced one = owner-authorized spend) resolves strictly and throws loudly when the key cannot use it. The decider stays clef-flash (~0.07 credits/decision, the normal case). classifyTimeoutMs default settled at 20000 after measuring the live choice latency across the day (1.4–21 s; 2000 failed every decision, 15000 lost to the p95 in real sessions). Final e2e on the merged tree (pi -p --model qdiv0/auto, outside PI WEB): simple prompts routed to unlimited:qwen/qwen4-35b 3/3, a refactor prompt routed to unlimited:z.ai/glm-5.3-flash; one isolated complex-on-simple case was a classify-timeout pico hitting the silent fallback, by design.
- **Decisions:** ladder-at-route-time instead of tier detection in the router (the availability filter already knows the tier — zero duplicated tier logic); explicit config targets resolve strictly (a silent downgrade would hide a config mistake); timeout 20000 documented with the day's measured range rather than a round guess.
- **Next:** Nothing open on this thread — main at 8de0e39, gates green (642/642, typecheck clean), pushed. Optional follow-up: watch the p95 of clef choice latency over more days; if it drifts past 20 s regularly, consider a config-side retry-the-decision-later instead of the silent complex fallback.
