# Session log

Chronological, append-only journal of working sessions on this repository.

## 2026-12-10T17:06:05Z — main — manual
- **Commits:** 0
- **Files:** —
- **Summary:** Closed out the pi-qdiv0-provider session: verified and pushed the System One decision-router work (the previous session had ended with commit 447995f unpushed because issue #78's tests were RED mid-flight; on HEAD they were green, so 83f2ead landed), then adopted the pi SDK 1.9.0 baseline mirroring pi-nan-provider #84/#86 — tarball diff verified byte-identical for everything the package consumes (overflow, transcript, openai-completions +lazy, typesafe-system-one lazy, deepseek.json, provider-composer, extensions loader); only retry.js (+3 Google AI Ultra allowance patterns) and version pins moved. New RED-first contract suite test/pi-ai-1-9-0-contract.test.ts; the 1.8.0 suite kept every QDivZero pin and only its two version pins became floor checks. Deps 1.9.0, no src/ or scripts/ change. Final owner order: release as 1.9.0 (the git 1.9.0/1.9.1 tags were never published to npm, verified 404 on the registry), changelog single [1.9.0] entry.
- **Decisions:** rank/label NOT adopted (cosmetic, no secondary catalog entry to demote, D-SDK19-04); peer range stays ^1.4.0; package stays version 1.9.0 because the prior commits were never npm-published (owner order, registry 404 check); contract test corrected once while authoring: two hypothetical QDivZero quota texts measured NOT retryable on both 1.8.0 and 1.9.0 and replaced by the texts the patterns actually match (recorded in the unit ledger); learned the path-protection guard parses only fenced path-protection-records@1 blocks in docs/fix/<unit>/decisions.md.
- **Next:** Nothing open on this thread: main is at dc721e9 with gates green. Resume points: publish to npm when the maintainer decides, and re-run the live /v1/systemone probe only if AGENTS.md's re-verification trigger fires (transcript.js/openai-completions.js changing).
