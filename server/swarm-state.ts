import type { BigIntStats } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type {
  SwarmBoardPost,
  SwarmBoardSnapshot,
  SwarmMember,
  SwarmMemberPhase,
  SwarmPlan,
  SwarmSubagentSummary,
} from "../shared/swarm";
import {
  clippedText,
  decodeTranscriptArgs,
  defaultTranscriptPath,
  extractSystemMessageBody,
  genericToolStatus,
  IDLE_NOTICE_RE,
  isSafeSessionId,
  parseCreatedSubagent,
  parseInvokeSubagentInput,
  parseManagedSubagentsList,
  parseManageSubagentsInput,
  parseRawStep,
  parseRawToolCalls,
  parseSendMessageInput,
  SENDER_RE,
  stripTimestampHeaders,
  SUBAGENT_CREATED_MARKER,
  trimmedString,
  type JsonValue,
} from "./subagent-transcript";

export const MAX_BOARD_POSTS = 200;
const MAX_POST_TEXT_LENGTH = 4096;
const MAX_PROMPT_LENGTH = 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_JSONL_BYTES = 16 * 1024 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_FILE_CACHE_ENTRIES = 64;
const FILE_CACHE_RACY_MS = 50;

interface CachedFileEntry<T> {
  fingerprint: string;
  value: T;
}

interface LoadedFileEntry<T> {
  fingerprint: string;
  mtimeMs: number;
  value: T;
}

interface FileStatMeta {
  fingerprint: string;
  mtimeMs: number;
}

interface CachedBoardPosts {
  board: SwarmBoardPost[];
  totalBoardCount: number;
  boardTruncated: boolean;
  mtimeMs: number;
}

interface CachedRootSubagents {
  entries: SwarmSubagentSummary[];
  receivedReply: string[];
  mtimeMs: number;
}

interface CachedChildSettlement {
  settled: boolean;
  mtimeMs: number;
}

const jsonFileCache = new Map<string, CachedFileEntry<{ data: unknown; mtimeMs: number }>>();
const boardPostsCache = new Map<string, CachedFileEntry<CachedBoardPosts>>();
const rootTranscriptSubagentsCache = new Map<string, CachedFileEntry<CachedRootSubagents>>();
const childSettlementCache = new Map<string, CachedFileEntry<CachedChildSettlement>>();

function fileFingerprint(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function setBoundedCache<T>(
  cache: Map<string, CachedFileEntry<T>>,
  key: string,
  entry: CachedFileEntry<T>,
): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_FILE_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function readWithStatCache<T>(
  cache: Map<string, CachedFileEntry<T>>,
  filePath: string,
  loader: () => Promise<LoadedFileEntry<T> | null>,
): Promise<T | null> {
  const startedAt = Date.now();
  const preInfo = await stat(filePath, { bigint: true }).catch(() => null);
  if (!preInfo || !preInfo.isFile()) {
    cache.delete(filePath);
    return null;
  }
  const preFp = fileFingerprint(preInfo);
  const cached = cache.get(filePath);
  if (cached && cached.fingerprint === preFp) {
    cache.delete(filePath);
    cache.set(filePath, cached);
    return cached.value;
  }
  const loaded = await loader();
  if (!loaded) {
    cache.delete(filePath);
    return null;
  }
  if (startedAt - loaded.mtimeMs >= FILE_CACHE_RACY_MS) {
    setBoundedCache(cache, filePath, { fingerprint: loaded.fingerprint, value: loaded.value });
  } else {
    cache.delete(filePath);
  }
  return loaded.value;
}

const swarmMetaSchema = z.object({
  version: z.number().optional(),
  backend: z.string().optional(),
  swarm_id: z.string().optional(),
  created_at: z.string().optional(),
});

const rawSwarmMemberSchema = z.object({
  conversation_id: z.string().min(1),
  role: z.string().optional(),
  desired_state: z.string().optional(),
  desired_model: z.string().optional(),
  applied_model: z.string().optional(),
  workspace_mode: z.string().optional(),
  workspace: z.string().optional(),
  phase: z.string().optional(),
  wake_mode: z.string().optional(),
  killed: z.boolean().optional(),
  last_read_seq: z.number().int().nonnegative().optional(),
  model: z.string().optional(),
});

const rawMembersFileSchema = z.object({
  title: z.string().optional(),
  members: z.record(z.string(), z.unknown()).optional(),
});

const rawPlanSchema = z.object({
  goal: z.object({ title: z.string(), line: z.string() }),
  tasks: z.record(z.string(), z.string()),
  threads: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      goal: z.string(),
      tasks: z.array(z.string()),
    }),
  ),
});

