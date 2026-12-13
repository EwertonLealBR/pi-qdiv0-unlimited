/**
 * Contract — the host backstop must sit BEHIND the in-provider watchdog's
 * full ladder walk (issue #3 follow-up, advisory A-5 closed).
 *
 * The provider watchdog's report level fires at 900 s (15 min); the host
 * script stops sessions whose transcript is silent past its own window. If
 * the host default were at or below the ladder walk, the backstop could
 * kill a healthy session mid-ladder (or mid-tool, since the script cannot
 * see pi's pending tool set). The default must therefore be strictly
 * greater than DEFAULT_IDLE_REPORT_AFTER_MS, and script + both README
 * mirrors + CHANGELOG must agree.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { DEFAULT_IDLE_REPORT_AFTER_MS } from "../src/idle-watchdog.ts";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..");

describe("host backstop window (A-5)", () => {
	const script = readFileSync(join(ROOT, "scripts/qdiv0-piweb-watchdog.mjs"), "utf8");

	test("script default exceeds the in-provider ladder walk", () => {
		const match = script.match(/WATCHDOG_IDLE_MINUTES \?\? (\d+)/);
		expect(match).not.toBeNull();
		const defaultMinutes = Number(match![1]!);
		expect(defaultMinutes * 60_000).toBeGreaterThan(DEFAULT_IDLE_REPORT_AFTER_MS);
		expect(defaultMinutes).toBe(20);
	});

	test("README mirrors name the same default", () => {
		expect(readFileSync(join(ROOT, "README.md"), "utf8")).toContain("default 20 minutes");
		expect(readFileSync(join(ROOT, "README.es.md"), "utf8")).toContain("por defecto 20 minutos");
	});
});
