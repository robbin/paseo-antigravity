import { open } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { SwarmMember, SwarmMemberPhase, SwarmPlan } from "../shared/swarm";
import { isSafeSessionId, trimmedString } from "./subagent-transcript";

const MAX_JSON_BYTES = 2 * 1024 * 1024;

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
  let handle;
  try {
    handle = await open(filePath, "r");
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_JSON_BYTES) return null;
    const raw = await handle.readFile({ encoding: "utf8" });
    return { data: JSON.parse(raw), mtimeMs: info.mtimeMs };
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
