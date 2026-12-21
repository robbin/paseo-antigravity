import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { options } from "../../server/vendor.ts";
import type { ProviderContent, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { provider } from "../../server/provider.ts";

async function setup(timer = false) {
  const c = await provider({ checkVersion: async () => "1.5.26",
    ...(timer ? { limits: { startup: 3000, cancel: 500, stall: 100, blockedNotice: 100 },
      recovery: { enabled: true } } : {}),
  }).connect({
    versions: [1], capabilities: ["prompt.message", "permission", "session.persistence", "prompt.steer"],
    launch: { command: process.execPath, args: [fileURLToPath(new URL("./vendor-fixture.mjs", import.meta.url))],
      env: { PATH: process.env.PATH! } },
  });
  const events: ProviderEvent[] = [];
  c.onEvent(e => events.push(e));
  const wait = async (predicate: (e: ProviderEvent) => boolean, from = 0) => {
    for (const deadline = Date.now() + 5000;;) {
      const found = events.slice(from).find(predicate);
      if (found) return found;
      if (Date.now() > deadline) throw new Error("Missing event: " + JSON.stringify(events.slice(from)));
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const open = async () => {
    await c.send({ type: "session.open", requestId: "open", sessionId: "s", history: "skip",
      config: { cwd: tmpdir(), env: {}, settings: {}, mcpServers: {}, persist: false } });
    await wait(e => e.type === "session.ready");
  };
  const prompt = async (scenario: object) => {
    const from = events.length;
    await c.send({ type: "session.prompt", sessionId: "s", prompt: { clientMessageId: crypto.randomUUID(), delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: JSON.stringify(scenario) }] } } });
    return from;
  };
  return { c, events, wait, open, prompt };
}

for (const history of ["skip", "replay"] as const)
test(`current SDK orders same-batch live updates after session.opened during slow restore (${history})`,
  { timeout: 10000 }, async t => {
    assert.equal(options.loadReplayQuietPeriodMs, 0);
    const h = await setup();
    t.after(() => h.c.close());
    await h.c.send({ type: "session.open", sessionId: "s", requestId: "load", history,
      persistence: { version: 1, data: { sessionId: "native" } },
      config: { cwd: tmpdir(), env: {}, settings: {}, mcpServers: {}, persist: true, mode: "plan" } });
    await h.wait(e => e.type === "session.ready");
    const tool = await h.wait(e => e.type === "timeline.item" && e.item.type === "tool_call" && e.item.callId === "live-tool");
    const opened = h.events.findIndex(e => e.type === "session.opened");
    assert.ok(opened >= 0);
    const messages = h.events.flatMap((e, i) => e.type === "timeline.item" && e.item.type === "assistant_message"
      ? [{ text: e.item.text, id: e.item.id, i }] : []);
    const before = messages.filter(m => m.i < opened);
    assert.deepEqual(before.map(m => m.text), history === "replay" ? ["history"] : []);
    const live = messages.filter(m => m.i > opened);
    assert.deepEqual(live.map(m => m.text), ["live ", "live reply"]);
    assert.equal(new Set(live.map(m => m.id)).size, 1);
    assert.notEqual(before[0]?.id, live[0].id);
    assert.ok(h.events.indexOf(tool) > live.at(-1)!.i);
  });

test("current SDK forwards text attachments as ordered ACP text without host metadata", async t => {
  const h = await setup();
  t.after(() => h.c.close());
  await h.open();
  const attachment: ProviderContent = { type: "text", mimeType: "text/plain", contextKind: "selection",
    title: "PRIVATE_TITLE", text: " 中文\nline two  ", externalResource: {
      provider: "fixture", providerLabel: "Example", id: "PRIVATE_ID", identifier: "ABC-123",
      resourceType: "issue", title: "PRIVATE_RESOURCE", url: "https://example.invalid/private",
    } };
  const content = [{ type: "text", text: JSON.stringify({ echo: true }) }, attachment,
    { type: "text", text: "after" }] satisfies ProviderContent[];
  await h.c.send({ type: "session.prompt", sessionId: "s", prompt: { clientMessageId: "attachment", delivery: "auto",
    input: { type: "message", content } } });
  await h.wait(e => e.type === "session.turn" && e.state === "completed");
  const echo = h.events.find(e => e.type === "timeline.item" && e.item.type === "assistant_message");
  assert.ok(echo?.type === "timeline.item" && echo.item.type === "assistant_message");
  assert.deepEqual(JSON.parse(echo.item.text), content.map(({ text }) => ({ type: "text", text })));
  const user = h.events.find(e => e.type === "timeline.item" && e.item.type === "user_message");
  assert.ok(user?.type === "timeline.item" && user.item.type === "user_message");
  assert.equal(user.item.text, content.map(part => part.text).join("\n"));
});

