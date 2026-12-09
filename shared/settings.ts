import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const USAGE_QUOTA_DEFAULTS = {
  enabled: true,
} as const;

export const usageQuotaSettingsSchema = z.object({
  enabled: z.boolean().default(USAGE_QUOTA_DEFAULTS.enabled),
});

export type UsageQuotaSettings = z.output<typeof usageQuotaSettingsSchema>;

export const usageQuotaSettings = defineSettings({
  id: "usage-quota",
  scope: "host",
  version: 1,
  schema: usageQuotaSettingsSchema,
});

export const STALL_RECOVERY_DEFAULTS = {
  enabled: false,
  stallTimeoutSeconds: 300,
  maxContinuations: 3,
} as const;

export const STALL_TIMEOUT_SECONDS_MIN = 10;
export const STALL_TIMEOUT_SECONDS_MAX = 3600;
export const MAX_CONTINUATIONS_MIN = 0;
export const MAX_CONTINUATIONS_MAX = 10;

export const stallRecoverySettingsSchema = z.object({
  enabled: z.boolean().default(STALL_RECOVERY_DEFAULTS.enabled),
  stallTimeoutSeconds: z
    .number()
    .int()
    .min(STALL_TIMEOUT_SECONDS_MIN)
    .max(STALL_TIMEOUT_SECONDS_MAX)
    .default(STALL_RECOVERY_DEFAULTS.stallTimeoutSeconds),
  maxContinuations: z
    .number()
    .int()
    .min(MAX_CONTINUATIONS_MIN)
    .max(MAX_CONTINUATIONS_MAX)
    .default(STALL_RECOVERY_DEFAULTS.maxContinuations),
});

export type StallRecoverySettings = z.output<typeof stallRecoverySettingsSchema>;

export const stallRecoverySettings = defineSettings({
  id: "stall-recovery",
  scope: "host",
  version: 1,
  schema: stallRecoverySettingsSchema,
});

export const CRASH_RECOVERY_DEFAULTS = {
  enabled: false,
  maxRetries: 3,
} as const;

export const CRASH_MAX_RETRIES_MIN = 1;
export const CRASH_MAX_RETRIES_MAX = 10;

export const crashRecoverySettingsSchema = z.object({
  enabled: z.boolean().default(CRASH_RECOVERY_DEFAULTS.enabled),
  maxRetries: z
    .number()
    .int()
    .min(CRASH_MAX_RETRIES_MIN)
    .max(CRASH_MAX_RETRIES_MAX)
    .default(CRASH_RECOVERY_DEFAULTS.maxRetries),
});

export type CrashRecoverySettings = z.output<typeof crashRecoverySettingsSchema>;

export const crashRecoverySettings = defineSettings({
  id: "crash-recovery",
  scope: "host",
  version: 1,
  schema: crashRecoverySettingsSchema,
});

// Paseo's own orchestration tools only. A tool contributed by another plugin is never
// assumed here; users add those themselves. Names missing from a session are skipped.
export const MCP_LAZY_PROXY_DEFAULTS = {
  enabled: false,
  directTools: [
    "rename_workspace",
    "create_agent",
    "send_agent_prompt",
    "get_agent_status",
    "list_profiles",
    "get_agent_activity",
    "list_agents",
    "create_workspace",
  ],
} as const;

export const DIRECT_TOOLS_MAX = 32;
// Must match the tool names `tool_call` accepts (`TOOL_NAME` in server/mcp-tools.ts),
// so any tool reachable through the proxy can also be listed directly.
export const DIRECT_TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/u;

export const mcpLazyProxySettingsSchema = z.object({
  enabled: z.boolean().default(MCP_LAZY_PROXY_DEFAULTS.enabled),
  directTools: z
    .array(z.string().regex(DIRECT_TOOL_NAME))
    .max(DIRECT_TOOLS_MAX)
    .default([...MCP_LAZY_PROXY_DEFAULTS.directTools]),
});

export type McpLazyProxySettings = z.output<typeof mcpLazyProxySettingsSchema>;

export const mcpLazyProxySettings = defineSettings({
  id: "mcp-lazy-proxy",
  scope: "host",
  version: 1,
  schema: mcpLazyProxySettingsSchema,
});

export type ParseDirectToolsResult =
  | { ok: true; value: string[] }
  | { ok: false; reason: "name"; name: string }
  | { ok: false; reason: "count" };

/** Names separated by commas or whitespace. Duplicates collapse; order is kept. */
export function parseDirectTools(raw: string): ParseDirectToolsResult {
  const names = [...new Set(raw.split(/[\s,]+/).filter(Boolean))];
  const invalid = names.find((name) => !DIRECT_TOOL_NAME.test(name));
  if (invalid !== undefined) return { ok: false, reason: "name", name: invalid };
  if (names.length > DIRECT_TOOLS_MAX) return { ok: false, reason: "count" };
  return { ok: true, value: names };
}

export type ParseIntResult =
  | { ok: true; value: number }
  | { ok: false; reason: "required" | "integer" | "range" };

export function parseStrictInt(raw: string, min: number, max: number): ParseIntResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "required" };
  if (!/^-?\d+$/.test(trimmed)) return { ok: false, reason: "integer" };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return { ok: false, reason: "range" };
  }
  return { ok: true, value };
}

export function parseStallTimeoutSeconds(raw: string): ParseIntResult {
  return parseStrictInt(raw, STALL_TIMEOUT_SECONDS_MIN, STALL_TIMEOUT_SECONDS_MAX);
}

export function parseMaxContinuations(raw: string): ParseIntResult {
  return parseStrictInt(raw, MAX_CONTINUATIONS_MIN, MAX_CONTINUATIONS_MAX);
}

export function parseCrashMaxRetries(raw: string): ParseIntResult {
  return parseStrictInt(raw, CRASH_MAX_RETRIES_MIN, CRASH_MAX_RETRIES_MAX);
}
