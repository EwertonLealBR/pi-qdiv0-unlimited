# Decisions — request-size guard: prune already-answered tool-result media

## Test corpus changes

```text
path-protection-records@1
kind | paths | phase | date | authority | justification
justification | test/request-size-guard-media-pruning.test.ts | P1 | 2026-12-24 | unit-lane | Full RED-first corpus (see the P1 revision row below). New acceptance suite: oversize payload ships after pruning with the marker, history text preserved, user images never pruned, still-over still fails fast, under-limit pass-through byte-identical, no 5xx digit runs, pi-transcript shape handled, input never mutated. (measured 2026-12-24, PI WEB sessions 01a2a8d1/01a2a8b0: a QA-loop session accumulated three base64 tool-result frame images of 3.3/2.8/1.8 MB — total serialized request 8.0 MB — and every turn failed terminally with the size guard because the size error never changed the wire bytes; pi's compaction fired but kept the images). Coverage: oversize payload with tool-result image_url parts ships after pruning with a text marker, history text preserved, user-message images never pruned, still-over-after-pruning still fails fast with the counting message, a payload under the limit passes through byte-identical, and the marker/error carry no retryable 3+ status-digit run. P1 harness revision during RED, before any GREEN: the scripted wrapper had to feed the ACTUAL payload through onPayload (pi-ai's real call order) instead of an empty stub — a harness defect found when the first RED run failed for the wrong reason; fixtures resized so pruning is what saves the request. Assertions unchanged.
justification | test/request-size-guard-media-pruning.test.ts | P2 | 2026-12-24 | execute-phase | Session 01a2a920 (2026-12-24 18:09) proved the pruner is a NO-OP on the real wire: pi-ai's serializer puts tool-result media on a SYNTHESIZED user message ("Attached image(s) from tool result:" + image_url parts) after a string-content tool message, so pruning `tool` messages' content arrays never fires. P2 replaces the preview-shape fixtures with the REAL serializer shape (verified against pi-ai's transformMessages) and adds: synthesized-user pruning (marker + adjacency match), a user-attachment-not-matching test, an adjacency-guard test, a replay of the measured wedge (2 frames, 6.46 MB) shipping after prune, and the progressive oldest-first user-media fallback test (opt-in pass). Assertions from P1 kept: pruning ships before throwing, marker text, byte-identity on under-limit pass-through, no 5xx digit runs. Owner order 2026-12-24: apply the fixes in this package (recorded approval for the post-freeze P2 change).
```

## D-MP-01 — prune tool-result media, not any media

The measured wedge is generated media attached to `tool` role messages (QA
frames the model already read). A user-attached image is direct user content
and is never pruned — only `tool` results lose image parts, replaced by a text
marker naming the pruning. This keeps "solo lo relevante": the model keeps the
text footer it already received and loses only pixel data it cannot re-read
anyway.

## D-MP-02 — prune BEFORE spill/throw; both image shapes

Inside `withRequestSizeGuard`'s `onPayload`: measure → if over, prune tool
media → re-measure → ship the pruned payload when it fits; otherwise fall
through to the existing spill + terminal `RequestSizeLimitError`, measured on
the PRUNED bytes (the honest number that would be sent). Handles the OpenAI
wire part (`type:"image_url"`) and the pi transcript block (`type:"image"`
with bare base64 `data`); under-limit payloads pass through untouched
(identity-stable), so pruning never runs when the request fits.
