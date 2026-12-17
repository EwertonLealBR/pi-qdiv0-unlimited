import { describe, expect, test } from "bun:test";
import type { AssistantMessage, AssistantMessageEventStream, ProviderStreams } from "@earendil-works/pi-ai";
import {
	COLD_JUMP_MAX_RETRIES,
	isColdJump400Message,
	QDIV0_NO_PUBLIC_DIAGNOSTIC_SIGNAL,
	withColdJumpRetry,
} from "../src/cold-jump-retry.ts";

const COLD_ERROR_MESSAGE = `400: {"message":"Inference failed. ${QDIV0_NO_PUBLIC_DIAGNOSTIC_SIGNAL}"}`;

function assistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		provider: "qdiv0",
		api: "openai-completions",
		model: "glm-5.3-flash",
		content: [],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: COLD_ERROR_MESSAGE,
		timestamp: 1,
		...overrides,
	} as AssistantMessage;
}

/** A terminal-only inner stream whose result is the given message. */
function terminalStream(message: AssistantMessage): AssistantMessageEventStream {
	return {
		result: async () => message,
		[Symbol.asyncIterator]: async function* () {
			yield { type: "error", reason: message.stopReason, error: message };
		},
	} as unknown as AssistantMessageEventStream;
}

function makeApi(messages: AssistantMessage[]): { api: ProviderStreams; calls: { count: () => number } } {
	let count = 0;
	const next = () => {
		const message = messages[Math.min(count, messages.length - 1)]!;
		count += 1;
		return terminalStream(message);
	};
	const api = {
		stream: next,
		streamSimple: () => next(),
	} as unknown as ProviderStreams;
	return { api, calls: { count: () => count } };
}

describe("isColdJump400Message", () => {
	test("matches the measured signature: error stop, no-public-diagnostic body, zero usage", () => {
		expect(isColdJump400Message(assistantMessage())).toBe(true);
	});

	test("rejects the same body when the inference actually allocated tokens", () => {
		expect(isColdJump400Message(assistantMessage({ usage: { ...assistantMessage().usage, input: 50_000 } }))).toBe(
			false,
		);
	});

	test("rejects non-error stops and unrelated error bodies", () => {
		expect(isColdJump400Message(undefined)).toBe(false);
		expect(isColdJump400Message(assistantMessage({ stopReason: "stop" }))).toBe(false);
		expect(
			isColdJump400Message(assistantMessage({ errorMessage: "400: GPU selection or capacity is unavailable." })),
		).toBe(false);
	});
});

describe("withColdJumpRetry", () => {
	test("retries the cold-jump 400 and surfaces the recovered result as done", async () => {
		const { api, calls } = makeApi([assistantMessage(), assistantMessage({ stopReason: "stop" })]);
		const retries: number[] = [];
		const wrapped = withColdJumpRetry(api, {
			sleep: async (ms) => {
				retries.push(ms);
			},
		});
		const final = await wrapped.stream({} as never, {} as never, {} as never).result();
		expect(final?.stopReason).toBe("stop");
		expect(calls.count()).toBe(2);
		expect(retries.length).toBe(1);
		expect(retries[0]).toBeGreaterThan(0);
	});

	test("gives up after the bounded retries and surfaces the last cold 400", async () => {
		const { api, calls } = makeApi([assistantMessage()]);
		const wrapped = withColdJumpRetry(api, { sleep: async () => undefined });
		const final = await wrapped.stream({} as never, {} as never, {} as never).result();
		expect(final?.stopReason).toBe("error");
		expect(final?.errorMessage).toContain(QDIV0_NO_PUBLIC_DIAGNOSTIC_SIGNAL);
		expect(calls.count()).toBe(1 + COLD_JUMP_MAX_RETRIES);
		// 2026-12-17 measured schedule (see src/cold-jump-retry.ts): 3 retries spanning
		// ~2.5 min — the capacity-refusal window the old 2-retry schedule never outlived.
		expect(COLD_JUMP_MAX_RETRIES).toBe(3);
	});

	test("never retries an unrelated 400, even with the same zero usage", async () => {
		const { api, calls } = makeApi([
			assistantMessage({ errorMessage: "400: GPU selection or capacity is unavailable." }),
		]);
		const wrapped = withColdJumpRetry(api, { sleep: async () => undefined });
		const final = await wrapped.stream({} as never, {} as never, {} as never).result();
		expect(final?.errorMessage).toBe("400: GPU selection or capacity is unavailable.");
		expect(calls.count()).toBe(1);
	});

	test("never retries a real inference error carrying usage", async () => {
		const { api, calls } = makeApi([
			assistantMessage({ errorMessage: COLD_ERROR_MESSAGE, usage: { ...assistantMessage().usage, input: 90_000 } }),
		]);
		const wrapped = withColdJumpRetry(api, { sleep: async () => undefined });
		await wrapped.stream({} as never, {} as never, {} as never).result();
		expect(calls.count()).toBe(1);
	});

	test("streamSimple retries with the same contract", async () => {
		const { api, calls } = makeApi([assistantMessage(), assistantMessage({ stopReason: "stop" })]);
		const wrapped = withColdJumpRetry(api, { sleep: async () => undefined });
		const final = await wrapped.streamSimple({} as never, {} as never, {} as never).result();
		expect(final?.stopReason).toBe("stop");
		expect(calls.count()).toBe(2);
	});

	test("the failed attempt yields its terminal error event and result() carries the recovery", async () => {
		// A cold-jump 400 aborts before any content chunk, so the only event the
		// failed attempt can emit is its terminal error; the recovered message
		// arrives through result() (pi's driver consumes result(), TUIs key on it).
		const { api } = makeApi([assistantMessage(), assistantMessage({ stopReason: "stop" })]);
		const wrapped = withColdJumpRetry(api, { sleep: async () => undefined });
		const stream = wrapped.stream({} as never, {} as never, {} as never);
		const events: string[] = [];
		for await (const event of stream) {
			events.push((event as { type: string }).type);
		}
		const final = await stream.result();
		expect(final?.stopReason).toBe("stop");
		expect(events).toEqual(["error"]);
	});
});