const rawBoardPostSchema = z.object({
  seq: z.number().int().nonnegative(),
  agent: z.string(),
  text: z.string(),
  time: z.string(),
  kind: z.string().optional(),
});

function swarmDir(appDataDir: string, nativeSessionId: string): string {
  return path.join(appDataDir, "brain", nativeSessionId, ".system_generated", "swarm");
}

function phaseFromWakeMode(rawWakeMode: string | undefined): SwarmMemberPhase {
  const wakeMode = rawWakeMode?.trim().toLowerCase();
  return wakeMode === "mentions" || wakeMode === "anything" ? "waiting" : "working";
}

function normalizePhase(
  rawPhase: string | undefined,
  rawDesiredState: string | undefined,
  rawWakeMode: string | undefined,
  killed: boolean,
): SwarmMemberPhase {
  if (killed) return "killed";
  const phase = rawPhase?.trim().toLowerCase();
  switch (phase) {
    case "working":
      return "working";
    case "waiting":
    case "parked":
    case "idle":
      return "waiting";
    case "stopped":
    case "exited":
    case "closed":
      return "stopped";
    case "killed":
      return "killed";
    case "running":
    case "starting":
      return phaseFromWakeMode(rawWakeMode);
  }
  const desiredState = rawDesiredState?.trim().toLowerCase();
  switch (desiredState) {
    case "killed":
      return "killed";
    case "stopped":
      return "stopped";
    case "running":
      return phaseFromWakeMode(rawWakeMode);
    default:
      return "unknown";
  }
}

async function readJsonFile(
  filePath: string,
): Promise<{ data: unknown; mtimeMs: number } | null> {
  return readWithStatCache(jsonFileCache, filePath, async () => {
    let handle;
    try {
      handle = await open(filePath, "r");
      const info = await handle.stat({ bigint: true });
      if (!info.isFile() || info.size > BigInt(MAX_JSON_BYTES)) return null;
      const raw = await handle.readFile({ encoding: "utf8" });
      const mtimeMs = Number(info.mtimeMs);
      return {
        fingerprint: fileFingerprint(info),
        mtimeMs,
        value: { data: JSON.parse(raw), mtimeMs },
      };
    } catch {
      return null;
    } finally {
      await handle?.close();
    }
  });
}

