import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { SwarmWatchEvent } from "../shared/swarm";
import { swarmWatch } from "../shared/swarm";
import { SessionRegistry } from "../server/session-registry";
import { MAX_BOARD_POSTS, readSwarmBoardState, type SwarmStateCache } from "../server/swarm-state";
import {
  createSwarmWatchHandler,
  decodeNativeSessionId,
  isOwnedProviderId,
} from "../server/swarm-subscription";

const TMP_ROOT = path.resolve(process.cwd(), ".tmp", "test-swarm-board");

async function writeFileEnsured(filePath: string, content: string) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

function swarmPath(appDataDir: string, sessionId: string, filename: string) {
  return path.join(appDataDir, "brain", sessionId, ".system_generated", "swarm", filename);
}

function transcriptPath(appDataDir: string, sessionId: string) {
  return path.join(appDataDir, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail("Timed out waiting for condition");
}

function fakeContext(
  agentImpl: () => Promise<unknown>,
  events: SwarmWatchEvent[],
  signal: AbortSignal,
  pushError = false,
): PluginSubscriptionContext<SwarmWatchEvent> {
  return {
    signal,
    push: async (event) => {
      if (pushError) throw new Error("closed");
      events.push(event);
    },
    paseo: {
      agents: {
        ref: () => ({
          refresh: agentImpl,
        }),
      },
    } as unknown as PluginSubscriptionContext<SwarmWatchEvent>["paseo"],
  };
}

test.after(async () => {
  await rm(TMP_ROOT, { recursive: true, force: true });
});

test("swarmWatch contract exports expected name and validates payloads", () => {
  assert.equal(swarmWatch.name, "antigravity.swarm.watch");
  assert.deepEqual(swarmWatch.input.parse({ agentId: "agent-1" }), { agentId: "agent-1" });
  assert.throws(() => swarmWatch.input.parse({ agentId: "" }));
  assert.deepEqual(swarmWatch.event.parse({ status: "disabled" }), { status: "disabled" });
  assert.deepEqual(swarmWatch.event.parse({ status: "inactive" }), { status: "inactive" });
});

test("readSwarmBoardState rejects unsafe IDs and returns null for missing or empty data", async () => {
  const appDataDir = path.join(TMP_ROOT, "empty");
  assert.equal(await readSwarmBoardState(appDataDir, "../escape"), null);
  assert.equal(await readSwarmBoardState(appDataDir, ""), null);
  assert.equal(await readSwarmBoardState(appDataDir, "missing-session"), null);

  await writeFileEnsured(swarmPath(appDataDir, "empty-obj", "members.json"), "{}");
  assert.equal(await readSwarmBoardState(appDataDir, "empty-obj"), null);
});

test("readSwarmBoardState parses complete swarm files, strips request_id, clips & truncates board at 200, and extracts teamwork subagents", async () => {
  const appDataDir = path.join(TMP_ROOT, "full");
  const sessionId = "swarm-1";

  await writeFileEnsured(
    swarmPath(appDataDir, sessionId, "swarm.json"),
    JSON.stringify({
      version: 1,
      backend: "local",
      swarm_id: "sw-abc",
      created_at: "2026-12-21T00:00:00Z",
    }),
  );
  await writeFileEnsured(
    swarmPath(appDataDir, sessionId, "plan.json"),
    JSON.stringify({
      goal: { title: "Ship v2", line: "Complete all components" },
      tasks: { workerA: "Implement backend", workerB: "Verify" },
      threads: [{ id: "t1", title: "Backend", goal: "g", tasks: ["workerA"] }],
    }),
  );
  await writeFileEnsured(
    swarmPath(appDataDir, sessionId, "members.json"),
    JSON.stringify({
      title: "Release Swarm",
      members: {
        workerA: {
          conversation_id: "conv-a",
          role: "coder",
          applied_model: "model-x",
          desired_state: "running",
          workspace_mode: "share",
          workspace: "  /worktrees/worker-a  ",
          phase: "working",
          last_read_seq: 10,
          killed: false,
        },
        workerB: {
          conversation_id: "conv-b",
          workspace: "   ",
          phase: "weird-phase",
          killed: false,
          desired_model: "model-y",
        },
        workerDead: {
          conversation_id: "conv-dead",
          phase: "waiting",
          killed: true,
        },
        badMember: {
          conversation_id: "../unsafe",
          phase: "working",
        },
      },
    }),
  );

  const lines: string[] = ["not-json"];
  for (let seq = 1; seq <= MAX_BOARD_POSTS + 15; seq += 1) {
    lines.push(
      JSON.stringify({
        seq,
        agent: seq % 2 === 0 ? "workerA" : "workerB",
        text: seq === MAX_BOARD_POSTS + 15 ? "z".repeat(5000) : `post-${seq}`,
        time: "2026-12-21 10:00:00",
        kind: seq === 1 ? "brief" : undefined,
        request_id: `secret-req-${seq}`,
      }),
    );
  }
  await writeFileEnsured(swarmPath(appDataDir, sessionId, "board.jsonl"), lines.join("\r\n") + "\r\n" + JSON.stringify({ seq: MAX_BOARD_POSTS + 16, agent: "workerA", text: "tail-no-nl", time: "2026-12-21 10:00:01" }));

  await writeFileEnsured(
    transcriptPath(appDataDir, sessionId),
    [
      "malformed",
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { name: "invoke_subagent", args: { Role: '"Scout"', TypeName: '"research"', Prompt: '"Find bugs"' } },
          { name: "invoke_subagent", args: { Role: '"DupWorker"', Prompt: '"Already swarm member"' } },
          { name: "invoke_subagent", args: { Role: '"Killed"', Prompt: '"Kill me"' } },
          { name: 123, args: {} },
        ],
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"sub-1"}' }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"conv-a"}' }),
      JSON.stringify({ step_index: 4, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"sub-2"}' }),
      JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", content: "ignored" }),
      JSON.stringify({ step_index: 6, type: "GENERIC", status: "DONE", content: "extra without pending" }),
      JSON.stringify({ step_index: 7, type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] sender=other\ncontent=Subagent sub-1 has gone idle.\n</SYSTEM_MESSAGE>" }),
      JSON.stringify({ step_index: 8, type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] sender=system\ncontent=not an idle notice\n</SYSTEM_MESSAGE>" }),
      JSON.stringify({ step_index: 9, type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] sender=system\ncontent=Subagent sub-1 has gone idle.\n</SYSTEM_MESSAGE>" }),
      JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", tool_calls: [{ name: "manage_subagents", args: { Action: '"kill"', ConversationIds: '["sub-2"]' } }] }),
      JSON.stringify({ step_index: 11, type: "GENERIC", status: "DONE", content: "killed" }),
    ].join("\n") + "\n",
  );

  const snapshot = await readSwarmBoardState(appDataDir, sessionId);
  assert.ok(snapshot);
  assert.equal(snapshot.swarmId, "sw-abc");
  assert.equal(snapshot.title, "Release Swarm");
  assert.equal(snapshot.backend, "local");
  assert.equal(snapshot.createdAt, "2026-12-21T00:00:00Z");
  assert.equal(snapshot.plan?.goal.title, "Ship v2");
  assert.equal(snapshot.members.length, 3);
  assert.equal(snapshot.members[0]?.phase, "working");
  assert.equal(snapshot.members[0]?.model, "model-x");
  assert.equal(snapshot.members[0]?.workspace, "/worktrees/worker-a");
  assert.equal(snapshot.members[0]?.task, "Implement backend");
  assert.equal(snapshot.members[0]?.lastReadSeq, 10);
  assert.equal(snapshot.members[1]?.phase, "unknown");
  assert.equal(snapshot.members[1]?.model, "model-y");
  assert.equal("workspace" in (snapshot.members[1] as Record<string, unknown>), false);
  assert.equal(snapshot.members[2]?.phase, "killed");
  assert.equal(snapshot.members[2]?.killed, true);

  assert.equal(snapshot.totalBoardCount, MAX_BOARD_POSTS + 16);
  assert.equal(snapshot.boardTruncated, true);
  assert.equal(snapshot.board.length, MAX_BOARD_POSTS);
  assert.equal(snapshot.board[0]?.seq, 17);
  assert.equal(snapshot.board.at(-2)?.seq, MAX_BOARD_POSTS + 15);
  assert.equal(snapshot.board.at(-2)?.text.length, 4096);
  assert.equal(snapshot.board.at(-1)?.text, "tail-no-nl");
  assert.equal("request_id" in (snapshot.board[0] as Record<string, unknown>), false);
  assert.doesNotMatch(JSON.stringify(snapshot), /secret-req-/);

  // conv-a excluded because it is a swarm member.
  assert.deepEqual(snapshot.subagents, [
    { conversationId: "sub-1", role: "Scout", typeName: "research", status: "idle", prompt: "Find bugs" },
    { conversationId: "sub-2", role: "Killed", status: "closed", prompt: "Kill me" },
  ]);

  // Repeated read yields identical JSON (stable mtime-based updatedAt).
  const second = await readSwarmBoardState(appDataDir, sessionId);
  assert.equal(JSON.stringify(second), JSON.stringify(snapshot));
});

test("readSwarmBoardState tolerates malformed files and tracks subagents without swarm dir", async () => {
  const appDataDir = path.join(TMP_ROOT, "partial");
  const sessionId = "solo-teamwork";
  await writeFileEnsured(swarmPath(appDataDir, sessionId, "swarm.json"), "{broken");
  await writeFileEnsured(swarmPath(appDataDir, sessionId, "members.json"), "{broken");
  await writeFileEnsured(swarmPath(appDataDir, sessionId, "plan.json"), "{broken");
  await writeFileEnsured(
    transcriptPath(appDataDir, sessionId),
    [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: '"Helper"', Prompt: '"Help"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        content: 'Created the following subagent:\n{"conversationId":"sub-only"}',
      }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "manage_subagents", args: { Action: '"list"' } }],
      }),
      JSON.stringify({
        step_index: 4,
        type: "GENERIC",
        status: "DONE",
        content: 'You have 1 active subagent(s):\n[{"conversationId":"sub-only","state":"idle"}]',
      }),
      JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "send_message", args: { Recipient: '"sub-only"', Message: '"More"' } }],
      }),
      JSON.stringify({ step_index: 6, type: "GENERIC", status: "DONE", content: "sent" }),
      JSON.stringify({
        step_index: 7,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "manage_subagents", args: { Action: '"kill_all"' } }],
      }),
      JSON.stringify({ step_index: 8, type: "GENERIC", status: "DONE", content: "done" }),
    ].join("\n") + "\n",
  );

  const snapshot = await readSwarmBoardState(appDataDir, sessionId);
  assert.ok(snapshot);
  assert.deepEqual(snapshot.members, []);
  assert.deepEqual(snapshot.board, []);
  assert.deepEqual(snapshot.subagents, [
    { conversationId: "sub-only", role: "Helper", status: "closed", prompt: "Help" },
  ]);

  // Additional minimal snapshots: plan-only, meta-only, waiting/stopped phases, non-idle list entry
  const planOnly = "plan-only";
  await writeFileEnsured(
    swarmPath(appDataDir, planOnly, "plan.json"),
    JSON.stringify({ goal: { title: "G", line: "L" }, tasks: { w1: "t1" }, threads: [] }),
  );
  const pSnap = await readSwarmBoardState(appDataDir, planOnly);
  assert.ok(pSnap && pSnap.plan?.goal.title === "G");

  const metaOnly = "meta-only";
  await writeFileEnsured(
    swarmPath(appDataDir, metaOnly, "swarm.json"),
    JSON.stringify({ backend: "local", swarm_id: "s1" }),
  );
  const mSnap = await readSwarmBoardState(appDataDir, metaOnly);
  assert.ok(mSnap && mSnap.swarmId === "s1");

  const phaseDir = "phases";
  await writeFileEnsured(
    swarmPath(appDataDir, phaseDir, "members.json"),
    JSON.stringify({
      members: {
        w: { conversation_id: "cw", phase: "waiting", killed: false, model: "m-mid" },
        s: { conversation_id: "cs", phase: "stopped", killed: false },
        k: { conversation_id: "ck", phase: "killed", killed: false },
      },
    }),
  );
  const phSnap = await readSwarmBoardState(appDataDir, phaseDir);
  assert.deepEqual(phSnap?.members.map((m) => m.phase), ["waiting", "stopped", "killed"]);
  assert.equal(phSnap?.members[0]?.model, "m-mid");

  // Non-file directory entry at board.jsonl is ignored safely.
  await mkdir(swarmPath(appDataDir, phaseDir, "board.jsonl"), { recursive: true });
  await mkdir(swarmPath(appDataDir, phaseDir, "swarm.json"), { recursive: true });
  assert.ok(await readSwarmBoardState(appDataDir, phaseDir));

  // Extra branches: invalid board post schema, non-idle list entry, unknown send_message target, self-created subagent skipped.
  const edgeId = "edge-state";
  await writeFileEnsured(
    swarmPath(appDataDir, edgeId, "board.jsonl"),
    [JSON.stringify({ seq: -1, agent: "a", text: "bad", time: "t" }), ""].join("\n") + "\n",
  );
  await writeFileEnsured(
    transcriptPath(appDataDir, edgeId),
    [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { name: "invoke_subagent", args: { Role: '"Self"' } },
          { name: "invoke_subagent", args: { Role: '"Live"' } },
          { name: "manage_subagents", args: { Action: '"list"' } },
          { name: "send_message", args: { Recipient: '"missing"', Message: '"hi"' } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: `Created the following subagent:\n{"conversationId":"${edgeId}"}` }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"live-sub"}' }),
      JSON.stringify({ step_index: 4, type: "GENERIC", status: "DONE", content: 'You have 1 active subagent(s):\n[{"conversationId":"live-sub","state":"running"}]' }),
      JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", content: "sent" }),
      JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE", tool_calls: [{ name: "send_message", args: {} }] }),
      JSON.stringify({ step_index: 7, type: "GENERIC", status: "DONE", content: "no recipient" }),
    ].join("\n") + "\n",
  );
  const edgeSnap = await readSwarmBoardState(appDataDir, edgeId);
  assert.ok(edgeSnap);
  assert.equal(edgeSnap.totalBoardCount, 0);
  assert.deepEqual(edgeSnap.subagents, [{ conversationId: "live-sub", role: "Live", status: "running" }]);
});

