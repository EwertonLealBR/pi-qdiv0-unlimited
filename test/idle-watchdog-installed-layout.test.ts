/**
 * Regression corpus — installed-package layout.
 *
 * npm installs this package under `<root>/node_modules/pi-qdiv0-unlimited`
 * with its peer dependency hoisted to `<root>/node_modules/@earendil-works`.
 * The extension cannot require `../node_modules/...` relative to its own `src/`
 * directory: that path only exists in the development checkout. The idle
 * watchdog's default sink did exactly that and broke extension loading for
 * every npm install (`Cannot find module '../node_modules/@earendil-works/
 * pi-coding-agent/dist/index.js'`).
 */

import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SDK_SOURCE = join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent");

function walk(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walk(full));
		else out.push(full);
	}
	return out;
}

describe("installed-package layout", () => {
	test("no shipped source reaches into a relative node_modules path", () => {
		const offenders = walk(join(ROOT, "src"))
			.filter((file) => /node_modules\//.test(readFileSync(file, "utf8")))
			.map((file) => file.slice(ROOT.length + 1));
		expect(offenders).toEqual([]);
	});

	test("idle watchdog default sink loads from a hoisted npm layout", () => {
		const root = mkdtempSync(join(tmpdir(), "qdiv0-installed-layout-"));
		try {
			const pkgDir = join(root, "node_modules", "pi-qdiv0-unlimited");
			mkdirSync(join(root, "node_modules", "@earendil-works"), { recursive: true });
			mkdirSync(join(pkgDir, "src"), { recursive: true });
			cpSync(join(ROOT, "src"), join(pkgDir, "src"), { recursive: true });
			cpSync(join(ROOT, "package.json"), join(pkgDir, "package.json"));
			symlinkSync(SDK_SOURCE, join(root, "node_modules", "@earendil-works", "pi-coding-agent"), "dir");

			const agentDir = join(root, "agent-dir");
			mkdirSync(agentDir);
			const script = [
				`import { createIdleWatchdogFileSink } from ${JSON.stringify(join(pkgDir, "src", "idle-watchdog.ts"))};`,
				"const sink = createIdleWatchdogFileSink();",
				`sink.record({ level: "report", marker: "installed-layout" });`,
				"console.log(JSON.stringify({ ok: true }));",
			].join("\n");
			const child = spawnSync("bun", ["-e", script], {
				cwd: root,
				env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
				encoding: "utf8",
			});
			expect({ status: child.status, stderr: child.stderr }).toEqual({ status: 0, stderr: "" });
			expect(JSON.parse(child.stdout.trim())).toEqual({ ok: true });
			const rows = readFileSync(join(agentDir, "qdiv0-watchdog.jsonl"), "utf8").trim().split("\n");
			expect(JSON.parse(rows[0] as string).marker).toBe("installed-layout");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
