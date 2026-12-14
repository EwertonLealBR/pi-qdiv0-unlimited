# Dec 2026 multimodal launch — discovery and unit decision

**Date:** 2026-12-12 · **Launch post:** https://qdiv0.com/es/blog/nuevos-modelos-ia-pdf-busqueda-web/ · **Unit:** "nuevos modelos dic 2026 + tools multimodales + decisor clef-2" (package 1.10.1)

## Shipped in this unit

1. **Preferred decider `public:clef-2` with the plan's `clef-flash` fallback** (owner decision, "clef-2 preferente con fallback"). `DECIDER_MODEL_ID` → `public:clef-2`; `DECIDER_FALLBACK_MODEL_ID` = `subscription:cloudflare/clef-flash`; `findDeciderModel` probes the candidate list per provider in order. Clef 2 is DOC-DECLARED (launch post + pricing page, 2026-12-12, 220.8 credits/Mtok input, public pay-as-you-go tier); its `contextWindow 16384` is a conservative PIN mirroring the measured clef-flash window, never presented as a measurement. Both README mirrors, the `manual-overrides` note and `model-facts` carry the provenance wording.
2. **Four native multimodal tools** (`src/qdiv0-tools.ts`, `src/qdiv0-tool-defs.ts`, registered in `src/index.ts` via `pi.registerTool()`):
   - `qdiv0_generate_image` → `POST /v1/images/generations` (H3 Image; DOC-priced 20–80 credits/image by area)
   - `qdiv0_edit_image` → `POST /v1/images/edits` (multipart; DOC-priced 24–81 credits/image)
   - `qdiv0_generate_video` → `POST /v1/videos` (H3 Lite; 480p/768p, 4–15 s, DOC-priced 11.5/18.4 credits/s; async job polling bounded by `signal.abort` + `QDIV0_VIDEO_POLL_MS`)
   - `qdiv0_attach_document` → stages PDF/DOCX/PPTX/XLSX/CSV; drained onto the last user message verbatim as the gateway `file` part by `appendStagedAttachments` (`src/platform-features.ts`), 10 files / 50 MiB / 4 MiB extracted-Markdown caps per the launch post.
   The three spend tools are `deferred` (never in the system prompt); document staging is `direct`. All request/response parsing tolerates the OpenAI-shaped `data[{b64_json|url}]` form and a bare field, and errors surface the server's status + bounded body — nothing is guessed.
3. **`QDIV0_IMAGE_GENERATION=1`** — the in-conversation `{ type: "image_generation" }` platform tool gate.
4. **Catalog:** 19 entries (was 18): `public:clef-2` added as the second classifier row; regeneration validated (`bun run generate-models`).
5. **Upstream request filed:** gtrabanco/pi-qdiv0-unlimited#2 — the fields `GET /v1/models` + `GET /v1/billing/subscriptions/credits` still need to publish (effort ladder, `max_output_tokens`, tier, `api`, multimodal capabilities, credit rates incl. image/video) and the 404 API-reference pages (`/es/api/systemone/`, `/es/api/videos/`, `/es/api/images/generations/`). Later trimmed to support-requests only, with the measured table added.

## Probe results (MEASURED 2026-12-12, owner-authorized window)

Total spend: **513.6 credits of 15,000** (≈ 3.4 % of the Pro pool). Per item (the measurement wins over the pricing page where they differ):

| probe | measured | docs said |
| --- | --- | --- |
| `public:clef-2` via `POST /v1/systemone` — **protocol parity with clef-flash confirmed**: 200 on choice (confidence + probabilities) and bool (wire `noul`, probability in the `noul` field); usage carries input/output tokens (146–163 in / 0 out); empty body → 400 `invalid decision request`, unbilled | context window 65536 (live row `context_length`, capabilities `decision+vision`) | 16384 was a pin; page priced 220.8 cr/Mtok |
| clef-2 credit rate | **~246.6 cr/Mtok of input** (0.036 cr for a 146-token decision) | 220.8 (pricing page) |
| `public:h3-image` generations @ 864×864 (746,496 px): OpenAI-shaped `{ data: [{ b64_json }] }` (JPEG bytes) | **22.275 credits** | 20.047 at ≤1,048,576 px |
| `public:h3-image` edits (multipart `image` + `prompt`), same response shape | **74.746 credits** | 24.417 |
| `public:h3-lite` videos: **MP4 bytes directly** (`content-type: video/mp4`, no JSON envelope, no job id); 4 s 480p clip saved (141–201 KB) | **63.889 credits** (≈ 15.97/s) | 11.5/s at 480p |
| `image_generation` size floor | 400 `size must have 655360 to 20000000 pixels and an aspect ratio between 1:3 and 3:1` | undocumented |
| Validation 400s | **0 credits** | — |

Implications applied in 1.10.1: the tools' descriptions carry the measured spends; the video tool reads bytes (the async-poll path was removed); image outputs save as `.jpg`; clef-2's catalog row now cites 65536 and the measured rate; the credits list also carries `subscription:cloudflare/clef-2` (220.8/0) — the public id is the pay-as-you-go twin the catalog prefers for the decider.

## Values still DOC-only

| value | source | when to probe |
| --- | --- | --- |
| clef-2 with image input (`vision` capability declared) | live row | next probe window |
| `public:gpt-6.2-sol/astra` and `public:inkling-2-small` | public tier, Responses-only per the launch post | out of plan scope (catalog rule) |
| `POST /v1/responses` file parts (`input_file`) | launch post | chat path uses `/chat/completions` `file` parts |
## Follow-ups (not in this unit)

- Listen/serve the credits-endpoint multimodal rows in `/qdiv0-usage` when issue #2 lands.
- GPT-6.2 Sol/Astra and Inkling 2 Small stay unregistered: Responses-only / `public:` tier, outside the plan catalog by the documented scope rule.
- Consider a `qdiv0/edit_document` surface only if the gateway documents DOCX/XLSX *output*.

## Post-launch correction — 2026-12-14 (owner order)

`subscription:openai/gpt-6-astra` contextWindow un-pinned from the 384,000
manual confirmation (2026-12-10) back to the endpoint value **1,050,000**
(live `context_length`, re-read 2026-12-14 — the row still carries 1050000).
New policy from the owner: **endpoint values take precedence over manual
notes** — the provider can change them at any time and the endpoint is, by
default, the most current source. The 2026-12-10 "the row overstates the
window" note is kept as history in the override's provenance line, no longer
as a pin.