test("board drops multi-chunk oversized lines and tails, flags byte truncation and caches by stat", async () => {
  const file = swarmPath(TMP_ROOT, "large", "board.jsonl");
  const post = (seq: number) => JSON.stringify({ seq, time: "t", text: "text", agent: "a" });
  const oversized = " ".repeat(8 * 1024 * 1024 + 256 * 1024);
  const options = { cache: {}, strict: true };
  const read = () => readSwarmBoardState(TMP_ROOT, "large", options);
  for (const data of [oversized + post(1) + "\n" + post(2), post(2) + "\n" + oversized + post(1)]) {
    await writeFileEnsured(file, data);
    const result = await read();
    assert.deepEqual(result?.board.map(p => p.seq), [2]);
    assert.equal(result?.boardTruncated, false);
    assert.equal((await read())?.board, result?.board);
  }
  await writeFileEnsured(file, oversized + oversized + post(1) + "\n" + post(3));
  const result = await read();
  assert.deepEqual(result?.board.map(p => p.seq), [3]);
  assert.equal(result?.boardTruncated, true);
  await rm(file);
  assert.equal(await read(), null);
});

const providerId = "better-paseo-antigravity";
const snapshot = {
  members: [], board: [], subagents: [], totalBoardCount: 0, boardTruncated: false, updatedAt: "now",
};