async function visitJsonlLines(
  filePath: string,
  onLine: (line: string) => void,
): Promise<FileStatMeta | null> {
  let handle;
  try {
    handle = await open(filePath, "r");
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) return null;
    const fileSize = Number(info.size);
    let offset = fileSize > MAX_JSONL_BYTES ? fileSize - MAX_JSONL_BYTES : 0;
    const skippingPartialFirstLine = offset > 0;
    let skippedFirst = false;
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    while (offset < fileSize) {
      const chunkSize = Math.min(READ_CHUNK_BYTES, fileSize - offset);
      const buffer = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await handle.read(buffer, 0, chunkSize, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;

      const combined =
        pending.length > 0
          ? Buffer.concat([pending, buffer.subarray(0, bytesRead)])
          : buffer.subarray(0, bytesRead);
      const lastNewline = combined.lastIndexOf(0x0a);
      if (lastNewline < 0) {
        pending = combined.length > MAX_LINE_BYTES ? Buffer.alloc(0) : Buffer.from(combined);
        continue;
      }
      pending = Buffer.from(combined.subarray(lastNewline + 1));
      if (pending.length > MAX_LINE_BYTES) pending = Buffer.alloc(0);
      const lines = combined.subarray(0, lastNewline).toString("utf8").split("\n");
      for (const line of lines) {
        if (skippingPartialFirstLine && !skippedFirst) {
          skippedFirst = true;
          continue;
        }
        const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
        if (trimmed.length > 0) onLine(trimmed);
      }
    }
    if (pending.length > 0) {
      const tail = pending.toString("utf8").replace(/\r$/, "").trim();
      if (tail.length > 0 && (!skippingPartialFirstLine || skippedFirst)) onLine(tail);
    }
    return { fingerprint: fileFingerprint(info), mtimeMs: Number(info.mtimeMs) };
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

export interface SwarmMembersAndPlan {
  title?: string;
  plan?: SwarmPlan;
  members: SwarmMember[];
  mtimeMs: number;
}

export async function readSwarmMembersAndPlan(
  appDataDir: string,
  nativeSessionId: string,
): Promise<SwarmMembersAndPlan | null> {
  if (!isSafeSessionId(nativeSessionId)) return null;
  const dir = swarmDir(appDataDir, nativeSessionId);
  const [membersFile, planFile] = await Promise.all([
    readJsonFile(path.join(dir, "members.json")),
    readJsonFile(path.join(dir, "plan.json")),
  ]);
  const parsedPlan = planFile ? rawPlanSchema.safeParse(planFile.data) : null;
  const plan = parsedPlan?.success ? parsedPlan.data : undefined;

  const parsedMembersFile = membersFile ? rawMembersFileSchema.safeParse(membersFile.data) : null;
  if (!parsedMembersFile?.success && !plan) return null;

  const members: SwarmMember[] = [];
  const rawMembers = parsedMembersFile?.success ? (parsedMembersFile.data.members ?? {}) : {};
  for (const [name, entry] of Object.entries(rawMembers)) {
    const parsed = rawSwarmMemberSchema.safeParse(entry);
    if (!parsed.success || !isSafeSessionId(parsed.data.conversation_id)) continue;
    const raw = parsed.data;
    const killed = raw.killed === true;
    const role = trimmedString(raw.role);
    const model =
      trimmedString(raw.applied_model) ??
      trimmedString(raw.model) ??
      trimmedString(raw.desired_model);
    const desiredState = trimmedString(raw.desired_state);
    const workspaceMode = trimmedString(raw.workspace_mode);
    const workspace = trimmedString(raw.workspace);
    const task = trimmedString(plan?.tasks[name]);
    members.push({
      name,
      conversationId: raw.conversation_id,
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      ...(desiredState ? { desiredState } : {}),
      ...(workspaceMode ? { workspaceMode } : {}),
      ...(workspace ? { workspace } : {}),
      phase: normalizePhase(raw.phase, raw.desired_state, raw.wake_mode, killed),
      killed,
      ...(raw.last_read_seq !== undefined ? { lastReadSeq: raw.last_read_seq } : {}),
      ...(task ? { task } : {}),
    });
  }

  const title = parsedMembersFile?.success
    ? trimmedString(parsedMembersFile.data.title)
    : undefined;
  const mtimeMs = Math.max(membersFile?.mtimeMs ?? 0, planFile?.mtimeMs ?? 0);
  return {
    ...(title ? { title } : {}),
    ...(plan ? { plan } : {}),
    members,
    mtimeMs,
  };
}

async function readBoardPosts(
  boardPath: string,
): Promise<{
  board: SwarmBoardPost[];
  totalBoardCount: number;
  boardTruncated: boolean;
  mtimeMs: number | null;
}> {
  const cached = await readWithStatCache(boardPostsCache, boardPath, async () => {
    const board: SwarmBoardPost[] = [];
    let totalBoardCount = 0;

    const meta = await visitJsonlLines(boardPath, (line) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(line);
      } catch {
        return;
      }
      const parsed = rawBoardPostSchema.safeParse(parsedJson);
      if (!parsed.success) return;
      totalBoardCount += 1;
      const kind = trimmedString(parsed.data.kind);
      board.push({
        seq: parsed.data.seq,
        agent: parsed.data.agent,
        text: clippedText(parsed.data.text, MAX_POST_TEXT_LENGTH),
        time: parsed.data.time,
        ...(kind ? { kind } : {}),
      });
      if (board.length > MAX_BOARD_POSTS) {
        board.shift();
      }
    });

    if (!meta) return null;
    return {
      fingerprint: meta.fingerprint,
      mtimeMs: meta.mtimeMs,
      value: {
        board,
        totalBoardCount,
        boardTruncated: totalBoardCount > MAX_BOARD_POSTS,
        mtimeMs: meta.mtimeMs,
      },
    };
  });

  if (!cached) {
    return {
      board: [],
      totalBoardCount: 0,
      boardTruncated: false,
      mtimeMs: null,
    };
  }
  return { ...cached, board: [...cached.board] };
}

interface PendingRootCall {
  name: string;
  args: JsonValue;
}

