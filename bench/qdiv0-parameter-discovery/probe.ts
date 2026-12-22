/**
 * QDivZero parameter-discovery battery — the harness behind the measured
 * catalog (2026-12-09). It reproduces every live probe that feeds
 * `scripts/manual-overrides.ts`, step by step, with the same prompts so a
 * replay is comparable byte-for-byte.
 *
 * This file RUNS against the live gateway and must never be imported by
 * `src/` or `test/` (the network guard would throw). Run it by hand:
 *
 *   QDIV0_API_KEY=sk-... bun bench/qdiv0-parameter-discovery/probe.ts models
 *   QDIV0_API_KEY=sk-... bun bench/qdiv0-parameter-discovery/probe.ts ladder
 *   QDIV0_API_KEY=sk-... bun bench/qdiv0-parameter-discovery/probe.ts maxtok
 *   QDIV0_API_KEY=sk-... bun bench/qdiv0-parameter-discovery/probe.ts ceiling
 *   QDIV0_API_KEY=sk-... bun bench/qdiv0-parameter-discovery/probe.ts vision
 *   QDIV0_API_KEY=sk-... bun bench/qdiv0-parameter-discovery/probe.ts tools
 *   QDIV0_API_KEY=sk-... bun bench/qdiv0-parameter-discovery/probe.ts credits
 *   QDIV0_API_KEY=sk-... bun bench/qdiv0-parameter-discovery/probe.ts classifier-images
 *
 * Every chat step accepts optional model ids after the step name to narrow the
 * run (e.g. `ladder unlimited:qwen/qwen4-35b-hermes`); with none it walks the
 * full unlimited list.
 *
 * Steps (mirrors AGENTS.md "Parameter discovery and probing"):
 *
 *   models   GET /v1/models — record id, context_length, capabilities.
 *   ladder   one chat completion per effort level per model, reading
 *            usage.completion_tokens_details.reasoning_tokens; `none` must
 *            give 0 and a 400 excludes the level (this is what pins
 *            `minimal: null` on the Qwen models and `max` off their ladder).
 *   maxtok   max_tokens 64 with reasoning_effort high: finish_reason "length"
 *            with completion_tokens == max_tokens and empty content proves the
 *            field bounds reasoning PLUS answer (`maxTokensField: "max_tokens"`).
 *   ceiling  max_tokens 262144 answers 200 on every model; ~240k-token prompt
 *            answers 200, ~280k answers HTTP 400 "GPU selection or capacity is
 *            unavailable." — the over-context signal the classifier keys on.
 *   vision   a 1×1 red PNG as an image_url data URL; the answer names the color.
 *   tools    one OpenAI function tool (`get_weather`); a correct tool call with
 *            finish_reason tool_calls proves tool calling.
 *   credits  GET /v1/billing/subscriptions/credits — the pool shape behind
 *            /qdiv0-usage (allowance, available, reserved, period, model rows).
 *   classifier-images  POST /v1/systemone with 1..N red-PNG data URLs; the
 *            largest image count that answers 200 is the classifier model's
 *            inputLimits.images.maxPerRequest (binary search after the first
 *            rejection). Defaults to the two measured clef-2 ids; pass model
 *            ids to probe another authorized classifier.
 *
 * A transport failure (timeout, refused connection) records `status 0` and
 * lets the battery continue — a degraded gateway must not kill the run. The
 * affected step prints the failure; rerun it alone once the gateway responds.
 *
 * Record per call: HTTP status, prompt/completion/reasoning token counts.
 * A measurement beats the docs; re-run the affected step when the gateway
 * changes and update MANUAL_OVERRIDES with the new dated note.
 */

const BASE = "https://api.qdiv0.com";

/** Per-request timeout (ms); the gateway can queue inference for tens of seconds. */
const PROBE_TIMEOUT_MS = Number(process.env.QDIV0_PROBE_TIMEOUT_MS ?? 120_000);

const MODELS = [
	"unlimited:qwen/qwen-3.8-27b",
	"unlimited:qwen/qwen3.6-35b",
	"unlimited:qwen/qwen4-35b",
	"unlimited:qwen/qwen4-35b-pi",
	"unlimited:qwen/qwen4-35b-hermes",
	"unlimited:qwen/qwen4-35b-opencode",
	"unlimited:fusion",
	"unlimited:z.ai/glm-5.3-flash",
] as const;

const CLASSIFIER_IMAGE_MODELS = ["subscription:cloudflare/clef-2", "public:clef-2"] as const;

const LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** 1×1 red PNG — the vision probe payload. */
const RED_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function requireKey(): string {
	const key = process.env.QDIV0_API_KEY;
	if (!key) throw new Error("QDIV0_API_KEY is not set — probes spend quota");
	return key;
}

async function chat(
	key: string,
	body: Record<string, unknown>,
): Promise<{ status: number; data: Record<string, any> | null; failure?: string }> {
	try {
		const res = await fetch(`${BASE}/v1/chat/completions`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${key}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		const data = (await res.json().catch(() => null)) as Record<string, any> | null;
		return { status: res.status, data };
	} catch (error) {
		// status 0 = transport failure (timeout, refused connection): the step
		// records it and the battery continues instead of dying mid-run.
		return { status: 0, data: null, failure: error instanceof Error ? error.message : String(error) };
	}
}

async function systemone(
	key: string,
	body: Record<string, unknown>,
): Promise<{ status: number; data: Record<string, any> | null; text: string }> {
	let res: Response;
	try {
		res = await fetch(`${BASE}/v1/systemone`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${key}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
	} catch (error) {
		// status 0 = transport failure; the failure text rides `text` so the
		// classifier-images sweep can report it instead of crashing.
		return { status: 0, data: null, text: error instanceof Error ? error.message : String(error) };
	}
	const text = await res.text();
	let data: Record<string, any> | null = null;
	try {
		data = JSON.parse(text) as Record<string, any>;
	} catch {
		data = null;
	}
	return { status: res.status, data, text };
}

async function models(key: string, _targets: string[]): Promise<void> {
	try {
		const res = await fetch(`${BASE}/v1/models`, {
			headers: { Authorization: `Bearer ${key}` },
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		const data = (await res.json().catch(() => null)) as { data?: Array<Record<string, any>> } | null;
		console.log("HTTP", res.status, "rows:", data?.data?.length);
		for (const row of data?.data ?? []) {
			if (!String(row.id).startsWith("unlimited:")) continue;
			console.log(row.id, "context_length:", row.context_length, "capabilities:", JSON.stringify(row.capabilities));
		}
	} catch (error) {
		console.log("HTTP 0 |", error instanceof Error ? error.message : String(error));
	}
}

async function ladder(key: string, targets: string[]): Promise<void> {
	for (const model of targets.length > 0 ? targets : MODELS) {
		const out: string[] = [];
		for (const level of LEVELS) {
			const { status, data, failure } = await chat(key, {
				model,
				messages: [{ role: "user", content: "Reply with exactly: OK" }],
				max_tokens: 512,
				reasoning_effort: level,
			});
			if (status !== 200 || !data) {
				const reason = data?.error?.message ?? failure;
				out.push(`${level}=HTTP${status}${reason ? `:${String(reason).slice(0, 40)}` : ""}`);
				continue;
			}
			const message = data.choices?.[0]?.message;
			const reasoning = data.usage?.completion_tokens_details?.reasoning_tokens ?? 0;
			const reasoningChars = typeof message?.reasoning === "string" ? message.reasoning.length : 0;
			const contentChars = typeof message?.content === "string" ? message.content.length : 0;
			out.push(
				`${level}=ok(ct${data.usage?.completion_tokens ?? 0},rt${reasoning},rch${reasoningChars},cch${contentChars})`,
			);
		}
		console.log(model, "->", out.join(" "));
	}
}

async function maxtok(key: string, targets: string[]): Promise<void> {
	for (const model of targets.length > 0 ? targets : MODELS) {
		const { status, data } = await chat(key, {
			model,
			messages: [{ role: "user", content: "di OK" }],
			max_tokens: 64,
			reasoning_effort: "high",
		});
		const choice = data?.choices?.[0];
		console.log(
			model,
			"-> HTTP",
			status,
			"| finish_reason:",
			choice?.finish_reason,
			"| completion_tokens:",
			data?.usage?.completion_tokens,
			"| content:",
			JSON.stringify(choice?.message?.content ?? null).slice(0, 60),
		);
	}
}

async function ceiling(key: string, targets: string[]): Promise<void> {
	for (const model of targets.length > 0 ? targets : MODELS) {
		const { status } = await chat(key, {
			model,
			messages: [{ role: "user", content: "di OK" }],
			max_tokens: 262_144,
			reasoning_effort: "none",
		});
		console.log(model, "max_tokens 262144 -> HTTP", status);
	}
}

async function vision(key: string, targets: string[]): Promise<void> {
	for (const model of targets.length > 0 ? targets : MODELS) {
		const { status, data } = await chat(key, {
			model,
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "What color is this image? One word." },
						{
							type: "image_url",
							image_url: { url: `data:image/png;base64,${RED_PNG}` },
						},
					],
				},
			],
			max_tokens: 256,
			reasoning_effort: "none",
		});
		console.log(
			model,
			"-> HTTP",
			status,
			"| answer:",
			JSON.stringify(data?.choices?.[0]?.message?.content ?? null).slice(0, 60),
		);
	}
}

