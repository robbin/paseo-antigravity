import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { createTransport } from "../server/transport.ts";
import { Watch } from "../server/watch.ts";
import { WireSteer, toWireSteerBlocks } from "../server/wire-steer.ts";
import { posixOnly } from "./platform.ts";

const makeTransport = (code: string, limits?: { startup: number; cancel: number; quietDiag?: number; stall?: number }) =>
  createTransport(
    { command: process.execPath, args: ["-e", code], env: {} },
    { cwd: process.cwd(), env: {} },
    () => {},
    limits,
  );

// Fixture CLI controlled via stdin JSON-RPC messages.
const cliScript = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let mode = process.env.STEER_MODE || 'happy';
let activePromptId = null;
let count = 0;
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'session/prompt') {
    count++;
    if (count === 1) {
      activePromptId = m.id;
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: m.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'waiting' } }
      }});
      return;
    }
    if (mode === 'happy') {
      const prev = activePromptId;
      activePromptId = m.id;
      send({ jsonrpc: '2.0', id: prev, result: { stopReason: 'end_turn', usage: { totalTokens: 10 } } });
      return;
    }
    if (mode === 'slow-happy') {
      const prev = activePromptId;
      activePromptId = m.id;
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: prev, result: { stopReason: 'end_turn' } });
      }, 25);
      return;
    }
    if (mode === 'same-batch-settle') {
      const prev = activePromptId;
      activePromptId = m.id;
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', id: prev, result: { stopReason: 'end_turn' } }) + '\\n' +
        JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', final: true } }) + '\\n'
      );
      return;
    }
    if (mode === 'out-of-order-settle') {
      const prev = activePromptId;
      activePromptId = m.id;
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', order: 'early' } });
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: prev, result: { stopReason: 'end_turn' } });
      }, 20);
      return;
    }
    if (mode === 'error') {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32001, message: 'PRIVATE_ERROR' } });
      return;
    }
    if (mode === 'timeout-then-late') {
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', late: true } });
        send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'end_turn', original: true } });
      }, 100);
      return;
    }
    if (mode === 'pred-cancelled') {
      const prev = activePromptId;
      send({ jsonrpc: '2.0', id: prev, result: { stopReason: 'cancelled' } });
      setTimeout(() => send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'cancelled' } }), 15);
      return;
    }
    if (mode === 'pred-error') {
      const prev = activePromptId;
      send({ jsonrpc: '2.0', id: prev, error: { code: -32002, message: 'PRIVATE' } });
      setTimeout(() => send({ jsonrpc: '2.0', id: m.id, error: { code: -32003, message: 'PRIVATE' } }), 15);
      return;
    }
    if (mode === 'hang') {
      return;
    }
  }
  if (m.method === 'emit') {
    send({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: m.params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steered-' + count } }
    }});
    return;
  }
  if (m.method === 'finish') {
    if (activePromptId !== null) {
      send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: m.params.stopReason || 'end_turn' } });
      activePromptId = null;
    }
    return;
  }
  if (m.method === 'session/cancel') {
    if (mode !== 'hang-cancel' && activePromptId !== null) {
      send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'cancelled' } });
      activePromptId = null;
    }
    return;
  }
});
`;

async function readNext(reader: ReadableStreamDefaultReader<AcpStreamMessage>) {
  const next = await reader.read();
  assert.equal(next.done, false);
  return next.value as Record<string, unknown>;
}

const makeCli = (mode: string, limits?: { startup: number; cancel: number; quietDiag?: number; stall?: number }) =>
  createTransport(
    { command: process.execPath, args: ["-e", cliScript], env: { STEER_MODE: mode } },
    { cwd: process.cwd(), env: {} },
    () => {},
    limits,
  );

test("WireSteer state machine guards, outbound transitions, out-of-order race and cleanup", async () => {
  const ws = new WireSteer();
  assert.equal(ws.canSteer("s", 1), false);
  assert.equal(ws.begin("s", [{ type: "text", text: "x" }]).ok, false);

  ws.observeOutbound({ jsonrpc: "2.0", id: 0, method: "session/prompt", params: { sessionId: "s" } } as AcpStreamMessage);
  assert.equal(ws.canSteer("s", undefined), false);
  assert.equal(ws.canSteer("other", 0), false);
  assert.equal(ws.canSteer("s", 0), true);
  assert.equal(ws.begin("s", [], 0).ok, false);
  assert.equal(ws.begin("s", [], Number.NaN).ok, false);

  // Inbound notification and message without id pass straight through untouched.
  const notif = { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: {} } } as AcpStreamMessage;
  assert.equal(ws.inbound(notif).coreFrame, notif);
  const noId = { jsonrpc: "2.0", result: {} } as AcpStreamMessage;
  assert.equal(ws.inbound(noId).coreFrame, noId);

  // Reject error without numeric code uses fixed safe message.
  const s1 = ws.begin("s", [{ type: "text", text: "steer" }], 500);
  assert.equal(s1.ok, true);
  assert.equal(ws.canSteer("s", 0), false);
  assert.equal(ws.begin("s", []).ok, false);
  assert.equal(ws.inbound({ jsonrpc: "2.0", id: s1.wireId, error: { message: "PRIVATE" } } as AcpStreamMessage).swallow, true);
  assert.deepEqual(await s1.promise, { ok: false, error: "Steer prompt rejected." });
  assert.equal(ws.canSteer("s", 0), true);

  // writeFailed settles pending steer cleanly and swallows late wire reply.
  const s2 = ws.begin("s", [], 500);
  assert.equal(s2.ok, true);
  s2.writeFailed();
  s2.writeFailed(); // idempotent
  assert.deepEqual(await s2.promise, { ok: false, error: "Failed to write steer prompt." });
  assert.equal(ws.inbound({ jsonrpc: "2.0", id: s2.wireId, result: { stopReason: "end_turn" } } as AcpStreamMessage).swallow, true);

  // Outbound cancel for unrelated session leaves pending steer alive; matching session cancels it.
  const s3 = ws.begin("s", [], 500);
  assert.equal(s3.ok, true);
  ws.observeOutbound({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "other" } } as AcpStreamMessage);
  assert.equal(ws.canSteer("s", 0), false);
  ws.observeOutbound({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s" } } as AcpStreamMessage);
  assert.deepEqual(await s3.promise, { ok: false, error: "Session was cancelled during steer." });

  // Outbound session/load cancels pending steer and clears active chain.
  const s4 = ws.begin("s", [], 500);
  assert.equal(s4.ok, true);
  ws.observeOutbound({ jsonrpc: "2.0", id: 9, method: "session/load", params: { sessionId: "other" } } as AcpStreamMessage);
  ws.observeOutbound({ jsonrpc: "2.0", id: 10, method: "session/load", params: { sessionId: "s" } } as AcpStreamMessage);
  assert.deepEqual(await s4.promise, { ok: false, error: "Session reloaded during steer." });
  assert.equal(ws.canSteer("s", 0), false);

  // Outbound session/prompt supersedes an in-flight steer cleanly.
  ws.observeOutbound({ jsonrpc: "2.0", id: 5, method: "session/prompt", params: { sessionId: "s" } } as AcpStreamMessage);
  const s5 = ws.begin("s", [], 500);
  assert.equal(s5.ok, true);
  ws.observeOutbound({ jsonrpc: "2.0", id: 6, method: "session/prompt", params: { sessionId: "s" } } as AcpStreamMessage);
  assert.deepEqual(await s5.promise, { ok: false, error: "Superseded by another prompt." });
  assert.equal(ws.canSteer("s", 6), true);

  // Unrelated inbound id passes through.
  const unrelated = { jsonrpc: "2.0", id: 999, result: {} } as AcpStreamMessage;
  assert.equal(ws.inbound(unrelated).coreFrame, unrelated);

  // Out-of-order early steer response followed by predecessor cancellation discards early frame.
  const s6 = ws.begin("s", [], 500);
  assert.equal(s6.ok, true);
  assert.equal(ws.inbound({ jsonrpc: "2.0", id: s6.wireId, result: { stopReason: "end_turn" } } as AcpStreamMessage).swallow, true);
  const predCancel = ws.inbound({ jsonrpc: "2.0", id: 6, result: { stopReason: "cancelled" } } as AcpStreamMessage);
  assert.equal(predCancel.swallow, false);
  assert.deepEqual(predCancel.coreFrame, { jsonrpc: "2.0", id: 6, result: { stopReason: "cancelled" } });
  assert.deepEqual(await s6.promise, { ok: false, error: "Active prompt was cancelled during steer." });

  // Timeout after early steer frame does not leave stale ignoredId.
  ws.observeOutbound({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: { sessionId: "s" } } as AcpStreamMessage);
  const s7 = ws.begin("s", [], 15);
  assert.equal(s7.ok, true);
  assert.equal(ws.inbound({ jsonrpc: "2.0", id: s7.wireId, result: { stopReason: "end_turn" } } as AcpStreamMessage).swallow, true);
  assert.deepEqual(await s7.promise, { ok: false, error: "Steer prompt timed out." });

  ws.close();
});

test("transport happy-path chained double steer swallows predecessors, emits synthetic boundary and rewrites final id", async () => {
  const t = makeCli("happy", { startup: 5000, cancel: 5000, quietDiag: 100 });
  const writer = t.stream.writable.getWriter();
  const reader = t.stream.readable.getReader();
  try {
    assert.equal(t.canWireSteer(), false);
    assert.deepEqual(await t.steerPrompt("s", [{ type: "text", text: "nope" }]), {
      ok: false,
      error: "Wire steer is not available for this turn.",
    });

    t.watch.startTurn("turn-1", 0);
    await writer.write({ jsonrpc: "2.0", id: 10, method: "session/prompt", params: { sessionId: "s", prompt: [{ type: "text", text: "start" }] } } as AcpStreamMessage);
    const firstChunk = await readNext(reader);
    assert.equal((firstChunk.params as { update: { sessionUpdate: string } }).update.sessionUpdate, "agent_message_chunk");
    assert.equal(t.canWireSteer(), true);
    assert.equal(t.canWireSteer("s"), true);
    assert.equal(t.canWireSteer("other"), false);
    assert.equal(t.watch.turn?.trailingText, true);

    const steer1 = await t.steerPrompt("s", [{ type: "text", text: "steer 1" }]);
    assert.equal(steer1.ok, true);
    assert.match(steer1.wireId, /^agy-steer:\d+$/);
    assert.equal(t.watch.turn?.responseAt, undefined);
    assert.equal(t.watch.turn?.trailingText, false);
    assert.equal(t.watch.steerTarget("s"), steer1.wireId);

    const boundary1 = await readNext(reader);
    assert.deepEqual(boundary1, {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s",
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "" } },
      },
    });
    await writer.write({ jsonrpc: "2.0", id: 97, method: "emit", params: { sessionId: "s" } } as AcpStreamMessage);
    const chunk2 = await readNext(reader);
    assert.equal((chunk2.params as { update: { content: { text: string } } }).update.content.text, "steered-2");

    // Chained second steer while steer1 owns the stream.
    const steer2 = await t.steerPrompt("s", [{ type: "text", text: "steer 2" }]);
    assert.equal(steer2.ok, true);
    assert.notEqual(steer2.wireId, steer1.wireId);
    assert.equal(t.watch.turn?.responseAt, undefined);
    assert.equal(t.watch.turn?.trailingText, false);
    assert.equal(t.watch.steerTarget("s"), steer2.wireId);

    const boundary2 = await readNext(reader);
    assert.equal((boundary2.params as { update: { sessionUpdate: string } }).update.sessionUpdate, "user_message_chunk");
    await writer.write({ jsonrpc: "2.0", id: 98, method: "emit", params: { sessionId: "s" } } as AcpStreamMessage);
    const chunk3 = await readNext(reader);
    assert.equal((chunk3.params as { update: { content: { text: string } } }).update.content.text, "steered-3");

    // Final owner response is rewritten back to original core prompt id (10).
    await writer.write({ jsonrpc: "2.0", id: 99, method: "finish", params: { stopReason: "end_turn" } } as AcpStreamMessage);
    const finalReply = await readNext(reader);
    assert.deepEqual(finalReply, { jsonrpc: "2.0", id: 10, result: { stopReason: "end_turn" } });
    assert.ok(t.watch.turn?.responseAt !== undefined);
    assert.equal(t.watch.turn?.stopReason, "end_turn");
    assert.equal(t.canWireSteer("s"), false);
  } finally {
    writer.releaseLock();
    reader.releaseLock();
    await t.close();
  }
});

test("same-batch and out-of-order steer resolutions settle core once with rewritten id", async () => {
  for (const mode of ["same-batch-settle", "out-of-order-settle"] as const) {
    const t = makeCli(mode);
    const writer = t.stream.writable.getWriter();
    const reader = t.stream.readable.getReader();
    try {
      t.watch.startTurn("turn", 0);
      await writer.write({ jsonrpc: "2.0", id: 42, method: "session/prompt", params: { sessionId: "s", prompt: [] } } as AcpStreamMessage);
      await readNext(reader);
      const result = await t.steerPrompt("s", [{ type: "text", text: "hi" }]);
      assert.equal(result.ok, true);
      const boundary = await readNext(reader);
      assert.equal((boundary.params as { update: { sessionUpdate: string } }).update.sessionUpdate, "user_message_chunk");
      const settled = await readNext(reader);
      assert.equal(settled.id, 42);
      assert.equal((settled.result as { stopReason: string }).stopReason, "end_turn");
      assert.ok(t.watch.turn?.responseAt !== undefined);
      assert.equal(t.canWireSteer("s"), false);
    } finally {
      writer.releaseLock();
      reader.releaseLock();
      await t.close();
    }
  }
});

test("steer error leaves owner intact and swallows error without leaking raw message", async () => {
  const t = makeCli("error");
  const writer = t.stream.writable.getWriter();
  const reader = t.stream.readable.getReader();
  try {
    t.watch.startTurn("turn", 0);
    await writer.write({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: { sessionId: "s", prompt: [] } } as AcpStreamMessage);
    await readNext(reader);
    const res = await t.steerPrompt("s", [{ type: "text", text: "secret-prompt" }]);
    assert.deepEqual(res, { ok: false, error: "Steer prompt rejected (code -32001)." });
    assert.equal(t.watch.turn?.responseAt, undefined);
    assert.equal(t.watch.steerTarget("s"), 7);
    await writer.write({ jsonrpc: "2.0", id: 8, method: "finish", params: { stopReason: "end_turn" } } as AcpStreamMessage);
    const reply = await readNext(reader);
    assert.deepEqual(reply, { jsonrpc: "2.0", id: 7, result: { stopReason: "end_turn" } });
  } finally {
    writer.releaseLock();
    reader.releaseLock();
    await t.close();
  }
});

test("steer timeout ignores late steer response and preserves original prompt reply", async () => {
  const t = makeCli("timeout-then-late");
  const writer = t.stream.writable.getWriter();
  const reader = t.stream.readable.getReader();
  try {
    t.watch.startTurn("turn", 0);
    await writer.write({ jsonrpc: "2.0", id: 12, method: "session/prompt", params: { sessionId: "s", prompt: [] } } as AcpStreamMessage);
    await readNext(reader);
    const res = await t.steerPrompt("s", [{ type: "text", text: "slow" }], { timeoutMs: 30 });
    assert.deepEqual(res, { ok: false, error: "Steer prompt timed out." });
    const reply = await readNext(reader);
    assert.deepEqual(reply, { jsonrpc: "2.0", id: 12, result: { stopReason: "end_turn", original: true } });
  } finally {
    writer.releaseLock();
    reader.releaseLock();
    await t.close();
  }
});

for (const [mode, expected] of [
  ["pred-cancelled", "Active prompt was cancelled during steer."],
  ["pred-error", "Active prompt failed during steer."],
] as const) {
  test(`predecessor ${mode} during pending steer forwards predecessor with core id and ignores steer reply`, async () => {
    const t = makeCli(mode);
    const writer = t.stream.writable.getWriter();
    const reader = t.stream.readable.getReader();
    try {
      t.watch.startTurn("turn", 0);
      await writer.write({ jsonrpc: "2.0", id: 21, method: "session/prompt", params: { sessionId: "s", prompt: [] } } as AcpStreamMessage);
      await readNext(reader);
      const res = await t.steerPrompt("s", [{ type: "text", text: "x" }]);
      assert.deepEqual(res, { ok: false, error: expected });
      const reply = await readNext(reader);
      assert.equal(reply.id, 21);
      if (mode === "pred-cancelled")
        assert.deepEqual(reply.result, { stopReason: "cancelled" });
      else
        assert.deepEqual(reply.error, { code: -32002, message: "PRIVATE" });
      await sleep(30);
    } finally {
      writer.releaseLock();
      reader.releaseLock();
      await t.close();
    }
  });
}

test("cancel race during pending steer cancels steer and tracks ownerWireId in Stop deadline", async () => {
  const t = makeCli("happy", { startup: 5000, cancel: 80 });
  const writer = t.stream.writable.getWriter();
  const reader = t.stream.readable.getReader();
  try {
    t.watch.startTurn("turn", 0);
    await writer.write({ jsonrpc: "2.0", id: 33, method: "session/prompt", params: { sessionId: "s", prompt: [] } } as AcpStreamMessage);
    await readNext(reader);

    // First steer succeeds so ownerWireId !== corePromptId.
    const steer1 = await t.steerPrompt("s", [{ type: "text", text: "s1" }]);
    assert.equal(steer1.ok, true);
    await readNext(reader); // synthetic boundary
    await writer.write({ jsonrpc: "2.0", id: 96, method: "emit", params: { sessionId: "s" } } as AcpStreamMessage);
    await readNext(reader); // steered-2

    // Stop against steered owner verifies requestStop / beginCancelWrite / cancelPrompts track ownerWireId.
    const token = t.watch.requestStop(1000, "user")!;
    assert.notEqual(token, undefined);
    await writer.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s" } } as AcpStreamMessage);
    t.watch.acknowledgeStop(token);
    const cancelled = await readNext(reader);
    assert.deepEqual(cancelled, { jsonrpc: "2.0", id: 33, result: { stopReason: "cancelled" } });
    assert.equal(t.watch.turn?.canceled, true);
    assert.equal(t.watch.turn?.stopReason, "cancelled");
  } finally {
    writer.releaseLock();
    reader.releaseLock();
    await t.close();
  }
});

test("session/cancel sent while steer is pending aborts steer and forwards predecessor cancellation", async () => {
  const t = makeCli("hang");
  const writer = t.stream.writable.getWriter();
  const reader = t.stream.readable.getReader();
  try {
    t.watch.startTurn("turn", 0);
    await writer.write({ jsonrpc: "2.0", id: 44, method: "session/prompt", params: { sessionId: "s", prompt: [] } } as AcpStreamMessage);
    await readNext(reader);
    const pending = t.steerPrompt("s", [{ type: "text", text: "x" }], { timeoutMs: 5000 });
    await sleep(10);
    await writer.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s" } } as AcpStreamMessage);
    assert.deepEqual(await pending, { ok: false, error: "Session was cancelled during steer." });
    const reply = await readNext(reader);
    assert.deepEqual(reply, { jsonrpc: "2.0", id: 44, result: { stopReason: "cancelled" } });
  } finally {
    writer.releaseLock();
    reader.releaseLock();
    await t.close();
  }
});

test("transport close during pending steer resolves steer failure cleanly", async () => {
  const t = makeCli("hang");
  const writer = t.stream.writable.getWriter();
  const reader = t.stream.readable.getReader();
  t.watch.startTurn("turn", 0);
  await writer.write({ jsonrpc: "2.0", id: 55, method: "session/prompt", params: { sessionId: "s", prompt: [] } } as AcpStreamMessage);
  await readNext(reader);
  const pending = t.steerPrompt("s", [{ type: "text", text: "x" }], { timeoutMs: 5000 });
  await sleep(10);
  writer.releaseLock();
  reader.releaseLock();
  await t.close();
  assert.deepEqual(await pending, { ok: false, error: "Antigravity connection is closed." });
});

test("steerPrompt returns closed error when stdin is already closed by child", posixOnly("closes child fd 0"), async () => {
  const t = makeTransport(
    `console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'hi'}}}}));require('node:fs').closeSync(0);setInterval(()=>{},1000);`,
  );
  const writer = t.stream.writable.getWriter();
  const reader = t.stream.readable.getReader();
  try {
    t.watch.startTurn("turn", 0);
    await writer.write({ jsonrpc: "2.0", id: 66, method: "session/prompt", params: { sessionId: "s", prompt: [] } } as AcpStreamMessage);
    await readNext(reader);
    const res = await t.steerPrompt("s", [{ type: "text", text: "x" }]);
    assert.equal(res.ok, false);
  } finally {
    writer.releaseLock();
    reader.releaseLock();
    await t.close();
  }
});

test("watch handoffPrompt invariants, cancel deadline after steer, and quiet interval reset", (t) => {
  const log = t.mock.method(console, "log", () => {});
  const w = new Watch({ startup: 10000, cancel: 50, quietDiag: 100, stall: 300 });
  assert.equal(w.handoffPrompt("s", 1, "agy-steer:1", 10), false);
  assert.equal(w.steerTarget(), undefined);

  w.startTurn("t1", 0);
  w.observe("out", { jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s" } } as AcpStreamMessage, 0);
  w.observe("in", {
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } },
  } as AcpStreamMessage, 10);
  assert.equal(w.turn?.trailingText, true);
  assert.equal(w.steerTarget(), 1);
  assert.equal(w.handoffPrompt("s", 999, "agy-steer:1", 20), false);

  assert.equal(w.handoffPrompt("s", 1, "agy-steer:1", 50), true);
  assert.equal(w.turn?.responseAt, undefined);
  assert.equal(w.turn?.trailingText, false);
  assert.equal(w.steerTarget("s"), "agy-steer:1");
  // Quiet interval reset to t=50.
  assert.deepEqual(w.check(149), {});
  assert.equal(log.mock.calls.filter(c => c.arguments[0] === "[antigravity:quiet]").length, 0);
  assert.deepEqual(w.check(150), {});
  assert.equal(log.mock.calls.filter(c => c.arguments[0] === "[antigravity:quiet]").length, 1);

  // Stop deadline applies to steered owner wire id.
  w.observe("out", { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s" } } as AcpStreamMessage, 200);
  assert.equal(w.steerTarget("s"), undefined);
  assert.deepEqual(w.check(249), {});
  assert.match(w.check(250).failure!, /cancel request/i);

  // Chained handoff preserves existing cancelPrompts deadline when called directly.
  assert.equal(w.handoffPrompt("s", "agy-steer:1", "agy-steer:2", 250), true);
  assert.match(w.check(250).failure!, /cancel request/i);

  // Replay and approvals block steerTarget.
  const w2 = new Watch();
  w2.startTurn("t2", 0);
  w2.observe("out", { jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s" } } as AcpStreamMessage, 0);
  w2.observe("in", { jsonrpc: "2.0", id: "perm", method: "session/request_permission", params: { sessionId: "s" } } as AcpStreamMessage, 1);
  assert.equal(w2.steerTarget("s"), undefined);
  w2.observe("out", { jsonrpc: "2.0", id: "perm", result: {} } as AcpStreamMessage, 2);
  assert.equal(w2.steerTarget("s"), 1);
  w2.observe("out", { jsonrpc: "2.0", id: 2, method: "session/load", params: { sessionId: "other" } } as AcpStreamMessage, 3);
  assert.equal(w2.steerTarget("s"), undefined);
});

test("toWireSteerBlocks handles commands, images, attachments, empty input, and capability gates", () => {
  assert.equal(toWireSteerBlocks({ type: "message", content: [] }, ["prompt.image", "prompt.command"]), undefined);
  assert.equal(
    toWireSteerBlocks({ type: "command", name: "status", arguments: "brief" }, ["prompt.message"]),
    undefined,
  );
  assert.deepEqual(
    toWireSteerBlocks({ type: "command", name: "status", arguments: "" }, ["prompt.command"]),
    [{ type: "text", text: "/status" }],
  );
  assert.deepEqual(
    toWireSteerBlocks({ type: "command", name: "status", arguments: "brief" }, ["prompt.command"]),
    [{ type: "text", text: "/status brief" }],
  );
  assert.equal(
    toWireSteerBlocks(
      { type: "message", content: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
      ["prompt.message"],
    ),
    undefined,
  );
  assert.deepEqual(
    toWireSteerBlocks(
      {
        type: "message",
        content: [
          { type: "text", text: "look" },
          { type: "image", data: "AA==", mimeType: "image/png" },
        ],
      },
      ["prompt.image"],
    ),
    [
      { type: "text", text: "look" },
      { type: "image", data: "AA==", mimeType: "image/png" },
    ],
  );

  const attachments = toWireSteerBlocks(
    {
      type: "message",
      content: [
        {
          type: "uploaded_file",
          id: "u1",
          fileName: "a.txt",
          mimeType: "text/plain",
          size: 42,
          path: "/repo/a.txt",
        },
        {
          type: "forge_change_request",
          mimeType: "application/paseo-forge-change-request",
          forge: "gitlab",
          number: 7,
          title: "Fix bug",
          url: "https://example.test/mr/7",
          projectPath: "org/repo",
          baseRefName: "main",
          headRefName: "fix",
          body: "Details",
        },
        {
          type: "forge_change_request",
          mimeType: "application/paseo-forge-change-request",
          number: 8,
          title: "Minimal PR",
          url: "https://example.test/pr/8",
        },
        {
          type: "github_pr",
          mimeType: "application/github-pr",
          number: 9,
          title: "Legacy PR",
          url: "https://example.test/pr/9",
          baseRefName: "main",
          headRefName: "topic",
          body: "PR body",
        },
        {
          type: "github_pr",
          mimeType: "application/github-pr",
          number: 10,
          title: "Bare Legacy PR",
          url: "https://example.test/pr/10",
        },
        {
          type: "forge_issue",
          mimeType: "application/paseo-forge-issue",
          forge: "github",
          number: 11,
          title: "Bug",
          url: "https://example.test/issues/11",
          projectPath: "org/repo",
          body: "Repro",
        },
        {
          type: "forge_issue",
          mimeType: "application/paseo-forge-issue",
          number: 12,
          title: "Bare Issue",
          url: "https://example.test/issues/12",
        },
        {
          type: "github_issue",
          mimeType: "application/github-issue",
          number: 13,
          title: "Legacy Issue",
          url: "https://example.test/issues/13",
          body: "Issue body",
        },
        {
          type: "review",
          mimeType: "application/paseo-review",
          cwd: "/repo",
          mode: "base",
          baseRef: "main",
          comments: [
            {
              filePath: "src/a.ts",
              side: "new",
              lineNumber: 3,
              body: "Check null",
              context: {
                hunkHeader: "@@ -1,1 +1,2 @@",
                targetLine: { oldLineNumber: null, newLineNumber: 3, type: "add", content: "x()" },
                lines: [
                  { oldLineNumber: 1, newLineNumber: 1, type: "context", content: "a()" },
                  { oldLineNumber: 2, newLineNumber: null, type: "remove", content: "b()" },
                  { oldLineNumber: null, newLineNumber: 3, type: "add", content: "x()" },
                ],
              },
            },
          ],
        },
        {
          type: "review",
          mimeType: "application/paseo-review",
          cwd: "/repo",
          mode: "uncommitted",
          comments: [],
        },
        { type: "custom_unknown", foo: "bar" } as unknown as Extract<
          Parameters<typeof toWireSteerBlocks>[0],
          { type: "message" }
        >["content"][number],
      ],
    },
    ["prompt.message"],
  );
  assert.ok(attachments && attachments.length === 11);
  assert.match(String(attachments[0]?.text), /Uploaded file: a\.txt/);
  assert.match(String(attachments[1]?.text), /gitlab PR #7: Fix bug[\s\S]*Project: org\/repo[\s\S]*Base: main[\s\S]*Head: fix[\s\S]*Details/);
  assert.match(String(attachments[2]?.text), /github PR #8: Minimal PR/);
  assert.match(String(attachments[3]?.text), /github PR #9: Legacy PR[\s\S]*Base: main[\s\S]*Head: topic[\s\S]*PR body/);
  assert.match(String(attachments[4]?.text), /github PR #10: Bare Legacy PR/);
  assert.match(String(attachments[5]?.text), /github Issue #11: Bug[\s\S]*Project: org\/repo[\s\S]*Repro/);
  assert.match(String(attachments[6]?.text), /github Issue #12: Bare Issue/);
  assert.match(String(attachments[7]?.text), /github Issue #13: Legacy Issue[\s\S]*Issue body/);
  assert.match(String(attachments[8]?.text), /Paseo review attachment \(base\)[\s\S]*Base: main[\s\S]*>  -  3 \+x\(\)/);
  assert.match(String(attachments[9]?.text), /Paseo review attachment \(uncommitted\)/);
  assert.equal(attachments[10]?.text, '{"type":"custom_unknown","foo":"bar"}');
});

test("back-to-back concurrent steerPrompt calls serialize cleanly and fail cleanly if predecessor cancels", async () => {
  // 1) Happy serialized pair while steer #1 is still in flight
  {
    const t = makeCli("slow-happy");
    const writer = t.stream.writable.getWriter();
    const reader = t.stream.readable.getReader();
    try {
      t.watch.startTurn("turn-c", 0);
      await writer.write({ jsonrpc: "2.0", id: 10, method: "session/prompt", params: { sessionId: "s", prompt: [] } } as AcpStreamMessage);
      await readNext(reader);
      const p1 = t.steerPrompt("s", [{ type: "text", text: "first" }]);
      await sleep(5);
      assert.equal(t.canWireSteer("s"), true);
      const p2 = t.steerPrompt("s", [{ type: "text", text: "second" }]);
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.deepEqual(r1, { ok: true, wireId: "agy-steer:1" });
      assert.deepEqual(r2, { ok: true, wireId: "agy-steer:2" });
      assert.equal(t.watch.steerTarget("s"), "agy-steer:2");
    } finally {
      writer.releaseLock();
      reader.releaseLock();
      await t.close();
    }
  }

  // 2) Predecessor cancelled during steer #1 causes queued steer #2 to return ok: false
  {
    const t = makeCli("pred-cancelled");
    const writer = t.stream.writable.getWriter();
    const reader = t.stream.readable.getReader();
    try {
      t.watch.startTurn("turn-cancel", 0);
      await writer.write({ jsonrpc: "2.0", id: 11, method: "session/prompt", params: { sessionId: "s", prompt: [] } } as AcpStreamMessage);
      await readNext(reader);
      const p1 = t.steerPrompt("s", [{ type: "text", text: "first" }]);
      const p2 = t.steerPrompt("s", [{ type: "text", text: "second" }]);
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.ok, false);
      assert.equal(r2.ok, false);
    } finally {
      writer.releaseLock();
      reader.releaseLock();
      await t.close();
    }
  }
});
