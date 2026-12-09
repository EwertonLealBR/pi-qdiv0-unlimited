# @gtrabanco/pi-qdiv0-unlimited-provider

[![Version](https://img.shields.io/badge/version-1.8.0-blue)](https://github.com/gtrabanco/pi-qdiv0-provider/releases)

Provider de QDivZero ([api.qdiv0.com](https://qdiv0.com)) para [pi](https://pi.dev): registra los cinco modelos del **tier unlimited** con cada valor de capacidad medido contra el gateway en vivo, expone ids cortos de modelo mediante modelos virtuales, informa de tu pool de AI Credits y añade las platform tools y el modo paranoico del gateway tras gates de entorno.

> English: [README.md](./README.md) — mirror of this file with the same structure.

- **Rango peer:** `@earendil-works/pi-ai` / `@earendil-works/pi-coding-agent` `^1.4.0` (verificado contra pi 1.8.0).
- **Auth:** `QDIV0_API_KEY` o `/login qdiv0` (la credencial almacenada de pi gana).

## ✨ Features

| Feature | Qué hace |
| --- | --- |
| **Catálogo medido** | Los cinco modelos chat `unlimited:*`, cada valor trazado a un probe en vivo (2026-12-09) o a https://qdiv0.com/en/docs/unlimited/ con su fecha — `scripts/manual-overrides.ts` es la fuente única y `bun run generate-models` falla ante cualquier campo ausente. |
| **Refresco de capacidades en vivo** | Las filas de `GET /v1/models` llevan `context_length` y un array `capabilities`; el `context_length` del endpoint siempre gana sobre el snapshot en tiempo de lectura, y las filas sin `completion` (embedding, rerank, audio, decision) se clasifican no-chat y nunca se registran. |
| **Ámbito del catálogo** | Los ids en vivo fuera del catálogo generado se informan, nunca se registran — un modelo placeholder fabricaría capacidades que el endpoint nunca declaró. Los tiers `subscription:`/`public:` pertenecen a tu `models.json` y al endpoint de créditos. |
| **Ids cortos vía modelos virtuales** | `qdiv0/fusion`, `qdiv0/qwen4-35b`, … enrutan 1:1 a los ids físicos `unlimited:*` (pi ≥ 0.99); el wire conserva el id del gateway. |
| **Informe de AI Credits** | `/qdiv0-usage` renderiza el pool desde `GET /v1/billing/subscriptions/credits`: allowance, disponible, reservado, período de renovación, las filas unlimited de coste 0 y las tarifas por modelo. |
| **Clasificador de sobre-contexto** | QDivZero responde a una petición fuera de ventana con HTTP 400 "GPU selection or capacity is unavailable." (medido); el clasificador lo reescribe como overflow reconocible por pi para que la sesión compacte en vez de atascarse. |
| **Sanitizador estricto de payload** | Cada body de `/chat/completions` se reconcilia antes de salir de pi — ids de tool-call vacíos, resultados huérfanos y el rename `max_completion_tokens` → `max_tokens`, con gate por modelo. |
| **Platform tools y modo paranoico** | Web search / vector-DB y headers `x-paranoid` con gate de entorno, ambos OFF por defecto (ver abajo). |
| **Sidecars de evidencia** | Taps de intentos HTTP, sidecars de response-ray y cache-anomaly con compactación acotada, que alimentan `/qdiv0-debug`. |
| **Header de atribución** | `X-Pi-Provider: gtrabanco/pi-qdiv0-unlimited-provider@<version>` en cada petición, eliminado por `QDIV0_NO_ATTRIBUTION`. |

## 📊 Models

### Chat models

| id | ventana de contexto | max tokens | input | reasoning | escalera de esfuerzo |
| --- | --- | --- | --- | --- | --- |
| `unlimited:fusion` | 262,144 | 262,144 | texto + imagen | no | — (0 reasoning tokens en todos los niveles, medido) |
| `unlimited:qwen/qwen-3.8-27b` | 262,144 | 262,144 | texto + imagen | sí | none, low, medium, high, xhigh |
| `unlimited:qwen/qwen3.6-35b` | 256,000 | 262,144 | texto + imagen | sí | none, low, medium, high, xhigh |
| `unlimited:qwen/qwen4-35b` | 262,144 | 262,144 | texto + imagen | sí | none, low, medium, high, xhigh |
| `unlimited:z.ai/glm-5.3-flash` | 1,000,000 | 262,144 | texto + imagen | sí | none … max (el único que acepta `minimal` y `max`) |

`minimal` está excluido en los modelos Qwen (HTTP 400, medido) y `max` no se ofrece allí; GLM 5.3 Flash acepta la escalera completa. `off` mapea a `none` en todas partes (medido: 0 reasoning tokens).

### Short ids (modelos virtuales)

| short id | id físico |
| --- | --- |
| `qdiv0/fusion` | `unlimited:fusion` |
| `qdiv0/qwen-3.8-27b` | `unlimited:qwen/qwen-3.8-27b` |
| `qdiv0/qwen3.6-35b` | `unlimited:qwen/qwen3.6-35b` |
| `qdiv0/qwen4-35b` | `unlimited:qwen/qwen4-35b` |
| `qdiv0/glm-5.3-flash` | `unlimited:z.ai/glm-5.3-flash` |

## 🔧 Commands

| comando | qué hace |
| --- | --- |
| `/qdiv0-usage` | Allowance de AI Credits, período y tarifas por modelo (sin key: guía estática). |
| `/qdiv0-usage help` | línea de uso. |
| `/qdiv0-debug [tema] [--window N] [--interval …] [--emit] …` | informe local de evidencia redactado desde los sidecars de la sesión; nada se sube salvo que compartas el zip emitido. |

## ⚙️ Configuration

### Environment variables

| variable | efecto |
| --- | --- |
| `QDIV0_API_KEY` | API key cuando `/login qdiv0` no ha almacenado ninguna. |
| `QDIV0_NO_ATTRIBUTION=1` | elimina el header `X-Pi-Provider`. |
| `QDIV0_PARANOID=mask\|redacted` | envía `x-paranoid: true` + `x-paranoid-mode` en cada petición. |
| `QDIV0_WEB_SEARCH=1` | añade la platform tool `{ type: "web_search" }` del gateway. |
| `QDIV0_VECTOR_DB=<slug>` | añade la tool de recuperación de la base de datos vectorial indicada. |
| `QDIV0_VECTOR_TOP_K=<n>` | profundidad de recuperación opcional. |
| `QDIV0_VECTOR_ALLOW_WRITE=1` | deja que el modelo escriba en la base vectorial. |
| `QDIV0_VECTOR_DESCRIPTION=<texto>` | pista opcional de descripción de la tool. |

### Platform tools y modo paranoico

Ambos están OFF por defecto. Las platform tools se añaden en un hook `onPayload` *dentro* del sanitizador estricto, para que las entradas de tool-type del gateway sobrevivan la reconciliación del payload; los headers paranoicos viajan en `StreamOptions.headers`. Ningún valor se envía si su gate no está activo.

## 🔍 Parameter discovery and probing

Cada número del catálogo se midió, no se copió de prosa. La batería de 2026-12-09 (harness: `bench/qdiv0-parameter-discovery/probe.ts`, un paso por flag):

1. **Lista de modelos** — `GET /v1/models` con la key de la cuenta: 43 filas; los cinco ids `unlimited:*` llevan `context_length` y `capabilities`.
2. **Escalera de esfuerzo por modelo** — una llamada por nivel (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) leyendo `usage.completion_tokens_details.reasoning_tokens`: `none` → 0 en todas partes; `minimal` y `max` → HTTP 400 en los modelos Qwen; GLM responde las siete.
3. **Semántica de `max_tokens`** — `max_tokens: 64` con `reasoning_effort: high` → `finish_reason: "length"`, `completion_tokens: 64`, contenido vacío: el campo acota reasoning MÁS respuesta, así que cada modelo declara `maxTokensField: "max_tokens"`.
4. **Techo** — `max_tokens: 262144` responde 200 en todos los modelos; prompts de ~280k tokens responden HTTP 400 "GPU selection or capacity is unavailable." (3/3), ~240k responde 200.
5. **Visión** — un PNG rojo 1×1 como data URL de `image_url`: todos los modelos responden "Rojo".
6. **Contrato del gateway** — rol `system` (incluso a mitad de conversación), aceptación de `tools`, chunks de usage en streaming, presencia de `finish_reason` y la forma del endpoint de créditos (`GET /v1/billing/subscriptions/credits`).

Disciplina de procedencia: cada valor vive en `scripts/manual-overrides.ts` con una nota que cita su fuente y fecha; `bun run generate-models` regenera el catálogo y falla si falta un campo. Re-verifica cuando el endpoint cambie — una medición gana a los docs.

## 🧩 Architecture

- `src/provider-factory.ts` — la fábrica compartida de providers pi-ai. Cadena de wrappers (más externo → más interno): tap de intentos HTTP → captura cache-anomaly → clasificación de sobre-contexto → platform features → sanitizador estricto.
- `src/fetch-models.ts` — parse del `/models` en vivo (`context_length`, `capabilities`), merge con ámbito de catálogo y overlay de catálogo obsoleto en tiempo de lectura (patrón issue #19).
- `src/virtual-models.ts` — registro de ids cortos mediante modelos virtuales de pi.
- `src/platform-features.ts` — platform tools + headers paranoicos.
- `src/usage.ts` — el cliente del endpoint de créditos y `/qdiv0-usage`.
- `src/context-overflow-classifier.ts` — el rewrite 400 de sobre-capacidad → overflow de pi.
- `scripts/manual-overrides.ts` + `scripts/generate-models.ts` — el build del catálogo medido.

## 📦 Installation

```bash
pi install npm:@gtrabanco/pi-qdiv0-unlimited-provider
export QDIV0_API_KEY=sk-...   # o ejecuta /login qdiv0 dentro de pi
```

## 🔗 Related

- [README.md](./README.md) — English mirror of this README.
- [QDivZero unlimited docs](https://qdiv0.com/en/docs/unlimited/) — el tier que este catálogo mide.
- [pi custom providers](https://pi.dev) — el host de extensiones al que apunta este paquete.