for (const stage of ["refresh", "readState"]) {
  test(`switching off during ${stage} publishes disabled without further activity`, async () => {
    const registry = new SessionRegistry();
    registry.register("live", { providerId, nativeSessionId: "n", cwd: "/", appDataDir: "/dir" });
    let enabled = true;
    let reads = 0;
    const controller = new AbortController();
    const events: SwarmWatchEvent[] = [];
    const handler = createSwarmWatchHandler({
      registry, isEnabled: () => enabled, pollIntervalMs: 10,
      readState: async () => {
        reads++;
        enabled = false;
        return snapshot;
      },
    });
    const running = handler({ agentId: "a" }, fakeContext(async () => {
      if (stage === "refresh") enabled = false;
      return { provider: providerId, runtimeInfo: { sessionId: "live" } };
    }, events, controller.signal));
    await waitFor(() => events.length > 0);
    controller.abort();
    await running;
    assert.deepEqual(events, [{ status: "disabled" }]);
    assert.equal(reads, stage === "refresh" ? 0 : 1);
  });
}

for (const stage of ["refresh", "read"]) {
  test(`off/on during ${stage} aborts the old generation and discards its target, cache and result`, async t => {
    const registry = new SessionRegistry();
    for (const id of ["old", "new"]) registry.register(id, {
      providerId, nativeSessionId: id, cwd: "/", appDataDir: "/dir",
    });
    const controller = new AbortController();
    const events: SwarmWatchEvent[] = [];
    let enabled = true;
    let change!: () => void;
    let unsubscribed = false;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let waiting = false;
    let oldSignal: AbortSignal | undefined;
    let freshCache: unknown;
    let refreshes = 0;
    const ids: string[] = [];
    const handler = createSwarmWatchHandler({
      registry, isEnabled: () => enabled, pollIntervalMs: 10,
      onEnabledChange: listener => { change = listener; return () => { unsubscribed = true; }; },
      readState: async (_dir, id, options) => {
        ids.push(id);
        if (id === "old") {
          oldSignal = options!.signal;
          if (ids.length === 1) {
            Object.assign(options!.cache!, { old: true });
            return snapshot;
          }
          waiting = true;
          await blocked;
          return { ...snapshot, title: "STALE" };
        }
        freshCache ??= options!.cache;
        return snapshot;
      },
    });
    const running = handler({ agentId: "a" }, fakeContext(async () => {
      if (++refreshes === 1) {
        if (stage === "refresh") {
          waiting = true;
          await blocked;
        }
        return { provider: providerId, runtimeInfo: { sessionId: "old" } };
      }
      return { provider: providerId, runtimeInfo: { sessionId: "new" } };
    }, events, controller.signal));
    t.after(async () => { release(); controller.abort(); await running; });
    await waitFor(() => waiting);
    enabled = false;
    change();
    if (stage === "read") assert.equal(oldSignal?.aborted, true);
    enabled = true;
    change();
    // No need to wait for an uncooperative reader/host to finish first.
    await waitFor(() => ids.includes("new"));
    release();
    await sleep(30);
    controller.abort();
    await running;
    assert.equal(unsubscribed, true);
    assert.deepEqual(freshCache, {});
    if (stage === "refresh") assert.ok(!ids.includes("old"));
    assert.deepEqual(events, Array(stage === "read" ? 2 : 1).fill({ status: "active", snapshot }));
  });
}

