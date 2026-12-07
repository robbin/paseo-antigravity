import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { provider } from "../server/provider.ts";
import { crashContinuationPrompt } from "../server/crash-recovery.ts";
import {
  CRASH_MAX_RETRIES_MAX,
  CRASH_MAX_RETRIES_MIN,
  CRASH_RECOVERY_DEFAULTS,
  crashRecoverySettings,
  crashRecoverySettingsSchema,
  parseCrashMaxRetries,
  type CrashRecoverySettings,
} from "../shared/settings.ts";
import {
  createCrashRecoverySettingsStore,
  type CrashRecoverySettingsHandle,
  type CrashRecoverySettingsState,
} from "../server/settings-store.ts";

function createMockCrashSettingsHandle(initial: CrashRecoverySettingsState) {
  let state = initial;
  const listeners = new Set<(next: CrashRecoverySettingsState) => void | Promise<void>>();
  let unsubscribed = 0;

  const handle: CrashRecoverySettingsHandle = {
    async read() {
      return state;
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
    emit(next: CrashRecoverySettingsState) {
      state = next;
      for (const listener of [...listeners]) void listener(next);
    },
    get unsubscribed() {
      return unsubscribed;
    },
  };
}

async function setup(
  t: test.TestContext,
  scenario: string,
  options: {
    enabled?: boolean;
    maxRetries?: number;
    backoffBaseMs?: number;
    withPersistence?: boolean;
    delayReopenMs?: number;
    crashSettingsHandle?: CrashRecoverySettingsHandle;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "agy-crash-"));
  const traceFile = join(dir, "trace");
  const countFile = join(dir, "count");
  const pidFile = join(dir, "pids");
  const log = t.mock.method(console, "log", () => {});

  const c = await provider({
    checkVersion: async () => "1.5.25",
    limits: { startup: 5000, cancel: 1000, stall: 60_000, quietDiag: 60_000 },
    ...(options.crashSettingsHandle
      ? {
          crashRecoverySettings: options.crashSettingsHandle,
          crashRecovery: { backoffBaseMs: options.backoffBaseMs ?? 0 },
        }
      : {
          crashRecovery: {
            enabled: options.enabled ?? true,
            maxRetries: options.maxRetries ?? 3,
            backoffBaseMs: options.backoffBaseMs ?? 0,
          },
        }),
    closeTimeoutMs: 200,
  }).connect({
    versions: [1],
    capabilities: ["prompt.message", "permission", "session.persistence", "session.configure"],
    launch: {
      command: process.execPath,
      args: [fileURLToPath(new URL("./crash-fixture.mjs", import.meta.url))],
      env: {
        CRASH_SCENARIO: scenario,
        TRACE_FILE: traceFile,
        COUNT_FILE: countFile,
        PID_FILE: pidFile,
        ...(options.delayReopenMs ? { DELAY_REOPEN_MS: String(options.delayReopenMs) } : {}),
      },
    },
  });

  const events: ProviderEvent[] = [];
  c.onEvent((e) => events.push(e));
  t.after(async () => {
    await c.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });

  const wait = async (predicate: (e: ProviderEvent) => boolean, from = 0, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = events.slice(from).find(predicate);
      if (found) return found;
      await sleep(10);
    }
    throw new Error(
      "Timed out waiting for event. Seen: " +
        events
          .slice(from)
          .map((e) => (e.type === "session.turn" ? `${e.type}:${e.state}` : e.type))
          .join(", "),
    );
  };

  const prompt = (id = "original", text = "PRIVATE_ORIGINAL_PROMPT") =>
    c.send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: id,
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text }] },
      },
    });

  const trace = async (): Promise<Array<{ launch: number; method: string; text?: string; mode?: string; model?: string; sessionId?: string }>> => {
    try {
      return (await readFile(traceFile, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((s) => JSON.parse(s));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  };

  const pids = async (): Promise<number[]> => {
    try {
      return (await readFile(pidFile, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(Number);
    } catch {
      return [];
    }
  };

  await c.send({
    type: "session.open",
    sessionId: "s",
    requestId: "open-1",
    history: "skip",
    ...(options.withPersistence === false
      ? {}
      : { persistence: { version: 1, data: { sessionId: "native-1" } } }),
    config: { cwd: dir, env: {}, mcpServers: {}, settings: {}, persist: true },
  });
  await wait((e) => e.type === "session.ready");

  return { c, events, wait, prompt, trace, pids, log };
}

const crashNotice = (e: ProviderEvent) =>
  e.type === "session.notice" && e.notice.id.startsWith("antigravity-crash-recovery-");

test("crash recovery settings schema, parser, and store work cleanly", async () => {
  assert.equal(crashRecoverySettings.id, "crash-recovery");
  assert.equal(crashRecoverySettings.scope, "host");
  assert.equal(crashRecoverySettings.version, 1);
  assert.deepEqual(crashRecoverySettingsSchema.parse({}), CRASH_RECOVERY_DEFAULTS);
  assert.deepEqual(
    crashRecoverySettingsSchema.parse({ enabled: true, maxRetries: CRASH_MAX_RETRIES_MIN }),
    { enabled: true, maxRetries: 1 },
  );
  assert.deepEqual(
    crashRecoverySettingsSchema.parse({ enabled: true, maxRetries: CRASH_MAX_RETRIES_MAX }),
    { enabled: true, maxRetries: 10 },
  );
  for (const invalid of [
    { enabled: "true" },
    { maxRetries: 0 },
    { maxRetries: 11 },
    { maxRetries: 2.5 },
  ]) {
    assert.throws(() => crashRecoverySettingsSchema.parse(invalid));
  }

  assert.deepEqual(parseCrashMaxRetries("1"), { ok: true, value: 1 });
  assert.deepEqual(parseCrashMaxRetries("3"), { ok: true, value: 3 });
  assert.deepEqual(parseCrashMaxRetries("10"), { ok: true, value: 10 });
  assert.deepEqual(parseCrashMaxRetries(""), { ok: false, reason: "required" });
  assert.deepEqual(parseCrashMaxRetries("1.5"), { ok: false, reason: "integer" });
  assert.deepEqual(parseCrashMaxRetries("0"), { ok: false, reason: "range" });
  assert.deepEqual(parseCrashMaxRetries("11"), { ok: false, reason: "range" });

  const mock = createMockCrashSettingsHandle({
    status: "ready",
    revision: "r1",
    values: { enabled: true, maxRetries: 4 },
  });
  const store = createCrashRecoverySettingsStore(mock.handle);
  const changes: CrashRecoverySettings[] = [];
  const off = store.onChange((v) => changes.push(v));
  assert.deepEqual(await store.ready(), { enabled: true, maxRetries: 4 });
  mock.emit({ status: "ready", revision: "r2", values: { enabled: false, maxRetries: 2 } });
  assert.deepEqual(store.get(), { enabled: false, maxRetries: 2 });
  assert.equal(changes.length, 2);
  off();
  store.dispose();
  assert.equal(mock.unsubscribed, 1);
});

test("unexpected exit code 1 automatically reconnects via session/load, suppresses replayed history, and continues without resending original prompt", { timeout: 10000 }, async (t) => {
  const h = await setup(t, "crash-once");
  await h.prompt();
  await h.wait((e) => e.type === "session.turn" && e.state === "completed");
  await sleep(100);

  const trace = await h.trace();
  const opens = trace.filter((r) => r.method === "session/load");
  assert.equal(opens.length, 2, "initial load + automatic reconnect load");
  assert.equal(opens[1]!.sessionId, "native-1");

  const prompts = trace.filter((r) => r.method === "session/prompt");
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0]!.text, "PRIVATE_ORIGINAL_PROMPT");
  assert.equal(prompts[1]!.text, crashContinuationPrompt("exit code 1"));
  assert.ok(!prompts[1]!.text!.includes("PRIVATE_ORIGINAL_PROMPT"));

  const pids = await h.pids();
  assert.equal(pids.length, 2);
  assert.notEqual(pids[0], pids[1], "spawned a fresh agy acp process");

  // Host never sees runtime_failed, duplicate session.opened, duplicate session.ready, or replayed history.
  assert.equal(h.events.filter((e) => e.type === "session.runtime_failed").length, 0);
  assert.equal(h.events.filter((e) => e.type === "session.closed").length, 0);
  assert.equal(h.events.filter((e) => e.type === "session.opened").length, 1);
  assert.equal(h.events.filter((e) => e.type === "session.ready").length, 1);
  assert.equal(
    h.events.filter((e) => e.type === "timeline.item" && JSON.stringify(e.item).includes("REPLAYED_HISTORY")).length,
    0,
    "replayed history from session/load must never duplicate timeline items",
  );

  const turns = h.events.filter((e) => e.type === "session.turn");
  assert.deepEqual(
    turns.map((e) => e.state),
    ["started", "canceled", "started", "completed"],
  );
  assert.equal(h.events.filter((e) => e.type === "session.prompt_result").length, 1);
  assert.ok(
    h.events.some(
      (e) =>
        e.type === "timeline.item" &&
        e.item.type === "assistant_message" &&
        e.item.text.includes("RECOVERED_ON_LAUNCH_2:AUTO"),
    ),
  );

  assert.deepEqual(
    h.events.filter(crashNotice).map((e) => (e.type === "session.notice" ? e.notice.id : "")),
    [
      "antigravity-crash-recovery-reconnecting",
      "antigravity-crash-recovery-continuing",
      "antigravity-crash-recovery-resumed",
    ],
  );

  // Diagnostic logs never leak prompts or tool output, and only use whitelisted keys.
  const logs = h.log.mock.calls.map((c) => c.arguments);
  assert.ok(!JSON.stringify(logs).includes("PRIVATE_"));
  const crashLogs = logs.filter((r) => r[0] === "[antigravity:crash-recovery]");
  assert.ok(crashLogs.length >= 4);
  for (const [, row] of crashLogs) {
    const keys = Object.keys(JSON.parse(row as string));
    assert.ok(
      keys.every((k) => ["sessionId", "turnId", "phase", "attempt", "maxRetries", "exitCode", "signal"].includes(k)),
    );
  }
});

test("new session without initial persistence captures persistence from session.opened and recovers on crash", { timeout: 10000 }, async (t) => {
  const h = await setup(t, "crash-new-session", { withPersistence: false });
  await h.prompt();
  await h.wait((e) => e.type === "session.turn" && e.state === "completed");

  const trace = await h.trace();
  assert.equal(trace[0]!.method, "session/new");
  assert.ok(trace.some((r) => r.method === "session/load" && r.sessionId === "native-1"));
  assert.equal(h.events.filter((e) => e.type === "session.runtime_failed").length, 0);
});

test("reconnected session preserves runtime model and mode changes from session.configure", { timeout: 10000 }, async (t) => {
  const h = await setup(t, "crash-keep-config");
  await h.c.send({
    type: "session.configure",
    sessionId: "s",
    requestId: "cfg-1",
    changes: { mode: "plan", model: "model-b" },
  });
  await h.wait((e) => e.type === "request.completed" && e.requestId === "cfg-1");

  await h.prompt();
  await h.wait((e) => e.type === "session.turn" && e.state === "completed");

  const prompts = (await h.trace()).filter((r) => r.method === "session/prompt");
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1]!.mode, "plan");
  assert.equal(prompts[1]!.model, "model-b");
});

