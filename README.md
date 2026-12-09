# @gtrabanco/pi-qdiv0-unlimited-provider

[![Version](https://img.shields.io/badge/version-1.8.0-blue)](https://github.com/gtrabanco/pi-qdiv0-provider/releases)

QDivZero ([api.qdiv0.com](https://qdiv0.com)) provider for [pi](https://pi.dev): registers the five **unlimited-tier** models with every capability value measured against the live gateway, exposes short model ids through virtual models, reports your AI Credits pool, and adds the gateway's platform tools and paranoid mode behind env gates.

> Español: [README.es.md](./README.es.md) — mirror of this file with the same structure.

- **Peer range:** `@earendil-works/pi-ai` / `@earendil-works/pi-coding-agent` `^1.4.0` (verified against pi 1.8.0).
- **Auth:** `QDIV0_API_KEY` or `/login qdiv0` (pi's stored credential wins).

## ✨ Features

| Feature | What it does |
| --- | --- |
| **Measured catalog** | The five `unlimited:*` chat models, every value traced to a live probe (2026-12-09) or https://qdiv0.com/en/docs/unlimited/ with its date — `scripts/manual-overrides.ts` is the single source and `bun run generate-models` fails on any missing field. |
| **Live capability refresh** | `GET /v1/models` rows carry `context_length` and a `capabilities` array; the endpoint's `context_length` always wins over the snapshot at runtime, and rows without `completion` (embedding, rerank, audio, decision) are classified non-chat and never registered. |
| **Catalog scope** | Live ids outside the generated catalog are reported, never registered — a placeholder model would fabricate capability claims the endpoint never made. The `subscription:`/`public:` tiers belong to your `models.json` and the credits endpoint. |
| **Short ids via virtual models** | `qdiv0/fusion`, `qdiv0/qwen4-35b`, … route 1:1 to the physical `unlimited:*` ids (pi ≥ 0.99); the wire keeps the gateway id. |
| **AI Credits reporting** | `/qdiv0-usage` renders the pool from `GET /v1/billing/subscriptions/credits`: allowance, available, reserved, renewal period, the zero-cost unlimited rows and per-model rates. |
| **Over-context classifier** | QDivZero answers an over-window request with HTTP 400 "GPU selection or capacity is unavailable." (measured); the classifier rewrites it into a pi-recognizable overflow so the session compacts instead of wedging. |
| **Strict payload sanitizer** | Every `/chat/completions` body is reconciled before it leaves pi — empty tool-call ids, orphan results and the `max_completion_tokens` → `max_tokens` rename, gated per model. |
| **Platform tools & paranoid mode** | Env-gated web search / vector-DB tools and `x-paranoid` headers, both OFF by default (see below). |
| **Evidence sidecars** | HTTP attempt taps, response-ray and cache-anomaly sidecars with bounded compaction, feeding `/qdiv0-debug`. |
| **Attribution header** | `X-Pi-Provider: gtrabanco/pi-qdiv0-unlimited-provider@<version>` on every request, removed by `QDIV0_NO_ATTRIBUTION`. |

## 📊 Models

### Chat models

| id | context window | max tokens | input | reasoning | effort ladder |
| --- | --- | --- | --- | --- | --- |
| `unlimited:fusion` | 262,144 | 262,144 | text + image | no | — (0 reasoning tokens at every level, measured) |
| `unlimited:qwen/qwen-3.8-27b` | 262,144 | 262,144 | text + image | yes | none, low, medium, high, xhigh |
| `unlimited:qwen/qwen3.6-35b` | 256,000 | 262,144 | text + image | yes | none, low, medium, high, xhigh |
| `unlimited:qwen/qwen4-35b` | 262,144 | 262,144 | text + image | yes | none, low, medium, high, xhigh |
| `unlimited:z.ai/glm-5.3-flash` | 1,000,000 | 262,144 | text + image | yes | none … max (the only model accepting `minimal` and `max`) |

`minimal` is excluded on the Qwen models (HTTP 400, measured) and `max` is not offered there; GLM 5.3 Flash accepts the full ladder. `off` maps to `none` everywhere (measured: 0 reasoning tokens).

### Short ids (virtual models)

| short id | physical id |
| --- | --- |
| `qdiv0/fusion` | `unlimited:fusion` |
| `qdiv0/qwen-3.8-27b` | `unlimited:qwen/qwen-3.8-27b` |
| `qdiv0/qwen3.6-35b` | `unlimited:qwen/qwen3.6-35b` |
| `qdiv0/qwen4-35b` | `unlimited:qwen/qwen4-35b` |
| `qdiv0/glm-5.3-flash` | `unlimited:z.ai/glm-5.3-flash` |

## 🔧 Commands

| command | what it does |
| --- | --- |
| `/qdiv0-usage` | AI Credits allowance, period and per-model rates (no key: static guidance). |
| `/qdiv0-usage help` | usage line. |
| `/qdiv0-debug [topic] [--window N] [--interval …] [--emit] …` | redacted local evidence report from the session sidecars; nothing is uploaded unless you share the emitted zip. |

## ⚙️ Configuration

### Environment variables

| variable | effect |
| --- | --- |
| `QDIV0_API_KEY` | API key when `/login qdiv0` has not stored one. |
| `QDIV0_NO_ATTRIBUTION=1` | strips the `X-Pi-Provider` header. |
| `QDIV0_PARANOID=mask\|redacted` | sends `x-paranoid: true` + `x-paranoid-mode` on every request. |
| `QDIV0_WEB_SEARCH=1` | appends the gateway's `{ type: "web_search" }` platform tool. |
| `QDIV0_VECTOR_DB=<slug>` | appends the vector-database retrieval tool for that database. |
| `QDIV0_VECTOR_TOP_K=<n>` | optional retrieval depth. |
| `QDIV0_VECTOR_ALLOW_WRITE=1` | lets the model write to the vector DB. |
| `QDIV0_VECTOR_DESCRIPTION=<text>` | optional tool description hint. |

### Platform tools and paranoid mode

Both are OFF by default. Platform tools are appended in an `onPayload` hook *inside* the strict sanitizer, so the gateway's tool-type entries survive payload reconciliation; paranoid headers ride `StreamOptions.headers`. Neither value is sent unless its gate is set.

## 🔍 Parameter discovery and probing

Every catalog number was measured, not copied from prose. The 2026-12-09 battery (harness: `bench/qdiv0-parameter-discovery/probe.ts`, one step per flag):

1. **Model list** — `GET /v1/models` with the account key: 43 rows; the five `unlimited:*` ids carry `context_length` and `capabilities`.
2. **Effort ladder per model** — one call per level (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) reading `usage.completion_tokens_details.reasoning_tokens`: `none` → 0 everywhere; `minimal` and `max` → HTTP 400 on the Qwen models; GLM answers all seven.
3. **`max_tokens` semantics** — `max_tokens: 64` with `reasoning_effort: high` → `finish_reason: "length"`, `completion_tokens: 64`, empty content: the field bounds reasoning PLUS answer, so every model declares `maxTokensField: "max_tokens"`.
4. **Ceiling** — `max_tokens: 262144` answers 200 on every model; ~280k-token prompts answer HTTP 400 "GPU selection or capacity is unavailable." (3/3), ~240k answers 200.
5. **Vision** — a 1×1 red PNG as an `image_url` data URL: every model answers "Rojo".
6. **Gateway contract** — `system` role (including mid-conversation), `tools` acceptance, streaming usage chunks, `finish_reason` presence, and the credits endpoint shape (`GET /v1/billing/subscriptions/credits`).

Provenance discipline: every value lives in `scripts/manual-overrides.ts` with a note citing its source and date; `bun run generate-models` regenerates the catalog and fails when a field is missing. Re-verify when the endpoint changes — a measurement beats the docs.

## 🧩 Architecture

- `src/provider-factory.ts` — the shared pi-ai provider factory. Wrapper chain (outermost → innermost): HTTP attempt tap → cache-anomaly capture → over-context classification → platform features → strict sanitizer.
- `src/fetch-models.ts` — live `/models` parse (`context_length`, `capabilities`), catalog-scoped merge, read-time stale-catalog overlay (issue #19 pattern).
- `src/virtual-models.ts` — short-id registration through pi virtual models.
- `src/platform-features.ts` — platform tools + paranoid headers.
- `src/usage.ts` — the credits endpoint client and `/qdiv0-usage`.
- `src/context-overflow-classifier.ts` — the over-capacity 400 → pi overflow rewrite.
- `scripts/manual-overrides.ts` + `scripts/generate-models.ts` — the measured catalog build.

## 📦 Installation

```bash
pi install npm:@gtrabanco/pi-qdiv0-unlimited-provider
export QDIV0_API_KEY=sk-...   # or run /login qdiv0 inside pi
```

## 🔗 Related

- [README.es.md](./README.es.md) — espejo en español de este README.
- [QDivZero unlimited docs](https://qdiv0.com/en/docs/unlimited/) — the tier this catalog measures.
- [pi custom providers](https://pi.dev) — the extension host this package targets.