#!/usr/bin/env bun
/**
 * Differential probe — issue #3 (idle watchdog: a pending tool is not silence).
 *
 * Drives the watchdog module from an arbitrary tree root through the same
 * silent-run matrix and prints one JSON row per scenario: the levels fired,
 * the abort timeline, the kick count and the sidecar row count. Run it against
 * a `git archive <base>` scratch copy and against this tree and diff the two
 * outputs: the quiet and settled runs must stay identical, the no-tool park
 * moves only by the requested threshold raise, and the tool-pending scenario
 * must stop escalating mid-tool.
 *
 * Usage:
 *   bun bench/3-idle-watchdog-tool-silence/diff-probe.ts <tree-root>
 *
 * The tree root is imported dynamically so the same script measures both the
 * base commit and the change without copying files into a worktree.
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";

interface WatchdogModule {
	createIdleWatchdog(options: Record<string, unknown>): {
		events: {
			record(event: string, payload?: unknown): void;
			setActiveProvider?(capture: { present: boolean; provider: unknown } | undefined): void;
		};
		control: { firedLevels(): string[] };
		setAbortHook(hook: () => void): void;
		setKickHook(hook: (content: string) => void): void;
		dispose(): void;
	};
}

interface Probe {
	step(ticks: number, event?: string, payload?: unknown): void;
	report(): { fired: string[]; aborts: number[]; kicks: number; rows: number };
}

const STEP_MS = 30_000;

function makeProbe(mod: WatchdogModule): Probe {
	let t = 0;
	const timers: Array<{ fireAt: number; fn: () => void }> = [];
	const aborts: number[] = [];
	const kicks: string[] = [];
	const rows: unknown[] = [];
	const dog = mod.createIdleWatchdog({
		now: () => t,
		setIntervalImpl: (fn: () => void, intervalMs: number) => {
			const run = () => {
				fn();
				timers.push({ fireAt: t + intervalMs, fn: run });
			};
			timers.push({ fireAt: t + intervalMs, fn: run });
			return 1;
		},
		clearIntervalImpl: () => {
			timers.length = 0;
		},
		sink: { record: (entry: unknown) => rows.push(entry) },
		warn: () => {},
	});
	dog.setAbortHook(() => aborts.push(t));
	dog.setKickHook((content: string) => kicks.push(content));
	// Provider-gate fixture (D-3-07): a qdiv0 session, so the probe measures
	// the ladder itself (the gate's non-qdiv0 paths are unit-tested).
	dog.events.setActiveProvider?.({ present: true, provider: "qdiv0" });
	return {
		step(ticks, event, payload) {
			for (let i = 0; i < ticks; i++) {
				t += STEP_MS;
				for (let index = 0; index < timers.length;) {
					const timer = timers[index]!;
					if (timer.fireAt <= t) {
						timers.splice(index, 1);
						timer.fn();
					} else index++;
				}
			}
			if (event !== undefined) dog.events.record(event, payload);
		},
		report() {
			return {
				fired: dog.control.firedLevels(),
				aborts: [...aborts],
				kicks: kicks.length,
				rows: rows.length,
			};
		},
	};
}

const root = process.argv[2];
if (root === undefined) throw new Error("usage: bun diff-probe.ts <tree-root>");
const mod = (await import(pathToFileURL(join(root, "src/idle-watchdog.ts")).href)) as WatchdogModule;

const TOOL_START = {
	toolCallId: "call-1",
	toolName: "bash",
	args: { command: "sleep 110" },
};
const TOOL_END = {
	toolCallId: "call-1",
	toolName: "bash",
	result: {},
	isError: false,
};

/** Each scenario is one measured shape; `settled`/`quiet` are the no-delta controls. */
const scenarios: Record<string, (step: Probe["step"]) => void> = {
	"quiet-run": (step) => {
		step(1, "agent_start");
		for (let i = 0; i < 20; i++) step(1, "message_update");
	},
	park: (step) => {
		step(1, "agent_start");
		step(12);
	},
	settled: (step) => {
		step(1, "agent_start");
		step(1, "agent_settled");
		step(12);
	},
	"tool-pending": (step) => {
		step(1, "agent_start");
		step(0, "tool_execution_start", TOOL_START);
		step(4);
		step(0, "tool_execution_end", TOOL_END);
		step(12);
	},
	"tool-updates": (step) => {
		step(1, "agent_start");
		step(0, "tool_execution_start", TOOL_START);
		for (let i = 0; i < 8; i++) step(1, "tool_execution_update", { ...TOOL_START, partialResult: "." });
	},
};

const out: Record<string, unknown> = {};
for (const [name, run] of Object.entries(scenarios)) {
	const probe = makeProbe(mod);
	run(probe.step);
	out[name] = probe.report();
}
console.log(JSON.stringify(out, null, 2));