for (const replace of [false, true]) {
  test(`registry revision during target resolution forces a fresh lookup (replace=${replace})`, async () => {
    const registry = new SessionRegistry();
    registry.setDefaultAppDataDir(providerId, "/default");
    registry.register("live", { providerId, nativeSessionId: "old", cwd: "/", appDataDir: "/default" });
    const controller = new AbortController();
    const events: SwarmWatchEvent[] = [];
    const reads: string[] = [];
    let refreshes = 0;
    const handler = createSwarmWatchHandler({
      registry, isEnabled: () => true, pollIntervalMs: 1000,
      readState: async (_dir, id) => { reads.push(id); return snapshot; },
    });
    const running = handler({ agentId: "a" }, fakeContext(async () => {
      if (++refreshes === 1) {
        registry.unregister("live");
        if (replace) registry.register("replacement", {
          providerId, nativeSessionId: "new", cwd: "/", appDataDir: "/default",
        });
        // The stale host reply can still resolve via default persistence.
        return { provider: providerId, runtimeInfo: { sessionId: "live" },
          persistence: { sessionId: 'plugin:{"data":{"sessionId":"old"}}' } };
      }
      return replace ? { provider: providerId, runtimeInfo: { sessionId: "replacement" } } : null;
    }, events, controller.signal));
    await waitFor(() => events.length > 0);
    controller.abort();
    await running;
    assert.equal(refreshes, 2);
    assert.deepEqual(reads, replace ? ["new"] : []);
    assert.equal(events[0]?.status, replace ? "active" : "inactive");
  });
}

test("mismatched provider and unobservable sessions cannot fall back to local persistence", async () => {
  const registry = new SessionRegistry();
  registry.setDefaultAppDataDir(providerId, "/default");
  registry.register("wrong", { providerId: providerId + "-other", nativeSessionId: "other", appDataDir: "/other", cwd: "/" });
  for (const id of ["wrapped", "remote"]) {
    registry.register(id, { providerId, observable: false, nativeSessionId: id, cwd: "/" });
  }
  for (const id of ["wrong", "wrapped", "remote", "closed"]) {
    if (id === "closed") registry.unregister("wrapped");
    const controller = new AbortController();
    const events: SwarmWatchEvent[] = [];
    let reads = 0;
    const run = createSwarmWatchHandler({
      registry, isEnabled: () => true, readState: async () => { reads++; return null; },
    })({ agentId: "a" }, fakeContext(async () => ({
      provider: providerId, runtimeInfo: { sessionId: id },
      persistence: { metadata: { pluginProviderPersistence: { data: { sessionId: id === "closed" ? "wrapped" : "local" } } } },
    }), events, controller.signal));
    await waitFor(() => events.length > 0);
    controller.abort();
    await run;
    assert.equal(reads, 0);
    assert.deepEqual(events, [{ status: "inactive" }]);
  }
});

test("failed push retries, transient reads preserve active until confirmed missing", async () => {
  const registry = new SessionRegistry();
  registry.register("live", { providerId, nativeSessionId: "n", cwd: "/", appDataDir: "/dir" });
  const controller = new AbortController();
  const events: SwarmWatchEvent[] = [];
  const context = fakeContext(async () => ({ provider: providerId, runtimeInfo: { sessionId: "live" } }), events, controller.signal);
  let pushes = 0;
  let reads = 0;
  const handler = createSwarmWatchHandler({
    registry, isEnabled: () => true, pollIntervalMs: 10,
    readState: async () => {
      reads++;
      if (reads === 3) throw new Error("temporary read failure");
      return reads >= 5 ? null : snapshot;
    },
  });
  const running = handler({ agentId: "a" }, { ...context, push: async event => {
    if (++pushes === 1) throw new Error("retry");
    events.push(event);
  } });
  await waitFor(() => reads >= 5);
  controller.abort();
  await running;
  assert.deepEqual(events.map(e => e.status), ["active", "inactive"]);
  assert.equal(pushes, 3);
});

test("SessionRegistry CRUD and provider/persistence helpers", () => {
  const registry = new SessionRegistry();
  registry.register("s1", {
    nativeSessionId: "n1",
    appDataDir: "/a",
    cwd: "/repo",
    providerId: "better-paseo-antigravity",
  });
  const got = registry.get("s1");
  assert.deepEqual(got, {
    nativeSessionId: "n1",
    appDataDir: "/a",
    cwd: "/repo",
    providerId: "better-paseo-antigravity",
  });
  got!.cwd = "/mutated";
  assert.equal(registry.get("s1")?.cwd, "/repo");
  registry.setDefaultAppDataDir("better-paseo-antigravity", "/default");
  assert.equal(registry.getDefaultAppDataDir("better-paseo-antigravity"), "/default");
  registry.unregister("s1");
  assert.equal(registry.get("s1"), undefined);
  registry.clear();
  assert.equal(registry.getDefaultAppDataDir("better-paseo-antigravity"), undefined);

  assert.equal(isOwnedProviderId("better-paseo-antigravity"), true);
  assert.equal(isOwnedProviderId("better-paseo-antigravity-custom"), true);
  assert.equal(isOwnedProviderId("claude"), false);

  assert.equal(decodeNativeSessionId(null), undefined);
  assert.equal(decodeNativeSessionId({ persistence: null }), undefined);
  assert.equal(decodeNativeSessionId({ persistence: { metadata: {} } }), undefined);
  assert.equal(decodeNativeSessionId({ persistence: { metadata: { pluginProviderPersistence: { data: null } } } }), undefined);
  assert.equal(decodeNativeSessionId({ persistence: { sessionId: "plain-id" } }), undefined);
  assert.equal(
    decodeNativeSessionId({
      persistence: { metadata: { pluginProviderPersistence: { version: 1, data: { sessionId: "nat-1" } } } },
    }),
    "nat-1",
  );
  assert.equal(
    decodeNativeSessionId({
      persistence: { sessionId: 'plugin:{"version":1,"data":{"sessionId":"nat-2"}}' },
    }),
    "nat-2",
  );
  assert.equal(
    decodeNativeSessionId({
      persistence: { sessionId: "plugin:{bad-json" },
    }),
    undefined,
  );
  assert.equal(
    decodeNativeSessionId({
      persistence: { sessionId: 'plugin:{"version":1,"data":{"sessionId":"../bad"}}' },
    }),
    undefined,
  );
});

