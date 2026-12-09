import { createHash } from "node:crypto";
import { basename, delimiter, isAbsolute } from "node:path";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { resolveAccountEnv } from "./accounts";

// Only the ordinary official CLI launch is known to have a cwd-independent
// model/mode catalog. Unknown flags, custom agents and wrappers keep per-target
// discovery; do not try to interpret arbitrary command lines or rewrite cwd.
const switches = new Set([
  "--disable-telemetry",
  "--disable_telemetry",
  "--stdio",
  "--sandbox",
  "--dangerously-skip-permissions",
]);
const pathVariables = [
  "HOME", "USERPROFILE",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  "GEMINI_HOME", "GEMINI_CLI_HOME", "ANTIGRAVITY_HOME",
  "GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_CONFIG",
  "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
  "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH",
];
const pathListVariables = ["PATH", "SSL_CERT_DIR", "XDG_CONFIG_DIRS", "XDG_DATA_DIRS"];

/** A host-owned cache identity, not a second cache or an authentication check. */
export function createCatalogCacheKey(
  providerId = "better-paseo-antigravity",
): NonNullable<ProviderRegistration["getCatalogCacheKey"]> {
  return async ({ launch }) => {
    if (!launch || !isAbsolute(launch.command) || basename(launch.command) !== "agy" ||
        launch.args[0] !== "acp" || !launch.args.slice(1).every(arg => switches.has(arg)))
      return undefined;

    // Equal relative paths can refer to different files in different workspaces.
    // Empty single-path overrides use CLI/runtime defaults; path lists containing
    // empty or relative entries conservatively retain the old per-target behavior.
    for (const name of pathVariables) {
      const value = launch.env[name];
      if (value && !isAbsolute(value)) return undefined;
    }
    for (const name of pathListVariables) {
      const value = launch.env[name];
      if (value !== undefined && value.split(delimiter).some(part => !isAbsolute(part)))
        return undefined;
    }

    // Resolve the active account's shadow HOME unless launch.env.HOME is explicitly
    // overridden (so switching active accounts separates catalog discovery automatically).
    const effectiveEnv = resolveAccountEnv({ launchEnv: launch.env, sync: false }).env;
    if (effectiveEnv.HOME && !isAbsolute(effectiveEnv.HOME)) return undefined;

    // Include ALL env values (not an authentication-variable allowlist). Sort by
    // code unit rather than locale; preserve argv order. Never return/log raw
    // credentials, paths or arguments.
    const env = Object.entries(effectiveEnv).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const digest = createHash("sha256")
      .update(JSON.stringify([`${providerId}:catalog/v1`, launch.command, launch.args, env]))
      .digest("hex");
    return `v1:${digest}`;
  };
}

// Preserve the original default identity and callback for existing consumers.
export const getCatalogCacheKey = createCatalogCacheKey();