async function readChildTranscriptSettlement(
  transcriptPath: string,
): Promise<{ settled: boolean; mtimeMs: number | null }> {
  const cached = await readWithStatCache(childSettlementCache, transcriptPath, async () => {
    let sawPlanner = false;
    let lastPlannerHadToolCalls = false;
    let lastPlannerStatus: string | undefined;
    let pendingCalls = 0;

    const meta = await visitJsonlLines(transcriptPath, (line) => {
      const step = parseRawStep(line);
      if (!step) return;
      if (step.type === "PLANNER_RESPONSE") {
        sawPlanner = true;
        const calls = parseRawToolCalls(step);
        lastPlannerHadToolCalls = calls.length > 0;
        pendingCalls = calls.length;
        lastPlannerStatus = typeof step.status === "string" ? step.status : undefined;
        return;
      }
      if (step.type === "GENERIC" && pendingCalls > 0) {
        pendingCalls -= 1;
      }
    });

    if (!meta) return null;
    const settled =
      pendingCalls === 0 &&
      ((sawPlanner && !lastPlannerHadToolCalls) ||
        lastPlannerStatus === "ERROR" ||
        lastPlannerStatus === "CANCELED");
    return {
      fingerprint: meta.fingerprint,
      mtimeMs: meta.mtimeMs,
      value: { settled, mtimeMs: meta.mtimeMs },
    };
  });

  if (!cached) {
    return { settled: true, mtimeMs: null };
  }
  return { ...cached };
}

async function scanRootTranscriptSubagents(
  transcriptPath: string,
  nativeSessionId: string,
): Promise<CachedRootSubagents | null> {
  return readWithStatCache(rootTranscriptSubagentsCache, transcriptPath, async () => {
    const byId = new Map<string, SwarmSubagentSummary>();
    const pending: PendingRootCall[] = [];
    const receivedReply = new Set<string>();

    const meta = await visitJsonlLines(transcriptPath, (line) => {
      const step = parseRawStep(line);
      if (!step) return;
      if (step.type === "PLANNER_RESPONSE") {
        pending.length = 0;
        for (const call of parseRawToolCalls(step)) {
          const name = typeof call.name === "string" ? call.name : "tool";
          pending.push({ name, args: decodeTranscriptArgs(call.args) });
        }
        return;
      }
      if (step.type === "SYSTEM_MESSAGE" && typeof step.content === "string") {
        const sender = SENDER_RE.exec(step.content)?.[1];
        if (!sender) return;
        if (sender === "system") {
          const idleMatch = IDLE_NOTICE_RE.exec(extractSystemMessageBody(step.content));
          if (!idleMatch) return;
          const id = idleMatch[1]!;
          const target = byId.get(id);
          if (target && target.status !== "closed") target.status = "idle";
          receivedReply.delete(id);
          return;
        }
        const target = byId.get(sender);
        if (target && target.status === "running") {
          receivedReply.add(sender);
        }
        return;
      }
      if (step.type !== "GENERIC") return;
      const call = pending.shift();
      if (!call) return;
      const rawContent = typeof step.content === "string" ? stripTimestampHeaders(step.content) : "";
      const status = genericToolStatus(typeof step.status === "string" ? step.status : undefined);
      if (call.name === "invoke_subagent" && rawContent.includes(SUBAGENT_CREATED_MARKER)) {
        const created = parseCreatedSubagent(rawContent);
        if (!created || created.conversationId === nativeSessionId) return;
        const parsed = parseInvokeSubagentInput(call.args);
        const prompt = parsed?.prompt ? clippedText(parsed.prompt, MAX_PROMPT_LENGTH) : undefined;
        receivedReply.delete(created.conversationId);
        byId.set(created.conversationId, {
          conversationId: created.conversationId,
          ...(parsed?.role ? { role: parsed.role } : {}),
          ...(parsed?.typeName ? { typeName: parsed.typeName } : {}),
          status: "running",
          ...(prompt ? { prompt } : {}),
        });
        return;
      }
      if (call.name === "manage_subagents" && status === "completed") {
        const managed = parseManageSubagentsInput(call.args);
        if (managed?.action === "kill" && managed.conversationIds) {
          for (const id of managed.conversationIds) {
            const target = byId.get(id);
            if (target) target.status = "closed";
          }
        } else if (managed?.action === "kill_all") {
          for (const target of byId.values()) target.status = "closed";
        } else if (managed?.action === "list") {
          const list = parseManagedSubagentsList(rawContent);
          for (const entry of list ?? []) {
            const target = byId.get(entry.conversationId);
            if (target && target.status !== "closed" && entry.state === "idle") {
              target.status = "idle";
            }
          }
        }
        return;
      }
      if (call.name === "send_message" && status === "completed") {
        const recipient = parseSendMessageInput(call.args)?.recipient;
        if (!recipient) return;
        receivedReply.delete(recipient);
        const target = byId.get(recipient);
        if (target && target.status === "idle") target.status = "running";
      }
    });

    if (!meta) return null;
    return {
      fingerprint: meta.fingerprint,
      mtimeMs: meta.mtimeMs,
      value: {
        entries: [...byId.values()],
        receivedReply: [...receivedReply],
        mtimeMs: meta.mtimeMs,
      },
    };
  });
}