async function tools(key: string, targets: string[]): Promise<void> {
	for (const model of targets.length > 0 ? targets : MODELS) {
		const { status, data } = await chat(key, {
			model,
			messages: [{ role: "user", content: "What's the weather in Paris? Use the get_weather tool." }],
			tools: [
				{
					type: "function",
					function: {
						name: "get_weather",
						description: "Get the current weather for a city",
						parameters: {
							type: "object",
							properties: { city: { type: "string" } },
							required: ["city"],
						},
					},
				},
			],
			tool_choice: "auto",
			max_tokens: 512,
			reasoning_effort: "none",
		});
		const choice = data?.choices?.[0];
		const call = choice?.message?.tool_calls?.[0];
		console.log(
			model,
			"-> HTTP",
			status,
			"| finish_reason:",
			choice?.finish_reason,
			"| tool_call:",
			call
				? `${call.function?.name}(${call.function?.arguments})`
				: JSON.stringify(choice?.message?.content ?? null).slice(0, 80),
		);
	}
}

async function classifierImages(key: string, targets: string[]): Promise<void> {
	const models = targets.length > 0 ? targets : CLASSIFIER_IMAGE_MODELS;
	const ask = (model: string, count: number) =>
		systemone(key, {
			model,
			state: { message: "The image is a solid color." },
			questions: {
				isRed: {
					type: "noul",
					instructions: "Is this image red?",
					criteria: { true: "Red image", false: "Not red" },
				},
			},
			images: Array.from({ length: count }, () => `data:image/png;base64,${RED_PNG}`),
		});
	for (const model of models) {
		let ok = 0;
		let fail = 0;
		let transportFailed = false;
		let failText = "";
		for (let count = 1; count <= 1024; count *= 2) {
			const result = await ask(model, count);
			if (result.status !== 200) {
				transportFailed = result.status === 0;
				fail = count;
				failText = result.text.slice(0, 120);
				break;
			}
			ok = count;
		}
		// A transport failure mid-search cannot bound the limit (the gateway
		// never answered): stop instead of bisecting toward a bogus cap.
		while (!transportFailed && fail > 0 && ok + 1 < fail) {
			const mid = Math.floor((ok + fail) / 2);
			const result = await ask(model, mid);
			if (result.status !== 200) {
				transportFailed = result.status === 0;
				fail = mid;
				failText = result.text.slice(0, 120);
			} else {
				ok = mid;
			}
		}
		console.log(
			model,
			"-> max accepted images:",
			ok,
			transportFailed
				? `| transport failure at count ${fail} (${failText}) — limit unresolved, rerun when the gateway responds`
				: fail > 0
					? `| first rejection: ${fail} (${failText})`
					: "| no rejection up to 1024",
		);
	}
}

async function credits(key: string, _targets: string[]): Promise<void> {
	try {
		const res = await fetch(`${BASE}/v1/billing/subscriptions/credits`, {
			headers: { Authorization: `Bearer ${key}` },
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		// text, not json: a degraded gateway answers HTML and the body must print.
		console.log("HTTP", res.status, (await res.text()).slice(0, 800));
	} catch (error) {
		console.log("HTTP 0 |", error instanceof Error ? error.message : String(error));
	}
}

const STEPS: Record<string, (key: string, targets: string[]) => Promise<void>> = {
	models,
	ladder,
	maxtok,
	ceiling,
	vision,
	tools,
	credits,
	"classifier-images": classifierImages,
};

const step = process.argv[2];
if (!step || !Object.hasOwn(STEPS, step)) {
	console.error(`usage: bun bench/qdiv0-parameter-discovery/probe.ts <${Object.keys(STEPS).join("|")}> [model ...]`);
	process.exit(1);
}
await STEPS[step]!(requireKey(), process.argv.slice(3));