test("createSwarmWatchHandler handles disabled, foreign provider, missing agent, live registry, persistence fallback, dedup, live toggle, and abort", async () => {
  const registry = new SessionRegistry();
  const appDataDir = path.join(TMP_ROOT, "sub-app");
  await writeFileEnsured(
    swarmPath(appDataDir, "nat-live", "members.json"),
    JSON.stringify({
      title: "Live Swarm",
      members: { a: { conversation_id: "wa", phase: "working", killed: false } },
    }),
  );
  registry.register("sess-live", {
    nativeSessionId: "nat-live",
    appDataDir,
    cwd: TMP_ROOT,
    providerId: "better-paseo-antigravity",
  });
  registry.setDefaultAppDataDir("better-paseo-antigravity-prof", appDataDir);

  // 1) Foreign provider -> inactive
  {
    const controller = new AbortController();
    const events: SwarmWatchEvent[] = [];
    const handler = createSwarmWatchHandler({ registry, isEnabled: () => true, pollIntervalMs: 15 });
    const done = handler(
      { agentId: "a-foreign" },
      fakeContext(async () => ({ provider: "other-provider" }), events, controller.signal),
    );
    await waitFor(() => events.length >= 1);
    controller.abort();
    await done;
    assert.deepEqual(events, [{ status: "inactive" }]);
  }

  // 2) Refresh throws -> inactive
  {
    const controller = new AbortController();
    const events: SwarmWatchEvent[] = [];
    const handler = createSwarmWatchHandler({ registry, isEnabled: () => true, pollIntervalMs: 15 });
    const done = handler(
      { agentId: "a-err" },
      fakeContext(async () => {
        throw new Error("boom");
      }, events, controller.signal),
    );
    await waitFor(() => events.length >= 1);
    controller.abort();
    await done;
    assert.deepEqual(events, [{ status: "inactive" }]);
  }

  // 3) Live registry, diff dedup, live toggle off/on, and abort cleanup
  {
    let enabled = false;
    const controller = new AbortController();
    const events: SwarmWatchEvent[] = [];
    const handler = createSwarmWatchHandler({ registry, isEnabled: () => enabled, pollIntervalMs: 15 });
    const done = handler(
      { agentId: "a-live" },
      fakeContext(
        async () => ({
          provider: "better-paseo-antigravity",
          runtimeInfo: { sessionId: "sess-live" },
        }),
        events,
        controller.signal,
      ),
    );
    await waitFor(() => events.length === 1);
    assert.deepEqual(events[0], { status: "disabled" });

    enabled = true;
    await waitFor(() => events.some((e) => e.status === "active"));
    await sleep(60);
    // Dedup prevents re-pushing identical active snapshot.
    assert.equal(events.filter((e) => e.status === "active").length, 1);

    enabled = false;
    await waitFor(() => events.at(-1)?.status === "disabled");
    controller.abort();
    await done;
  }

  // 4) Persistence fallback + readState error tolerance + push rejection tolerance
  {
    const controller = new AbortController();
    const events: SwarmWatchEvent[] = [];
    const handler = createSwarmWatchHandler({
      registry,
      isEnabled: () => true,
      pollIntervalMs: 15,
      readState: async () => {
        throw new Error("read failed");
      },
    });
    const done = handler(
      { agentId: "a-persist" },
      fakeContext(
        async () => ({
          provider: "better-paseo-antigravity-prof",
          persistence: { sessionId: 'plugin:{"version":1,"data":{"sessionId":"nat-live"}}' },
        }),
        events,
        controller.signal,
      ),
    );
    await waitFor(() => events.length >= 1);
    controller.abort();
    await done;
    assert.deepEqual(events, [{ status: "inactive" }]);
  }

  {
    const controller = new AbortController();
    const handler = createSwarmWatchHandler({ registry, isEnabled: () => true, pollIntervalMs: 15 });
    const done = handler(
      { agentId: "a-push-err" },
      fakeContext(async () => null, [], controller.signal, true),
    );
    await sleep(25);
    controller.abort();
    await done;
  }

  // 5) Never guess the account directory for an unregistered custom provider.
  {
    const controller = new AbortController();
    const events: SwarmWatchEvent[] = [];
    const seen: Array<{ appDataDir: string; nativeSessionId: string }> = [];
    const handler = createSwarmWatchHandler({
      registry,
      isEnabled: () => true,
      pollIntervalMs: 15,
      readState: async (dir, nat) => {
        seen.push({ appDataDir: dir, nativeSessionId: nat });
        return null;
      },
    });
    const done = handler(
      { agentId: "a-env-fallback" },
      fakeContext(
        async () => ({
          provider: "better-paseo-antigravity-unregistered",
          runtimeInfo: { sessionId: "missing-live" },
          persistence: { metadata: { pluginProviderPersistence: { version: 1, data: { sessionId: "nat-env" } } } },
        }),
        events,
        controller.signal,
      ),
    );
    await waitFor(() => events.length >= 1);
    controller.abort();
    await done;
    assert.deepEqual(seen, []);
    assert.equal(events[0]?.status, "inactive");
  }

  // 6) Already-aborted signal returns immediately
  {
    const controller = new AbortController();
    controller.abort();
    const events: SwarmWatchEvent[] = [];
    const handler = createSwarmWatchHandler({ registry, isEnabled: () => true, pollIntervalMs: 15 });
    await handler({ agentId: "a-aborted" }, fakeContext(async () => null, events, controller.signal));
    assert.equal(events.length, 0);
  }
});

