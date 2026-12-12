import test from "node:test";
import assert from "node:assert/strict";
import type {
  PluginServerContext,
  PluginSettings,
  PluginSettingsState,
} from "@getpaseo/plugin/server";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import type { UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import type { SettingsDefinition } from "@getpaseo/plugin";
import contribute from "../index.server.ts";
import {
  MCP_LAZY_PROXY_DEFAULTS,
  STALL_RECOVERY_DEFAULTS,
  USAGE_QUOTA_DEFAULTS,
  type usageQuotaSettingsSchema,
} from "../shared/settings.ts";

test("contribute registers shared host settings, usage, and default plus opt-in ACP providers", async () => {
  const providers: ProviderRegistration[] = [];
  const usageSources: UsageSourceRegistration[] = [];
  const registeredSettings: SettingsDefinition[] = [];
  let unsubscribed = 0;
  let emitUsageState:
    | ((state: PluginSettingsState<typeof usageQuotaSettingsSchema>) => void)
    | undefined;

  const server = new Proxy(
    {
      registerSettings(definition: SettingsDefinition) {
        registeredSettings.push(definition);
        const defaults =
          definition.id === "usage-quota"
            ? { ...USAGE_QUOTA_DEFAULTS }
            : definition.id === "mcp-lazy-proxy"
              ? { ...MCP_LAZY_PROXY_DEFAULTS }
              : { ...STALL_RECOVERY_DEFAULTS };
        return {
          read: async () => ({
            status: "ready" as const,
            revision: "rev-1",
            values: defaults,
          }),
          subscribe: (listener: (state: unknown) => void) => {
            if (definition.id === "usage-quota") {
              emitUsageState = listener as typeof emitUsageState;
            }
            return () => {
              unsubscribed++;
            };
          },
        } as unknown as PluginSettings<typeof definition.schema>;
      },
      registerProvider(registration: ProviderRegistration) {
        providers.push(registration);
      },
      registerUsageSource(registration: UsageSourceRegistration) {
        usageSources.push(registration);
      },
    },
    {
      get(target, key) {
        assert.ok(
          key === "registerProvider" ||
            key === "registerSettings" ||
            key === "registerUsageSource",
          `unexpected plugin contribution: ${String(key)}`,
        );
        return Reflect.get(target, key);
      },
    },
  ) as unknown as PluginServerContext;

  const cleanup = contribute(server);
  assert.deepEqual(
    registeredSettings.map((s) => ({ id: s.id, scope: s.scope, version: s.version })),
    [
      { id: "stall-recovery", scope: "host", version: 1 },
      { id: "usage-quota", scope: "host", version: 1 },
      { id: "mcp-lazy-proxy", scope: "host", version: 1 },
    ],
  );

  assert.equal(providers.length, 6);
  const registration = providers[0]!;
  assert.equal(registration.id, "better-paseo-antigravity");
  assert.equal(registration.label, "Better Paseo Antigravity");
  assert.deepEqual(registration.command, ["agy", "acp", "--disable-telemetry"]);
  assert.equal(typeof registration.connect, "function");
  assert.equal(typeof registration.status, "function");
  assert.equal(typeof registration.getCatalogCacheKey, "function");
  assert.equal("requiresConfiguration" in registration, false);
  const expectedCustomIds = [
    ["better-paseo-antigravity-custom", "Better Paseo Antigravity (Custom)"],
    ["better-paseo-antigravity-custom-2", "Better Paseo Antigravity (Custom 2)"],
    ["better-paseo-antigravity-custom-3", "Better Paseo Antigravity (Custom 3)"],
    ["better-paseo-antigravity-custom-4", "Better Paseo Antigravity (Custom 4)"],
    ["better-paseo-antigravity-custom-5", "Better Paseo Antigravity (Custom 5)"],
  ] as const;
  for (const [index, [expectedId, expectedLabel]] of expectedCustomIds.entries()) {
    const custom = providers[index + 1]!;
    assert.equal(custom.id, expectedId);
    assert.equal(custom.label, expectedLabel);
    assert.equal(custom.requiresConfiguration, true);
    assert.match(custom.description!, /Optional Antigravity custom provider slot/);
    assert.deepEqual(custom.command, registration.command);
    assert.equal(typeof custom.connect, "function");
    assert.equal(typeof custom.status, "function");
    assert.equal(typeof custom.getCatalogCacheKey, "function");
  }

  assert.equal(usageSources.length, 1);
  const usageSource = usageSources[0]!;
  assert.equal(usageSource.id, "better-paseo-antigravity");
  assert.equal(usageSource.label, "Better Paseo Antigravity");
  assert.equal(usageSource.provider, "better-paseo-antigravity");
  assert.deepEqual(usageSource.providers, providers.map((p) => p.id));

  // Enabled by default -> discovers launch; toggling usage-quota off disables discovery immediately.
  const launch = { command: process.execPath, args: ["acp"], env: {} };
  const initialAccounts = await usageSource.discover({ kind: "global", launch });
  assert.equal(initialAccounts.length, 1);
  for (const { id } of providers) {
    // Same account/launch deduplicates across global and both session providers.
    assert.deepEqual(
      await usageSource.discover({ kind: "session", provider: id, env: {}, launch }),
      initialAccounts,
    );
  }
  assert.deepEqual(
    await usageSource.discover({ kind: "session", provider: "other", env: {}, launch }),
    [],
  );
  emitUsageState!({ status: "ready", revision: "rev-2", values: { enabled: false } });
  assert.deepEqual(await usageSource.discover({ kind: "global", launch }), []);
  for (const { id } of providers) {
    assert.deepEqual(
      await usageSource.discover({ kind: "session", provider: id, env: {}, launch }),
      [],
    );
  }
  assert.equal((await usageSource.fetch(initialAccounts[0]!.input)).status, "unavailable");
  // Re-enabling advances input generation so host caches do not reuse disabled-state entries.
  emitUsageState!({ status: "ready", revision: "rev-3", values: { enabled: true } });
  const reenabledAccounts = await usageSource.discover({ kind: "global", launch });
  assert.equal(reenabledAccounts.length, 1);
  assert.notDeepEqual(reenabledAccounts[0]!.input, initialAccounts[0]!.input);

  assert.equal(typeof cleanup, "function");
  assert.equal(unsubscribed, 0);
  await cleanup();
  assert.equal(unsubscribed, 3);
  // Disposed usage source never discovers or fetches.
  assert.deepEqual(await usageSource.discover({ kind: "global", launch }), []);
});
