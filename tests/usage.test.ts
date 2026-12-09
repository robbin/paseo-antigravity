import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { provider } from "../server/provider.ts";
import {
  createUsageSettingsStore,
  type UsageQuotaSettingsHandle,
  type UsageQuotaSettingsState,
} from "../server/settings-store.ts";
import { Usage } from "../server/usage.ts";
import { cliVersion } from "../server/cli-version.ts";
import { posixOnly } from "./platform.ts";
import {
  USAGE_QUOTA_DEFAULTS,
  usageQuotaSettings,
  usageQuotaSettingsSchema,
} from "../shared/settings.ts";

const fixture = fileURLToPath(new URL("./fixture.mjs", import.meta.url));
const isolatedPaseoHome = mkdtempSync(join(tmpdir(), "paseo-usage-test-"));
const prevPaseoHome = process.env.PASEO_HOME;
process.env.PASEO_HOME = isolatedPaseoHome;
test.after(() => {
  if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = prevPaseoHome;
  rmSync(isolatedPaseoHome, { recursive: true, force: true });
});

// Synthetic privacy sentinels, never real account data or authorization links.
const privateDetail =
  "PRIVATE_SENTINEL fixture@example.com https://example.invalid/auth?code=PRIVATE_SENTINEL";
const eligibility =
  "Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.";

function launchCode(code: string, env: Record<string, string> = {}) {
  return { command: process.execPath, args: ["-e", code, "--", "acp"], env };
}

function output(data: unknown, exit = 1) {
  return `console.log(${JSON.stringify(JSON.stringify(data))});process.exitCode=${exit}`;
}

function quota(reset_time?: string) {
  return {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini models",
            buckets: [
              {
                id: "5h",
                name: "5h",
                window: "5h",
                remaining_fraction: 0.75,
                reset_time,
              },
            ],
          },
        ],
      },
    },
  };
}

function createMockUsageHandle(initial: UsageQuotaSettingsState) {
  let state = initial;
  const listeners = new Set<(next: UsageQuotaSettingsState) => void | Promise<void>>();
  let unsubscribed = 0;
  let readDelay: Promise<void> | undefined;
  let failRead = false;
  let onReadStarted: (() => void) | undefined;

  const handle: UsageQuotaSettingsHandle = {
    async read() {
      const snapshot = state;
      onReadStarted?.();
      if (readDelay) await readDelay;
      if (failRead) throw new Error("read failure");
      return snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        unsubscribed++;
      };
    },
  };

  return {
    handle,
    emit(next: UsageQuotaSettingsState) {
      state = next;
      for (const listener of [...listeners]) void listener(next);
    },
    setReadDelay(p: Promise<void>) {
      readDelay = p;
    },
    waitReadStarted() {
      return new Promise<void>((resolve) => {
        onReadStarted = resolve;
      });
    },
    setFailRead(flag: boolean) {
      failRead = flag;
    },
    get unsubscribed() {
      return unsubscribed;
    },
  };
}

async function fetchCode(code: string, command = process.execPath) {
  const source = new Usage().registration();
  const [account] = await source.discover({
    kind: "global",
    launch: { command, args: ["-e", code, "--", "acp"], env: {} },
  });
  return source.fetch(account!.input);
}

async function rejectsSafely(promise: Promise<unknown>, expected: RegExp) {
  await assert.rejects(promise, (error: Error) => {
    assert.match(error.message, expected);
    assert.doesNotMatch(error.message, /PRIVATE_SENTINEL|fixture@|example\.invalid/);
    assert.equal(error.cause, undefined);
    assert.equal("stdout" in error, false);
    assert.equal("stderr" in error, false);
    return true;
  });
}

test("usage quota settings schema defaults to enabled on host scope", () => {
  assert.equal(usageQuotaSettings.id, "usage-quota");
  assert.equal(usageQuotaSettings.scope, "host");
  assert.equal(usageQuotaSettings.version, 1);
  assert.deepEqual(usageQuotaSettingsSchema.parse({}), USAGE_QUOTA_DEFAULTS);
  assert.deepEqual(usageQuotaSettingsSchema.parse({ enabled: false }), { enabled: false });
  assert.throws(() => usageQuotaSettingsSchema.parse({ enabled: "yes" }));
});