for (const timer of ["pending", "deferred"])
test(`one-shot schedule holds its turn until the timer fires (wire prompt ${timer})`, { timeout: 10000 }, async t => {
  const h = await setup(true);
  t.after(() => h.c.close());
  await h.open();
  await h.prompt({ timer });
  await h.wait(e => e.type === "timeline.item" && e.item.type === "tool_call" &&
    e.item.name === "schedule" && e.item.status === "running");
  await sleep(300); // Past both warning and recovery thresholds, before timer expiry.
  assert.ok(!h.events.some(e => e.type === "session.turn" && e.state !== "started"));
  await h.c.send({ type: "session.prompt", sessionId: "s", prompt: { clientMessageId: "steer", delivery: "steer",
    input: { type: "message", content: [{ type: "text", text: "{}" }] } } });
  const receipt = await h.wait(e => e.type === "session.prompt_result" && e.clientMessageId === "steer");
  assert.ok(receipt.type === "session.prompt_result");
  assert.equal(receipt.result.type, "steer");
  const end = await h.wait(e => e.type === "session.turn" && e.state === "completed");
  const fired = h.events.findIndex(e => e.type === "timeline.item" && e.item.type === "tool_call" &&
    e.item.callId === "timer" && e.item.status === "completed");
  assert.ok(fired >= 0 && fired < h.events.indexOf(end));
  if (timer === "deferred") assert.ok(fired > h.events.indexOf(receipt));
  assert.deepEqual(h.events.flatMap(e => e.type === "session.turn" ? [e.state] : []), ["started", "completed"]);
  assert.ok(!h.events.some(e => e.type === "session.notice" || e.type === "session.runtime_failed"));
});

const cases = [
  { text: "Reply\n⚠ agent executor error: failed\n", error: "agent executor error: failed" },
  { text: "⚠️ failed to construct executor: failed", error: "failed to construct executor: failed" },
  { text: "agent executor error: failed", error: "agent executor error: failed" },
  { text: "> agent executor error: example" },
  { text: "Example:\n⚠ agent executor error: example\nExplanation" },
  { text: "agent executor error: failed", stopReason: "max_tokens" },
  { text: "agent executor error: failed", stopReason: "cancelled", canceled: true },
  { text: "agent executor error: failed", following: "thought" },
  { text: "" },
];
for (const scenario of cases) test(`current SDK turnEnd: ${JSON.stringify(scenario)}`, { timeout: 15000 }, async () => {
  const h = await setup();
  try {
    await h.open();
    const from = await h.prompt(scenario);
    const end = await h.wait(e => e.type === "session.turn" && e.state !== "started", from);
    assert.ok(end.type === "session.turn");
    assert.equal(end.state, scenario.error ? "failed" : scenario.canceled ? "canceled" : "completed");
    if (scenario.error) assert.equal(end.error?.message, scenario.error);
  } finally { await h.c.close(); }
});

test("current SDK publishes decorated catalog/config and filters relayed timeline but retains approval", { timeout: 15000 }, async () => {
  const h = await setup();
  try {
    await h.c.send({ type: "catalog", requestId: "cat", cwd: tmpdir() });
    const catalog = await h.wait(e => e.type === "catalog");
    assert.ok(catalog.type === "catalog");
    await h.open();
    const config = h.events.find(e => e.type === "session.config");
    assert.ok(config?.type === "session.config");
    for (const modes of [catalog.catalog.modes, config.config.modes]) {
      const read = (id: string) => modes.find(m => m.id === id) as { permissionTier?: string; isUnattended?: boolean; icon?: string };
      assert.equal(read("plan").permissionTier, "safe");
      assert.equal(read("auto").permissionTier, "dangerous");
      assert.equal(read("auto").isUnattended, false);
      assert.equal(read("full-access").permissionTier, "dangerous");
      assert.equal(read("custom").permissionTier, undefined);
    }
    assert.equal(config.config.mode, "default");
    const from = await h.prompt({ relay: true });
    const permission = await h.wait(e => e.type === "session.permission", from);
    assert.ok(permission.type === "session.permission");
    assert.deepEqual(permission.request.input, { Path: "/child" });
    await h.c.send({ type: "session.permission", sessionId: "s", permissionId: permission.request.id,
      response: { behavior: "allow", selectedActionId: "allow" } });
    const end = await h.wait(e => e.type === "session.turn" && e.state !== "started", from);
    assert.ok(end.type === "session.turn" && end.state === "completed");
    const rows = h.events.slice(from);
    assert.equal(rows.some(e => e.type === "timeline.item" && e.item.type === "tool_call"), false);
    const messages = rows.flatMap(e => e.type === "timeline.item" && e.item.type === "assistant_message" ? [e.item] : []);
    assert.equal(new Set(messages.map(m => m.id)).size, 1, "relayed tool must not split the parent reply");
    assert.equal(messages.at(-1)?.text, "Parent reply");
    assert.equal(rows.some(e => e.type === "session.notice" && e.notice.id === "antigravity-tool-only"), false);
  } finally { await h.c.close(); }
});
