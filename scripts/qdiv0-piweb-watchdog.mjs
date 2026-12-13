#!/usr/bin/env bun
/**
 * pi-web session watchdog — the guaranteed unlock for the inter-turn park.
 *
 * The measured wedge (six incidents, 2026-12-11 → 2026-12-12; see
 * jmfederico/pi-web#569): a session's last transcript entry is a persisted
 * `toolResult`, its last model request answered 200, and then it emits
 * nothing for hours while pi reports `isStreaming: true`. The park lives in
 * pi-core's event chain, so only removing the runtime from sessiond's active
 * map recovers the session — exactly what `POST /sessions/:id/stop` does
 * (its `active.delete` runs before the hanging `session.abort()`).
 *
 * This script polls the session daemon over its unix socket and stops any
 * session that is streaming while its transcript has been silent for longer
 * than the configured window. The in-provider watchdog
 * (src/idle-watchdog.ts) aborts/kicks/reports first (its full ladder walk
 * ends at 900 s); this script is the backstop and its default sits
 * strictly behind that walk, so a session the ladder is still recovering is
 * never stopped from outside (issue #3 advisory A-5).
 *
 * Usage:
 *   bun scripts/qdiv0-piweb-watchdog.mjs [--once] [--idle-minutes N] [--dry-run]
 *
 * Environment:
 *   PI_WEB_SESSIOND_SOCKET  socket path (default /home/agent/.pi-web/sessiond.sock)
 *   WATCHDOG_IDLE_MINUTES   silence window in minutes (default 20)
 *
 * Install (systemd user timer):
 *   systemd-run --user --unit=qdiv0-piweb-watchdog --on-calendar="*:*:0/5"
 *     bun /path/to/pi-qdiv0-unlimited/scripts/qdiv0-piweb-watchdog.mjs --once
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const SOCKET = process.env.PI_WEB_SESSIOND_SOCKET ?? "/home/agent/.pi-web/sessiond.sock";
const args = process.argv.slice(2);
const once = args.includes("--once");
const dryRun = args.includes("--dry-run");
const idleMinutesFlag = args.indexOf("--idle-minutes");
const idleMinutes = idleMinutesFlag >= 0
	? Number(args[idleMinutesFlag + 1])
	: Number(process.env.WATCHDOG_IDLE_MINUTES ?? 20);
const idleMs = (Number.isFinite(idleMinutes) && idleMinutes > 0 ? idleMinutes : 20) * 60_000;

async function fetchJson(path, init) {
	const res = await fetch(`http://localhost${path}`, {
		...init,
		headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
	}).catch(() => undefined);
	if (res === undefined) return undefined;
	const text = await res.text();
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** Fire-and-forget /stop: its handler settles the runtime removal even when the request itself hangs. */
function stopSession(id, cwd) {
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 2500).unref?.();
	fetch(`http://localhost/sessions/${id}/stop`, {
		method: "POST",
		signal: controller.signal,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ cwd }),
	}).catch(() => {});
}

/**
 * Candidate wedge candidates: any persisted transcript modified recently
 * (its session could be mid-run). The daemon requires a cwd per query, so
 * we derive it from the transcript's own first line (pi writes cwd there)
 * instead of guessing from the directory name.
 */
async function collectRecentCandidates(windowMs) {
	const sessionsRoot = join(process.env.HOME ?? "/home/agent", ".pi/agent/sessions");
	const { readdirSync, readFileSync, statSync } = await import("node:fs");
	const now = Date.now();
	const out = new Map();
	for (const dir of readdirSync(sessionsRoot)) {
		if (!dir.startsWith("--")) continue;
		const dirPath = join(sessionsRoot, dir);
		let names;
		try {
			names = readdirSync(dirPath);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith(".jsonl") || name.includes("activity")) continue;
			const file = join(dirPath, name);
			let mtimeMs;
			try {
				mtimeMs = statSync(file).mtimeMs;
			} catch {
				continue;
			}
			// Only recently-active transcripts can be freshly wedged or running.
			if (now - mtimeMs > windowMs * 2) continue;
			try {
				const first = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
				if (first.id && first.cwd) out.set(first.id, { id: first.id, cwd: first.cwd, file });
			} catch {
				continue;
			}
		}
	}
	return [...out.values()];
}

async function poll() {
	const candidates = await collectRecentCandidates(idleMs);
	if (candidates.length === 0) return 0;
	// Group by cwd (one daemon query per workspace).
	const byCwd = new Map();
	for (const candidate of candidates) {
		const list = byCwd.get(candidate.cwd) ?? [];
		list.push(candidate);
		byCwd.set(candidate.cwd, list);
	}
	let stopped = 0;
	for (const [cwd, group] of byCwd) {
		const sessions = await fetchJson(`/sessions?cwd=${encodeURIComponent(cwd)}`);
		const byId = new Map((Array.isArray(sessions) ? sessions : []).map((s) => [s.id, s]));
		for (const candidate of group) {
			const live = byId.get(candidate.id);
			if (live === undefined || !live.isStreaming) continue;
			let ageMs;
			try {
				ageMs = Date.now() - statSync(candidate.file).mtimeMs;
			} catch {
				continue;
			}
			if (ageMs < idleMs) continue;
			console.log(
				`[piweb-watchdog] stopping streaming session ${candidate.id} (${cwd}): transcript silent ${Math.round(ageMs / 60000)} min`,
			);
			if (!dryRun) {
				await stopSession(candidate.id, cwd);
				stopped += 1;
			}
		}
	}
	return stopped;
}

const single = process.argv.includes("--once") || once;
const loop = async () => {
	try {
		await poll();
	} catch (error) {
		console.warn(`[piweb-watchdog] poll failed: ${error instanceof Error ? error.message : String(error)}`);
	}
};
// Run only when executed directly — importing the module must not start timers.
if (import.meta.main) {
	if (single) {
		await loop();
	} else {
		setInterval(() => {
			void loop();
		}, 60_000).unref?.();
		console.log("[piweb-watchdog] watching every 60s; Ctrl-C to stop");
	}
}