test("usage source discovers account and parses official multi-group usage format", async () => {
  const s = new Usage().registration();
  const p = provider();
  assert.equal(p.id, "better-paseo-antigravity");
  assert.equal(p.label, "Better Paseo Antigravity");
  assert.equal(s.id, p.id);
  assert.equal(s.provider, p.id);
  assert.deepEqual(s.providers, [p.id]);
  assert.equal(s.label, p.label);
  assert.equal("refresh" in s, false);

  const launch = { command: process.execPath, args: [fixture, "acp"], env: {} };
  const accounts = await s.discover({ kind: "global", launch });
  assert.equal(accounts.length, 1);

  const result = await s.fetch(accounts[0]!.input);
  assert.equal(result.status, "available");
  if (result.status === "available") {
    assert.equal(result.windows.length, 3);
    assert.equal(result.windows[0]?.id, "gemini-weekly");
    assert.equal(result.windows[0]?.label, "Gemini · Weekly");
    assert.equal(result.windows[0]?.shortLabel, "Gemini wk");
    assert.equal(result.windows[0]?.summary, true);
    assert.equal(result.windows[0]?.usedPct, 48);
    assert.equal(result.windows[0]?.resetsAt, "2026-12-03T08:17:40Z");
    assert.equal(result.windows[0]?.durationSeconds, 7 * 86400);

    assert.equal(result.windows[1]?.id, "gemini-5h");
    assert.equal(result.windows[1]?.label, "Gemini · 5h");
    assert.equal(result.windows[1]?.shortLabel, "Gemini 5h");
    assert.equal(result.windows[1]?.summary, undefined);
    assert.equal(result.windows[1]?.usedPct, 25);

    assert.equal(result.windows[2]?.id, "3p-weekly");
    assert.equal(result.windows[2]?.label, "Claude and GPT · Weekly");
    assert.equal(result.windows[2]?.shortLabel, "Claude and GPT wk");
    assert.equal(result.windows[2]?.summary, true);
    assert.equal(result.windows[2]?.usedPct, 0);
    assert.equal(result.windows[2]?.resetsAt, null);
  }

  assert.equal(
    (await s.discover({ kind: "session", provider: p.id, env: {}, launch })).length,
    1,
  );
  assert.deepEqual(
    await s.discover({ kind: "session", provider: "antigravity-plus", env: {}, launch }),
    [],
  );
});

test("usage settings toggle disables discovery and cached fetch live without spawning CLI", async () => {
  const mock = createMockUsageHandle({
    status: "ready",
    revision: "rev-1",
    values: { enabled: true },
  });
  const store = createUsageSettingsStore(mock.handle);
  const s = new Usage({ settingsStore: store }).registration();

  let invoked = false;
  const dir = await mkdtemp(join(tmpdir(), "agy-usage-toggle-"));
  const marker = join(dir, "ran");
  try {
    const code = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1"); console.log(${JSON.stringify(JSON.stringify(quota()))})`;
    const launch = launchCode(code);

    // Enabled -> discovers account.
    const accounts = await s.discover({ kind: "global", launch });
    assert.equal(accounts.length, 1);

    // Toggle off live -> discover returns [] and cached fetch returns unavailable without spawning.
    mock.emit({ status: "ready", revision: "rev-2", values: { enabled: false } });
    assert.deepEqual(await s.discover({ kind: "global", launch }), []);
    const disabledResult = await s.fetch(accounts[0]!.input);
    assert.equal(disabledResult.status, "unavailable");
    if (disabledResult.status === "unavailable") {
      assert.equal(disabledResult.problem.kind, "no_quota");
      assert.match(disabledResult.problem.detail, /disabled/i);
    }
    try {
      await chmod(marker, 0o600);
      invoked = true;
    } catch {
      invoked = false;
    }
    assert.equal(invoked, false, "disabled usage source must never spawn agy CLI");

    // Toggle back on live -> immediately discovers and fetches.
    mock.emit({ status: "ready", revision: "rev-3", values: { enabled: true } });
    const reenabled = await s.discover({ kind: "global", launch });
    assert.equal(reenabled.length, 1);
    const liveResult = await s.fetch(reenabled[0]!.input);
    assert.equal(liveResult.status, "available");
  } finally {
    store.dispose();
    await rm(dir, { recursive: true, force: true });
  }
  assert.equal(mock.unsubscribed, 1);
});