test("repeated crashes recover within maxRetries and exhaust cleanly when limit is exceeded", { timeout: 10000 }, async (t) => {
  const okRun = await setup(t, "crash-twice-recover", { maxRetries: 2 });
  await okRun.prompt();
  await okRun.wait((e) => e.type === "session.turn" && e.state === "completed");
  assert.equal((await okRun.pids()).length, 3);
  assert.equal(okRun.events.filter((e) => e.type === "session.runtime_failed").length, 0);

  const exhaust = await setup(t, "crash-exhaust", { maxRetries: 2 });
  await exhaust.prompt();
  await exhaust.wait((e) => e.type === "session.runtime_failed");
  assert.equal((await exhaust.pids()).length, 3, "initial launch + 2 automatic reconnects");
  assert.ok(
    exhaust.events.some(
      (e) =>
        e.type === "session.notice" &&
        e.notice.id === "antigravity-crash-recovery-stopped" &&
        /2\/2/.test(e.notice.title),
    ),
  );
  assert.ok(exhaust.events.some((e) => e.type === "session.turn" && e.state === "failed"));
});

test("disabled by default preserves original runtime_failed and turn_failed behavior", { timeout: 10000 }, async (t) => {
  const h = await setup(t, "crash-disabled", { enabled: false });
  await h.prompt();
  await h.wait((e) => e.type === "session.runtime_failed");
  assert.equal((await h.pids()).length, 1);
  assert.equal(h.events.filter(crashNotice).length, 0);
  assert.ok(h.events.some((e) => e.type === "session.turn" && e.state === "failed"));
});

