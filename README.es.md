# @gtrabanco/pi-qdiv0-unlimited-provider

[![Version](https://img.shields.io/badge/version-1.8.1-blue)](https://github.com/gtrabanco/pi-qdiv0-provider/releases)

Provider de QDivZero ([api.qdiv0.com](https://qdiv0.com)) para [pi](https://pi.dev): registra los cinco modelos del **tier unlimited** con cada valor de capacidad medido contra el gateway en vivo, expone ids cortos de modelo mediante modelos virtuales, informa de tu pool de AI Credits y añade las platform tools y el modo paranoico del gateway tras gates de entorno.

> English: [README.md](./README.md) — mirror of this file with the same structure.

- **Rango peer:** `@earendil-works/pi-ai` / `@earendil-works/pi-coding-agent` `^1.4.0` (verificado contra pi 1.8.0).
- **Auth:** `QDIV0_API_KEY` o `/login qdiv0` (la credencial almacenada de pi gana).

## ✨ Features

| Feature | Qué hace |
| --- | --- |
| **Catálogo medido** | Todo el plan de QDivZero: los cinco modelos `unlimited:*` medidos más los 12 modelos chat `subscription:*` con coste en créditos del plan, cada valor trazado a un probe en vivo (2026-12-09) o a https://qdiv0.com/en/docs/unlimited/ con su fecha — `scripts/manual-overrides.ts` es la fuente única y `bun run generate-models` falla ante cualquier campo ausente. |
| **Refresco de capacidades en vivo** | Las filas de `GET /v1/models` llevan `context_length` y un array `capabilities`; el `context_length` del endpoint siempre gana sobre el snapshot en tiempo de lectura, y las filas sin `completion` (embedding, rerank, audio, decision) se clasifican no-chat y nunca se registran. |
| **Ámbito del catálogo** | Los ids en vivo fuera del catálogo del plan (el tier `public:` pay-as-you-go, lanzamientos nuevos) se informan, nunca se registran — un modelo placeholder fabricaría capacidades que el endpoint nunca declaró. El límite del plan es la lista de modelos del endpoint de créditos. |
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

`minimal` está excluido en los modelos Qwen (HTTP 400, medido) y `max` no se ofrece allí; GLM 5.3 Flash acepta la escalera completa. En las filas del plan con coste en créditos la escalera completa respondió HTTP 200 salvo `minimal` en la familia OpenAI (HTTP 503 persistente, 3/3). `off` mapea a `none` en todos los modelos con reasoning (medido: 0 reasoning tokens).

### Modelos del plan con coste en créditos (tier subscription, AI Credits)

El plan también comparte una lista premium facturada en AI Credits a tarifas por modelo (`GET /v1/billing/subscriptions/credits`, 2026-12-09); esos ids también están en el catálogo y se registran — medidos 2026-12-09 igual que los unlimited (batería por modelo: escalera de esfuerzo, `max_tokens` 131072, visión red-PNG donde la fila declara `vision`):

| id | contexto | maxTokens | input | escalera | créditos (in/out por Mtok) |
| --- | --- | --- | --- | --- | --- |
| `subscription:z.ai/glm-5.3-flash` | 1,000,000 | 131,072 | texto + imagen | completa (none…max) | 901.6 / 2,833.6 |
| `subscription:z.ai/glm-5.3` | 327,680 | 131,072 | texto | completa (none…max) | 901.6 / 2,833.6 |
| `subscription:deepseek/deepseek-v4.1-flash` | 262,144 (pin; la fila omite `context_length`) | 131,072 | texto | none…max | 27.6 / 110.4 |
| `subscription:deepseek/deepseek-v4.1-flash-1017` | 1,000,000 | 131,072 | texto + imagen | none…max | 27.6 / 110.4 |
| `subscription:deepseek/deepseek-v4-flash-0731` | 1,000,000 | 131,072 | texto | none…max | 41.4 / 82.8 |
| `subscription:moonshotai/kimi-k3` | 1,000,000 | 131,072 | texto + imagen | none…max | 1,794 / 8,970 |
| `subscription:moonshotai/kimi-k3.1-pro` | 1,113,088 | 131,072 | texto + imagen | none…max | 1,288 / 6,440 |
| `subscription:openai/gpt-6.1-sol` | 1,050,000 | 131,072 | texto + imagen | none…max (sin `minimal`) | 920 / 4,600 |
| `subscription:openai/gpt-6.1-terra` | 1,050,000 | 131,072 | texto + imagen | none…max (sin `minimal`) | 920 / 4,600 |
| `subscription:openai/gpt-6-astra` | 1,050,000 | 131,072 | texto + imagen | none…max (sin `minimal`) | 4,600 / 23,000 |
| `subscription:openai/gpt-6-luna` | 1,050,000 | 131,072 | texto + imagen | none…max (sin `minimal`) | 46 / 230 |
| `subscription:amazon/ergo-1.0` | 1,000,000 | 131,072 | texto | none…max | 920 / 2,760 |

Notas medidas: la familia OpenAI nunca emitió `reasoning_content` en los probes; `minimal` respondió HTTP 503 persistente allí (3/3) así que no se ofrece. Los chunks de usage de Kimi K3.1 Pro omiten `reasoning_tokens`. Amazon Ergo 1.0 está tras una disponibilidad visiblemente intermitente (HTTP 503 que respondió 200 en un reintento posterior) — ningún nivel se excluyó por un 503 a secas. Las filas no-chat del plan (embedding, whisper, clef-flash) se quedan fuera del catálogo chat. El tier `public:` es pay-as-you-go, no forma parte del plan, y no se registra.

### Short ids (modelos virtuales)

| short id | id físico |
| --- | --- |
| `qdiv0/fusion` | `unlimited:fusion` |
| `qdiv0/qwen-3.8-27b` | `unlimited:qwen/qwen-3.8-27b` |
| `qdiv0/qwen3.6-35b` | `unlimited:qwen/qwen3.6-35b` |
| `qdiv0/qwen4-35b` | `unlimited:qwen/qwen4-35b` |
| `qdiv0/glm-5.3-flash` | `unlimited:z.ai/glm-5.3-flash` |
| `qdiv0/glm-5.3` | `subscription:z.ai/glm-5.3` |
| `qdiv0/deepseek-v4.1-flash` | `subscription:deepseek/deepseek-v4.1-flash` |
| `qdiv0/deepseek-v4-flash-0731` | `subscription:deepseek/deepseek-v4-flash-0731` |
| `qdiv0/deepseek-v4.1-flash-1017` | `subscription:deepseek/deepseek-v4.1-flash-1017` |
| `qdiv0/kimi-k3` | `subscription:moonshotai/kimi-k3` |
| `qdiv0/kimi-k3.1-pro` | `subscription:moonshotai/kimi-k3.1-pro` |
| `qdiv0/gpt-6.1-sol` | `subscription:openai/gpt-6.1-sol` |
| `qdiv0/gpt-6.1-terra` | `subscription:openai/gpt-6.1-terra` |
| `qdiv0/gpt-6-astra` | `subscription:openai/gpt-6-astra` |
| `qdiv0/gpt-6-luna` | `subscription:openai/gpt-6-luna` |
| `qdiv0/ergo-1.0` | `subscription:amazon/ergo-1.0` |

**Fallback PI WEB.** PI WEB rechaza el registro de modelos virtuales por política ([jmfederico/pi-web#549](https://github.com/jmfederico/pi-web/issues/549)); allí los mismos ids cortos se sirven como modelos alias del proveedor — cada uno 1:1 con su entrada física, añadidos tras las filas físicas, y filtrados/actualizados exactamente como sus gemelos. `registerQdiv0VirtualModels` elige el mecanismo leyendo el marcador de host `PI_WEB_SESSION`.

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
- `src/virtual-models.ts` — registro de ids cortos mediante modelos virtuales de pi; en un host PI WEB delega en las filas alias del proveedor (marcador `PI_WEB_SESSION`, jmfederico/pi-web#549).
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