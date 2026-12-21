import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { CUSTOM_PREFIX, DEFAULT_PROVIDER_ID } from "../shared/provider-id";

export { CUSTOM_PREFIX, DEFAULT_PROVIDER_ID };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Paseo snapshots registrations synchronously on startup. Its settings API is
// async and cannot supply IDs in time. Leave all launch resolution to the host.
export function configuredProviderIds(home = process.env.PASEO_HOME ?? "~/.paseo"): string[] {
  const directory = home === "~" || home.startsWith("~/")
    ? join(homedir(), home.slice(2))
    : resolve(home);
  let config: unknown;
  try {
    const raw = readFileSync(resolve(directory, "config.json"), "utf8");
    config = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (error) {
    // JSON errors may include excerpts containing credentials.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("Antigravity: cannot read Paseo configuration; only the main provider is registered.");
    }
    return [];
  }
  if (!record(config) || !record(config.agents) || !record(config.agents.providers)) return [];
  return Object.entries(config.agents.providers)
    .filter(([id, entry]) =>
      id.startsWith(CUSTOM_PREFIX) &&
      /^[a-z0-9][a-z0-9-]*$/.test(id.slice(CUSTOM_PREFIX.length)) &&
      record(entry) && !Object.hasOwn(entry, "extends") && entry.enabled !== false,
    )
    .map(([id]) => id)
    .sort();
}