test("idle exit, auth errors, and protocol errors are never automatically reconnected", { timeout: 10000 }, async (t) => {
  for (const scenario of ["crash-idle", "auth-error", "protocol-error"]) {
    const h = await setup(t, scenario, { enabled: true, maxRetries: 3 });
    if (scenario !== "crash-idle") await h.prompt();
    await h.wait((e) => e.type === "session.runtime_failed");
    await sleep(100);
    assert.equal((await h.pids()).length, 1, `${scenario} must never respawn CLI`);
    assert.equal(h.events.filter(crashNotice).length, 0, `${scenario} must not emit crash recovery notices`);
  }
});

test("reopen failure surfaces deferred session.runtime_failed and aborted notice", { timeout: 10000 }, async (t) => {
  const h = await setup(t, "crash-reopen-fail", { enabled: true, maxRetries: 3 });
  await h.prompt();
  await h.wait((e) => e.type === "session.runtime_failed");
  assert.equal((await h.pids()).length, 2);
  assert.ok(
    h.events.some(
      (e) => e.type === "session.notice" && e.notice.id === "antigravity-crash-recovery-aborted",
    ),
  );
});

test("user Stop during backoff cancels reconnect and surfaces runtime_failed cleanly", { timeout: 10000 }, async (t) => {
  const h = await setup(t, "crash-user-stop", { enabled: true, backoffBaseMs: 300 });
  await h.prompt();
  await h.wait(
    (e) => e.type === "session.notice" && e.notice.id === "antigravity-crash-recovery-reconnecting",
  );
  await h.c.send({ type: "session.interrupt", sessionId: "s", requestId: "user-stop-1" });
  await h.wait((e) => e.type === "request.completed" && e.requestId === "user-stop-1");
  await h.wait((e) => e.type === "session.runtime_failed");
  await sleep(400);
  assert.equal((await h.pids()).length, 1, "must not spawn a new process after user Stop");
});