test("createSwarmWatchHandler unwraps PaseoAgentRefetchResult { agent, project } envelope", async () => {
  const registry = new SessionRegistry();
  const appDataDir = path.join(TMP_ROOT, "sub-envelope-app");
  await writeFileEnsured(
    swarmPath(appDataDir, "nat-env-live", "members.json"),
    JSON.stringify({
      title: "Envelope Live Swarm",
      members: { a: { conversation_id: "wa", phase: "working", killed: false } },
    }),
  );
  await writeFileEnsured(
    swarmPath(appDataDir, "nat-env-closed", "members.json"),
    JSON.stringify({
      title: "Envelope Closed Swarm",
      members: { b: { conversation_id: "wb", phase: "waiting", killed: false } },
    }),
  );
  registry.register("sess-env-live", {
    nativeSessionId: "nat-env-live",
    appDataDir,
    cwd: TMP_ROOT,
    providerId: "better-paseo-antigravity",
  });
  registry.setDefaultAppDataDir("better-paseo-antigravity", appDataDir);

  // Live runtimeInfo.sessionId inside { agent, project }
  {
    const controller = new AbortController();
    const events: SwarmWatchEvent[] = [];
    const handler = createSwarmWatchHandler({ registry, isEnabled: () => true, pollIntervalMs: 15 });
    const done = handler(
      { agentId: "a-env-live" },
      fakeContext(
        async () => ({
          agent: {
            provider: "better-paseo-antigravity",
            runtimeInfo: { sessionId: "sess-env-live" },
            persistence: null,
          },
          project: null,
        }),
        events,
        controller.signal,
      ),
    );
    await waitFor(() => events.length >= 1);
    controller.abort();
    await done;
    assert.equal(events[0]?.status, "active");
    if (events[0]?.status === "active") {
      assert.equal(events[0].snapshot.title, "Envelope Live Swarm");
    }
  }

  // Closed persistence fallback inside { agent, project }
  {
    const controller = new AbortController();
    const events: SwarmWatchEvent[] = [];
    const handler = createSwarmWatchHandler({ registry, isEnabled: () => true, pollIntervalMs: 15 });
    const done = handler(
      { agentId: "a-env-closed" },
      fakeContext(
        async () => ({
          agent: {
            provider: "better-paseo-antigravity",
            persistence: {
              metadata: { pluginProviderPersistence: { version: 1, data: { sessionId: "nat-env-closed" } } },
            },
          },
          project: null,
        }),
        events,
        controller.signal,
      ),
    );
    await waitFor(() => events.length >= 1);
    controller.abort();
    await done;
    assert.equal(events[0]?.status, "active");
    if (events[0]?.status === "active") {
      assert.equal(events[0].snapshot.title, "Envelope Closed Swarm");
    }
  }
});

test("readSwarmBoardState maps uppercase agy phase, desired_state, and wake_mode values", async () => {
  const appDataDir = path.join(TMP_ROOT, "phase-map-app");
  const sessionId = "phase-map";
  await writeFileEnsured(
    swarmPath(appDataDir, sessionId, "members.json"),
    JSON.stringify({
      title: "Phase Map",
      members: {
        m_working: { conversation_id: "c1", phase: "RUNNING", wake_mode: "working", killed: false },
        m_mentions: { conversation_id: "c2", phase: "RUNNING", wake_mode: "mentions", killed: false },
        m_anything: { conversation_id: "c3", phase: "RUNNING", wake_mode: "anything", killed: false },
        m_killed: { conversation_id: "c4", phase: "KILLED", killed: true },
        m_starting: { conversation_id: "c5", phase: "STARTING", killed: false },
        m_des_stopped: { conversation_id: "c6", desired_state: "STOPPED", killed: false },
        m_des_wait: { conversation_id: "c7", desired_state: "RUNNING", wake_mode: "mentions", killed: false },
        m_des_killed: { conversation_id: "c8", desired_state: "KILLED", killed: false },
        m_unknown: { conversation_id: "c9", phase: "WEIRD", desired_state: "OTHER", killed: false },
      },
    }),
  );

  const snapshot = await readSwarmBoardState(appDataDir, sessionId);
  assert.ok(snapshot);
  const byName = new Map(snapshot.members.map((m) => [m.name, m.phase]));
  assert.equal(byName.get("m_working"), "working");
  assert.equal(byName.get("m_mentions"), "waiting");
  assert.equal(byName.get("m_anything"), "waiting");
  assert.equal(byName.get("m_killed"), "killed");
  assert.equal(byName.get("m_starting"), "working");
  assert.equal(byName.get("m_des_stopped"), "stopped");
  assert.equal(byName.get("m_des_wait"), "waiting");
  assert.equal(byName.get("m_des_killed"), "killed");
  assert.equal(byName.get("m_unknown"), "unknown");
});

test("readSwarmBoardState settles invoke_subagent status via child reply and transcript settlement", async () => {
  const { utimes } = await import("node:fs/promises");
  const appDataDir = path.join(TMP_ROOT, "sub-settle-app");
  const sessionId = "sub-settle";

  const settledChildPath = transcriptPath(appDataDir, "sub-settled");
  await writeFileEnsured(
    settledChildPath,
    [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "send_message", args: { Recipient: `"${sessionId}"` } }],
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: "sent" }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "DONE" }),
    ].join("\n") + "\n",
  );
  const olderTime = new Date("2026-12-21T06:00:00.000Z");
  const newerTime = new Date("2026-12-21T07:00:00.000Z");
  await utimes(settledChildPath, newerTime, newerTime);

  const busyChildPath = transcriptPath(appDataDir, "sub-busy");
  await writeFileEnsured(
    busyChildPath,
    [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "send_message", args: { Recipient: `"${sessionId}"` } },
          { name: "run_command", args: { CommandLine: '"sleep 5"' } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: "sent" }),
    ].join("\n") + "\n",
  );
  await utimes(busyChildPath, olderTime, olderTime);

  await writeFileEnsured(
    transcriptPath(appDataDir, "sub-reopened"),
    JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "DONE" }) + "\n",
  );

  const parentPath = transcriptPath(appDataDir, sessionId);
  await writeFileEnsured(
    parentPath,
    [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { name: "invoke_subagent", args: { Role: '"Settled"' } },
          { name: "invoke_subagent", args: { Role: '"Busy"' } },
          { name: "invoke_subagent", args: { Role: '"Missing"' } },
          { name: "invoke_subagent", args: { Role: '"Reopened"' } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"sub-settled"}' }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"sub-busy"}' }),
      JSON.stringify({ step_index: 4, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"sub-missing"}' }),
      JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", content: 'Created the following subagent:\n{"conversationId":"sub-reopened"}' }),
      JSON.stringify({
        step_index: 6,
        type: "SYSTEM_MESSAGE",
        content: "<SYSTEM_MESSAGE>\n[Message] sender=sub-settled content=done\n</SYSTEM_MESSAGE>",
      }),
      JSON.stringify({
        step_index: 7,
        type: "SYSTEM_MESSAGE",
        content: "<SYSTEM_MESSAGE>\n[Message] sender=sub-busy content=progress\n</SYSTEM_MESSAGE>",
      }),
      JSON.stringify({
        step_index: 8,
        type: "SYSTEM_MESSAGE",
        content: "<SYSTEM_MESSAGE>\n[Message] sender=sub-missing content=done\n</SYSTEM_MESSAGE>",
      }),
      JSON.stringify({
        step_index: 9,
        type: "SYSTEM_MESSAGE",
        content: "<SYSTEM_MESSAGE>\n[Message] sender=sub-reopened content=first\n</SYSTEM_MESSAGE>",
      }),
      JSON.stringify({
        step_index: 10,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "send_message", args: { Recipient: '"sub-reopened"', Message: '"More"' } }],
      }),
      JSON.stringify({ step_index: 11, type: "GENERIC", status: "DONE", content: "sent" }),
    ].join("\n") + "\n",
  );
  await utimes(parentPath, olderTime, olderTime);

  const snapshot = await readSwarmBoardState(appDataDir, sessionId);
  assert.ok(snapshot);
  const byId = new Map(snapshot.subagents.map((s) => [s.conversationId, s.status]));
  assert.equal(byId.get("sub-settled"), "idle");
  assert.equal(byId.get("sub-busy"), "running");
  assert.equal(byId.get("sub-missing"), "idle");
  assert.equal(byId.get("sub-reopened"), "running");
  assert.equal(snapshot.updatedAt, newerTime.toISOString());
});

