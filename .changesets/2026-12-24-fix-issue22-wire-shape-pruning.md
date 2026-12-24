---
type: fix
issue: 22
---
request-size guard: prune the REAL pi-ai wire shape — the synthesized user message ("Attached image(s) from tool result:") pi-ai appends after every tool result with images; the PR #20 tool-message-only pruner was a no-op there and session 01a2a920 still wedged at 9.38 MB. Adds an opt-in progressive remedy (QDIV0_PRUNE_USER_MEDIA=1: prune oldest user media, keep the newest) and declares inputLimits.images.resize.maxBytes 1 MB on every image-input chat model so pi's host re-scales media entering history.
