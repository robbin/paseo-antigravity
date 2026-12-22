import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { PromptSanitizer, sanitizeChatHistoryText } from "../server/prompt-sanitize";
import { createTransport } from "../server/transport";

const FULLWIDTH_SLASH = "\uFF0F";

function makeTempRoot(prefix: string): string {
  const base = path.resolve(".tmp");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, prefix));
}

function createEchoWireScript(dir: string): string {
  const scriptPath = path.join(dir, "echo.mjs");
  const logPath = path.join(dir, "wire.jsonl");
  writeFileSync(
    scriptPath,
    `
import readline from "node:readline";
import { appendFileSync } from "node:fs";

const logPath = ${JSON.stringify(logPath)};
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
let activePromptId = null;

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  appendFileSync(logPath, JSON.stringify(m) + "\\n");
  if (m.method === "session/new") {
    send({ id: m.id, result: { sessionId: "nat-1" } });
    send({
      method: "session/update",
      params: {
        sessionId: "nat-1",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "custom-cmd" }, { name: "/ns:alpha" }, { name: "  " }],
        },
      },
    });
    return;
  }
  if (m.method === "session/prompt") {
    if (activePromptId !== null) {
      const prev = activePromptId;
      activePromptId = m.id;
      send({ id: prev, result: { stopReason: "end_turn" } });
      send({ id: m.id, result: { stopReason: "end_turn" } });
      activePromptId = null;
      return;
    }
    const text = (m.params.prompt || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\\n");
    if (text.includes("HOLD_OPEN")) {
      activePromptId = m.id;
      return;
    }
    send({ id: m.id, result: { stopReason: "end_turn" } });
  }
});
`,
  );
  return scriptPath;
}

function readWire(dir: string): Array<Record<string, unknown>> {
  const raw = readFileSync(path.join(dir, "wire.jsonl"), "utf8");
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("sanitizeChatHistoryText neutralizes known slash commands only inside chat-history-summary blocks", () => {
  const plain = "Please run /teamwork and /swarm now.";
  assert.equal(sanitizeChatHistoryText(plain), plain);

  const sample = [
    "<chat-history-summary>",
    "Source agent: 比如说 /swarm /teamwork 工作的时候",
    "Also quoted `/grill-me`, (/TEAMWORK), Read /teamwork.",
    "Source directory: /home/xxnuo/projects/getpaseo/paseo/teamwork",
    "Board file: /swarm/board.jsonl",
    "Doc path: /plan.md",
    "URL: https://example.com/teamwork",
    "Unknown: /not-a-command",
    "</chat-history-summary>",
    "",
    "User prompt: /teamwork start now",
  ].join("\n");

  const sanitized = sanitizeChatHistoryText(sample);
  const [historyPart, userPart] = sanitized.split("</chat-history-summary>");
  assert.ok(historyPart && userPart);
  assert.ok(historyPart.includes(`比如说 ${FULLWIDTH_SLASH}swarm ${FULLWIDTH_SLASH}teamwork 工作的时候`));
  assert.ok(historyPart.includes(`\`${FULLWIDTH_SLASH}grill-me\``));
  assert.ok(historyPart.includes(`(${FULLWIDTH_SLASH}TEAMWORK)`));
  assert.ok(historyPart.includes(`Read ${FULLWIDTH_SLASH}teamwork.`));
  assert.ok(historyPart.includes("/home/xxnuo/projects/getpaseo/paseo/teamwork"));
  assert.ok(historyPart.includes("/swarm/board.jsonl"));
  assert.ok(historyPart.includes("/plan.md"));
  assert.ok(historyPart.includes("https://example.com/teamwork"));
  assert.ok(historyPart.includes("/not-a-command"));
  assert.equal(userPart.trim(), "User prompt: /teamwork start now");
});

test("PromptSanitizer tracks available_commands_update per session and preserves unchanged references", () => {
  const sanitizer = new PromptSanitizer();
  sanitizer.observeInbound({ jsonrpc: "2.0", id: 1, result: {} } as AcpStreamMessage);
  sanitizer.observeInbound({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "", update: { sessionUpdate: "available_commands_update", availableCommands: [] } },
  } as AcpStreamMessage);
  sanitizer.observeInbound({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk" } },
  } as AcpStreamMessage);
  sanitizer.observeInbound({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "s1", update: { sessionUpdate: "available_commands_update", availableCommands: "bad" } },
  } as AcpStreamMessage);
  sanitizer.observeInbound({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "s1",
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "my-cmd" }, { name: "/ns:run" }, { name: "" }, null],
      },
    },
  } as AcpStreamMessage);

  const unchangedBlocks = [
    { type: "image", data: "AA==", mimeType: "image/png" },
    { type: "text", text: "No summary block /my-cmd" },
  ];
  assert.equal(sanitizer.sanitizePromptBlocks("s1", unchangedBlocks), unchangedBlocks);

  const unchangedFrame = {
    jsonrpc: "2.0",
    id: 2,
    method: "session/prompt",
    params: { sessionId: "s1", prompt: unchangedBlocks },
  } as AcpStreamMessage;
  assert.equal(sanitizer.sanitizeOutbound(unchangedFrame), unchangedFrame);

  const nonPromptFrame = { jsonrpc: "2.0", id: 3, method: "session/cancel", params: { sessionId: "s1" } } as AcpStreamMessage;
  assert.equal(sanitizer.sanitizeOutbound(nonPromptFrame), nonPromptFrame);

  const malformedPromptFrame = {
    jsonrpc: "2.0",
    id: 4,
    method: "session/prompt",
    params: { sessionId: "s1", prompt: "not-an-array" },
  } as AcpStreamMessage;
  assert.equal(sanitizer.sanitizeOutbound(malformedPromptFrame), malformedPromptFrame);

  const promptWithCustom = [
    { type: "image", data: "AA==", mimeType: "image/png" },
    { type: "text", text: "<chat-history-summary>try /my-cmd and /ns:run</chat-history-summary>\n/my-cmd" },
  ];
  const s1Blocks = sanitizer.sanitizePromptBlocks("s1", promptWithCustom);
  assert.deepEqual(s1Blocks[0], promptWithCustom[0]);
  assert.equal(
    s1Blocks[1]?.text,
    `<chat-history-summary>try ${FULLWIDTH_SLASH}my-cmd and ${FULLWIDTH_SLASH}ns:run</chat-history-summary>\n/my-cmd`,
  );

  // Other sessions do not inherit s1's custom commands.
  const s2Blocks = sanitizer.sanitizePromptBlocks("s2", promptWithCustom);
  assert.equal(s2Blocks, promptWithCustom);

  // clear() removes session-specific advertised commands while keeping defaults.
  sanitizer.clear();
  const afterClear = sanitizer.sanitizePromptBlocks("s1", promptWithCustom);
  assert.equal(afterClear, promptWithCustom);
  const defaultFrame = {
    jsonrpc: "2.0",
    id: 5,
    method: "session/prompt",
    params: {
      sessionId: "s1",
      prompt: [{ type: "text", text: "<chat-history-summary>/teamwork</chat-history-summary>\n/teamwork" }],
    },
  } as AcpStreamMessage;
  const sanitizedFrame = sanitizer.sanitizeOutbound(defaultFrame) as {
    params: { prompt: Array<{ text: string }> };
  };
  assert.equal(
    sanitizedFrame.params.prompt[0]?.text,
    `<chat-history-summary>${FULLWIDTH_SLASH}teamwork</chat-history-summary>\n/teamwork`,
  );
});

