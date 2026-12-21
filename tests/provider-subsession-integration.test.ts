import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { provider } from "../server/provider.ts";
import { createLocalActivitySettingsStore } from "../server/settings-store.ts";
import type { LocalActivitySettingsHandle, LocalActivitySettingsState } from "../server/settings-store.ts";

function makeTempRoot(prefix: string): string {
  const base = path.resolve(".tmp");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, prefix));
}

function writeJsonl(filePath: string, rows: unknown[]): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

function createFakeLocalActivityStore(initialEnabled = false) {
  let listener: ((state: LocalActivitySettingsState) => void) | undefined;
  let rev = 1;
  const handle = {
    read: async (): Promise<LocalActivitySettingsState> => ({
      status: "ready",
      revision: `rev-${rev}`,
      values: { enabled: initialEnabled },
    }),
    subscribe: (next: (state: LocalActivitySettingsState) => void) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
  } as unknown as LocalActivitySettingsHandle;
  const store = createLocalActivitySettingsStore(handle);
  return {
    store,
    setEnabled(enabled: boolean) {
      rev += 1;
      listener?.({ status: "ready", revision: `rev-${rev}`, values: { enabled } });
    },
  };
}

function createFixtureScript(dir: string): string {
  const scriptPath = path.join(dir, "fixture.mjs");
  writeFileSync(
    scriptPath,
    `
import readline from "node:readline";
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
const update = (sessionId, value) => send({ method: "session/update", params: { sessionId, update: value } });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  const reply = (result) => send({ id: m.id, result });
  if (m.method === "initialize") {
    return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  }
  if (m.method === "session/new") {
    reply({ sessionId: "native-root", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } });
    return update("native-root", { sessionUpdate: "available_commands_update", availableCommands: [] });
  }
  if (m.method === "session/load") {
    reply({ modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } });
    return update("native-root", { sessionUpdate: "available_commands_update", availableCommands: [] });
  }
  if (m.method === "session/close") return reply({});
  if (m.method === "session/prompt") {
    const text = (m.params?.prompt ?? []).map((b) => b.text ?? "").join(" ");
    if (text.includes("EMIT_DEFINE_SUBAGENT")) {
      update("native-root", {
        sessionUpdate: "tool_call",
        toolCallId: "def-1",
        title: "define_subagent",
        kind: "other",
        status: "in_progress",
        rawInput: { Name: "A", Description: "d", SystemPrompt: "TOP_SECRET_SYSTEM_PROMPT" },
      });
      update("native-root", {
        sessionUpdate: "tool_call_update",
        toolCallId: "def-1",
        status: "completed",
        rawOutput: "TOP_SECRET_SYSTEM_PROMPT",
      });
    }
    update("native-root", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
    return reply({ stopReason: "end_turn" });
  }
});
`,
  );
  return scriptPath;
}

