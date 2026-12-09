import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { CUSTOM_PROVIDER_ID, DEFAULT_PROVIDER_ID, provider } from "../server/provider.ts";
import { Usage } from "../server/usage.ts";

const fixture = fileURLToPath(new URL("./custom-wrapper-fixture.mjs", import.meta.url));

test("provider identity options are independent and leave defaults unchanged", () => {
  const original = provider();
  assert.equal(original.id, DEFAULT_PROVIDER_ID);
  assert.equal(original.label, "Better Paseo Antigravity");
  assert.equal("requiresConfiguration" in original, false);
  const custom = provider({
    id: CUSTOM_PROVIDER_ID,
    label: "Shared brain",
    description: "Custom wrapper",
    requiresConfiguration: true,
  });
  assert.equal(custom.id, CUSTOM_PROVIDER_ID);
  assert.equal(custom.label, "Shared brain");
  assert.equal(custom.description, "Custom wrapper");
  assert.equal(custom.requiresConfiguration, true);
  assert.deepEqual(custom.command, original.command);
  assert.equal(provider({ id: CUSTOM_PROVIDER_ID }).label, original.label);
  assert.equal(provider({ id: CUSTOM_PROVIDER_ID }).description, original.description);
  assert.equal(provider({ requiresConfiguration: false }).requiresConfiguration, false);
  assert.equal(provider().id, original.id);
  assert.equal(provider().label, original.label);
  assert.equal(provider().description, original.description);
  assert.equal("requiresConfiguration" in provider(), false);
});

test("custom wrapper supports inspect, status, connected turns and session usage without bypassing hardening", { timeout: 20000 }, async (t) => {
  const prevPaseoHome = process.env.PASEO_HOME;
  const paseoHome = mkdtempSync(join(tmpdir(), "paseo-custom-test-"));
  process.env.PASEO_HOME = paseoHome;
  t.after(() => {
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    rmSync(paseoHome, { recursive: true, force: true });
  });
  const dir = await mkdtemp(join(tmpdir(), "agy-custom-provider-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "wrapper.jsonl");
  const home = join(dir, "custom-account");
  const launch = {
    command: process.execPath,
    args: [fixture, "--profile", "custom", "acp", "--disable-telemetry"],
    env: { WRAPPER_PROFILE: "custom", WRAPPER_LOG: log, ANTIGRAVITY_HOME: home },
  };
  const p = provider({ id: CUSTOM_PROVIDER_ID, label: "Shared brain", requiresConfiguration: true });
  assert.deepEqual(await p.installation!.inspect!({
    launch: { ...launch, resolved: true }, signal: new AbortController().signal,
  }), { status: "installed", version: "1.5.15" });
  const status = await p.status!({ launch });
  assert.equal(status.available, true, status.diagnostic);
  assert.match(status.diagnostic!, /CLI 1\.5\.15 and ACP handshake succeeded/);
  assert.equal(await p.getCatalogCacheKey!({ scope: "global", launch }), undefined);

  const c = await p.connect({ launch, versions: [1], capabilities: ["prompt.message"] });
  const events: ProviderEvent[] = [];
  const listeners = new Set<() => void>();
  const unsubscribe = c.onEvent((event) => {
    events.push(event);
    for (const notify of [...listeners]) notify();
  });
  const wait = (predicate: (event: ProviderEvent) => boolean, from = 0) =>
    new Promise<void>((resolve, reject) => {
      const check = () => {
        if (!events.slice(from).some(predicate)) return;
        clearTimeout(timer);
        listeners.delete(check);
        resolve();
      };
      const timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error("Missing custom provider event: " + JSON.stringify(events.slice(from))));
      }, 5000);
      listeners.add(check);
      check();
    });
  try {
    await c.send({
      type: "session.open", sessionId: "custom", requestId: "open", history: "skip",
      config: { cwd: dir, env: { WRAPPER_SESSION: "session" }, mcpServers: {}, settings: {}, persist: false },
    });
    await wait((e) => e.type === "session.ready");
    for (const text of ["hello", "empty"]) {
      const from = events.length;
      await c.send({
        type: "session.prompt", sessionId: "custom",
        prompt: { clientMessageId: text, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } },
      });
      await wait((e) => e.type === "session.turn" && e.state === "completed", from);
      if (text === "hello") {
        assert.ok(events.slice(from).some((e) => e.type === "timeline.item" &&
          e.item.type === "assistant_message" && e.item.text === "OK"));
      } else {
        // The same transport hardening still notices an empty native result.
        assert.ok(events.slice(from).some((e) => e.type === "session.notice" && e.notice.id === "antigravity-empty"));
      }
    }
    await c.send({ type: "session.close", sessionId: "custom", requestId: "close" });
    await wait((e) => e.type === "session.closed");
  } finally {
    unsubscribe();
    await c.close();
  }

  const usage = new Usage();
  t.after(() => usage.dispose());
  const source = usage.registration(CUSTOM_PROVIDER_ID);
  const defaultSource = usage.registration();
  const scope = { kind: "session" as const, provider: CUSTOM_PROVIDER_ID, launch, env: {} };
  const accounts = await source.discover(scope);
  assert.equal(accounts.length, 1);
  assert.deepEqual(accounts, await source.discover({ kind: "global", launch }));
  assert.deepEqual(accounts, await defaultSource.discover({ ...scope, provider: DEFAULT_PROVIDER_ID }));
  const report = await source.fetch(accounts[0]!.input);
  assert.equal(report.status, "available");
  if (report.status === "available") assert.equal(report.windows[0]?.usedPct, 48);
  const sessionHome = join(dir, "session-account");
  const sessionAccounts = await source.discover({ ...scope, env: { ANTIGRAVITY_HOME: sessionHome } });
  assert.notEqual(sessionAccounts[0]!.key, accounts[0]!.key);
  assert.equal((await source.fetch(sessionAccounts[0]!.input)).status, "available");

  const beforeBlocked = await readFile(log, "utf8");
  for (const args of [["--app-data-dir", dir], ["--gemini-dir=" + dir], ["--cli_dir_name", "other"]]) {
    const blocked = await source.discover({ ...scope, launch: { ...launch, args: [...launch.args, ...args] } });
    assert.notEqual(blocked[0]!.key, accounts[0]!.key);
    await assert.rejects(source.fetch(blocked[0]!.input), /custom ACP data directories/);
  }
  assert.equal(await readFile(log, "utf8"), beforeBlocked, "directory guard must not invoke the wrapper");
  const calls = beforeBlocked.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(calls.map((call) => call.args), [
    ["--version"], // inspect
    ["--version"], ["acp", "--disable-telemetry"], // status
    ["--version"], ["acp", "--disable-telemetry"], // connect handshake
    ["acp", "--disable-telemetry"], // session's own transport
    ["-p", "/usage", "--output-format", "json"],
    ["-p", "/usage", "--output-format", "json"],
  ]);
  assert.deepEqual(calls.map((call) => call.home), [home, home, home, home, home, home, home, sessionHome]);
  assert.deepEqual(calls.map((call) => call.session), [null, null, null, null, null, "session", null, null]);
});