test("usage settings store ignores stale initial read after newer subscribe update and fails closed on invalid or failed reads", async () => {
  let releaseRead!: () => void;
  const mock = createMockUsageHandle({
    status: "ready",
    revision: "rev-1",
    values: { enabled: true },
  });
  mock.setReadDelay(
    new Promise<void>((resolve) => {
      releaseRead = resolve;
    }),
  );
  const readStarted = mock.waitReadStarted();
  const store = createUsageSettingsStore(mock.handle);
  // Before initial read resolves, store fails closed.
  assert.equal(store.get().status, "error");
  await readStarted;

  // Newer write arrives before initial read resolves.
  mock.emit({ status: "ready", revision: "rev-2", values: { enabled: false } });
  releaseRead();
  assert.deepEqual(await store.ready(), { status: "ready", values: { enabled: false } });
  assert.deepEqual(store.get(), { status: "ready", values: { enabled: false } });

  // Transitioning to invalid fails closed (never defaults to enabled: true).
  mock.emit({ status: "invalid", revision: "rev-bad", error: "bad json" });
  assert.deepEqual(store.get(), { status: "invalid", error: "bad json" });
  store.dispose();

  // Initial invalid settings fail closed and never spawn the CLI.
  const invalidMock = createMockUsageHandle({
    status: "invalid",
    revision: "rev-corrupt",
    error: "enabled must be boolean",
  });
  const invalidStore = createUsageSettingsStore(invalidMock.handle);
  const invalidUsage = new Usage({ settingsStore: invalidStore });
  const invalidSource = invalidUsage.registration();
  const launch = launchCode(`process.exit(99)`);
  assert.deepEqual(await invalidSource.discover({ kind: "global", launch }), []);
  const invalidFetch = await invalidSource.fetch({ launch: "any", generation: 1 });
  assert.equal(invalidFetch.status, "error");
  if (invalidFetch.status === "error") {
    assert.match(invalidFetch.error, /could not be verified/i);
    assert.doesNotMatch(invalidFetch.error, /enabled must be boolean/);
  }
  invalidUsage.dispose();
  invalidStore.dispose();

  // Failed initial read fails closed and never spawns the CLI.
  const failMock = createMockUsageHandle({
    status: "ready",
    revision: "rev-1",
    values: { enabled: true },
  });
  failMock.setFailRead(true);
  const failStore = createUsageSettingsStore(failMock.handle);
  const failUsage = new Usage({ settingsStore: failStore });
  const failSource = failUsage.registration();
  assert.equal((await failStore.ready()).status, "error");
  assert.deepEqual(await failSource.discover({ kind: "global", launch }), []);
  const failFetch = await failSource.fetch({ launch: "any", generation: 1 });
  assert.equal(failFetch.status, "error");

  // Once the transient read failure clears (with no subscribe push), the server recovers automatically on next discovery/fetch.
  failMock.setFailRead(false);
  const okLaunch = launchCode(output(quota(), 0));
  const recoveredAccounts = await failSource.discover({ kind: "global", launch: okLaunch });
  assert.equal(recoveredAccounts.length, 1);
  const recoveredFetch = await failSource.fetch(recoveredAccounts[0]!.input);
  assert.equal(recoveredFetch.status, "available");

  // Stale refresh read must never overwrite a newer subscribe update arriving while the read is in flight.
  let releaseRefresh!: () => void;
  failMock.setReadDelay(
    new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    }),
  );
  const refreshStarted = failMock.waitReadStarted();
  const refreshPromise = failStore.refresh();
  await refreshStarted;
  failMock.emit({ status: "ready", revision: "rev-2", values: { enabled: false } });
  releaseRefresh();
  assert.deepEqual(await refreshPromise, { status: "ready", values: { enabled: false } });
  assert.deepEqual(failStore.get(), { status: "ready", values: { enabled: false } });

  failUsage.dispose();
  failStore.dispose();
});

