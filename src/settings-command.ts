/**
 * `/qdiv0-settings` — slash command: view and toggle this package's
 * gateway-side platform features (web search, vector-database retrieval,
 * paranoid mode) and the request-path guards, persisted in the resolved
 * `pi-qdiv0-config.json`.
 *
 * Why the config file and not pi's settings.json: pi's `SettingsManager`
 * exposes setters only for its own known fields, and the command context
 * hands extensions a read-only merged view (`getSettings()`), so an
 * extension cannot persist custom keys through the API. The package already
 * owns a durable, workspace-scoped config surface (`pi-qdiv0-config.json`,
 * searched from the workspace upward, then pi's agent dir) — `/qdiv0-auto`
 * is configured there — so the platform toggles live in the same file's
 * `platform` section and the resolvers in `platform-features.ts` read it per
 * request. A `QDIV0_*` env var that is SET still wins over the file for its
 * own field, so documented env behaviour is unchanged.
 *
 * Writing: the command edits the file it resolved (the first on the search
 * path). When no file exists it creates one in the workspace root — the
 * nearest scope to the session, overridable per project. Writes are
 * read-modify-write with parse-failure protection: an unparsable existing
 * file is reported, never silently overwritten.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	PARANOID_MODE_VALUES,
	configSearchPaths,
	parsePlatformConfig,
	parseQdiv0Config,
	type AdmissionFileConfig,
	type AdmissionMode,
	type ParanoidMode,
	type PlatformFileConfig,
} from "./qdiv0-config.ts";
import { DEFAULT_ADMISSION_MODE } from "./admission.ts";

/** The line `/qdiv0-settings help` prints. */
export const SETTINGS_USAGE_LINE =
	"Usage: /qdiv0-settings — show effective platform settings and admission mode. " +
	"/qdiv0-settings <key> on|off|<value> — set a value. " +
	"/qdiv0-settings help — the key list.";

interface SettingsState {
	platform: PlatformFileConfig;
	admission: AdmissionFileConfig;
}

interface SettingSpec {
	key: string;
	/** The command words accepted for this key's value. */
	values: readonly string[];
	/** Apply one validated command word to a mutable config state. */
	apply: (state: SettingsState, value: string) => void;
}

const OFF = "off";
const ADMISSION_MODES: readonly AdmissionMode[] = ["off", "shadow", "enforce"];

const SETTINGS: readonly SettingSpec[] = [
	{
		key: "web_search",
		values: ["on", "off"],
		apply: (s, v) => {
			s.platform.webSearch = v === "on";
		},
	},
	{
		key: "vector_db",
		values: ["off", "<slug>"],
		apply: (s, v) => {
			if (v === OFF) delete s.platform.vectorDb;
			else s.platform.vectorDb = v;
		},
	},
	{
		key: "paranoid",
		values: PARANOID_MODE_VALUES,
		apply: (s, v) => {
			if (v === OFF) delete s.platform.paranoid;
			else s.platform.paranoid = v as ParanoidMode;
		},
	},
	{
		key: "vector_top_k",
		values: ["<n>"],
		apply: (s, v) => {
			const n = Number(v);
			if (Number.isInteger(n) && n > 0) s.platform.vectorTopK = n;
		},
	},
	{
		key: "vector_allow_write",
		values: ["on", "off"],
		apply: (s, v) => {
			s.platform.vectorAllowWrite = v === "on";
		},
	},
	{
		key: "admission",
		values: ADMISSION_MODES,
		apply: (s, v) => {
			s.admission.mode = v as AdmissionMode;
		},
	},
];

function describeValue(key: string, state: SettingsState): string {
	switch (key) {
		case "web_search":
			return state.platform.webSearch === true ? "on" : "off";
		case "vector_db":
			return state.platform.vectorDb ?? OFF;
		case "paranoid":
			return state.platform.paranoid ?? OFF;
		case "vector_top_k":
			return state.platform.vectorTopK !== undefined ? String(state.platform.vectorTopK) : "(unset)";
		case "vector_allow_write":
			return state.platform.vectorAllowWrite === true ? "on" : "off";
		case "admission":
			return state.admission.mode ?? DEFAULT_ADMISSION_MODE;
		default:
			return "(unknown)";
	}
}

/** Env override notice per key: shown when the env var would win over the file. */
function envOverrideNote(): string {
	return " (SET env var overrides)";
}

function envNotes(file: PlatformFileConfig): string[] {
	const notes: string[] = [];
	if (process.env.QDIV0_PARANOID?.trim()) notes.push("paranoid" + envOverrideNote());
	if (process.env.QDIV0_WEB_SEARCH !== undefined) notes.push("web_search" + envOverrideNote());
	if (process.env.QDIV0_VECTOR_DB !== undefined) notes.push("vector_db" + envOverrideNote());
	if (process.env.QDIV0_VECTOR_TOP_K !== undefined) notes.push("vector_top_k" + envOverrideNote());
	if (process.env.QDIV0_VECTOR_ALLOW_WRITE !== undefined) notes.push("vector_allow_write" + envOverrideNote());
	if (process.env.QDIV0_ADMISSION_MODE !== undefined) notes.push("admission" + envOverrideNote());
	void file;
	return notes;
}