test("createTransport sanitizes chat-history-summary on both normal session/prompt and steerPrompt", async (t) => {
  const root = makeTempRoot("transport-sanitize-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = createEchoWireScript(root);
  const transport = createTransport(
    { command: process.execPath, args: [script], env: { PATH: process.env.PATH ?? "" } },
    { cwd: root, env: {} },
    () => {},
  );
  // Registered after rmSync so LIFO closes the child before deleting root on Windows.
  t.after(() => transport.close());

  const writer = transport.stream.writable.getWriter();
  const reader = transport.stream.readable.getReader();

  const waitForFrame = async (predicate: (frame: Record<string, unknown>) => boolean) => {
    for (;;) {
      const next = await reader.read();
      assert.equal(next.done, false);
      const frame = next.value as Record<string, unknown>;
      if (predicate(frame)) return frame;
    }
  };

  await writer.write({ jsonrpc: "2.0", id: "new-1", method: "session/new", params: { cwd: root } } as AcpStreamMessage);
  await waitForFrame((f) => f.id === "new-1");
  await waitForFrame(
    (f) =>
      f.method === "session/update" &&
      ((f.params as { update?: { sessionUpdate?: string } } | undefined)?.update?.sessionUpdate ===
        "available_commands_update"),
  );

  await writer.write({
    jsonrpc: "2.0",
    id: "p-1",
    method: "session/prompt",
    params: {
      sessionId: "nat-1",
      prompt: [
        {
          type: "text",
          text: "<chat-history-summary>prev /teamwork /custom-cmd /ns:alpha /home/u/teamwork</chat-history-summary>\n/teamwork real",
        },
      ],
    },
  } as AcpStreamMessage);
  await waitForFrame((f) => f.id === "p-1");

  transport.watch.startTurn("turn-2");
  await writer.write({
    jsonrpc: "2.0",
    id: "p-2",
    method: "session/prompt",
    params: {
      sessionId: "nat-1",
      prompt: [{ type: "text", text: "HOLD_OPEN" }],
    },
  } as AcpStreamMessage);
  await new Promise((resolve) => setTimeout(resolve, 40));

  const steerRes = await transport.steerPrompt("nat-1", [
    {
      type: "text",
      text: "<chat-history-summary>steer /swarm /custom-cmd</chat-history-summary>\n/swarm now",
    },
  ]);
  assert.equal(steerRes.ok, true);
  await waitForFrame((f) => f.id === "p-2");

  const wire = readWire(root);
  const p1 = wire.find((m) => m.id === "p-1") as { params: { prompt: Array<{ text: string }> } };
  assert.equal(
    p1.params.prompt[0]?.text,
    `<chat-history-summary>prev ${FULLWIDTH_SLASH}teamwork ${FULLWIDTH_SLASH}custom-cmd ${FULLWIDTH_SLASH}ns:alpha /home/u/teamwork</chat-history-summary>\n/teamwork real`,
  );
  const steer = wire.find((m) => typeof m.id === "string" && m.id.startsWith("agy-steer:")) as {
    params: { prompt: Array<{ text: string }> };
  };
  assert.equal(
    steer.params.prompt[0]?.text,
    `<chat-history-summary>steer ${FULLWIDTH_SLASH}swarm ${FULLWIDTH_SLASH}custom-cmd</chat-history-summary>\n/swarm now`,
  );
});