test("createSwarmWatchHandler backs off foreign providers and recovers if provider becomes owned", async () => {
  const registry = new SessionRegistry();
  const appDataDir = path.join(TMP_ROOT, "foreign-backoff-app");
  await writeFileEnsured(
    swarmPath(appDataDir, "nat-recover", "members.json"),
    JSON.stringify({
      title: "Recovered Swarm",
      members: { a: { conversation_id: "wa", phase: "working", killed: false } },
    }),
  );
  registry.register("sess-recover", {
    nativeSessionId: "nat-recover",
    appDataDir,
    cwd: TMP_ROOT,
    providerId: "better-paseo-antigravity",
  });

  let refreshCount = 0;
  let currentAgent: unknown = { provider: "pi" };
  const controller = new AbortController();
  const events: SwarmWatchEvent[] = [];
  const handler = createSwarmWatchHandler({
    registry,
    isEnabled: () => true,
    pollIntervalMs: 15,
    foreignPollIntervalMs: 150,
    targetRefreshIntervalMs: 30,
  });
  const done = handler(
    { agentId: "a-backoff" },
    fakeContext(
      async () => {
        refreshCount += 1;
        return currentAgent;
      },
      events,
      controller.signal,
    ),
  );

  await waitFor(() => events.length >= 1);
  assert.deepEqual(events, [{ status: "inactive" }]);
  await sleep(90);
  assert.equal(refreshCount, 1);

  currentAgent = {
    provider: "better-paseo-antigravity",
    runtimeInfo: { sessionId: "sess-recover" },
  };
  await waitFor(() => events.some((e) => e.status === "active"));
  controller.abort();
  await done;
  assert.ok(refreshCount >= 2);
  const active = events.find((e) => e.status === "active");
  assert.ok(active && active.status === "active");
  assert.equal(active.snapshot.title, "Recovered Swarm");
});

test("createSwarmWatchHandler refreshes target periodically, survives transient errors, and clears on foreign/missing", async () => {
  const registry = new SessionRegistry();
  const appDataDir = path.join(TMP_ROOT, "refresh-app");
  await writeFileEnsured(
    swarmPath(appDataDir, "nat-v1", "members.json"),
    JSON.stringify({
      title: "Swarm V1",
      members: { a: { conversation_id: "wa", phase: "working", killed: false } },
    }),
  );
  await writeFileEnsured(
    swarmPath(appDataDir, "nat-v2", "members.json"),
    JSON.stringify({
      title: "Swarm V2",
      members: { b: { conversation_id: "wb", phase: "working", killed: false } },
    }),
  );
  registry.register("sess-v1", {
    nativeSessionId: "nat-v1",
    appDataDir,
    cwd: TMP_ROOT,
    providerId: "better-paseo-antigravity",
  });
  registry.register("sess-v2", {
    nativeSessionId: "nat-v2",
    appDataDir,
    cwd: TMP_ROOT,
    providerId: "better-paseo-antigravity",
  });

  // 1) Reopened session switches snapshot, transient throw does not flicker inactive, then foreign clears to inactive.
  {
    let mode: "v1" | "err" | "v2" | "foreign" = "v1";
    let errCalls = 0;
    const controller = new AbortController();
    const events: SwarmWatchEvent[] = [];
    const handler = createSwarmWatchHandler({
      registry,
      isEnabled: () => true,
      pollIntervalMs: 15,
      foreignPollIntervalMs: 80,
      targetRefreshIntervalMs: 35,
    });
    const done = handler(
      { agentId: "a-refresh" },
      fakeContext(
        async () => {
          if (mode === "v1") {
            return { provider: "better-paseo-antigravity", runtimeInfo: { sessionId: "sess-v1" } };
          }
          if (mode === "err") {
            errCalls += 1;
            throw new Error("transient failure");
          }
          if (mode === "v2") {
            return { provider: "better-paseo-antigravity", runtimeInfo: { sessionId: "sess-v2" } };
          }
          return { provider: "codex" };
        },
        events,
        controller.signal,
      ),
    );

    await waitFor(() => events.some((e) => e.status === "active" && e.snapshot.title === "Swarm V1"));

    mode = "err";
    await waitFor(() => errCalls >= 1);
    await sleep(45);
    assert.equal(events.some((e) => e.status === "inactive"), false);

    mode = "v2";
    await waitFor(() => events.some((e) => e.status === "active" && e.snapshot.title === "Swarm V2"));
    assert.equal(events.some((e) => e.status === "inactive"), false);

    mode = "foreign";
    await waitFor(() => events.at(-1)?.status === "inactive");
    controller.abort();
    await done;
  }

  // 2) Missing/non-string provider transitions active target back to inactive.
  {
    let mode: "v1" | "missing" = "v1";
    const controller = new AbortController();
    const events: SwarmWatchEvent[] = [];
    const handler = createSwarmWatchHandler({
      registry,
      isEnabled: () => true,
      pollIntervalMs: 15,
      targetRefreshIntervalMs: 35,
    });
    const done = handler(
      { agentId: "a-missing-later" },
      fakeContext(
        async () =>
          mode === "v1"
            ? { provider: "better-paseo-antigravity", runtimeInfo: { sessionId: "sess-v1" } }
            : { provider: null },
        events,
        controller.signal,
      ),
    );

    await waitFor(() => events.some((e) => e.status === "active" && e.snapshot.title === "Swarm V1"));
    mode = "missing";
    await waitFor(() => events.at(-1)?.status === "inactive");
    controller.abort();
    await done;
  }
});