test("new user prompt during backoff supersedes automatic continuation and runs on reconnected session", { timeout: 10000 }, async (t) => {
  const h = await setup(t, "crash-user-prompt", { enabled: true, backoffBaseMs: 500 });
  await h.prompt("first", "PRIVATE_FIRST");
  await h.wait(
    (e) => e.type === "session.notice" && e.notice.id === "antigravity-crash-recovery-reconnecting",
  );
  const from = h.events.length;
  await h.prompt("second", "USER_TAKEOVER_PROMPT");
  await h.wait((e) => e.type === "session.turn" && e.state === "completed", from);
  await sleep(100);

  const prompts = (await h.trace()).filter((r) => r.method === "session/prompt");
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1]!.text, "USER_TAKEOVER_PROMPT");
  assert.ok(
    h.events.some(
      (e) =>
        e.type === "timeline.item" &&
        e.item.type === "assistant_message" &&
        e.item.text.includes("RECOVERED_ON_LAUNCH_2:USER_TAKEOVER"),
    ),
  );
  assert.equal(
    h.events.filter(
      (e) => e.type === "session.notice" && e.notice.id === "antigravity-crash-recovery-continuing",
    ).length,
    0,
  );
});

test("disabling crash recovery at runtime cancels pending backoff reconnect immediately", { timeout: 10000 }, async (t) => {
  const mock = createMockCrashSettingsHandle({
    status: "ready",
    revision: "rev-1",
    values: { enabled: true, maxRetries: 3 },
  });
  const h = await setup(t, "crash-disable-live", {
    backoffBaseMs: 400,
    crashSettingsHandle: mock.handle,
  });
  await h.prompt();
  await h.wait(
    (e) => e.type === "session.notice" && e.notice.id === "antigravity-crash-recovery-reconnecting",
  );
  mock.emit({ status: "ready", revision: "rev-2", values: { enabled: false, maxRetries: 3 } });
  await h.wait((e) => e.type === "session.runtime_failed");
  await sleep(500);
  assert.equal((await h.pids()).length, 1);
  assert.ok(
    h.events.some(
      (e) => e.type === "session.notice" && e.notice.id === "antigravity-crash-recovery-stopped",
    ),
  );
});

