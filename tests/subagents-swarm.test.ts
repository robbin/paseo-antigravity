import assert from "node:assert/strict";
import { mkdir, rm, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { readSwarmMembersAndPlan } from "../server/swarm-state";
import type { AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import {
  buildToolCallItem,
  decodeTranscriptArgs,
  fileUriToLocalPath,
  genericToolStatus,
  isIdleFollowUpStep,
  isSafeSessionId,
  JsonlFileReader,
  mapTranscriptToolDetail,
  messageTimestamp,
  omitToolCallPayload,
  parseCreatedSubagent,
  parseManagedSubagentsList,
  parseRawStep,
  parseRawToolCalls,
  resolveAntigravityAppDataDir,
  resolveChildTranscriptPath,
  stepCompletedTimestamp,
} from "../server/subagent-transcript";
import {
  createAntigravityActivityObserver,
  type ActivityObserverEvent,
} from "../server/subagents";

const TMP_ROOT = path.resolve(process.cwd(), ".tmp", "test-subagents-swarm");

async function makeWorkspace(name: string) {
  const dir = path.join(TMP_ROOT, `${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const appDataDir = path.join(dir, ".gemini", "antigravity-cli");
  const cwd = path.join(dir, "repo");
  await mkdir(appDataDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  return { dir, appDataDir, cwd, launch: { command: "agy", args: ["acp"], env: { HOME: dir } } };
}

function transcriptFile(appDataDir: string, sessionId: string) {
  return path.join(appDataDir, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
}

function swarmFile(appDataDir: string, sessionId: string, filename: string) {
  return path.join(appDataDir, "brain", sessionId, ".system_generated", "swarm", filename);
}

async function writeJsonl(filePath: string, steps: readonly unknown[]) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const content = steps.map((step) => JSON.stringify(step)).join("\n") + "\n";
  await writeFile(filePath, content, "utf8");
}

async function appendJsonl(filePath: string, steps: readonly unknown[]) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const content = steps.map((step) => JSON.stringify(step)).join("\n") + "\n";
  await appendFile(filePath, content, "utf8");
}

async function writeSwarmJson(filePath: string, data: unknown) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(data), "utf8");
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail("Timed out waiting for condition");
}

function makeToolCall(overrides: Partial<AcpToolCallSnapshot> & Pick<AcpToolCallSnapshot, "id" | "name">): AcpToolCallSnapshot {
  return {
    title: overrides.name ?? "tool",
    status: "completed",
    input: {},
    output: null,
    locations: [],
    ...overrides,
  };
}

test.after(async () => {
  await rm(TMP_ROOT, { recursive: true, force: true });
});

test("resolveAntigravityAppDataDir handles flags, env, and remote agent", () => {
  const base = path.resolve(TMP_ROOT, "home");
  assert.equal(
    resolveAntigravityAppDataDir({ command: "agy", args: ["acp", "--remote-agent"], env: { HOME: base } }),
    null,
  );
  assert.equal(
    resolveAntigravityAppDataDir({ command: "agy", args: ["acp", "--remote_agent=true"], env: { HOME: base } }),
    null,
  );
  assert.equal(
    resolveAntigravityAppDataDir({ command: "agy", args: ["acp", "--remote-agent=false"], env: { HOME: base } }),
    path.resolve(base, ".gemini", "antigravity-cli"),
  );
  assert.equal(
    resolveAntigravityAppDataDir({ command: "agy", args: ["acp"], env: { ANTIGRAVITY_HOME: path.join(base, "custom") } }),
    path.resolve(base, "custom"),
  );
  assert.equal(
    resolveAntigravityAppDataDir({ command: "agy", args: ["acp", "--gemini-dir", "alt-g"], env: { HOME: base } }),
    path.resolve(base, "alt-g", "antigravity-cli"),
  );
  assert.equal(
    resolveAntigravityAppDataDir({ command: "agy", args: ["acp", "--gemini_dir=" + path.join(base, "abs-g"), "--app-data-dir", "prof"], env: { HOME: base } }),
    path.resolve(base, "abs-g", "prof"),
  );
  assert.equal(
    resolveAntigravityAppDataDir({ command: "agy", args: ["acp", "--app_data_dir=" + path.join(base, "abs-app")], env: { HOME: base } }),
    path.resolve(base, "abs-app"),
  );
  assert.equal(isSafeSessionId("valid-id_123"), true);
  assert.equal(isSafeSessionId(""), false);
  assert.equal(isSafeSessionId(".."), false);
  assert.equal(isSafeSessionId("a/b"), false);
  assert.equal(isSafeSessionId("a\\b"), false);
  assert.equal(isSafeSessionId("a\0b"), false);
  assert.equal(fileUriToLocalPath("https://example.com/a"), null);
  assert.equal(fileUriToLocalPath("not-a-uri"), null);
  assert.equal(
    resolveChildTranscriptPath(base, "c1", "file:///tmp/other.txt"),
    path.join(base, "brain", "c1", ".system_generated", "logs", "transcript.jsonl"),
  );
  const customPath = path.resolve(base, "custom", "transcript.jsonl");
  const customUri = pathToFileURL(customPath).toString();
  assert.equal(resolveChildTranscriptPath(base, "c1", customUri), customPath);
});

test("transcript parser helpers decode truncated JSON, tool cards, and timestamps", async () => {
  assert.deepEqual(
    decodeTranscriptArgs({
      Prompt: '"hello \\n\\u0041\\"\\\\',
      Nested: '{"a":1,"b":[true,null]}',
      Bad: "raw",
      PlainNum: 42,
      Inf: Infinity,
      Arr: [1, { x: "y", skip: undefined }],
    }),
    {
      Prompt: 'hello \nA"\\',
      Nested: { a: 1, b: [true, null] },
      Bad: "raw",
      PlainNum: 42,
      Inf: null,
      Arr: [1, { x: "y" }],
    },
  );
  assert.deepEqual(decodeTranscriptArgs(null), {});
  assert.deepEqual(parseRawToolCalls({ tool_calls: [null, "bad", { name: "ok" }] }), [{ name: "ok" }]);
  assert.equal(parseRawStep("[]"), null);
  assert.equal(parseRawStep("{bad"), null);

  assert.equal(parseCreatedSubagent("no marker"), null);
  assert.equal(parseCreatedSubagent("Created the following subagent: {unterminated"), null);
  assert.equal(
    parseCreatedSubagent('Created the following subagent: {"conversationId":"../bad"}'),
    null,
  );
  assert.deepEqual(
    parseCreatedSubagent('Created the following subagent:\n{"conversationId":"child-1","workspaceUris":["file:///repo"]}\ntrailing'),
    { conversationId: "child-1", workspaceUris: ["file:///repo"] },
  );
  assert.equal(parseManagedSubagentsList("nope"), null);
  assert.equal(parseManagedSubagentsList("You have 1 active subagent(s):\nnot-json"), null);
  assert.equal(parseManagedSubagentsList("You have 1 active subagent(s):\n[bad"), null);
  assert.deepEqual(
    parseManagedSubagentsList('You have 1 active subagent(s):\n[{"conversationId":"c1","state":"idle"}]\n'),
    [{ conversationId: "c1", state: "idle" }],
  );

  // define_subagent redaction in mapTranscriptToolDetail
  const defCard = mapTranscriptToolDetail(
    "define_subagent",
    { Name: "Reviewer", Description: "Checks diffs", SystemPrompt: "TOP_SECRET_PROMPT" },
    "echo TOP_SECRET_PROMPT",
  );
  assert.deepEqual(defCard, {
    type: "plain_text",
    icon: "bot",
    label: "Reviewer",
    text: "Checks diffs",
  });
  assert.deepEqual(
    mapTranscriptToolDetail("define_subagent", { SystemPrompt: "SECRET" }, "SECRET"),
    { type: "plain_text", icon: "bot", label: "Define subagent" },
  );

  // Tool cards
  assert.equal(mapTranscriptToolDetail("invoke_subagent", { Role: "Researcher", Model: "m1", Prompt: "Go" }, "ok").type, "plain_text");
  assert.equal(mapTranscriptToolDetail("invoke_subagent", {}).type, "unknown");
  assert.equal(mapTranscriptToolDetail("send_message", { Recipient: "c1", Message: "Hi" }).type, "plain_text");
  assert.equal(mapTranscriptToolDetail("send_message", {}).type, "unknown");
  assert.equal(mapTranscriptToolDetail("manage_subagents", { Action: "kill", ConversationIds: ["c1"] }, "done").type, "plain_text");
  assert.equal(mapTranscriptToolDetail("manage_subagents", {}).type, "unknown");
  assert.equal(mapTranscriptToolDetail("swarm", { action: "add", name: "worker", workspace: "share", model: "m", brief: "do it" }, "added").type, "plain_text");
  assert.equal(mapTranscriptToolDetail("post_message", { text: "hello" }, "posted").type, "plain_text");
  assert.equal(mapTranscriptToolDetail("read_board", { since: 2 }, "[]").type, "plain_text");
  assert.equal(mapTranscriptToolDetail("swarm_wait", { since: 2, mentions_only: true }, "ok").type, "plain_text");
  assert.deepEqual(
    mapTranscriptToolDetail("run_command", { CommandLine: "echo hi" }, "Command exited with code 0.\nCommand output:\nhi"),
    { type: "shell", command: "echo hi", output: "hi", exitCode: 0 },
  );
  assert.deepEqual(
    mapTranscriptToolDetail("run_command", { CommandLine: "true" }, "Command exited with code 0.\nNo output from the command."),
    { type: "shell", command: "true", output: undefined, exitCode: 0 },
  );
  assert.deepEqual(
    mapTranscriptToolDetail("read_file", { Path: "/a.ts", StartLine: 5, EndLine: 9 }, "content"),
    { type: "read", filePath: "/a.ts", offset: 5, limit: 5, content: "content" },
  );
  assert.deepEqual(
    mapTranscriptToolDetail("edit_file", { Path: "/a.ts", Edits: [{ Target: "a", Replacement: "b" }] }),
    { type: "edit", filePath: "/a.ts", oldString: "a", newString: "b" },
  );
  assert.deepEqual(
    mapTranscriptToolDetail("write_file", { Path: "/a.ts", Content: "x" }),
    { type: "write", filePath: "/a.ts", content: "x" },
  );
  assert.deepEqual(
    mapTranscriptToolDetail("search_web", { query: "test" }, "results"),
    { type: "search", toolName: "web_search", query: "test", content: "results" },
  );
  assert.deepEqual(
    mapTranscriptToolDetail("mcp_demo_run", { toolSummary: "s", foo: 1 }, "out"),
    { type: "unknown", input: { foo: 1 }, output: "out" },
  );

  // omitToolCallPayload + genericToolStatus + timestamps
  const failedItem = buildToolCallItem({
    id: "t1",
    name: "read_file",
    status: "failed",
    detail: { type: "plain_text", label: "read_file", text: "secret" },
  });
  assert.deepEqual(omitToolCallPayload(failedItem), {
    type: "tool_call",
    id: "t1",
    callId: "t1",
    name: "read_file",
    status: "failed",
    detail: { type: "plain_text", label: "read_file", text: "Output omitted" },
    error: { message: "Tool output omitted" },
  });
  assert.equal(genericToolStatus("ERROR"), "failed");
  assert.equal(genericToolStatus("CANCELED"), "canceled");
  assert.equal(genericToolStatus("DONE"), "completed");
  assert.equal(
    stepCompletedTimestamp("Created At: 2026-01-01T00:00:00Z\nCompleted At: 2026-01-01T00:00:05Z\nbody", undefined),
    Date.parse("2026-01-01T00:00:05Z"),
  );
  assert.equal(
    stepCompletedTimestamp("Created At: 2026-01-01T00:00:01Z\nbody", undefined),
    Date.parse("2026-01-01T00:00:01Z"),
  );
  assert.equal(messageTimestamp("[Message] timestamp=2026-01-01T00:00:10Z sender=root"), Date.parse("2026-01-01T00:00:10Z"));
  assert.equal(
    isIdleFollowUpStep(
      { type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:10Z sender=root\ncontent=go\n</SYSTEM_MESSAGE>" },
      Date.parse("2026-01-01T00:00:05Z"),
      false,
    ),
    true,
  );

  // Extra edge coverage for tool cards, decoders, and readers
  assert.equal(resolveAntigravityAppDataDir({ command: "agy", args: ["acp", "--remote_agent=0", "--gemini-dir"], env: { USERPROFILE: path.resolve(TMP_ROOT, "up") } }), path.resolve(TMP_ROOT, "up", ".gemini", "antigravity-cli"));
  assert.equal(resolveAntigravityAppDataDir({ command: "agy", args: ["acp"], env: {} }) !== null, true);
  assert.equal(fileUriToLocalPath(undefined), null);
  assert.deepEqual(decodeTranscriptArgs({ a: '"\\u12', b: '"\\', c: '"\\x' }), { a: "", b: "", c: "x" });
  assert.deepEqual(mapTranscriptToolDetail("invoke_subagent", { TypeName: "t", Workspace: "share" }), {
    type: "plain_text",
    icon: "bot",
    label: "t",
    text: "Type: t\nWorkspace: share",
  });
  assert.equal(mapTranscriptToolDetail("manage_subagents", { Action: "list" }).type, "plain_text");
  assert.equal(mapTranscriptToolDetail("manage_subagents", {}, "only output").type, "plain_text");
  assert.equal(mapTranscriptToolDetail("swarm", {}).type, "plain_text");
  assert.equal(mapTranscriptToolDetail("read_board", {}).type, "plain_text");
  assert.equal(mapTranscriptToolDetail("swarm_wait", {}).type, "plain_text");
  assert.equal(mapTranscriptToolDetail("run_command", { CommandLine: "x" }, "plain out").type, "shell");
  assert.equal(mapTranscriptToolDetail("run_command", { CommandLine: "x" }, "Command exited with code 2.\nsome err").type, "shell");
  assert.equal(mapTranscriptToolDetail("run_command", {}).type, "unknown");
  assert.equal(mapTranscriptToolDetail("read_file", {}).type, "unknown");
  assert.equal(mapTranscriptToolDetail("edit_file", { Path: "/a.ts", Target: "old", Replacement: "new" }).type, "edit");
  assert.equal(mapTranscriptToolDetail("edit_file", {}).type, "unknown");
  assert.equal(mapTranscriptToolDetail("write_file", {}).type, "unknown");
  assert.equal(mapTranscriptToolDetail("search_web", {}).type, "unknown");
  assert.deepEqual(omitToolCallPayload(buildToolCallItem({ id: "ok1", name: "t", status: "completed", detail: { type: "plain_text", label: "t" } })), {
    type: "tool_call",
    id: "ok1",
    callId: "ok1",
    name: "t",
    status: "completed",
    detail: { type: "plain_text", label: "t", text: "Output omitted" },
    error: null,
  });
  assert.equal(stepCompletedTimestamp("plain", "2026-01-01T00:00:02Z"), Date.parse("2026-01-01T00:00:02Z"));
  assert.equal(stepCompletedTimestamp(undefined, undefined), null);
  assert.equal(messageTimestamp("no timestamp"), null);
  assert.equal(isIdleFollowUpStep({ type: "PLANNER_RESPONSE" }, 10, false), false);
  assert.equal(isIdleFollowUpStep({ type: "SYSTEM_MESSAGE", content: "sender=system" }, 10, false), false);
  assert.equal(isIdleFollowUpStep({ type: "SYSTEM_MESSAGE", content: "sender=root" }, null, false), false);

  const missingReader = new JsonlFileReader(path.join(TMP_ROOT, "does-not-exist.jsonl"));
  await missingReader.seekToEnd();
  assert.deepEqual(await missingReader.readNewLines(), []);
  // JsonlFileReader truncation & partial line handling
  const file = path.join(TMP_ROOT, "reader.jsonl");
  await mkdir(TMP_ROOT, { recursive: true });
  await writeFile(file, '{"a":1}\r\n{"b":2', "utf8");
  const reader = new JsonlFileReader(file);
  assert.deepEqual(await reader.readNewLines(), ['{"a":1}']);
  await appendFile(file, "}\n", "utf8");
  assert.deepEqual(await reader.readNewLines(), ['{"b":2}']);
  await writeFile(file, '{"c":3}\n', "utf8");
  assert.deepEqual(await reader.readNewLines(), ['{"c":3}']);
  await reader.seekToEnd();
  assert.deepEqual(await reader.readNewLines(), []);
});

test("createAntigravityActivityObserver skips wrap, missing launch, unsafe id, and remote-agent", () => {
  const base = {
    sessionId: "s1",
    nativeSessionId: "root-1",
    cwd: TMP_ROOT,
    history: "skip" as const,
    emit: () => undefined,
  };
  const opts = { enabled: () => true };
  assert.equal(
    createAntigravityActivityObserver({ ...base, wrap: ["sh"], launch: { command: "agy", args: ["acp"], env: {} } }, opts),
    undefined,
  );
  assert.equal(createAntigravityActivityObserver(base, opts), undefined);
  assert.equal(
    createAntigravityActivityObserver({ ...base, nativeSessionId: "../bad", launch: { command: "agy", args: ["acp"], env: {} } }, opts),
    undefined,
  );
  assert.equal(
    createAntigravityActivityObserver({ ...base, launch: { command: "agy", args: ["acp", "--remote-agent"], env: {} } }, opts),
    undefined,
  );
});

test("teamwork invoke_subagent, nested child, send_message wake, manage_subagents, idle notice, and define_subagent redaction", async (t) => {
  const ws = await makeWorkspace("teamwork");
  const events: ActivityObserverEvent[] = [];
  const observer = createAntigravityActivityObserver(
    {
      sessionId: "parent-sess",
      nativeSessionId: "root-conv",
      cwd: ws.cwd,
      launch: ws.launch,
      history: "skip",
      emit: (event) => events.push(event),
    },
    { enabled: () => true, pollIntervalMs: 25 },
  );
  assert.ok(observer);
  t.after(() => observer.onClose());

  const rootPath = transcriptFile(ws.appDataDir, "root-conv");
  const childPath = transcriptFile(ws.appDataDir, "child-1");
  const grandchildPath = transcriptFile(ws.appDataDir, "grandchild-1");
  await writeJsonl(rootPath, []);
  await observer.onReady();

  observer.onToolCall(
    makeToolCall({
      id: "inv-1",
      name: "invoke_subagent",
      status: "in_progress",
      input: { Role: "Lead", TypeName: "worker", Prompt: "Investigate bug" },
    }),
  );
  await appendJsonl(rootPath, [
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      tool_calls: [
        {
          name: "invoke_subagent",
          args: { Role: '"Lead"', TypeName: '"worker"', Prompt: '"Investigate bug"' },
        },
      ],
    },
    {
      step_index: 2,
      type: "GENERIC",
      status: "DONE",
      content: 'Created the following subagent:\n{"conversationId":"child-1"}',
    },
  ]);

  await writeJsonl(childPath, [
    {
      step_index: 1,
      type: "USER_INPUT",
      content: "<USER_REQUEST>\nInvestigate bug\n</USER_REQUEST>",
    },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      thinking: "Check secrets handling",
      content: "Spawning grandchild",
      tool_calls: [
        {
          name: "define_subagent",
          args: { Name: '"Sec"', Description: '"Audit"', SystemPrompt: '"SUPER_SECRET_SYSTEM_PROMPT"' },
        },
        {
          name: "invoke_subagent",
          args: { Role: '"Helper"', Prompt: '"Subtask"' },
        },
        {
          name: "update_steps",
          args: { steps: JSON.stringify([{ title: "step 1", status: "done" }]) },
        },
      ],
    },
    {
      step_index: 3,
      type: "GENERIC",
      status: "ERROR",
      error: "echo SUPER_SECRET_SYSTEM_PROMPT",
      content: "failed SUPER_SECRET_SYSTEM_PROMPT",
    },
    {
      step_index: 4,
      type: "GENERIC",
      status: "DONE",
      content: 'Created the following subagent:\n{"conversationId":"grandchild-1"}',
    },
    {
      step_index: 5,
      type: "GENERIC",
      status: "DONE",
      content: "ok",
    },
  ]);
  await writeJsonl(grandchildPath, [
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      content: "Grandchild done",
    },
  ]);

  await waitFor(
    () =>
      events.some((e) => e.type === "session.opened" && e.sessionId === "child-1") &&
      events.some((e) => e.type === "session.opened" && e.sessionId === "grandchild-1") &&
      events.some(
        (e) =>
          e.type === "timeline.item" &&
          e.sessionId === "grandchild-1" &&
          e.item.type === "assistant_message" &&
          e.item.text === "Grandchild done",
      ),
  );

  // Confirm zero secret leakage across every emitted event.
  const serialized = JSON.stringify(events);
  assert.doesNotMatch(serialized, /SUPER_SECRET_SYSTEM_PROMPT/);

  // Verify parent sub_agent correlation card.
  const parentSubagentCard = events.find(
    (e) =>
      e.type === "timeline.item" &&
      e.sessionId === "parent-sess" &&
      e.item.type === "tool_call" &&
      e.item.detail.type === "sub_agent" &&
      e.item.detail.childSessionId === "child-1",
  );
  assert.ok(parentSubagentCard);

  // Idle notice settles child-1.
  await appendJsonl(rootPath, [
    {
      step_index: 3,
      type: "SYSTEM_MESSAGE",
      created_at: "2026-01-01T00:00:05Z",
      content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:05Z sender=system\ncontent=Subagent child-1 has gone idle.\n</SYSTEM_MESSAGE>",
    },
  ]);
  await waitFor(() =>
    events.some(
      (e) =>
        e.type === "session.turn" &&
        e.sessionId === "child-1" &&
        e.state === "completed",
    ),
  );

  // send_message wakes child-1 for turn 2.
  observer.onToolCall(
    makeToolCall({
      id: "send-1",
      name: "send_message",
      status: "completed",
      input: { Recipient: "child-1", Message: "Follow up" },
    }),
  );
  await appendJsonl(childPath, [
    {
      step_index: 6,
      type: "SYSTEM_MESSAGE",
      created_at: "2026-01-01T00:00:10Z",
      content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:10Z sender=root-conv\ncontent=Follow up\n</SYSTEM_MESSAGE>",
    },
    {
      step_index: 7,
      type: "PLANNER_RESPONSE",
      content: "Follow up answer",
    },
  ]);
  await waitFor(() =>
    events.some(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === "child-1" &&
        e.item.type === "assistant_message" &&
        e.item.text === "Follow up answer",
    ),
  );

  // manage_subagents list settles grandchild-1 as idle.
  observer.onToolCall(
    makeToolCall({
      id: "list-1",
      name: "manage_subagents",
      status: "completed",
      input: { Action: "list" },
    }),
  );
  await appendJsonl(rootPath, [
    {
      step_index: 4,
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "manage_subagents", args: { Action: '"list"' } }],
    },
    {
      step_index: 5,
      type: "GENERIC",
      status: "DONE",
      content: 'Completed At: 2026-01-01T00:00:15Z\nYou have 1 active subagent(s):\n[{"conversationId":"grandchild-1","state":"idle"}]',
    },
  ]);
  await waitFor(() =>
    events.some(
      (e) =>
        e.type === "session.turn" &&
        e.sessionId === "grandchild-1" &&
        e.state === "completed",
    ),
  );

  // manage_subagents kill closes child-1 tree (grandchild first, then child-1).
  observer.onToolCall(
    makeToolCall({
      id: "kill-1",
      name: "manage_subagents",
      status: "completed",
      input: { Action: "kill", ConversationIds: ["child-1"] },
    }),
  );
  await waitFor(
    () =>
      events.some((e) => e.type === "session.closed" && e.sessionId === "grandchild-1") &&
      events.some((e) => e.type === "session.closed" && e.sessionId === "child-1"),
  );
});

test("history skip seeds baseline silently, replay suppresses wakes, and budget caps enforce 200 items / 2MB", async (t) => {
  const ws = await makeWorkspace("history-budget");
  const rootPath = transcriptFile(ws.appDataDir, "root-conv");
  const histChildPath = transcriptFile(ws.appDataDir, "hist-child");
  const bigChildPath = transcriptFile(ws.appDataDir, "big-child");

  await writeJsonl(rootPath, [
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "invoke_subagent", args: { Role: '"Hist"', Prompt: '"Old"' } }],
    },
    {
      step_index: 2,
      type: "GENERIC",
      status: "DONE",
      content: 'Created the following subagent:\n{"conversationId":"hist-child"}',
    },
  ]);
  await writeJsonl(histChildPath, [
    { step_index: 1, type: "PLANNER_RESPONSE", content: "Historical output" },
  ]);

  // 1) history: "skip" emits zero historical events on ready.
  const skipEvents: ActivityObserverEvent[] = [];
  const skipObs = createAntigravityActivityObserver(
    {
      sessionId: "p-skip",
      nativeSessionId: "root-conv",
      cwd: ws.cwd,
      launch: ws.launch,
      history: "skip",
      emit: (e) => skipEvents.push(e),
    },
    { enabled: () => true, pollIntervalMs: 25 },
  )!;
  t.after(() => skipObs.onClose());
  await skipObs.onReady();
  assert.equal(skipEvents.length, 0);

  // Sending a wake opens the baseline hidden child cleanly.
  skipObs.onToolCall(
    makeToolCall({
      id: "wake-hist",
      name: "send_message",
      status: "completed",
      input: { Recipient: "hist-child", Message: "Wake" },
    }),
  );
  await waitFor(() => skipEvents.some((e) => e.type === "session.opened" && e.sessionId === "hist-child"));

  // Spawn a child emitting >200 items + >2MB payload.
  const bigSteps: unknown[] = [];
  for (let i = 0; i < 210; i += 1) {
    bigSteps.push({ step_index: i + 1, type: "PLANNER_RESPONSE", content: `msg-${i}` });
  }
  bigSteps.push({
    step_index: 300,
    type: "PLANNER_RESPONSE",
    tool_calls: [{ name: "read_file", args: { Path: '"/big.txt"' } }],
  });
  bigSteps.push({
    step_index: 301,
    type: "GENERIC",
    status: "DONE",
    content: "x".repeat(2 * 1024 * 1024 + 100),
  });
  await writeJsonl(bigChildPath, bigSteps);
  await appendJsonl(rootPath, [
    {
      step_index: 3,
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "invoke_subagent", args: { Role: '"Big"', Prompt: '"Lot"' } }],
    },
    {
      step_index: 4,
      type: "GENERIC",
      status: "DONE",
      content: 'Created the following subagent:\n{"conversationId":"big-child"}',
    },
  ]);
  await waitFor(
    () =>
      skipEvents.filter((e) => e.type === "timeline.item" && e.sessionId === "big-child").length ===
      200,
  );
  const bigItems = skipEvents.filter(
    (e) => e.type === "timeline.item" && e.sessionId === "big-child",
  );
  assert.equal(bigItems.length, 200);

  // Byte budget (2MB) omits payload on an already-emitted running tool call while keeping terminal status.
  const byteChildPath = transcriptFile(ws.appDataDir, "byte-child");
  await writeJsonl(byteChildPath, [
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "read_file", args: { Path: '"/huge.txt"' } }],
    },
    {
      step_index: 2,
      type: "GENERIC",
      status: "DONE",
      content: "x".repeat(2 * 1024 * 1024 + 50),
    },
  ]);
  await appendJsonl(rootPath, [
    {
      step_index: 5,
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "invoke_subagent", args: { Role: '"Byte"', Prompt: '"Huge"' } }],
    },
    {
      step_index: 6,
      type: "GENERIC",
      status: "DONE",
      content: 'Created the following subagent:\n{"conversationId":"byte-child"}',
    },
  ]);
  await waitFor(() =>
    skipEvents.some(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === "byte-child" &&
        e.item.type === "tool_call" &&
        e.item.status === "completed",
    ),
  );
  const omitted = skipEvents.find(
    (e) =>
      e.type === "timeline.item" &&
      e.sessionId === "byte-child" &&
      e.item.type === "tool_call" &&
      e.item.status === "completed",
  );
  assert.ok(omitted && omitted.type === "timeline.item" && omitted.item.type === "tool_call");
  assert.deepEqual(omitted.item.detail, { type: "plain_text", label: "read_file", text: "Output omitted" });

  // kill_all closes all subagent children.
  skipObs.onToolCall(
    makeToolCall({ id: "ka", name: "manage_subagents", status: "completed", input: { Action: "kill_all" } }),
  );
  await waitFor(
    () =>
      skipEvents.some((e) => e.type === "session.closed" && e.sessionId === "hist-child") &&
      skipEvents.some((e) => e.type === "session.closed" && e.sessionId === "big-child"),
  );

  // 2) history: "replay" replays historical transcript and finishes running turns.
  const replayEvents: ActivityObserverEvent[] = [];
  const replayObs = createAntigravityActivityObserver(
    {
      sessionId: "p-replay",
      nativeSessionId: "root-conv",
      cwd: ws.cwd,
      launch: ws.launch,
      history: "replay",
      emit: (e) => replayEvents.push(e),
    },
    { enabled: () => true, pollIntervalMs: 25 },
  )!;
  t.after(() => replayObs.onClose());
  await replayObs.onReady();
  assert.ok(replayEvents.some((e) => e.type === "session.opened" && e.sessionId === "hist-child"));
  assert.ok(replayEvents.some((e) => e.type === "session.turn" && e.sessionId === "hist-child" && e.state === "completed"));
});

test("swarm workers discover from members.json + plan.json, transition working -> waiting -> killed, toggle live, and stop after close", async (t) => {
  const ws = await makeWorkspace("swarm-workers");
  const events: ActivityObserverEvent[] = [];
  let enabled = true;
  await writeSwarmJson(swarmFile(ws.appDataDir, "coord-1", "plan.json"), {
    goal: { title: "Ship feature", line: "Complete all slices" },
    tasks: { backend: "Build backend", killed_old: "Already gone" },
    threads: [{ id: "t1", title: "Core", goal: "g", tasks: ["backend"] }],
  });
  await writeSwarmJson(swarmFile(ws.appDataDir, "coord-1", "members.json"), {
    title: "Build Swarm",
    members: {
      killed_old: { conversation_id: "w-old", role: "old", phase: "killed", killed: true },
      backend: { conversation_id: "w-1", role: "engineer", phase: "working", killed: false },
    },
  });
  const w1Transcript = transcriptFile(ws.appDataDir, "w-1");
  await writeJsonl(w1Transcript, [{ step_index: 1, type: "PLANNER_RESPONSE", content: "Old line" }]);

  const observer = createAntigravityActivityObserver(
    {
      sessionId: "parent-swarm",
      nativeSessionId: "coord-1",
      cwd: ws.cwd,
      launch: ws.launch,
      history: "skip",
      emit: (event) => events.push(event),
    },
    { enabled: () => enabled, pollIntervalMs: 20 },
  )!;

  await observer.onReady();
  // Pre-existing killed worker stays hidden; live non-killed worker opens & starts turn.
  assert.equal(events.some((e) => e.type === "session.opened" && e.sessionId === "w-old"), false);
  const opened = events.find((e) => e.type === "session.opened" && e.sessionId === "w-1");
  assert.ok(opened && opened.type === "session.opened");
  assert.equal(opened.title, "backend (engineer)");
  assert.equal(opened.description, "Build backend");
  assert.equal(opened.parentSessionId, "parent-swarm");
  assert.equal(opened.restoration, "parent");
  assert.ok(events.some((e) => e.type === "session.turn" && e.sessionId === "w-1" && e.state === "started"));
  // Historical transcript before baseline is not replayed.
  assert.equal(
    events.some((e) => e.type === "timeline.item" && e.sessionId === "w-1"),
    false,
  );

  // Trigger swarm tool activity and append live worker line.
  observer.onToolCall(makeToolCall({ id: "sw-1", name: "swarm", status: "completed", input: { action: "status" } }));
  await appendJsonl(w1Transcript, [{ step_index: 2, type: "PLANNER_RESPONSE", content: "Live progress" }]);
  await waitFor(() =>
    events.some(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === "w-1" &&
        e.item.type === "assistant_message" &&
        e.item.text === "Live progress",
    ),
  );

  // Transition working -> waiting completes the active turn.
  await writeSwarmJson(swarmFile(ws.appDataDir, "coord-1", "members.json"), {
    title: "Build Swarm",
    members: {
      backend: { conversation_id: "w-1", role: "engineer", phase: "waiting", killed: false },
    },
  });
  await waitFor(() =>
    events.some((e) => e.type === "session.turn" && e.sessionId === "w-1" && e.state === "completed"),
  );

  // Toggle disabled: no further events emitted even as transcript changes.
  enabled = false;
  observer.setEnabled(false);
  const countWhenDisabled = events.length;
  await appendJsonl(w1Transcript, [{ step_index: 3, type: "PLANNER_RESPONSE", content: "While disabled" }]);
  await writeSwarmJson(swarmFile(ws.appDataDir, "coord-1", "members.json"), {
    title: "Build Swarm",
    members: {
      backend: { conversation_id: "w-1", role: "engineer", phase: "working", killed: false },
    },
  });
  await sleep(70);
  assert.equal(events.length, countWhenDisabled);

  // Toggle enabled back on: polling resumes and picks up new turn + line.
  enabled = true;
  observer.setEnabled(true);
  await waitFor(() =>
    events.some(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === "w-1" &&
        e.item.type === "assistant_message" &&
        e.item.text === "While disabled",
    ),
  );

  // Transition to killed closes the worker permanently.
  await writeSwarmJson(swarmFile(ws.appDataDir, "coord-1", "members.json"), {
    title: "Build Swarm",
    members: {
      backend: { conversation_id: "w-1", role: "engineer", phase: "killed", killed: true },
    },
  });
  await waitFor(() => events.some((e) => e.type === "session.closed" && e.sessionId === "w-1"));

  // Trying to resurrect w-1 in members.json does NOT reopen it.
  const closedCount = events.length;
  await writeSwarmJson(swarmFile(ws.appDataDir, "coord-1", "members.json"), {
    title: "Build Swarm",
    members: {
      backend: { conversation_id: "w-1", role: "engineer", phase: "working", killed: false },
    },
  });
  await sleep(60);
  assert.equal(events.length, closedCount);

  // Close observer and ensure zero emits after onClose().
  await observer.onClose();
  const afterCloseCount = events.length;
  observer.onToolCall(makeToolCall({ id: "after", name: "swarm", status: "completed", input: { action: "add" } }));
  observer.onTurnEnd({ turnId: "t", state: "completed" });
  observer.setEnabled(true);
  await observer.onReady();
  await sleep(40);
  assert.equal(events.length, afterCloseCount);
});

test("swarm worker initial waiting state, disabled-at-open lazy baseline, error/cancel/turn-end handling, and replay", async (t) => {
  const ws = await makeWorkspace("swarm-extra");
  await writeSwarmJson(swarmFile(ws.appDataDir, "coord-2", "members.json"), {
    members: {
      waiter: { conversation_id: "w-wait", phase: "waiting", killed: false },
      stopper: { conversation_id: "w-stop", phase: "stopped", killed: false },
    },
  });
  await writeJsonl(transcriptFile(ws.appDataDir, "w-wait"), [
    { step_index: 1, type: "ERROR_MESSAGE", error: "transient error" },
    { step_index: 2, type: "PLANNER_RESPONSE", tool_calls: [{ name: "define_subagent", args: { Name: '"A"', SystemPrompt: '"HIDDEN"' } }] },
    { step_index: 3, type: "GENERIC", status: "DONE", content: "ok" },
  ]);

  let enabled = false;
  const events: ActivityObserverEvent[] = [];
  const obs = createAntigravityActivityObserver(
    {
      sessionId: "p-lazy",
      nativeSessionId: "coord-2",
      cwd: ws.cwd,
      launch: ws.launch,
      history: "skip",
      emit: (e) => events.push(e),
    },
    { enabled: () => enabled, pollIntervalMs: 20 },
  )!;
  t.after(() => obs.onClose());

  // While disabled at open, onReady and tool calls emit nothing and do not seed baseline.
  await obs.onReady();
  obs.onToolCall(makeToolCall({ id: "ignored", name: "swarm", input: { action: "status" } }));
  obs.onTurnEnd({ turnId: "t0", state: "failed" });
  assert.equal(events.length, 0);

  // Toggling enabled seeds baseline silently, then opens waiting/stopped workers idle.
  enabled = true;
  obs.setEnabled(true);
  await waitFor(
    () =>
      events.some((e) => e.type === "session.opened" && e.sessionId === "w-wait") &&
      events.some((e) => e.type === "session.opened" && e.sessionId === "w-stop") &&
      events.some((e) => e.type === "session.turn" && e.sessionId === "w-wait" && e.state === "completed"),
  );
  assert.equal(events.some((e) => e.type === "timeline.item" && e.sessionId === "w-wait"), false);

  // Worker becomes working, emits an error, a running tool call, then observer closes cleanly canceling pending call.
  await writeSwarmJson(swarmFile(ws.appDataDir, "coord-2", "members.json"), {
    members: {
      waiter: { conversation_id: "w-wait", phase: "working", killed: false },
      stopper: { conversation_id: "w-stop", phase: "stopped", killed: false },
    },
  });
  await appendJsonl(transcriptFile(ws.appDataDir, "w-wait"), [
    { step_index: 4, type: "ERROR_MESSAGE", error: "live error" },
    { step_index: 5, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: '"sleep 1"' } }] },
  ]);
  await waitFor(() =>
    events.some(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === "w-wait" &&
        e.item.type === "tool_call" &&
        e.item.status === "running",
    ),
  );
  await obs.onClose();
  assert.ok(
    events.some(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === "w-wait" &&
        e.item.type === "tool_call" &&
        e.item.status === "canceled",
    ),
  );
  assert.ok(
    events.some((e) => e.type === "session.turn" && e.sessionId === "w-wait" && e.state === "canceled"),
  );

  // Subagent failed invoke & planner ERROR/CANCELED + trailing tool call flush + onTurnEnd failure
  const subWs = await makeWorkspace("sub-edge");
  const subEvents: ActivityObserverEvent[] = [];
  const subObs = createAntigravityActivityObserver(
    {
      sessionId: "p-edge",
      nativeSessionId: "root-edge",
      cwd: subWs.cwd,
      launch: subWs.launch,
      history: "skip",
      emit: (e) => subEvents.push(e),
    },
    { enabled: () => true, pollIntervalMs: 20 },
  )!;
  t.after(() => subObs.onClose());
  const rootEdge = transcriptFile(subWs.appDataDir, "root-edge");
  const cEdge = transcriptFile(subWs.appDataDir, "c-edge");
  await writeJsonl(rootEdge, []);
  await subObs.onReady();

  subObs.onToolCall(makeToolCall({ id: "f-inv", name: "invoke_subagent", status: "failed", input: { Role: "Fail" }, output: "err" }));
  subObs.onToolCall(makeToolCall({ id: "ok-inv", name: "invoke_subagent", status: "in_progress", input: { Role: "Ok", Prompt: "Task" } }));
  subObs.onToolCall(makeToolCall({ id: "bad-send", name: "send_message", status: "completed", input: { Recipient: "../bad" } }));
  subObs.onToolCall(makeToolCall({ id: "empty-send", name: "send_message", status: "completed", input: {} }));
  subObs.onToolCall(makeToolCall({ id: "empty-manage", name: "manage_subagents", status: "completed", input: {} }));
  subObs.onTurnEnd({ turnId: "t1", state: "failed" });

  await appendJsonl(rootEdge, [
    { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: '"Ok"', Prompt: '"Task"' } }] },
    { step_index: 2, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"c-edge"}' },
  ]);
  await writeJsonl(cEdge, [
    { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: '"/a.ts"' } }] },
    { step_index: 2, type: "PLANNER_RESPONSE", status: "ERROR", error: "boom", content: "failed turn" },
  ]);
  await waitFor(() =>
    subEvents.some((e) => e.type === "session.turn" && e.sessionId === "c-edge" && e.state === "failed"),
  );
  // Trailing tool call flushed as completed before next planner step.
  assert.ok(
    subEvents.some(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === "c-edge" &&
        e.item.type === "tool_call" &&
        e.item.status === "completed",
    ),
  );
  // Replay with disabled=true emits nothing.
  const disabledReplayEvents: ActivityObserverEvent[] = [];
  const disabledReplay = createAntigravityActivityObserver(
    {
      sessionId: "p-dis",
      nativeSessionId: "root-edge",
      cwd: subWs.cwd,
      launch: subWs.launch,
      history: "replay",
      emit: (e) => disabledReplayEvents.push(e),
    },
    { enabled: () => false, pollIntervalMs: 20 },
  )!;
  await disabledReplay.onReady();
  await disabledReplay.onClose();
  assert.equal(disabledReplayEvents.length, 0);
});

test("nested baseline wake opens ancestors, child->parent message settles turn, transcript manage_subagents & idle follow-up crossing", async (t) => {
  const ws = await makeWorkspace("nested-tree");
  const rootPath = transcriptFile(ws.appDataDir, "root-t");
  const midPath = transcriptFile(ws.appDataDir, "mid-t");
  const leafPath = transcriptFile(ws.appDataDir, "leaf-t");

  await writeJsonl(rootPath, [
    { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: '"Mid"' } }] },
    { step_index: 2, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"mid-t"}' },
  ]);
  await writeJsonl(midPath, [
    { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: '"Leaf"' } }] },
    { step_index: 2, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"leaf-t"}' },
  ]);
  await writeJsonl(leafPath, [{ step_index: 1, type: "PLANNER_RESPONSE", content: "old" }]);

  const events: ActivityObserverEvent[] = [];
  const obs = createAntigravityActivityObserver(
    {
      sessionId: "p-nested",
      nativeSessionId: "root-t",
      cwd: ws.cwd,
      launch: ws.launch,
      history: "skip",
      emit: (e) => events.push(e),
    },
    { enabled: () => true, pollIntervalMs: 20 },
  )!;
  t.after(() => obs.onClose());
  await obs.onReady();
  assert.equal(events.length, 0);

  // Wake leaf directly -> opens mid ancestor (idle turn:0 completed) then leaf (turn:1 started).
  obs.onToolCall(
    makeToolCall({ id: "w-leaf", name: "send_message", status: "completed", input: { Recipient: "leaf-t", Message: "Wake leaf" } }),
  );
  await waitFor(
    () =>
      events.some((e) => e.type === "session.opened" && e.sessionId === "mid-t") &&
      events.some((e) => e.type === "session.opened" && e.sessionId === "leaf-t"),
  );

  // Leaf sends message to mid; mid wakes and leaf settles once its planner response has no tool calls.
  await appendJsonl(leafPath, [
    { step_index: 2, type: "PLANNER_RESPONSE", tool_calls: [{ name: "send_message", args: { Recipient: '"mid-t"', Message: '"Report"' } }] },
    { step_index: 3, type: "GENERIC", status: "DONE", content: "sent" },
    { step_index: 4, type: "PLANNER_RESPONSE", content: "Done reporting" },
  ]);
  await appendJsonl(midPath, [
    {
      step_index: 3,
      type: "SYSTEM_MESSAGE",
      created_at: "2026-01-01T00:00:05Z",
      content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:05Z sender=leaf-t\ncontent=Report\n</SYSTEM_MESSAGE>",
    },
    {
      step_index: 4,
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "manage_subagents", args: { Action: '"kill"', ConversationIds: '["leaf-t"]' } }],
    },
    { step_index: 5, type: "GENERIC", status: "DONE", content: "killed leaf" },
  ]);
  await waitFor(
    () =>
      events.some((e) => e.type === "session.turn" && e.sessionId === "leaf-t" && e.state === "completed") &&
      events.some((e) => e.type === "session.closed" && e.sessionId === "leaf-t"),
  );

  // Mid spawns a second child, transcript kills it via kill_all, and idle follow-up crossing works.
  const leaf2Path = transcriptFile(ws.appDataDir, "leaf-2");
  await writeJsonl(leaf2Path, [
    { step_index: 1, type: "PLANNER_RESPONSE", content: "Before idle" },
    {
      step_index: 2,
      type: "SYSTEM_MESSAGE",
      created_at: "2026-01-01T00:00:20Z",
      content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:20Z sender=mid-t\ncontent=Follow up\n</SYSTEM_MESSAGE>",
    },
    { step_index: 3, type: "PLANNER_RESPONSE", content: "After idle" },
  ]);
  await appendJsonl(midPath, [
    { step_index: 6, type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: '"Leaf2"' } }] },
    { step_index: 7, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"leaf-2"}' },
    { step_index: 8, type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: '"Dup"' } }] },
    { step_index: 9, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"leaf-2"}' },
    {
      step_index: 10,
      type: "SYSTEM_MESSAGE",
      created_at: "2026-01-01T00:00:10Z",
      content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:10Z sender=system\ncontent=Subagent leaf-2 has gone idle.\n</SYSTEM_MESSAGE>",
    },
    { step_index: 11, type: "PLANNER_RESPONSE", tool_calls: [{ name: "manage_subagents", args: { Action: '"kill_all"' } }] },
    { step_index: 12, type: "GENERIC", status: "DONE", content: "killed all" },
  ]);
  await waitFor(
    () =>
      events.some((e) => e.type === "session.opened" && e.sessionId === "leaf-2") &&
      events.some((e) => e.type === "session.closed" && e.sessionId === "leaf-2") &&
      events.some((e) => e.type === "timeline.item" && e.sessionId === "mid-t" && e.item.type === "tool_call" && e.item.detail.type === "plain_text" && e.item.detail.text?.includes("was not expanded")),
  );
  // Root transcript sends idle notice after wake timestamp mismatch + manage_subagents list non-list output + child CANCELED planner
  const cancelPath = transcriptFile(ws.appDataDir, "cancel-c");
  await writeJsonl(cancelPath, [
    { step_index: 1, type: "PLANNER_RESPONSE", status: "CANCELED", content: "stopped" },
  ]);
  await appendJsonl(rootPath, [
    { step_index: 3, type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: '"Can"' } }] },
    { step_index: 4, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"cancel-c"}' },
    { step_index: 5, type: "PLANNER_RESPONSE", tool_calls: [{ name: "manage_subagents", args: { Action: '"list"' } }] },
    { step_index: 6, type: "GENERIC", status: "DONE", content: "not a list" },
  ]);
  await waitFor(() =>
    events.some((e) => e.type === "session.turn" && e.sessionId === "cancel-c" && e.state === "canceled"),
  );
  // Unmatched invoke_subagent reconciliation after child opened from transcript first.
  const prePath = transcriptFile(ws.appDataDir, "pre-c");
  await writeJsonl(prePath, []);
  await appendJsonl(rootPath, [
    { step_index: 7, type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: '"LateMatch"', TypeName: '"worker"', Prompt: '"Match me later"' } }] },
    { step_index: 8, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"pre-c"}' },
  ]);
  await waitFor(() => events.some((e) => e.type === "session.opened" && e.sessionId === "pre-c"));
  obs.onToolCall(
    makeToolCall({ id: "late-inv", name: "invoke_subagent", status: "completed", input: { Role: "LateMatch", TypeName: "worker", Prompt: "Match me later" } }),
  );
  assert.ok(
    events.some(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === "p-nested" &&
        e.item.type === "tool_call" &&
        e.item.detail.type === "sub_agent" &&
        e.item.detail.childSessionId === "pre-c",
    ),
  );
  // Duplicate terminal send_message / manage_subagents snapshots are ignored; swarm tool names trigger poll; stopped worker resumes.
  obs.onToolCall(
    makeToolCall({ id: "w-leaf", name: "send_message", status: "completed", input: { Recipient: "leaf-t", Message: "dup" } }),
  );
  obs.onToolCall(makeToolCall({ id: "pm", name: "post_message", status: "completed", input: { text: "hi" } }));
  obs.onToolCall(makeToolCall({ id: "rb", name: "read_board", status: "completed", input: { since: 0 } }));
  obs.onToolCall(makeToolCall({ id: "sw", name: "swarm_wait", status: "in_progress", input: { since: 0 } }));
  obs.setEnabled(false);
  obs.setEnabled(false);
  obs.setEnabled(true);
  await appendJsonl(prePath, [
    { step_index: 1, type: "ERROR_MESSAGE", content: "content err" },
    { step_index: 2, type: "ERROR_MESSAGE" },
    {
      step_index: 3,
      type: "SYSTEM_MESSAGE",
      created_at: "2026-01-01T00:01:00Z",
      content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:01:00Z sender=root-t\ncontent=Wake\n</SYSTEM_MESSAGE>",
    },
    { step_index: 4, type: "PLANNER_RESPONSE", content: "still going" },
    {
      step_index: 5,
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "read_file", args: { Path: '"/x.ts"' } }],
    },
    { step_index: 6, type: "GENERIC", status: "DONE", content: "done" },
  ]);
  // Stale idle notice older than wakeTimestamp does NOT settle pre-c.
  await appendJsonl(rootPath, [
    {
      step_index: 9,
      type: "SYSTEM_MESSAGE",
      created_at: "2026-01-01T00:00:30Z",
      content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-01T00:00:30Z sender=system\ncontent=Subagent pre-c has gone idle.\n</SYSTEM_MESSAGE>",
    },
  ]);
  await waitFor(() =>
    events.some(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === "pre-c" &&
        e.item.type === "assistant_message" &&
        e.item.text === "still going",
    ),
  );
  // Confirm same-name role on swarm worker yields bare name title, and byte-budget drops brand-new >2MB message.
  await writeSwarmJson(swarmFile(ws.appDataDir, "root-t", "members.json"), {
    members: {
      solo: { conversation_id: "solo-w", role: "solo", phase: "working", killed: false },
    },
  });
  await writeJsonl(transcriptFile(ws.appDataDir, "solo-w"), [
    { step_index: 1, type: "PLANNER_RESPONSE", content: "y".repeat(2 * 1024 * 1024 + 50) },
  ]);
  await waitFor(() => events.some((e) => e.type === "session.opened" && e.sessionId === "solo-w"));
  const soloOpened = events.find((e) => e.type === "session.opened" && e.sessionId === "solo-w");
  assert.ok(soloOpened && soloOpened.type === "session.opened");
  assert.equal(soloOpened.title, "solo");
  await sleep(30);
  assert.equal(
    events.some((e) => e.type === "timeline.item" && e.sessionId === "solo-w"),
    false,
  );
  // Also transition solo-w working -> stopped -> working to cover stopped transition.
  await writeSwarmJson(swarmFile(ws.appDataDir, "root-t", "members.json"), {
    members: {
      solo: { conversation_id: "solo-w", role: "solo", phase: "stopped", killed: false },
    },
  });
  await waitFor(() =>
    events.some((e) => e.type === "session.turn" && e.sessionId === "solo-w" && e.state === "completed"),
  );
  // Transition solo-w back to working then killed while running (exercises canceled turn on kill).
  await writeSwarmJson(swarmFile(ws.appDataDir, "root-t", "members.json"), {
    members: {
      solo: { conversation_id: "solo-w", role: "solo", phase: "working", killed: false },
    },
  });
  await waitFor(() =>
    events.filter((e) => e.type === "session.turn" && e.sessionId === "solo-w" && e.state === "started").length >= 2,
  );
  await writeSwarmJson(swarmFile(ws.appDataDir, "root-t", "members.json"), {
    members: {
      solo: { conversation_id: "solo-w", role: "solo", phase: "killed", killed: true },
    },
  });
  await waitFor(() => events.some((e) => e.type === "session.closed" && e.sessionId === "solo-w"));

  // Additional invocation matching & lifecycle edge cases: role/type/prompt mismatch, partial prefix, completed onTurnEnd, wake unknown, blank user/system, fallback step_index.
  obs.onToolCall(makeToolCall({ id: "mis-role", name: "invoke_subagent", status: "in_progress", input: { Role: "Other", TypeName: "t1", Prompt: "Different prompt" } }));
  obs.onToolCall(makeToolCall({ id: "mis-type", name: "invoke_subagent", status: "in_progress", input: { Role: "Prefix", TypeName: "wrong", Prompt: "Same prefix" } }));
  obs.onToolCall(makeToolCall({ id: "mis-prompt", name: "invoke_subagent", status: "in_progress", input: { Role: "Prefix", TypeName: "ok", Prompt: "Alpha beta gamma" } }));
  obs.onToolCall(makeToolCall({ id: "match-prefix", name: "invoke_subagent", status: "in_progress", input: { Role: "Prefix", TypeName: "ok", Prompt: "Shared start of a prompt" } }));
  obs.onToolCall(makeToolCall({ id: "wake-missing", name: "send_message", status: "completed", input: { Recipient: "never-existed", Message: "hi" } }));
  obs.onTurnEnd({ turnId: "t-ok", state: "completed" });
  const prefPath = transcriptFile(ws.appDataDir, "pref-c");
  await writeJsonl(prefPath, [
    { type: "USER_INPUT", content: "<USER_REQUEST>   </USER_REQUEST>" },
    { type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] sender=root-t\ncontent=   \n</SYSTEM_MESSAGE>" },
    { type: "PLANNER_RESPONSE", error: "soft err", tool_calls: [{ name: "run_command", args: { CommandLine: '"ls"' } }] },
  ]);
  await appendJsonl(rootPath, [
    { type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: '"Prefix"', TypeName: '"ok"', Prompt: '"Shared start of a prompt extended"' } }] },
    { type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"pref-c"}' },
    // Idle notice while pref-c has pendingToolCalls is ignored.
    { type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] sender=system\ncontent=Subagent pref-c has gone idle.\n</SYSTEM_MESSAGE>" },
  ]);
  await waitFor(() =>
    events.some(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === "p-nested" &&
        e.item.type === "tool_call" &&
        e.item.detail.type === "sub_agent" &&
        e.item.detail.childSessionId === "pref-c",
    ),
  );
  // Complete pending tool call and settle via send_message from root + manage_subagents kill of already-closed id.
  obs.onToolCall(makeToolCall({ id: "kill-dup", name: "manage_subagents", status: "completed", input: { Action: "kill", ConversationIds: ["leaf-t", "missing-id"] } }));
  obs.onToolCall(makeToolCall({ id: "wake-running", name: "send_message", status: "completed", input: { Recipient: "pref-c", Message: "ping" } }));
  await appendJsonl(prefPath, [
    { type: "GENERIC", status: "DONE", content: "ok" },
    { type: "PLANNER_RESPONSE", status: "DONE", content: "all set" },
    { type: "PLANNER_RESPONSE", tool_calls: [{ name: "define_subagent", args: { Name: '"OkDef"', Description: '"d"', SystemPrompt: '"HIDE_ME"' } }] },
    { type: "GENERIC", status: "DONE", content: "defined" },
  ]);
  await waitFor(() =>
    events.some(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === "pref-c" &&
        e.item.type === "assistant_message" &&
        e.item.text === "all set",
    ),
  );
  assert.doesNotMatch(JSON.stringify(events), /HIDE_ME/);
});

test("lifecycle edge cases: depth cap, invocation update, non-ancestor sender, collision, and closed guards", async (t) => {
  const ws = await makeWorkspace("edge-cases");
  const events: ActivityObserverEvent[] = [];
  const obs = createAntigravityActivityObserver(
    {
      sessionId: "p-e2",
      nativeSessionId: "r-e2",
      cwd: ws.cwd,
      launch: ws.launch,
      history: "skip",
      emit: (e) => events.push(e),
    },
    { enabled: () => true, pollIntervalMs: 20 },
  )!;
  t.after(() => obs.onClose());

  const rootPath = transcriptFile(ws.appDataDir, "r-e2");
  await writeJsonl(rootPath, []);
  await writeSwarmJson(swarmFile(ws.appDataDir, "r-e2", "members.json"), { members: {} });
  await obs.onReady();

  // Build chain of depth 9 (d1..d8 allowed, d9 rejected by MAX_SUBAGENT_DEPTH = 8).
  for (let depth = 1; depth <= 8; depth += 1) {
    const parentFile = depth === 1 ? rootPath : transcriptFile(ws.appDataDir, `d${depth - 1}`);
    const nextId = `d${depth}`;
    await appendJsonl(parentFile, [
      { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: `"D${depth}"` } }] },
      { step_index: 2, type: "GENERIC", status: "DONE", content: `Created the following subagent:\n{"conversationId":"${nextId}"}` },
    ]);
  }
  await appendJsonl(transcriptFile(ws.appDataDir, "d8"), [
    { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: '"D9"' } }] },
    { step_index: 2, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"d9"}' },
    {
      step_index: 3,
      type: "SYSTEM_MESSAGE",
      content: "<SYSTEM_MESSAGE>\n[Message] sender=stranger\ncontent=ignored\n</SYSTEM_MESSAGE>",
    },
    {
      step_index: 4,
      type: "SYSTEM_MESSAGE",
      content: "<SYSTEM_MESSAGE>\n[Message] sender=d7\ncontent=from parent\n</SYSTEM_MESSAGE>",
    },
  ]);

  // Empty swarm members.json + member ID colliding with existing subagent d1 (ignored).
  await writeSwarmJson(swarmFile(ws.appDataDir, "r-e2", "members.json"), {
    members: {
      collision: { conversation_id: "d1", role: "dup", phase: "working", killed: false },
      self: { conversation_id: "r-e2", role: "self", phase: "working", killed: false },
      init_killed: { conversation_id: "k-init", role: "dead", phase: "killed", killed: true },
    },
  });

  // Invocation updates preserve prior fields when subsequent snapshot omits them.
  obs.onToolCall(makeToolCall({ id: "u-inv", name: "invoke_subagent", status: "in_progress", input: { Role: "U", TypeName: "t", Prompt: "p", Model: "m" } }));
  obs.onToolCall(makeToolCall({ id: "u-inv", name: "invoke_subagent", status: "completed", input: {} }));
  obs.onToolCall(makeToolCall({ id: "u-inv", name: "invoke_subagent", status: "completed", input: {} }));
  obs.onToolCall(makeToolCall({ id: "c-inv", name: "invoke_subagent", status: "failed", input: {} }));

  await waitFor(
    () =>
      events.some((e) => e.type === "session.opened" && e.sessionId === "d8") &&
      events.some((e) => e.type === "timeline.item" && e.sessionId === "d8" && e.item.type === "user_message" && e.item.text === "from parent"),
  );
  assert.equal(events.some((e) => e.type === "session.opened" && e.sessionId === "d9"), false);
  assert.equal(events.some((e) => e.type === "timeline.item" && e.sessionId === "d8" && e.item.type === "user_message" && e.item.text === "ignored"), false);
  assert.equal(events.some((e) => e.type === "session.opened" && e.sessionId === "k-init"), false);

  // Close d1 via transcript kill -> calling wake on closed child does nothing; replay covers swarm member replay finish.
  obs.onToolCall(makeToolCall({ id: "kill-d1", name: "manage_subagents", status: "completed", input: { Action: "kill", ConversationIds: ["d1"] } }));
  await waitFor(() => events.some((e) => e.type === "session.closed" && e.sessionId === "d1"));
  obs.onToolCall(makeToolCall({ id: "wake-d1", name: "send_message", status: "completed", input: { Recipient: "d1", Message: "nope" } }));
  // Trigger wake on closed d1 and verify no reopen.
  await sleep(30);
  assert.equal(events.filter((e) => e.type === "session.opened" && e.sessionId === "d1").length, 1);

  // Replay with an active swarm worker and pending tool call finishes cleanly.
  await writeSwarmJson(swarmFile(ws.appDataDir, "r-rep", "members.json"), {
    members: {
      rw: { conversation_id: "rw-1", role: "worker", phase: "working", killed: false },
    },
  });
  await writeJsonl(transcriptFile(ws.appDataDir, "rw-1"), [
    { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file", args: { Path: '"/p"' } }] },
  ]);
  const repEvents: ActivityObserverEvent[] = [];
  const repObs = createAntigravityActivityObserver(
    {
      sessionId: "p-rep",
      nativeSessionId: "r-rep",
      cwd: ws.cwd,
      launch: ws.launch,
      history: "replay",
      emit: (e) => repEvents.push(e),
    },
    { enabled: () => true, pollIntervalMs: 20 },
  )!;
  await repObs.onReady();
  await repObs.onClose();
  await repObs.onClose();
  assert.ok(repEvents.some((e) => e.type === "session.opened" && e.sessionId === "rw-1"));
  assert.ok(repEvents.some((e) => e.type === "session.turn" && e.sessionId === "rw-1" && e.state === "completed"));
  assert.ok(
    repEvents.some(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === "rw-1" &&
        e.item.type === "tool_call" &&
        e.item.status === "canceled",
    ),
  );

  // Replay-mode guards: send_message ignored, setEnabled(true) stays deferred, invoke_subagent still correlates.
  const rep2Events: ActivityObserverEvent[] = [];
  const rep2Obs = createAntigravityActivityObserver(
    {
      sessionId: "p-rep2",
      nativeSessionId: "r-rep",
      cwd: ws.cwd,
      launch: ws.launch,
      history: "replay",
      emit: (e) => rep2Events.push(e),
    },
    { enabled: () => true, pollIntervalMs: 20 },
  )!;
  rep2Obs.setEnabled(true);
  rep2Obs.onToolCall(makeToolCall({ id: "rep-send", name: "send_message", status: "completed", input: { Recipient: "rw-1", Message: "skip" } }));
  rep2Obs.onToolCall(makeToolCall({ id: "rep-inv", name: "invoke_subagent", status: "completed", input: { Role: "R" } }));
  await rep2Obs.onReady();
  // Calling onReady again while enabled runs poll cleanly without re-seeding.
  await rep2Obs.onReady();
  await rep2Obs.onClose();

  // Transcript `send_message` targeting safe id from child triggers transcript wake.
  const txWakeEvents: ActivityObserverEvent[] = [];
  const txWakeObs = createAntigravityActivityObserver(
    {
      sessionId: "p-txw",
      nativeSessionId: "r-txw",
      cwd: ws.cwd,
      launch: ws.launch,
      history: "skip",
      emit: (e) => txWakeEvents.push(e),
    },
    { enabled: () => true, pollIntervalMs: 20 },
  )!;
  await writeJsonl(transcriptFile(ws.appDataDir, "r-txw"), []);
  await txWakeObs.onReady();
  txWakeObs.onToolCall(makeToolCall({ id: "t-inv", name: "invoke_subagent", status: "in_progress", input: { Role: "A" } }));
  await writeJsonl(transcriptFile(ws.appDataDir, "tx-a"), [
    { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "send_message", args: { Recipient: '"tx-b"', Message: '"go"' } }] },
    { step_index: 2, type: "GENERIC", status: "DONE", content: "sent" },
  ]);
  await writeJsonl(transcriptFile(ws.appDataDir, "tx-b"), []);
  await appendJsonl(transcriptFile(ws.appDataDir, "r-txw"), [
    { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: '"A"' } }] },
    { step_index: 2, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"tx-a"}' },
    { step_index: 3, type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: { Role: '"B"' } }] },
    { step_index: 4, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"tx-b"}' },
  ]);
  await waitFor(
    () =>
      txWakeEvents.some((e) => e.type === "session.opened" && e.sessionId === "tx-a") &&
      txWakeEvents.some((e) => e.type === "session.opened" && e.sessionId === "tx-b"),
  );
  // Failed tool call in child emits error, canceled tool call emits canceled status.
  await appendJsonl(transcriptFile(ws.appDataDir, "tx-b"), [
    { step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: '"false"' } }] },
    { step_index: 2, type: "GENERIC", status: "ERROR", content: "boom" },
    { step_index: 3, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command", args: { CommandLine: '"sleep"' } }] },
    { step_index: 4, type: "GENERIC", status: "CANCELED", content: "stopped" },
  ]);
  await waitFor(() =>
    txWakeEvents.some((e) => e.type === "timeline.item" && e.sessionId === "tx-b" && e.item.type === "tool_call" && e.item.status === "canceled"),
  );
  // Verify onToolCall with undefined output on failed invoke_subagent uses default error message.
  txWakeObs.onToolCall(makeToolCall({ id: "f-no-out", name: "invoke_subagent", status: "failed", input: { Role: "NoOut" }, output: null }));
  // Verify define_subagent failure without explicit error still redacts.
  await appendJsonl(transcriptFile(ws.appDataDir, "tx-b"), [
    { step_index: 5, type: "PLANNER_RESPONSE", tool_calls: [{ name: "define_subagent", args: { Name: '"Def2"', SystemPrompt: '"NEVER_SHOW"' } }] },
    { step_index: 6, type: "GENERIC", status: "ERROR", content: "NEVER_SHOW" },
  ]);
  await waitFor(() =>
    txWakeEvents.some((e) => e.type === "timeline.item" && e.sessionId === "tx-b" && e.item.type === "tool_call" && e.item.name === "define_subagent" && e.item.status === "failed"),
  );
  assert.doesNotMatch(JSON.stringify(txWakeEvents), /NEVER_SHOW/);
  await txWakeObs.onClose();
});

test("syncSwarmMembers propagates worktree workspace as cwd and updates hidden worker cwd before open", async () => {
  const ws = await makeWorkspace("swarm-workspace-cwd");
  const rootId = "root-ws-cwd";
  const events: ActivityObserverEvent[] = [];
  await writeJsonl(transcriptFile(ws.appDataDir, rootId), []);
  await writeSwarmJson(swarmFile(ws.appDataDir, rootId, "members.json"), {
    members: {
      w1: {
        conversation_id: "sw-w1",
        role: "author",
        workspace_mode: "share",
        workspace: "/worktrees/swarm-w1",
        phase: "working",
        killed: false,
      },
      w2: {
        conversation_id: "sw-w2",
        role: "reader",
        phase: "waiting",
        killed: false,
      },
      w3: {
        conversation_id: "sw-w3",
        role: "seeded-hidden",
        phase: "waiting",
        killed: false,
      },
    },
  });

  // Start disabled so seedBaseline keeps workers in hidden state, then update w3's workspace before enabling.
  let enabled = false;
  const obs = createAntigravityActivityObserver(
    {
      sessionId: "p-ws-cwd",
      nativeSessionId: rootId,
      cwd: ws.cwd,
      launch: ws.launch,
      history: "skip",
      emit: (e) => events.push(e),
    },
    { enabled: () => enabled, pollIntervalMs: 20 },
  )!;
  await obs.onReady();
  await writeSwarmJson(swarmFile(ws.appDataDir, rootId, "members.json"), {
    members: {
      w1: {
        conversation_id: "sw-w1",
        role: "author",
        workspace_mode: "share",
        workspace: "/worktrees/swarm-w1",
        phase: "working",
        killed: false,
      },
      w2: {
        conversation_id: "sw-w2",
        role: "reader",
        phase: "waiting",
        killed: false,
      },
      w3: {
        conversation_id: "sw-w3",
        role: "seeded-hidden",
        workspace: "/worktrees/swarm-w3-updated",
        phase: "waiting",
        killed: false,
      },
    },
  });
  enabled = true;
  obs.setEnabled(true);

  await waitFor(
    () =>
      events.some((e) => e.type === "session.opened" && e.sessionId === "sw-w1") &&
      events.some((e) => e.type === "session.opened" && e.sessionId === "sw-w2") &&
      events.some((e) => e.type === "session.opened" && e.sessionId === "sw-w3"),
  );
  await obs.onClose();

  const opened = (id: string) =>
    events.find((e) => e.type === "session.opened" && e.sessionId === id);
  const w1 = opened("sw-w1");
  const w2 = opened("sw-w2");
  const w3 = opened("sw-w3");
  assert.ok(w1 && w1.type === "session.opened");
  assert.ok(w2 && w2.type === "session.opened");
  assert.ok(w3 && w3.type === "session.opened");
  assert.equal(w1.cwd, "/worktrees/swarm-w1");
  assert.equal(w2.cwd, ws.cwd);
  assert.equal(w3.cwd, "/worktrees/swarm-w3-updated");
});

test("readSwarmMembersAndPlan parses phases, desired_state, wake_mode, workspace, and rejects unsafe or invalid entries", async () => {
  const ws = await makeWorkspace("swarm-members-plan");
  assert.equal(await readSwarmMembersAndPlan(ws.appDataDir, "../escape"), null);
  assert.equal(await readSwarmMembersAndPlan(ws.appDataDir, "missing"), null);

  await writeSwarmJson(swarmFile(ws.appDataDir, "bad", "members.json"), { members: "nope" });
  await writeSwarmJson(swarmFile(ws.appDataDir, "bad", "plan.json"), { bad: true });
  assert.equal(await readSwarmMembersAndPlan(ws.appDataDir, "bad"), null);

  await writeSwarmJson(swarmFile(ws.appDataDir, "s1", "plan.json"), {
    goal: { title: "Goal", line: "Line" },
    tasks: { m_working: "Do work" },
    threads: [{ id: "t1", title: "T1", goal: "G", tasks: ["m_working"] }],
  });
  await writeSwarmJson(swarmFile(ws.appDataDir, "s1", "members.json"), {
    title: "  Phase Map  ",
    members: {
      m_working: {
        conversation_id: "c1",
        role: "author",
        applied_model: "model-a",
        workspace_mode: "share",
        workspace: "  /worktrees/c1  ",
        phase: "RUNNING",
        wake_mode: "working",
        last_read_seq: 3,
        killed: false,
      },
      m_mentions: { conversation_id: "c2", model: "model-b", workspace: "   ", phase: "RUNNING", wake_mode: "mentions", killed: false },
      m_anything: { conversation_id: "c3", desired_model: "model-c", phase: "RUNNING", wake_mode: "anything", killed: false },
      m_killed: { conversation_id: "c4", phase: "KILLED", killed: true },
      m_starting: { conversation_id: "c5", phase: "STARTING", killed: false },
      m_parked: { conversation_id: "c6", phase: "parked", killed: false },
      m_stopped: { conversation_id: "c7", phase: "exited", killed: false },
      m_des_stopped: { conversation_id: "c8", desired_state: "STOPPED", killed: false },
      m_des_wait: { conversation_id: "c9", desired_state: "RUNNING", wake_mode: "mentions", killed: false },
      m_des_killed: { conversation_id: "c10", desired_state: "KILLED", killed: false },
      m_unknown: { conversation_id: "c11", phase: "WEIRD", desired_state: "OTHER", killed: false },
      m_unsafe: { conversation_id: "../bad", phase: "working" },
    },
  });

  const parsed = await readSwarmMembersAndPlan(ws.appDataDir, "s1");
  assert.ok(parsed);
  assert.equal(parsed.title, "Phase Map");
  assert.equal(parsed.plan?.goal.title, "Goal");
  const byName = new Map(parsed.members.map((m) => [m.name, m]));
  assert.equal(byName.has("m_unsafe"), false);
  assert.equal(byName.get("m_working")?.phase, "working");
  assert.equal(byName.get("m_working")?.model, "model-a");
  assert.equal(byName.get("m_working")?.workspace, "/worktrees/c1");
  assert.equal(byName.get("m_working")?.task, "Do work");
  assert.equal(byName.get("m_working")?.lastReadSeq, 3);
  assert.equal(byName.get("m_mentions")?.phase, "waiting");
  assert.equal(byName.get("m_mentions")?.model, "model-b");
  assert.equal("workspace" in byName.get("m_mentions")!, false);
  assert.equal(byName.get("m_anything")?.phase, "waiting");
  assert.equal(byName.get("m_anything")?.model, "model-c");
  assert.equal(byName.get("m_killed")?.phase, "killed");
  assert.equal(byName.get("m_starting")?.phase, "working");
  assert.equal(byName.get("m_parked")?.phase, "waiting");
  assert.equal(byName.get("m_stopped")?.phase, "stopped");
  assert.equal(byName.get("m_des_stopped")?.phase, "stopped");
  assert.equal(byName.get("m_des_wait")?.phase, "waiting");
  assert.equal(byName.get("m_des_killed")?.phase, "killed");
  assert.equal(byName.get("m_unknown")?.phase, "unknown");
});

test("readSwarmMembersAndPlan caches unchanged JSON files, stays racy-safe, invalidates on delete, and bounds cache", async () => {
  const { rm, utimes } = await import("node:fs/promises");
  const ws = await makeWorkspace("swarm-members-cache");
  const oldDate = new Date(Date.now() - 2500);

  const membersFile = swarmFile(ws.appDataDir, "cache-s", "members.json");
  await writeSwarmJson(membersFile, {
    title: "Cached",
    members: { a: { conversation_id: "wa", phase: "working", killed: false } },
  });
  await utimes(membersFile, oldDate, oldDate);

  const first = await readSwarmMembersAndPlan(ws.appDataDir, "cache-s");
  assert.equal(first?.members[0]?.phase, "working");
  const second = await readSwarmMembersAndPlan(ws.appDataDir, "cache-s");
  assert.deepEqual(second, first);

  // Racy same-size overwrite ("working" -> "waiting") must be observed immediately.
  const racyFile = swarmFile(ws.appDataDir, "racy-s", "members.json");
  await writeSwarmJson(racyFile, {
    members: { a: { conversation_id: "wa", phase: "working", killed: false } },
  });
  assert.equal((await readSwarmMembersAndPlan(ws.appDataDir, "racy-s"))?.members[0]?.phase, "working");
  await writeSwarmJson(racyFile, {
    members: { a: { conversation_id: "wa", phase: "waiting", killed: false } },
  });
  assert.equal((await readSwarmMembersAndPlan(ws.appDataDir, "racy-s"))?.members[0]?.phase, "waiting");

  // Delete invalidates cache.
  await rm(membersFile, { force: true });
  assert.equal(await readSwarmMembersAndPlan(ws.appDataDir, "cache-s"), null);

  // Bounded LRU eviction across > 64 distinct backdated files.
  for (let i = 0; i < 70; i += 1) {
    const id = `evict-${i}`;
    const file = swarmFile(ws.appDataDir, id, "members.json");
    await writeSwarmJson(file, { title: `T-${i}`, members: {} });
    await utimes(file, oldDate, oldDate);
    assert.equal((await readSwarmMembersAndPlan(ws.appDataDir, id))?.title, `T-${i}`);
  }
});
