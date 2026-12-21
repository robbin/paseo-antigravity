import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { provider } from "../server/provider.ts";

function makeTempRoot(prefix: string): string {
  const base = path.resolve(".tmp");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, prefix));
}

function createFixtureScript(dir: string): string {
  const scriptPath = path.join(dir, "fixture.mjs");
  const logPath = path.join(dir, "wire-log.jsonl");
  writeFileSync(
    scriptPath,
    `
import readline from "node:readline";
import { appendFileSync } from "node:fs";

const logPath = ${JSON.stringify(logPath)};
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
const update = (sessionId, value) => send({ method: "session/update", params: { sessionId, update: value } });
const log = (entry) => appendFileSync(logPath, JSON.stringify(entry) + "\\n");

let activePromptId = null;
let mode = null;
let timerHandle = null;

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  log({ id: m.id, method: m.method, params: m.params });
  const reply = (result) => send({ id: m.id, result });
  if (m.method === "initialize") {
    return reply({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
    });
  }
  if (m.method === "session/new") {
    reply({
      sessionId: "native-root",
      modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
    });
    return update("native-root", { sessionUpdate: "available_commands_update", availableCommands: [] });
  }
  if (m.method === "session/load") {
    reply({
      modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
    });
    return update("native-root", { sessionUpdate: "available_commands_update", availableCommands: [] });
  }
  if (m.method === "session/close") {
    if (timerHandle) clearTimeout(timerHandle);
    return reply({});
  }
  if (m.method === "session/cancel") {
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (m.method === "session/prompt") {
    const text = m.params.prompt.filter((p) => p.type === "text").map((p) => p.text).join("\\n");
    if (text === "HOLD_OPEN") {
      mode = "hold";
      activePromptId = m.id;
      update("native-root", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting on workers" } });
      return;
    }
    if (text === "HOLD_OPEN_ERROR") {
      mode = "hold-error";
      activePromptId = m.id;
      update("native-root", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Holding" } });
      return;
    }
    if (text === "DEFERRED_SCHEDULE") {
      mode = "deferred";
      update("native-root", {
        sessionUpdate: "tool_call",
        toolCallId: "sched-1",
        name: "schedule",
        title: "Schedule",
        kind: "execute",
        rawInput: { DurationSeconds: 1, TimerCondition: "any" },
        status: "in_progress",
      });
      reply({ stopReason: "end_turn" });
      timerHandle = setTimeout(() => {
        update("native-root", {
          sessionUpdate: "tool_call_update",
          toolCallId: "sched-1",
          status: "completed",
          rawOutput: "done",
        });
      }, 250);
      return;
    }
    if (text === "EMIT_DEFINE_SUBAGENT") {
      update("native-root", {
        sessionUpdate: "tool_call",
        toolCallId: "def-1",
        name: "define_subagent",
        title: "define_subagent",
        rawInput: {
          Name: "Helper",
          Description: "Safe helper",
          SystemPrompt: "TOP_SECRET_SYSTEM_PROMPT",
        },
        status: "completed",
        rawOutput: { content: "TOP_SECRET_SYSTEM_PROMPT" },
      });
      update("native-root", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Defined" },
      });
      return reply({ stopReason: "end_turn" });
    }
    if (activePromptId !== null && mode === "hold-error") {
      send({ id: m.id, error: { code: -32000, message: "steer denied" } });
      const prev = activePromptId;
      activePromptId = null;
      mode = null;
      return setTimeout(() => send({ id: prev, result: { stopReason: "end_turn" } }), 20);
    }
    if (activePromptId !== null && mode === "hold") {
      // Exact agy acp 1.6.1 wire steer contract: FinishSteer resolves predecessor
      // with end_turn and transfers live stream ownership to the new wire prompt.
      const prev = activePromptId;
      activePromptId = m.id;
      send({ id: prev, result: { stopReason: "end_turn" } });
      setTimeout(() => {
        if (!activePromptId) return;
        update("native-root", {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steered reply: " + text },
        });
        const owner = activePromptId;
        activePromptId = null;
        mode = null;
        send({ id: owner, result: { stopReason: "end_turn" } });
      }, 30);
      return;
    }
    update("native-root", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Normal reply: " + text },
    });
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

function readWireLog(dir: string): Array<{ id?: unknown; method?: string; params?: Record<string, unknown> }> {
  const raw = path.join(dir, "wire-log.jsonl");
  return raw
    ? requireText(raw)
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> })
    : [];
}

const requireText = (filePath: string) => readFileSync(filePath, "utf8");

test("provider intercepts open-prompt steer on the wire without session/cancel and falls back for errors and non-text blocks", async (t) => {
  const root = makeTempRoot("provider-steer-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = createFixtureScript(root);

  const conn = await provider({
    checkVersion: async () => "1.6.1",
  }).connect({
    versions: [1],
    capabilities: ["prompt.message", "prompt.command", "prompt.steer", "prompt.image", "session.persistence"],
    launch: {
      command: process.execPath,
      args: [script],
      env: { PATH: process.env.PATH ?? "" },
    },
  });
  t.after(() => conn.close());


  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));

  await conn.send({
    type: "session.open",
    requestId: "open-1",
    sessionId: "s",
    history: "skip",
    config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: false },
  });
  await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s");

  // 1) Happy-path wire steer on an open prompt
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN" }] },
    },
  });
  const started = await waitFor(events, (e) => e.type === "session.turn" && e.state === "started");
  assert.ok(started.type === "session.turn");

  const steerFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "steer-1",
      delivery: "steer",
      input: { type: "message", content: [{ type: "text", text: "Redirect now" }] },
    },
  });

  const userMsg = await waitFor(
    events,
    (e) => e.type === "timeline.item" && e.item.type === "user_message" && e.item.clientMessageId === "steer-1",
    steerFrom,
  );
  const receipt = await waitFor(
    events,
    (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-1",
    steerFrom,
  );
  assert.ok(receipt.type === "session.prompt_result");
  assert.deepEqual(receipt.result, { type: "steer", turnId: started.turnId });
  assert.ok(userMsg.type === "timeline.item" && userMsg.item.type === "user_message");
  assert.equal(userMsg.item.text, "Redirect now");

  const completed = await waitFor(
    events,
    (e) => e.type === "session.turn" && e.state === "completed",
    steerFrom,
  );
  assert.ok(completed.type === "session.turn");
  const wireAfterHappy = readWireLog(root);
  assert.equal(wireAfterHappy.some((entry) => entry.method === "session/cancel"), false);
  assert.equal(
    wireAfterHappy.some((entry) => entry.method === "session/prompt" && entry.id === "agy-steer:1"),
    true,
  );
  assert.ok(
    events
      .slice(steerFrom)
      .some((e) => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text.includes("Steered reply: Redirect now")),
  );

  // 2) Wire steer error emits failed prompt_result cleanly
  const errFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m2",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN_ERROR" }] },
    },
  });
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "started", errFrom);
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "steer-err",
      delivery: "steer",
      input: { type: "message", content: [{ type: "text", text: "Will fail" }] },
    },
  });
  const errReceipt = await waitFor(
    events,
    (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-err",
    errFrom,
  );
  assert.ok(errReceipt.type === "session.prompt_result" && errReceipt.result.type === "failed");
  assert.match(errReceipt.result.error.message, /code -32000/);
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "completed", errFrom);

  // 3) Image + text steer stays on wire steer with image block intact
  const imgFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m3",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN" }] },
    },
  });
  const imgTurn = await waitFor(events, (e) => e.type === "session.turn" && e.state === "started", imgFrom);
  assert.ok(imgTurn.type === "session.turn");
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "steer-img",
      delivery: "steer",
      input: {
        type: "message",
        content: [
          { type: "text", text: "See image" },
          { type: "image", data: "AA==", mimeType: "image/png" },
        ],
      },
    },
  });
  const imgReceipt = await waitFor(
    events,
    (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-img",
    imgFrom,
  );
  assert.ok(imgReceipt.type === "session.prompt_result");
  assert.deepEqual(imgReceipt.result, { type: "steer", turnId: imgTurn.turnId });
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "completed", imgFrom);
  const wireAfterImg = readWireLog(root);
  const imgWire = wireAfterImg.find(
    (entry) =>
      typeof entry.id === "string" &&
      entry.id.startsWith("agy-steer:") &&
      Array.isArray(entry.params?.prompt) &&
      entry.params.prompt.some((b: Record<string, unknown>) => b.type === "image"),
  );
  assert.ok(imgWire, "expected image block in wire steer session/prompt");
  assert.deepEqual(imgWire.params?.prompt, [
    { type: "text", text: "See image" },
    { type: "image", data: "AA==", mimeType: "image/png" },
  ]);
  assert.equal(wireAfterImg.some((entry) => entry.method === "session/cancel"), false);

  // 4) Slash command steer stays on wire steer
  const cmdFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m4",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN" }] },
    },
  });
  const cmdTurn = await waitFor(events, (e) => e.type === "session.turn" && e.state === "started", cmdFrom);
  assert.ok(cmdTurn.type === "session.turn");
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "steer-cmd",
      delivery: "steer",
      input: { type: "command", name: "status", arguments: "brief" },
    },
  });
  const cmdReceipt = await waitFor(
    events,
    (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-cmd",
    cmdFrom,
  );
  assert.ok(cmdReceipt.type === "session.prompt_result");
  assert.deepEqual(cmdReceipt.result, { type: "steer", turnId: cmdTurn.turnId });
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "completed", cmdFrom);
  const wireAfterCmd = readWireLog(root);
  assert.equal(
    wireAfterCmd.some(
      (entry) =>
        typeof entry.id === "string" &&
        entry.id.startsWith("agy-steer:") &&
        JSON.stringify(entry.params?.prompt) === JSON.stringify([{ type: "text", text: "/status brief" }]),
    ),
    true,
  );

  // 5) Back-to-back rapid steers serialize onto wire steer with zero session/cancel
  const rapidFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m5",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN" }] },
    },
  });
  const rapidTurn = await waitFor(events, (e) => e.type === "session.turn" && e.state === "started", rapidFrom);
  assert.ok(rapidTurn.type === "session.turn");
  const steersBeforeRapid = readWireLog(root).filter(
    (entry) => typeof entry.id === "string" && entry.id.startsWith("agy-steer:"),
  ).length;
  await Promise.all([
    conn.send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "steer-r1",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Rapid 1" }] },
      },
    }),
    conn.send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "steer-r2",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Rapid 2" }] },
      },
    }),
  ]);
  const r1 = await waitFor(events, (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-r1", rapidFrom);
  const r2 = await waitFor(events, (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-r2", rapidFrom);
  assert.ok(r1.type === "session.prompt_result" && r1.result.type === "steer");
  assert.ok(r2.type === "session.prompt_result" && r2.result.type === "steer");
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "completed", rapidFrom);
  const wireAfterRapid = readWireLog(root);
  const steersAfterRapid = wireAfterRapid.filter(
    (entry) => typeof entry.id === "string" && entry.id.startsWith("agy-steer:"),
  ).length;
  assert.equal(steersAfterRapid, steersBeforeRapid + 2);
  assert.equal(wireAfterRapid.some((entry) => entry.method === "session/cancel"), false);
});

test("image steer falls back to core when prompt.image capability is not negotiated", async (t) => {
  const root = makeTempRoot("provider-steer-no-img-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = createFixtureScript(root);
  const conn = await provider({
    checkVersion: async () => "1.6.1",
  }).connect({
    versions: [1],
    capabilities: ["prompt.message", "prompt.steer", "session.persistence"],
    launch: { command: process.execPath, args: [script], env: { PATH: process.env.PATH ?? "" } },
  });
  t.after(() => conn.close());

  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));

  await conn.send({
    type: "session.open",
    requestId: "open-no-img",
    sessionId: "s",
    history: "skip",
    config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: true },
  });
  await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s");
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m-no-img",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN" }] },
    },
  });
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "started");
  await assert.rejects(
    () =>
      conn.send({
        type: "session.prompt",
        sessionId: "s",
        prompt: {
          clientMessageId: "steer-no-img",
          delivery: "steer",
          input: {
            type: "message",
            content: [
              { type: "text", text: "No img cap" },
              { type: "image", data: "AA==", mimeType: "image/png" },
            ],
          },
        },
      }),
    /prompt\.image/,
  );
  assert.equal(
    readWireLog(root).some((entry) => typeof entry.id === "string" && entry.id.startsWith("agy-steer:")),
    false,
  );
});

test("deferred steer (openPrompts === 0) bypasses wire steer and passes through to core", async (t) => {
  const root = makeTempRoot("provider-deferred-steer-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = createFixtureScript(root);
  const conn = await provider({
    checkVersion: async () => "1.6.1",
  }).connect({
    versions: [1],
    capabilities: ["prompt.message", "prompt.steer", "session.persistence"],
    launch: { command: process.execPath, args: [script], env: { PATH: process.env.PATH ?? "" } },
  });
  t.after(() => conn.close());


  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));

  await conn.send({
    type: "session.open",
    requestId: "open-d",
    sessionId: "s",
    history: "skip",
    config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: false },
  });
  await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s");

  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "d1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "DEFERRED_SCHEDULE" }] },
    },
  });
  await waitFor(events, (e) => e.type === "timeline.item" && e.item.type === "tool_call" && e.item.callId === "sched-1");
  await sleep(60); // prompt 1 already responded with end_turn; openPrompts === 0

  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "d-steer",
      delivery: "steer",
      input: { type: "message", content: [{ type: "text", text: "Follow up" }] },
    },
  });
  const receipt = await waitFor(events, (e) => e.type === "session.prompt_result" && e.clientMessageId === "d-steer");
  assert.ok(receipt.type === "session.prompt_result");
  const wireSteerFrames = readWireLog(root).filter(
    (entry) => typeof entry.id === "string" && entry.id.startsWith("agy-steer:"),
  );
  assert.equal(wireSteerFrames.length, 0);
});