test("host session.close during in-flight reopen settles cleanly without leaking processes or errors", { timeout: 10000 }, async (t) => {
  const h = await setup(t, "crash-host-close", {
    enabled: true,
    backoffBaseMs: 0,
    delayReopenMs: 150,
  });
  await h.prompt();
  await h.wait(
    (e) => e.type === "session.notice" && e.notice.id === "antigravity-crash-recovery-reconnecting",
  );
  // Wait briefly until internal close has finished and internal reopen is in flight.
  await sleep(40);
  await h.c.send({ type: "session.close", sessionId: "s", requestId: "host-close-1" });
  await h.wait((e) => e.type === "request.completed" && e.requestId === "host-close-1");
  await h.wait((e) => e.type === "session.closed");
  assert.equal(h.events.filter((e) => e.type === "request.failed").length, 0);
  assert.equal(h.events.filter((e) => e.type === "session.runtime_failed").length, 0);
});

test("crash recovery re-establishes Paseo MCP lazy proxy cleanly across reconnect", { timeout: 10000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agy-crash-proxy-"));
  const traceFile = join(dir, "trace");
  const countFile = join(dir, "count");
  t.mock.method(console, "log", () => {});

  const createdProxies: Array<{ url: string; closed: boolean }> = [];
  const c = await provider({
    checkVersion: async () => "1.5.25",
    limits: { startup: 5000, cancel: 1000, stall: 60_000, quietDiag: 60_000 },
    crashRecovery: { enabled: true, maxRetries: 2, backoffBaseMs: 0 },
    mcpProxyStore: {
      get: () => ({ enabled: true, directTools: ["rename_workspace"] }),
      ready: async () => ({ enabled: true, directTools: ["rename_workspace"] }),
      dispose: () => {},
    },
    createMcpProxy: async () => {
      const entry = {
        url: `http://127.0.0.1:${41000 + createdProxies.length}/mcp`,
        closed: false,
      };
      createdProxies.push(entry);
      return {
        url: entry.url,
        headers: { Authorization: "Bearer test-proxy" },
        async close() {
          entry.closed = true;
        },
      };
    },
    closeTimeoutMs: 200,
  }).connect({
    versions: [1],
    capabilities: ["prompt.message", "permission", "session.persistence", "session.configure"],
    launch: {
      command: process.execPath,
      args: [fileURLToPath(new URL("./crash-fixture.mjs", import.meta.url))],
      env: {
        CRASH_SCENARIO: "crash-once",
        TRACE_FILE: traceFile,
        COUNT_FILE: countFile,
      },
    },
  });

  const events: ProviderEvent[] = [];
  c.onEvent((e) => events.push(e));
  t.after(async () => {
    await c.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });

  const wait = async (predicate: (e: ProviderEvent) => boolean) => {
    for (let i = 0; i < 400; i++) {
      const found = events.find(predicate);
      if (found) return found;
      await sleep(10);
    }
    throw new Error("Timed out waiting for event");
  };

  await c.send({
    type: "session.open",
    sessionId: "s",
    requestId: "open-proxy",
    history: "skip",
    persistence: { version: 1, data: { sessionId: "native-1" } },
    config: {
      cwd: dir,
      env: {},
      mcpServers: {
        paseo: { type: "http", url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=a1" },
      },
      settings: {},
      persist: true,
    },
  });
  await wait((e) => e.type === "session.ready");

  await c.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "p1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "PRIVATE_PROXY_PROMPT" }] },
    },
  });
  await wait((e) => e.type === "session.turn" && e.state === "completed");

  assert.equal(createdProxies.length, 2, "initial proxy + fresh proxy for reconnected CLI");
  assert.equal(createdProxies[0]!.closed, true, "crashed process proxy was released");
  assert.equal(createdProxies[1]!.closed, false, "reconnected process proxy remains active");
});