/** Resolve the config file the command operates on: the first found, else the workspace root path. */
export function resolveSettingsFile(workspaceRoot: string): { path: string; exists: boolean; raw: string | undefined } {
	const candidates = configSearchPaths(workspaceRoot, getAgentDir());
	for (const candidate of candidates) {
		if (!existsSync(candidate)) continue;
		try {
			return { path: candidate, exists: true, raw: readFileSync(candidate, "utf8") };
		} catch {
			// A read error falls through as if missing; the write path reports it.
			return { path: candidate, exists: true, raw: undefined };
		}
	}
	return { path: candidates[0] ?? `${workspaceRoot}/pi-qdiv0-config.json`, exists: false, raw: undefined };
}

export interface SettingsWriteResult {
	ok: boolean;
	/** The user-facing line describing what happened. */
	message: string;
}

/**
 * Validate `key value` and persist it in the resolved config file. Never
 * throws: failures come back as `{ ok: false, message }`.
 */
export function writeSetting(workspaceRoot: string, key: string, value: string): SettingsWriteResult {
	const spec = SETTINGS.find((s) => s.key === key);
	if (!spec) {
		return {
			ok: false,
			message: `Unknown key "${key}". Known keys: ${SETTINGS.map((s) => s.key).join(", ")}. ${SETTINGS_USAGE_LINE}`,
		};
	}
	if (!spec.values.includes(value)) {
		return { ok: false, message: `Invalid value "${value}" for ${key}. Expected: ${spec.values.join(" | ")}.` };
	}

	const resolved = resolveSettingsFile(workspaceRoot);
	let parsed: Record<string, unknown> = {};
	let loaded: ReturnType<typeof parseQdiv0Config>;
	if (resolved.exists) {
		if (resolved.raw === undefined) {
			return { ok: false, message: `The config file at ${resolved.path} could not be read; nothing was written.` };
		}
		loaded = parseQdiv0Config(resolved.raw);
		if (loaded === undefined && resolved.raw.trim().length > 0) {
			return {
				ok: false,
				message: `The config file at ${resolved.path} is not valid JSON; fix it by hand before using /qdiv0-settings.`,
			};
		}
		parsed = (loaded ?? {}) as Record<string, unknown>;
	}

	const state: SettingsState = {
		platform: { ...(loaded?.platform ?? {}) },
		admission: { ...(loaded?.admission ?? {}) },
	};
	spec.apply(state, value);

	parsed.platform = state.platform;
	if (Object.keys(state.admission).length > 0) parsed.admission = state.admission;
	else delete parsed.admission;
	const body = JSON.stringify(parsed, null, "\t") + "\n";
	try {
		mkdirSync(dirname(resolved.path), { recursive: true });
		writeFileSync(resolved.path, body, "utf8");
	} catch (error) {
		return {
			ok: false,
			message: `Could not write ${resolved.path} (${error instanceof Error ? error.message : String(error)}).`,
		};
	}
	return { ok: true, message: `${key} = ${describeValue(key, state)} — written to ${resolved.path}` };
}

/** The `show` render: effective file values plus the env-override notes. */
export function buildSettingsMessage(resolved: { path: string; exists: boolean; raw: string | undefined }): string {
	const loaded = resolved.raw !== undefined ? parseQdiv0Config(resolved.raw) : undefined;
	const state: SettingsState = { platform: loaded?.platform ?? {}, admission: loaded?.admission ?? {} };
	const lines = [
		resolved.exists ? `Config: ${resolved.path}` : `Config (no file yet, created on first write): ${resolved.path}`,
	];
	for (const spec of SETTINGS) {
		lines.push(
			`  ${spec.key}: ${describeValue(spec.key, state)}${spec.values.length > 1 ? `  (${spec.values.join(" | ")})` : ""}`,
		);
	}
	const notes = envNotes(state.platform);
	if (notes.length > 0) lines.push(`Env overrides active: ${notes.join(", ")}`);
	return lines.join("\n");
}

/** Register `/qdiv0-settings`. No-ops on hosts without `registerCommand`. */
export function registerQdiv0SettingsCommand(pi: ExtensionAPI, options: { workspaceRoot?: string } = {}): void {
	if (typeof pi.registerCommand !== "function") return;
	const workspaceRoot = options.workspaceRoot ?? process.cwd();

	pi.registerCommand("qdiv0-settings", {
		description:
			"View and toggle QDivZero platform features (web search, vector DB, paranoid mode) and admission mode in pi-qdiv0-config.json",
		getArgumentCompletions: (argumentPrefix: string) => {
			const prefix = argumentPrefix.trim().toLowerCase();
			const items: Array<{ value: string; label: string; description: string }> = [
				{ value: "help", label: "help", description: "Show the key list" },
				...SETTINGS.map((s) => ({ value: s.key, label: s.key, description: `set: ${s.values.join(" | ")}` })),
			];
			const filtered = items.filter((item) => item.value.startsWith(prefix));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			if (tokens.length === 0 || tokens[0]?.toLowerCase() === "show") {
				ctx.ui.notify(buildSettingsMessage(resolveSettingsFile(workspaceRoot)), "info");
				return;
			}
			if (["help", "-h", "--help"].includes(tokens[0]!.toLowerCase())) {
				ctx.ui.notify(
					SETTINGS_USAGE_LINE + "\nKeys:\n" + SETTINGS.map((s) => `  ${s.key}: ${s.values.join(" | ")}`).join("\n"),
					"info",
				);
				return;
			}
			if (tokens.length !== 2) {
				ctx.ui.notify(`Expected "<key> <value>". ${SETTINGS_USAGE_LINE}`, "warning");
				return;
			}
			const result = writeSetting(workspaceRoot, tokens[0]!.toLowerCase(), tokens[1]!.toLowerCase());
			ctx.ui.notify(result.message, result.ok ? "info" : "warning");
		},
	});
}