test("disabling in the microtask between ready() settling and spawn prevents CLI execution and discovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-usage-microtask-race-"));
  const marker = join(dir, "spawned");
  const mock = createMockUsageHandle({
    status: "ready",
    revision: "rev-1",
    values: { enabled: true },
  });
  const store = createUsageSettingsStore(mock.handle);
  const usage = new Usage({ settingsStore: store });
  const source = usage.registration();

  try {
    const launch = launchCode(
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1"); console.log(${JSON.stringify(JSON.stringify(quota()))})`,
    );
    const [account] = await source.discover({ kind: "global", launch });
    assert.ok(account);

    // Disable across multiple microtask depths before ensureSettingsLoaded() resumes:
    // neither discover() nor fetch() may act on the stale pre-await enabled state.
    for (const microtaskTicks of [0, 1]) {
      mock.emit({ status: "ready", revision: `rev-on-${microtaskTicks}`, values: { enabled: true } });
      const [freshAccount] = await source.discover({ kind: "global", launch });
      assert.ok(freshAccount);

      const fetchPromise = source.fetch(freshAccount!.input);
      const discoverPromise = source.discover({ kind: "global", launch });
      for (let i = 0; i < microtaskTicks; i++) {
        await Promise.resolve();
      }
      mock.emit({
        status: "ready",
        revision: `rev-off-${microtaskTicks}`,
        values: { enabled: false },
      });

      const [fetchResult, discoverResult] = await Promise.all([fetchPromise, discoverPromise]);
      assert.equal(fetchResult.status, "unavailable");
      assert.deepEqual(discoverResult, []);
    }

    let spawned = false;
    try {
      await chmod(marker, 0o600);
      spawned = true;
    } catch {
      spawned = false;
    }
    assert.equal(spawned, false, "CLI must never spawn when disabled before await resumes");
  } finally {
    usage.dispose();
    store.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("re-enabling changes input generation to bypass host input-keyed cache after disabled-state refresh", async () => {
  const mock = createMockUsageHandle({
    status: "ready",
    revision: "rev-1",
    values: { enabled: true },
  });
  const store = createUsageSettingsStore(mock.handle);
  const usage = new Usage({ settingsStore: store });
  const source = usage.registration();

  // Minimal host registry cache modeling Paseo's input-keyed 5-minute report cache.
  const cache = new Map<string, { inputsJson: string; report: Awaited<ReturnType<typeof source.fetch>> }>();
  async function queryHostList(launch: { command: string; args: string[]; env: Record<string, string> }, force = false) {
    const accounts = await source.discover({ kind: "global", launch });
    const out = [];
    for (const acc of accounts) {
      const inputsJson = JSON.stringify([acc.input]);
      const cached = cache.get(acc.key);
      if (!force && cached && cached.inputsJson === inputsJson) {
        out.push({ key: acc.key, report: cached.report });
        continue;
      }
      const report = await source.fetch(acc.input);
      cache.set(acc.key, { inputsJson, report });
      out.push({ key: acc.key, report });
    }
    return out;
  }

  const launch = launchCode(output(quota(), 0));
  const first = await queryHostList(launch);
  assert.equal(first.length, 1);
  assert.equal(first[0]!.report.status, "available");

  // Disable -> host list omits the source immediately.
  mock.emit({ status: "ready", revision: "rev-2", values: { enabled: false } });
  assert.deepEqual(await queryHostList(launch), []);

  // Force-refreshing the previously discovered input while disabled caches `unavailable`.
  const prevKey = first[0]!.key;
  const prevEntry = cache.get(prevKey)!;
  const prevInput = (JSON.parse(prevEntry.inputsJson) as unknown[])[0];
  const disabledReport = await source.fetch(prevInput);
  assert.equal(disabledReport.status, "unavailable");
  cache.set(prevKey, { inputsJson: prevEntry.inputsJson, report: disabledReport });

  // Re-enable -> new input generation misses the stale `unavailable` cache and fetches fresh quota immediately.
  mock.emit({ status: "ready", revision: "rev-3", values: { enabled: true } });
  const afterReenable = await queryHostList(launch);
  assert.equal(afterReenable.length, 1);
  assert.equal(afterReenable[0]!.report.status, "available");

  usage.dispose();
  store.dispose();
});

test("disabling or disposing cancels in-flight CLI query and discards late results across enable->disable->re-enable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-usage-cancel-"));
  const startedFile = join(dir, "started");
  const finishedFile = join(dir, "finished");
  const pidFile = join(dir, "child.pid");
  const mock = createMockUsageHandle({
    status: "ready",
    revision: "rev-1",
    values: { enabled: true },
  });
  const store = createUsageSettingsStore(mock.handle);
  const usage = new Usage({ settingsStore: store, timeoutMs: 10_000, killGraceMs: 150 });
  const source = usage.registration();

  try {
    // Slow child that ignores SIGTERM (must be killed via SIGKILL on disable) and writes finishedFile if allowed to finish.
    const slowCode = `
      const fs = require("node:fs");
      process.on("SIGTERM", () => {});
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      fs.writeFileSync(${JSON.stringify(startedFile)}, "1");
      setTimeout(() => {
        fs.writeFileSync(${JSON.stringify(finishedFile)}, "1");
        console.log(${JSON.stringify(JSON.stringify(quota()))});
      }, 4000);
    `;
    const launch = launchCode(slowCode);
    const [account] = await source.discover({ kind: "global", launch });
    const fetchPromise = source.fetch(account!.input);

    // Wait until child has started.
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        await chmod(startedFile, 0o600);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 20));
      }
    }

    // Disable and immediately re-enable while the earlier query is in flight.
    mock.emit({ status: "ready", revision: "rev-2", values: { enabled: false } });
    mock.emit({ status: "ready", revision: "rev-3", values: { enabled: true } });

    const cancelledResult = await fetchPromise;
    assert.equal(cancelledResult.status, "unavailable");

    let finishedExists = false;
    try {
      await chmod(finishedFile, 0o600);
      finishedExists = true;
    } catch {
      finishedExists = false;
    }
    assert.equal(finishedExists, false, "cancelled in-flight CLI must be killed before completing");

    // A fresh discovery+fetch after re-enable still succeeds cleanly.
    const fastLaunch = launchCode(output(quota(), 0));
    const [freshAcc] = await source.discover({ kind: "global", launch: fastLaunch });
    assert.ok(freshAcc);
    const freshResult = await source.fetch(freshAcc!.input);
    assert.equal(freshResult.status, "available");

    // Disposing while a query is in flight also cancels promptly.
    const [account2] = await source.discover({ kind: "global", launch });
    const disposeFetch = source.fetch(account2!.input);
    await new Promise((r) => setTimeout(r, 80));
    usage.dispose();
    const disposedResult = await disposeFetch;
    assert.equal(disposedResult.status, "unavailable");
  } finally {
    usage.dispose();
    store.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("timeout forcefully terminates SIGTERM-ignoring process groups within bounded grace and reports timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-usage-timeout-"));
  const grandchildPidFile = join(dir, "grandchild.pid");
  const usage = new Usage({ timeoutMs: 250, killGraceMs: 150 });
  const source = usage.registration();

  try {
    // Emit partial diagnostic JSON, ignore SIGTERM, and spawn a SIGTERM-ignoring grandchild holding stdout open.
    const stubbornCode = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      process.on("SIGTERM", () => {});
      const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "inherit" });
      fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(child.pid));
      console.log(${JSON.stringify(JSON.stringify({ status: "ERROR", error: eligibility + privateDetail }))});
      setInterval(() => {}, 1000);
    `;
    const launch = launchCode(stubbornCode);
    const [account] = await source.discover({ kind: "global", launch });

    const started = Date.now();
    await rejectsSafely(source.fetch(account!.input), /18-second timeout/);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 200, `expected timeout wait, got ${elapsed}ms`);
    assert.ok(elapsed < 2500, `SIGTERM-ignoring process must be force-killed promptly, got ${elapsed}ms`);

    // Confirm grandchild in the same POSIX process group was also terminated (allow brief OS reaping after SIGKILL).
    let grandchildAlive = false;
    try {
      const pidText = await import("node:fs/promises").then((fs) => fs.readFile(grandchildPidFile, "utf8"));
      const pid = Number(pidText.trim());
      if (Number.isInteger(pid) && pid > 0) {
        const reapDeadline = Date.now() + 500;
        grandchildAlive = true;
        while (Date.now() < reapDeadline) {
          try {
            process.kill(pid, 0);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ESRCH") {
              grandchildAlive = false;
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        if (grandchildAlive) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Ignore cleanup failure.
          }
        }
      }
    } catch {
      // Grandchild may not have started before timeout; that is fine.
    }
    assert.equal(grandchildAlive, false, "grandchild in process group must not outlive timeout");
  } finally {
    usage.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("launches map evicts oldest entries under LRU cap while keeping recently used locators", async () => {
  const usage = new Usage({ maxLaunches: 2 });
  const source = usage.registration();
  const l1 = launchCode(output(quota(), 0), { HOME: "/tmp/h1" });
  const l2 = launchCode(output(quota(), 0), { HOME: "/tmp/h2" });
  const l3 = launchCode(output(quota(), 0), { HOME: "/tmp/h3" });

  const [a1] = await source.discover({ kind: "global", launch: l1 });
  const [a2] = await source.discover({ kind: "global", launch: l2 });
  // Touch a1 so a2 becomes least recently used.
  assert.equal((await source.fetch(a1!.input)).status, "available");
  const [a3] = await source.discover({ kind: "global", launch: l3 });

  // a1 and a3 remain resident; a2 was evicted.
  assert.equal((await source.fetch(a1!.input)).status, "available");
  assert.equal((await source.fetch(a3!.input)).status, "available");
  await assert.rejects(source.fetch(a2!.input), /launch no longer exists/);
  usage.dispose();
});

test("empty usage groups return unavailable no_quota", async () => {
  const result = await fetchCode(
    output({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }, 0),
  );
  assert.equal(result.status, "unavailable");
  if (result.status === "unavailable") {
    assert.equal(result.problem.kind, "no_quota");
  }
});

for (const value of [
  undefined,
  "1970-01-01T00:00:00Z",
  "0001-01-01T00:00:00Z",
  "invalid",
  "2020-01-01T00:00:00Z",
]) {
  test(`usage reset normalization: ${value}`, async () => {
    const r = await fetchCode(output(quota(value), 0));
    assert.equal(r.status, "available");
    if (r.status !== "available") return;
    assert.equal(r.windows[0]?.resetsAt, value === "2020-01-01T00:00:00Z" ? value : null);
    assert.equal(r.windows[0]?.durationSeconds, 18000);
  });
}

test("session usage merges environment for both query and account identity", async () => {
  const s = new Usage().registration();
  const code = `console.log(process.env.REPORT)`;
  const base = launchCode(code, { HOME: "/tmp/global-home", REPORT: JSON.stringify(quota()) });
  const globalAccounts = await s.discover({ kind: "global", launch: base });
  const sessionAccounts = await s.discover({
    kind: "session",
    provider: s.provider!,
    launch: base,
    env: {
      HOME: "/tmp/session-home",
      REPORT: JSON.stringify(quota("2020-01-01T00:00:00Z")),
    },
  });
  assert.notEqual(globalAccounts[0]!.key, sessionAccounts[0]!.key);
  const r = await s.fetch(sessionAccounts[0]!.input);
  assert.equal(r.status, "available");
  if (r.status === "available") assert.equal(r.windows[0]?.resetsAt, "2020-01-01T00:00:00Z");
});

for (const args of [
  ["--app-data-dir", "/tmp/a"],
  ["--gemini-dir=/tmp/b"],
  ["--app_data_dir", "/tmp/a"],
  ["--gemini_dir=/tmp/b"],
  ["--cli_dir_name", "other-cli"],
]) {
  test(`custom ACP directory never queries default account: ${args[0]}`, async () => {
    const s = new Usage().registration();
    const base = launchCode(output(quota(), 0));
    const globalAccounts = await s.discover({ kind: "global", launch: base });
    const customAccounts = await s.discover({
      kind: "global",
      launch: { ...base, args: [...base.args, ...args] },
    });
    assert.notEqual(customAccounts[0]!.key, globalAccounts[0]!.key);
    await assert.rejects(s.fetch(customAccounts[0]!.input), /custom ACP data directories/);
  });
}

for (const exit of [0, 1]) {
  for (const field of ["error", "response"]) {
    test(`usage classifies eligibility from ${field} at exit ${exit}`, async () => {
      await rejectsSafely(
        fetchCode(output({ status: "ERROR", [field]: `${eligibility} ${privateDetail}` }, exit)),
        /account\/location eligibility check/,
      );
    });
  }
  test(`usage distinguishes sign-in at exit ${exit}`, async () => {
    await rejectsSafely(
      fetchCode(output({ status: "ERROR", error: `Authentication required. ${privateDetail}` }, exit)),
      /requires sign-in/,
    );
  });
}

for (const message of [
  "Your location is not supported.",
  "Antigravity is not available in your location.",
  "Your account is not eligible.",
]) {
  test(`usage recognizes eligibility wording: ${message}`, async () => {
    await rejectsSafely(fetchCode(output({ status: "ERROR", error: message })), /eligibility check/);
  });
}

for (const message of [
  "Not signed in.",
  "Not logged in.",
  "Please log in.",
  "Please sign in.",
  "Login required.",
]) {
  test(`usage recognizes sign-in wording: ${message}`, async () => {
    await rejectsSafely(fetchCode(output({ status: "ERROR", error: message })), /requires sign-in/);
  });
}

for (const exit of [0, 1]) {
  for (const field of ["error", "response"]) {
    for (const [message, expected] of [
      [eligibility, /eligibility check/],
      ["Authentication required.", /requires sign-in/],
    ] as const) {
      test(`usage classifies ${message} in ${field} with the other field null at exit ${exit}`, async () => {
        await rejectsSafely(
          fetchCode(
            output(
              {
                status: "ERROR",
                error: null,
                response: null,
                command: null,
                [field]: `${message} ${privateDetail}`,
              },
              exit,
            ),
          ),
          expected,
        );
      });
    }
  }
}

test("eligibility takes precedence over sign-in advice in the same error", async () => {
  await rejectsSafely(
    fetchCode(output({ status: "ERROR", error: eligibility, response: "Please sign in again." })),
    /eligibility check/,
  );
});

for (const exit of [0, 1]) {
  for (const field of ["error", "response"]) {
    for (const wording of [
      "Quota is unavailable when signed in with GEMINI_API_KEY.",
      "API key billing does not expose subscription quota.",
      "api_key auth has no quota.",
      "Using api-key mode.",
    ]) {
      test(`usage degrades API key sign-in (${wording}) from ${field} at exit ${exit}`, async () => {
        const result = await fetchCode(
          output(
            {
              status: "ERROR",
              error: null,
              response: null,
              command: null,
              [field]: `${wording} ${privateDetail}`,
            },
            exit,
          ),
        );
        assert.equal(result.status, "unavailable");
        if (result.status === "unavailable") {
          assert.equal(result.problem.kind, "no_quota");
          assert.match(result.problem.detail, /API key billing has no subscription quota/);
          assert.doesNotMatch(
            result.problem.detail,
            /PRIVATE_SENTINEL|fixture@|example\.invalid/,
          );
        }
      });
    }
  }
}

test("API key no-quota takes precedence over sign-in advice, while eligibility stays highest", async () => {
  const apiKeyResult = await fetchCode(
    output({
      status: "ERROR",
      error: "GEMINI_API_KEY is active. Please sign in with Google to view quota.",
    }),
  );
  assert.equal(apiKeyResult.status, "unavailable");
  if (apiKeyResult.status === "unavailable") {
    assert.equal(apiKeyResult.problem.kind, "no_quota");
  }

  await rejectsSafely(
    fetchCode(
      output({
        status: "ERROR",
        error: `${eligibility} GEMINI_API_KEY ${privateDetail}`,
      }),
    ),
    /eligibility check/,
  );
});

test("API key wording in stderr, non-JSON stdout, or nonzero SUCCESS payload is not classified as no_quota", async () => {
  await rejectsSafely(
    fetchCode(
      `console.error("GEMINI_API_KEY ${privateDetail}");console.log("GEMINI_API_KEY ${privateDetail}");process.exitCode=4`,
    ),
    /command failed \(exit 4\)/,
  );
  await rejectsSafely(
    fetchCode(
      output(
        {
          status: "SUCCESS",
          error: "GEMINI_API_KEY",
          command: { name: "usage", data: { groups: [] } },
        },
        7,
      ),
    ),
    /command failed \(exit 7\)/,
  );
  const ok = await fetchCode(
    output(
      {
        status: "SUCCESS",
        error: "GEMINI_API_KEY",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini models",
                buckets: [
                  { id: "weekly", name: "Weekly", window: "weekly", remaining_fraction: 0.5 },
                ],
              },
            ],
          },
        },
      },
      0,
    ),
  );
  assert.equal(ok.status, "available");
});

for (const data of [
  { status: "ERROR", error: privateDetail },
  { status: "UNKNOWN", error: eligibility },
  { error: eligibility },
  { status: "ERROR", error: { message: eligibility } },
  { status: "SUCCESS", error: eligibility },
]) {
  test("unknown or malformed nonzero output stays generic and private", async () => {
    await rejectsSafely(fetchCode(output(data, 2)), /command failed \(exit 2\)/);
  });
}

test("stderr and non-JSON stdout are not used for classification", async () => {
  await rejectsSafely(
    fetchCode(
      `console.error(${JSON.stringify(eligibility + privateDetail)});console.log(${JSON.stringify(privateDetail)});process.exitCode=3`,
    ),
    /command failed \(exit 3\)/,
  );
});

test("unknown zero-exit errors stay generic and private", async () => {
  await rejectsSafely(
    fetchCode(output({ status: "ERROR", error: privateDetail }, 0)),
    /query was not successful/,
  );
});

test("invalid zero-exit data is rejected without echoing output", async () => {
  await rejectsSafely(fetchCode(`console.log(${JSON.stringify(privateDetail)})`), /invalid data/);
});

test("success-looking output never overrides a nonzero exit", async () => {
  await rejectsSafely(
    fetchCode(output({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }, 7)),
    /command failed \(exit 7\)/,
  );
});

test("a successful quota payload is not classified from incidental text", async () => {
  const result = await fetchCode(
    output(
      {
        status: "SUCCESS",
        error: eligibility,
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini models",
                buckets: [
                  { id: "weekly", name: "Weekly", window: "weekly", remaining_fraction: 0.75 },
                ],
              },
            ],
          },
        },
      },
      0,
    ),
  );
  assert.equal(result.status, "available");
  if (result.status === "available") assert.equal(result.windows[0]?.remainingPct, 75);
});

test("missing executable has a distinct diagnostic", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "agy-usage-errors-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await rejectsSafely(fetchCode("", join(directory, "missing")), /executable was not found/);
});

test("missing execute permission has a distinct diagnostic", posixOnly("Windows has no execute permission bit"), async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "agy-usage-errors-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const denied = join(directory, "noexec");
  await writeFile(denied, "#!/bin/sh\nexit 0\n");
  await chmod(denied, 0o600);
  await rejectsSafely(fetchCode("", denied), /execute permission/);
});

for (const stream of ["stdout", "stderr"]) {
  test(`${stream} overflow is not mislabeled as timeout or sign-in`, async () => {
    await rejectsSafely(
      fetchCode(`process.${stream}.write('PRIVATE_SENTINEL'.repeat(150000))`),
      /output exceeded the size limit/,
    );
  });
}

test("signal termination does not imply sign-out", posixOnly("Windows has no signal exit status"), async () => {
  await rejectsSafely(
    fetchCode("process.kill(process.pid, 'SIGTERM')"),
    /interrupted by a signal/,
  );
});

test("installation failure and cancellation have safe diagnostics", async () => {
  const inspect = provider().installation!.inspect!;
  const target = {
    ...launchCode('console.error("PRIVATE_SENTINEL");process.exit(2)'),
    resolved: true,
  };
  await assert.rejects(
    inspect({ launch: target, signal: new AbortController().signal }),
    (e: Error) => !e.message.includes("PRIVATE_SENTINEL") && e.cause === undefined,
  );
  const abort = new AbortController();
  abort.abort(new Error("PRIVATE_SENTINEL"));
  await assert.rejects(
    inspect({ launch: target, signal: abort.signal }),
    (e: Error) =>
      e.name === "AbortError" && !e.message.includes("PRIVATE_SENTINEL") && e.cause === undefined,
  );
});

for (const [text, version] of [
  ["v1.5.16", "1.5.16"],
  ["agy v1.5.16 (build)", "1.5.16"],
  ["1.5.15", "1.5.15"],
  ["1.5.16.2", undefined],
  ["word1.5.16", undefined],
  ["unknown", undefined],
]) {
  test(`shared version parsing: ${text}`, () => assert.equal(cliVersion(text!), version));
}