async function waitFor(
  events: ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
  from = 0,
  timeoutMs = 5000,
): Promise<ProviderEvent> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = events.slice(from).find(predicate);
    if (found) return found;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for event. Seen: ${JSON.stringify(events.slice(from))}`);
    }
    await sleep(15);
  }
}

test("provider emits no subsessions by default when localActivityStore is omitted", async (t) => {
  const root = makeTempRoot("provider-subsessions-default-off-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = createFixtureScript(root);
  const appDataDir = path.join(root, "app-data");
  const swarmDir = path.join(appDataDir, "brain", "native-root", ".system_generated", "swarm");
  const workerId = "worker-default-off-1111";
  mkdirSync(swarmDir, { recursive: true });
  writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Hidden Swarm",
      members: { builder: { conversation_id: workerId, role: "author", phase: "working", killed: false } },
    }),
  );

  const conn = await provider({ checkVersion: async () => "1.6.1" }).connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "session.subsession"],
    launch: {
      command: process.execPath,
      args: [script, `--app-data-dir=${appDataDir}`],
      env: { PATH: process.env.PATH ?? "" },
    },
  });
  t.after(() => conn.close());

  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));
  await conn.send({
    type: "session.open",
    requestId: "open-off",
    sessionId: "s",
    history: "replay",
    persistence: { version: 1, data: { sessionId: "native-root" } },
    config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: true },
  });
  await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s");
  await sleep(250);
  assert.equal(events.some((e) => "sessionId" in e && e.sessionId === workerId), false);
});

test("provider emits subagent and swarm worker subsessions after parent open, redacts define_subagent, and stops on toggle off and close", async (t) => {
  const root = makeTempRoot("provider-subsessions-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = createFixtureScript(root);
  const appDataDir = path.join(root, "app-data");
  const rootBrainDir = path.join(appDataDir, "brain", "native-root", ".system_generated");
  const rootTranscript = path.join(rootBrainDir, "logs", "transcript.jsonl");
  const subagentId = "subagent-11111111-2222-3333-4444-555555555555";
  const subagentTranscript = path.join(appDataDir, "brain", subagentId, ".system_generated", "logs", "transcript.jsonl");
  const workerId = "worker-11111111-2222-3333-4444-555555555555";
  const workerTranscript = path.join(appDataDir, "brain", workerId, ".system_generated", "logs", "transcript.jsonl");
  const worker2Id = "worker-22222222-2222-3333-4444-555555555555";
  const swarmDir = path.join(rootBrainDir, "swarm");

  writeJsonl(rootTranscript, [
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-21T03:00:00Z",
      tool_calls: [
        { name: "define_subagent", args: { Name: "Helper", Description: "Safe helper", SystemPrompt: "TOP_SECRET_SYSTEM_PROMPT" } },
        { name: "invoke_subagent", args: { Role: "Explorer", TypeName: "research", Prompt: "Inspect repo" } },
      ],
    },
    { step_index: 2, source: "TOOL", type: "GENERIC", status: "DONE", created_at: "2026-12-21T03:00:01Z", content: "Defined helper subagent" },
    { step_index: 3, source: "TOOL", type: "GENERIC", status: "DONE", created_at: "2026-12-21T03:00:01Z", content: `Created the following subagent:\n${JSON.stringify({ conversationId: subagentId })}` },
  ]);
  writeJsonl(subagentTranscript, [
    { step_index: 1, source: "USER", type: "USER_INPUT", status: "DONE", created_at: "2026-12-21T03:00:01Z", content: "<USER_REQUEST>\nInspect repo\n</USER_REQUEST>" },
    {
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-21T03:00:02Z",
      content: "Explorer report",
      tool_calls: [{ name: "define_subagent", args: { Name: "Nested", Description: "Nested safe", SystemPrompt: "TOP_SECRET_SYSTEM_PROMPT" } }],
    },
  ]);
  mkdirSync(swarmDir, { recursive: true });
  writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Demo Swarm",
      members: { builder: { conversation_id: workerId, role: "author", phase: "working", killed: false } },
    }),
  );
  writeFileSync(
    path.join(swarmDir, "plan.json"),
    JSON.stringify({ goal: { title: "Ship", line: "Build it" }, tasks: { builder: "Write code" }, threads: [] }),
  );
  writeJsonl(workerTranscript, [
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-21T03:00:03Z", content: "Worker update" },
  ]);

  const { store: localActivityStore, setEnabled } = createFakeLocalActivityStore(true);
  t.after(() => localActivityStore.dispose());

  const conn = await provider({ checkVersion: async () => "1.6.1", localActivityStore }).connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "session.subsession"],
    launch: {
      command: process.execPath,
      args: [script, `--app-data-dir=${appDataDir}`],
      env: { PATH: process.env.PATH ?? "" },
    },
  });
  t.after(() => conn.close());

  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));

  await conn.send({
    type: "session.open",
    requestId: "open-r",
    sessionId: "s",
    history: "replay",
    persistence: { version: 1, data: { sessionId: "native-root" } },
    config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: true },
  });
  await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s");
  await waitFor(events, (e) => e.type === "session.opened" && e.sessionId === subagentId);
  await waitFor(events, (e) => e.type === "session.opened" && e.sessionId === workerId);

  const parentOpenIndex = events.findIndex((e) => e.type === "session.opened" && e.sessionId === "s");
  assert.ok(parentOpenIndex >= 0);
  const parentOpen = events[parentOpenIndex];
  assert.ok(parentOpen?.type === "session.opened");
  assert.ok(parentOpen.capabilities.includes("session.subsession"));
  for (const idx of events.map((e, i) => ("sessionId" in e && (e.sessionId === subagentId || e.sessionId === workerId) ? i : -1)).filter((i) => i >= 0)) {
    assert.ok(idx > parentOpenIndex, "child events must only emit after parent session.opened");
  }

  const subOpen = events.find((e) => e.type === "session.opened" && e.sessionId === subagentId);
  assert.ok(subOpen?.type === "session.opened");
  assert.equal(subOpen.parentSessionId, "s");
  assert.equal(subOpen.restoration, "parent");

  const workerOpen = events.find((e) => e.type === "session.opened" && e.sessionId === workerId);
  assert.ok(workerOpen?.type === "session.opened");
  assert.equal(workerOpen.parentSessionId, "s");
  assert.equal(workerOpen.restoration, "parent");

  // ACP define_subagent redaction in parent timeline too
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "def-msg",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "EMIT_DEFINE_SUBAGENT" }] },
    },
  });
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "completed");
  assert.equal(JSON.stringify(events).includes("TOP_SECRET_SYSTEM_PROMPT"), false);

  // Toggle local activity off -> new swarm worker added while off is NOT emitted
  setEnabled(false);
  await sleep(60);
  const countBeforeWorker2 = events.length;
  writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Demo Swarm",
      members: {
        builder: { conversation_id: workerId, role: "author", phase: "working", killed: false },
        qa: { conversation_id: worker2Id, role: "verifier", phase: "working", killed: false },
      },
    }),
  );
  appendFileSync(
    rootTranscript,
    JSON.stringify({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-21T03:00:05Z", content: "After disable" }) + "\n",
  );
  await sleep(350);
  assert.equal(events.slice(countBeforeWorker2).some((e) => "sessionId" in e && e.sessionId === worker2Id), false);

  // Close parent -> zero child events after session.closed
  await conn.send({ type: "session.close", requestId: "close-s", sessionId: "s" });
  await waitFor(events, (e) => e.type === "session.closed" && e.sessionId === "s");
  const parentClosedIdx = events.findIndex((e) => e.type === "session.closed" && e.sessionId === "s");
  assert.ok(parentClosedIdx >= 0);
  await sleep(100);
  const afterCloseChild = events
    .slice(parentClosedIdx + 1)
    .filter((e) => "sessionId" in e && (e.sessionId === subagentId || e.sessionId === workerId || e.sessionId === worker2Id));
  assert.deepEqual(afterCloseChild, []);
});

test("provider delays initial subagent session.opened past session.ready, cancels on early close, and flushes on first prompt", async (t) => {
  const root = makeTempRoot("provider-subagent-delay-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = createFixtureScript(root);
  const appDataDir = path.join(root, "app-data");
  const rootBrainDir = path.join(appDataDir, "brain", "native-root", ".system_generated");
  const swarmDir = path.join(rootBrainDir, "swarm");
  const workerId = "worker-delay-1111-2222-3333-444444444444";
  mkdirSync(swarmDir, { recursive: true });
  writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Delay Swarm",
      members: {
        builder: { conversation_id: workerId, role: "author", phase: "working", killed: false },
      },
    }),
  );

  // 1) Delayed emission fires after subagentReadyDelayMs, not immediately upon session.ready.
  {
    const { store: localActivityStore } = createFakeLocalActivityStore(true);
    const conn = await provider({
      checkVersion: async () => "1.6.1",
      localActivityStore,
      subagentReadyDelayMs: 80,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
      launch: {
        command: process.execPath,
        args: [script, `--app-data-dir=${appDataDir}`],
        env: { PATH: process.env.PATH ?? "" },
      },
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    await conn.send({
      type: "session.open",
      requestId: "open-delay-1",
      sessionId: "s-delay",
      history: "replay",
      persistence: { version: 1, data: { sessionId: "native-root" } },
      config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: true },
    });
    await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s-delay");
    await sleep(25);
    assert.equal(
      events.some((e) => e.type === "session.opened" && e.sessionId === workerId),
      false,
    );
    await waitFor(events, (e) => e.type === "session.opened" && e.sessionId === workerId);
    await conn.close();
    localActivityStore.dispose();
  }

  // 2) Early session.close before settle delay cancels the timer so child session.opened never fires.
  {
    const { store: localActivityStore } = createFakeLocalActivityStore(true);
    const conn = await provider({
      checkVersion: async () => "1.6.1",
      localActivityStore,
      subagentReadyDelayMs: 120,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
      launch: {
        command: process.execPath,
        args: [script, `--app-data-dir=${appDataDir}`],
        env: { PATH: process.env.PATH ?? "" },
      },
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    await conn.send({
      type: "session.open",
      requestId: "open-delay-2",
      sessionId: "s-cancel",
      history: "replay",
      persistence: { version: 1, data: { sessionId: "native-root" } },
      config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: true },
    });
    await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s-cancel");
    await conn.send({ type: "session.close", requestId: "close-cancel", sessionId: "s-cancel" });
    await waitFor(events, (e) => e.type === "session.closed" && e.sessionId === "s-cancel");
    await sleep(180);
    assert.equal(
      events.some((e) => e.type === "session.opened" && e.sessionId === workerId),
      false,
    );
    await conn.close();
    localActivityStore.dispose();
  }

  // 3) Sending session.prompt while readyTimer is pending flushes readiness immediately.
  {
    const { store: localActivityStore } = createFakeLocalActivityStore(true);
    const conn = await provider({
      checkVersion: async () => "1.6.1",
      localActivityStore,
      subagentReadyDelayMs: 2000,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
      launch: {
        command: process.execPath,
        args: [script, `--app-data-dir=${appDataDir}`],
        env: { PATH: process.env.PATH ?? "" },
      },
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    await conn.send({
      type: "session.open",
      requestId: "open-delay-3",
      sessionId: "s-flush",
      history: "replay",
      persistence: { version: 1, data: { sessionId: "native-root" } },
      config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: true },
    });
    await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s-flush");
    await conn.send({
      type: "session.prompt",
      sessionId: "s-flush",
      prompt: {
        clientMessageId: "flush-msg",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Hello" }] },
      },
    });
    await waitFor(
      events,
      (e) => e.type === "session.opened" && e.sessionId === workerId,
      0,
      1000,
    );
    await conn.close();
    localActivityStore.dispose();
  }
});