test("readSwarmBoardState caches root and child transcripts per subscription without mutating cached entries", async () => {
  const { utimes } = await import("node:fs/promises");
  const appDataDir = path.join(TMP_ROOT, "transcript-cache-app");
  const sessionId = "tx-cache";
  const oldDate = new Date(Date.now() - 2500);
  const membersFile = swarmPath(appDataDir, sessionId, "members.json");
  const rootTranscript = transcriptPath(appDataDir, sessionId);
  const childTranscript = transcriptPath(appDataDir, "tx-sub");

  await writeFileEnsured(
    membersFile,
    JSON.stringify({
      title: "Tx Cache Swarm",
      members: { a: { conversation_id: "worker-a", phase: "working", killed: false } },
    }),
  );
  await writeFileEnsured(
    childTranscript,
    JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "done" }) + "\n",
  );
  await utimes(childTranscript, oldDate, oldDate);
  await writeFileEnsured(
    rootTranscript,
    [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: '"Sub"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        content: 'Created the following subagent:\n{"conversationId":"tx-sub"}',
      }),
      JSON.stringify({
        step_index: 3,
        type: "SYSTEM_MESSAGE",
        content: "<SYSTEM_MESSAGE>\n[Message] sender=tx-sub content=done\n</SYSTEM_MESSAGE>",
      }),
    ].join("\n") + "\n",
  );
  await utimes(rootTranscript, oldDate, oldDate);

  const cache: SwarmStateCache = {};
  const first = await readSwarmBoardState(appDataDir, sessionId, { cache });
  assert.ok(first);
  assert.equal(first.subagents.length, 1);
  assert.equal(first.subagents[0]?.status, "idle");
  // Cached raw entry must stay unmutated ("running") while returned clone is settled ("idle").
  assert.equal(cache.transcript?.entries[0]?.status, "running");
  assert.equal(cache.children?.get("tx-sub")?.settled, true);

  // Repeated read hits both root and child transcript caches cleanly.
  const second = await readSwarmBoardState(appDataDir, sessionId, { cache });
  assert.deepEqual(second, first);

  // Adding tx-sub to members.json excludes it without modifying cached root transcript.
  const cachedTranscriptRef = cache.transcript;
  await writeFileEnsured(
    membersFile,
    JSON.stringify({
      title: "Tx Cache Swarm",
      members: {
        a: { conversation_id: "worker-a", phase: "working", killed: false },
        b: { conversation_id: "tx-sub", phase: "waiting", killed: false },
      },
    }),
  );
  const excluded = await readSwarmBoardState(appDataDir, sessionId, { cache });
  assert.ok(excluded);
  assert.deepEqual(excluded.subagents, []);
  assert.equal(cache.transcript, cachedTranscriptRef);

  // Deleting root transcript clears both transcript and child caches cleanly.
  await rm(rootTranscript, { force: true });
  const afterDelete = await readSwarmBoardState(appDataDir, sessionId, { cache });
  assert.ok(afterDelete);
  assert.deepEqual(afterDelete.subagents, []);
  assert.equal(cache.transcript, undefined);
  assert.equal(cache.children?.size, 0);
});

test("readSwarmBoardState invalidates and prunes child transcript cache when child changes or disappears", async () => {
  const { utimes } = await import("node:fs/promises");
  const appDataDir = path.join(TMP_ROOT, "child-cache-app");
  const sessionId = "child-cache";
  const oldDate = new Date(Date.now() - 2500);
  const rootTranscript = transcriptPath(appDataDir, sessionId);
  const childTranscript = transcriptPath(appDataDir, "c-1");

  await writeFileEnsured(
    childTranscript,
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "run_command", args: { CommandLine: '"sleep 5"' } }],
    }) + "\n",
  );
  await utimes(childTranscript, oldDate, oldDate);
  await writeFileEnsured(
    rootTranscript,
    [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: '"Runner"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        content: 'Created the following subagent:\n{"conversationId":"c-1"}',
      }),
      JSON.stringify({
        step_index: 3,
        type: "SYSTEM_MESSAGE",
        content: "<SYSTEM_MESSAGE>\n[Message] sender=c-1 content=progress\n</SYSTEM_MESSAGE>",
      }),
    ].join("\n") + "\n",
  );
  await utimes(rootTranscript, oldDate, oldDate);

  const cache: SwarmStateCache = {};
  const busy = await readSwarmBoardState(appDataDir, sessionId, { cache });
  assert.equal(busy?.subagents[0]?.status, "running");
  assert.equal(cache.children?.get("c-1")?.settled, false);

  // Stale child entry for an ID no longer in receivedReply is pruned.
  cache.children?.set("stale-id", {
    path: "/stale",
    size: 1,
    mtimeMs: 1,
    ctimeMs: 1,
    ino: 1,
    settled: true,
  });
  await writeFileEnsured(
    childTranscript,
    JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "finished now" }) + "\n",
  );
  const settled = await readSwarmBoardState(appDataDir, sessionId, { cache });
  assert.equal(settled?.subagents[0]?.status, "idle");
  assert.equal(cache.children?.has("stale-id"), false);
  assert.equal(cache.children?.get("c-1")?.settled, true);

  // Missing child transcript clears its cache entry and defaults to settled/idle.
  await rm(childTranscript, { force: true });
  const missing = await readSwarmBoardState(appDataDir, sessionId, { cache });
  assert.equal(missing?.subagents[0]?.status, "idle");
  assert.equal(cache.children?.has("c-1"), false);
});