async function readTranscriptSubagents(
  appDataDir: string,
  nativeSessionId: string,
  excludedIds: Set<string>,
): Promise<{ subagents: SwarmSubagentSummary[]; mtimeMs: number | null }> {
  const transcriptPath = defaultTranscriptPath(appDataDir, nativeSessionId);
  const cached = await scanRootTranscriptSubagents(transcriptPath, nativeSessionId);
  if (!cached) {
    return { subagents: [], mtimeMs: null };
  }

  const byId = new Map<string, SwarmSubagentSummary>();
  for (const entry of cached.entries) {
    if (excludedIds.has(entry.conversationId)) continue;
    byId.set(entry.conversationId, { ...entry });
  }

  let maxMtimeMs = cached.mtimeMs;
  for (const id of cached.receivedReply) {
    const target = byId.get(id);
    if (!target || target.status !== "running") continue;
    const childResult = await readChildTranscriptSettlement(
      defaultTranscriptPath(appDataDir, id),
    );
    if (childResult.settled) target.status = "idle";
    if (childResult.mtimeMs !== null) {
      maxMtimeMs = Math.max(maxMtimeMs, childResult.mtimeMs);
    }
  }

  return { subagents: [...byId.values()], mtimeMs: maxMtimeMs };
}

export async function readSwarmBoardState(
  appDataDir: string,
  nativeSessionId: string,
): Promise<SwarmBoardSnapshot | null> {
  if (!isSafeSessionId(nativeSessionId)) return null;
  const dir = swarmDir(appDataDir, nativeSessionId);

  const [metaFile, membersAndPlan, boardResult] = await Promise.all([
    readJsonFile(path.join(dir, "swarm.json")),
    readSwarmMembersAndPlan(appDataDir, nativeSessionId),
    readBoardPosts(path.join(dir, "board.jsonl")),
  ]);

  const parsedMeta = metaFile ? swarmMetaSchema.safeParse(metaFile.data) : null;
  const meta = parsedMeta?.success ? parsedMeta.data : undefined;

  const memberIds = new Set((membersAndPlan?.members ?? []).map((member) => member.conversationId));
  const { subagents, mtimeMs: transcriptMtimeMs } = await readTranscriptSubagents(
    appDataDir,
    nativeSessionId,
    memberIds,
  );

  const hasSwarmData =
    meta !== undefined ||
    (membersAndPlan !== null &&
      (membersAndPlan.members.length > 0 ||
        membersAndPlan.title !== undefined ||
        membersAndPlan.plan !== undefined)) ||
    boardResult.totalBoardCount > 0;
  if (!hasSwarmData && subagents.length === 0) {
    return null;
  }

  let maxMtimeMs = Math.max(
    metaFile?.mtimeMs ?? 0,
    membersAndPlan?.mtimeMs ?? 0,
    boardResult.mtimeMs ?? 0,
    subagents.length > 0 ? (transcriptMtimeMs ?? 0) : 0,
  );
  if (maxMtimeMs <= 0) {
    // Fallback if a filesystem omits mtimes.
    const dirInfo = await stat(dir).catch(() => null);
    maxMtimeMs = dirInfo?.mtimeMs ?? 0;
  }

  const swarmId = trimmedString(meta?.swarm_id);
  const backend = trimmedString(meta?.backend);
  const createdAt = trimmedString(meta?.created_at);

  return {
    ...(swarmId ? { swarmId } : {}),
    ...(membersAndPlan?.title ? { title: membersAndPlan.title } : {}),
    ...(backend ? { backend } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(membersAndPlan?.plan ? { plan: membersAndPlan.plan } : {}),
    members: membersAndPlan?.members ?? [],
    board: boardResult.board,
    totalBoardCount: boardResult.totalBoardCount,
    boardTruncated: boardResult.boardTruncated,
    subagents,
    updatedAt: new Date(maxMtimeMs).toISOString(),
  };
}
