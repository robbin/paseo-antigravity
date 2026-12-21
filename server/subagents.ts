import type { AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import type { ProviderLaunch, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import {
  type AntigravityInvokeSubagentInput,
  buildSubAgentDetail,
  buildToolCallItem,
  type CreatedSubagentRecord,
  decodeTranscriptArgs,
  defaultTranscriptPath,
  extractSystemMessageBody,
  extractUserInputText,
  fileUriToLocalPath,
  genericToolStatus,
  IDLE_NOTICE_RE,
  isIdleFollowUpStep,
  isNonBlankString,
  isSafeSessionId,
  JsonlFileReader,
  type JsonValue,
  mapTranscriptToolDetail,
  messageTimestamp,
  omitToolCallPayload,
  parseCreatedSubagent,
  parseInvokeSubagentInput,
  parseIsoTimestamp,
  parseManagedSubagentsList,
  parseManageSubagentsInput,
  parseRawStep,
  parseRawToolCalls,
  parseSendMessageInput,
  type RawTranscriptStep,
  type RawTranscriptToolCall,
  resolveAntigravityAppDataDir,
  resolveChildTranscriptPath,
  SENDER_RE,
  stepCompletedTimestamp,
  stripTimestampHeaders,
  SUBAGENT_CREATED_MARKER,
  trimmedString,
} from "./subagent-transcript";
import { readSwarmMembersAndPlan } from "./swarm-state";
import { mapUpdateStepsTodo } from "./tool-calls";

export { resolveAntigravityAppDataDir } from "./subagent-transcript";

const DEFAULT_POLL_INTERVAL_MS = 250;
const UNMATCHED_INVOKE_GRACE_MS = 10_000;
const SWARM_ACTIVITY_GRACE_MS = 10_000;
const MAX_CHILD_EMITTED_BYTES = 2 * 1024 * 1024;
const MAX_CHILD_ITEMS = 200;
const MAX_SUBAGENT_DEPTH = 8;

const SWARM_TOOL_NAMES = new Set(["swarm", "post_message", "swarm_wait", "read_board"]);

export type ActivityObserverEvent =
  | {
      type: "session.opened";
      sessionId: string;
      parentSessionId: string;
      toolCallId?: string;
      capabilities: readonly string[];
      restoration: "parent";
      title?: string;
      description?: string;
      cwd: string;
    }
  | {
      type: "timeline.item";
      sessionId: string;
      item: ProviderTimelineItem;
      timestamp?: string;
    }
  | {
      type: "session.turn";
      sessionId: string;
      turnId: string;
      state: "started" | "completed" | "canceled" | "failed";
      error?: { message: string };
    }
  | {
      type: "session.closed";
      sessionId: string;
    };

export interface ActivityObserverContext {
  sessionId: string;
  nativeSessionId: string;
  cwd: string;
  launch?: ProviderLaunch;
  wrap?: readonly [string, ...string[]];
  history: "replay" | "skip";
  emit: (event: ActivityObserverEvent) => void;
}

export interface ActivityObserverOptions {
  enabled: () => boolean;
  pollIntervalMs?: number;
}

export interface ActivityObserver {
  onToolCall(call: AcpToolCallSnapshot): void;
  onTurnEnd(outcome: { turnId: string; state: "completed" | "failed" | "canceled" }): void;
  onReady(): Promise<void>;
  onClose(): Promise<void>;
  setEnabled(enabled: boolean): void;
}

function canHaveSubagents(owner: TranscriptOwnerState): boolean {
  return owner.depth < MAX_SUBAGENT_DEPTH;
}

interface PendingTranscriptToolCall {
  callId: string;
  name: string;
  args: JsonValue;
  isInvokeSubagent: boolean;
  todoItem: Extract<ProviderTimelineItem, { type: "todo" }> | null;
  emittedRunning: boolean;
}

interface AcpInvokeInvocation {
  toolCallId: string;
  rawName: string;
  role?: string;
  typeName?: string;
  prompt?: string;
  model?: string;
  status: "running" | "completed" | "canceled" | "failed";
  error: JsonValue | null;
  matchedChildId: string | null;
  finishedAt: number | null;
}

interface TranscriptOwnerState {
  id: string;
  transcriptPath: string;
  reader: JsonlFileReader;
  pendingToolCalls: PendingTranscriptToolCall[];
  fallbackStepIndex: number;
  depth: number;
}

interface RunningTurnState {
  phase: "running";
  wakeTimestamp: number | null;
  sawPlannerResponse: boolean;
  lastPlannerHadToolCalls: boolean;
  parentReceivedMessage: boolean;
  lastPlannerStatus?: string;
  lastError?: string;
}

type ChildLifecycle =
  | { phase: "hidden" }
  | { phase: "idle" }
  | RunningTurnState
  | { phase: "closed" };

interface ChildState extends TranscriptOwnerState {
  kind: "subagent" | "swarm";
  swarmName?: string;
  parentId: string;
  toolCallId: string | null;
  role?: string;
  typeName?: string;
  prompt?: string;
  cwd: string;
  lifecycle: ChildLifecycle;
  turnNumber: number;
  lifecycleRevision: number;
  emittedItemIds: Set<string>;
  emittedBytes: number;
}

interface StepContext {
  owner: TranscriptOwnerState;
  childOwner: ChildState | null;
  step: RawTranscriptStep;
  stepIndex: number;
  stepStatus: string | undefined;
  timestamp: string | undefined;
  emit: boolean;
}

interface InvocationDescriptor {
  role?: string;
  typeName?: string;
  prompt?: string;
}

function toolSnapshotStatus(
  status: AcpToolCallSnapshot["status"],
): "running" | "completed" | "failed" {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return "running";
}

function invokeMatchScore(candidate: InvocationDescriptor, args: InvocationDescriptor): number {
  if (args.role && candidate.role && candidate.role !== args.role) return 0;
  if (args.typeName && candidate.typeName && candidate.typeName !== args.typeName) return 0;
  if (args.prompt && candidate.prompt) {
    if (
      args.prompt !== candidate.prompt &&
      !args.prompt.startsWith(candidate.prompt.slice(0, 64)) &&
      !candidate.prompt.startsWith(args.prompt.slice(0, 64))
    ) {
      return 0;
    }
  }
  let score = 0;
  if (args.prompt && candidate.prompt) {
    score += candidate.prompt === args.prompt ? 8 : 4;
  }
  if (args.role && candidate.role) score += 4;
  if (args.typeName && candidate.typeName) score += 2;
  return score;
}

function plannerTerminalState(lastPlannerStatus?: string): "completed" | "canceled" | "failed" {
  if (lastPlannerStatus === "CANCELED") return "canceled";
  if (lastPlannerStatus === "ERROR") return "failed";
  return "completed";
}

function isOpenChild(child: ChildState): boolean {
  return child.lifecycle.phase === "idle" || child.lifecycle.phase === "running";
}

function isTurnSettled(child: ChildState): boolean {
  return (
    child.lifecycle.phase === "running" &&
    child.lifecycle.sawPlannerResponse &&
    !child.lifecycle.lastPlannerHadToolCalls &&
    child.pendingToolCalls.length === 0
  );
}

function swarmWorkerTitle(name: string, role?: string): string {
  return role && role !== name ? `${name} (${role})` : name;
}

class AntigravityActivityObserver implements ActivityObserver {
  private readonly rootOwner: TranscriptOwnerState;
  private readonly children = new Map<string, ChildState>();
  private readonly childrenByParent = new Map<string, ChildState[]>();
  private readonly acpInvocations = new Map<string, AcpInvokeInvocation>();
  private readonly handledTerminalCalls = new Set<string>();
  private readonly swarmKilledIds = new Set<string>();
  private readonly pollIntervalMs: number;
  private manualEnabled: boolean | null = null;
  private baselineSeeded: boolean;
  private baselinePromise: Promise<void> | null = null;
  private inReplay: boolean;
  private suppressTranscriptWakes = false;
  private closed = false;
  private lastSwarmToolAt: number | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lane: Promise<void> = Promise.resolve();
  private pollQueued = false;

  constructor(
    private readonly context: ActivityObserverContext,
    private readonly appDataDir: string,
    private readonly options: ActivityObserverOptions,
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.inReplay = context.history === "replay";
    this.baselineSeeded = context.history !== "skip";
    const rootTranscriptPath = defaultTranscriptPath(appDataDir, context.nativeSessionId);
    this.rootOwner = {
      id: context.sessionId,
      transcriptPath: rootTranscriptPath,
      reader: new JsonlFileReader(rootTranscriptPath),
      pendingToolCalls: [],
      fallbackStepIndex: 0,
      depth: 0,
    };
    if (context.history === "skip" && this.isEnabled()) {
      this.ensureBaselineQueued();
    }
  }

  private isEnabled(): boolean {
    return this.manualEnabled !== null ? this.manualEnabled : this.options.enabled();
  }

  private isActive(): boolean {
    return !this.closed && this.isEnabled();
  }

  private ensureBaselineQueued(): Promise<void> | null {
    if (this.baselineSeeded) return this.baselinePromise;
    if (!this.baselinePromise) {
      this.baselinePromise = this.enqueue(async () => {
        if (this.baselineSeeded || !this.isEnabled()) return;
        await this.seedBaseline();
        this.baselineSeeded = true;
      }).catch(() => undefined);
    }
    return this.baselinePromise;
  }

  setEnabled(enabled: boolean): void {
    if (this.closed) return;
    this.manualEnabled = enabled === this.options.enabled() ? null : enabled;
    if (!this.isEnabled()) {
      this.stopPollingTimer();
      return;
    }
    if (!this.inReplay) {
      if (!this.baselineSeeded) {
        this.ensureBaselineQueued();
      }
      this.schedulePoll();
      this.syncPollingTimer();
    }
  }

  onToolCall(toolCall: AcpToolCallSnapshot): void {
    if (!this.isActive()) return;
    if (toolCall.name && SWARM_TOOL_NAMES.has(toolCall.name)) {
      this.lastSwarmToolAt = Date.now();
      this.requestPollAfterActivity();
      return;
    }
    if (toolCall.name === "invoke_subagent") {
      this.recordInvokeSubagent(toolCall, toolCall.name);
      return;
    }
    if (this.inReplay || toolCall.status !== "completed") return;
    if (this.handledTerminalCalls.has(toolCall.id)) return;
    if (toolCall.name === "send_message") {
      if (this.handleSendMessage(toolCall.input)) this.handledTerminalCalls.add(toolCall.id);
    } else if (toolCall.name === "manage_subagents") {
      if (this.handleManageSubagents(toolCall.input)) this.handledTerminalCalls.add(toolCall.id);
    }
  }

  onTurnEnd(outcome: { turnId: string; state: "completed" | "failed" | "canceled" }): void {
    if (!this.isActive()) return;
    for (const invocation of this.acpInvocations.values()) {
      if (invocation.status !== "running") continue;
      invocation.status = outcome.state;
      invocation.error = outcome.state === "failed" ? { message: "Turn failed" } : null;
      invocation.finishedAt ??= Date.now();
      this.emitMatchedInvocation(invocation);
    }
    this.requestPollAfterActivity();
  }

  async onReady(): Promise<void> {
    if (this.closed) return;
    if (this.inReplay) {
      this.inReplay = false;
      if (!this.isEnabled()) return;
      await this.enqueue(async () => {
        if (!this.isEnabled()) return;
        this.suppressTranscriptWakes = true;
        try {
          await this.pollAll(true);
        } finally {
          this.suppressTranscriptWakes = false;
        }
      });
      return;
    }
    if (!this.isEnabled()) return;
    const baseline = this.ensureBaselineQueued();
    if (baseline) await baseline;
    await this.enqueue(async () => {
      if (!this.isEnabled()) return;
      await this.pollAll(false);
    });
  }

  async onClose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopPollingTimer();
    await this.lane;
    this.closeChildren(this.rootOwner.id, { allowClosed: true });
  }

  // --- ACP invocation correlation ---

  private recordInvokeSubagent(toolCall: AcpToolCallSnapshot, rawName: string): void {
    const parsed = parseInvokeSubagentInput(toolCall.input);
    const existing = this.acpInvocations.get(toolCall.id);
    const status = toolSnapshotStatus(toolCall.status);
    const error = status === "failed" ? (toolCall.output ?? { message: "Tool failed" }) : null;
    const invocation: AcpInvokeInvocation = {
      toolCallId: toolCall.id,
      rawName,
      role: parsed?.role ?? existing?.role,
      typeName: parsed?.typeName ?? existing?.typeName,
      prompt: parsed?.prompt ?? existing?.prompt,
      model: parsed?.model ?? existing?.model,
      status,
      error,
      matchedChildId: existing?.matchedChildId ?? null,
      finishedAt: status === "running" ? null : (existing?.finishedAt ?? Date.now()),
    };
    this.acpInvocations.set(toolCall.id, invocation);
    this.reconcileAcpInvocation(invocation);
    this.requestPollAfterActivity();
  }

  private reconcileAcpInvocation(invocation: AcpInvokeInvocation): void {
    if (
      invocation.matchedChildId === null &&
      invocation.status !== "failed" &&
      invocation.status !== "canceled"
    ) {
      const child = this.findUnlinkedChild(invocation);
      if (child) {
        invocation.matchedChildId = child.id;
        child.toolCallId = invocation.toolCallId;
      }
    }
    this.emitMatchedInvocation(invocation);
  }

  private findUnlinkedChild(invocation: AcpInvokeInvocation): ChildState | null {
    let best: ChildState | null = null;
    let bestScore = 0;
    for (const child of this.children.values()) {
      if (
        child.kind !== "subagent" ||
        child.lifecycle.phase === "hidden" ||
        child.toolCallId !== null ||
        child.parentId !== this.rootOwner.id
      ) {
        continue;
      }
      const score = invokeMatchScore(invocation, {
        role: child.role,
        typeName: child.typeName,
        prompt: child.prompt,
      });
      if (score > bestScore) {
        best = child;
        bestScore = score;
      }
    }
    return best;
  }

  private claimAcpInvocation(
    childId: string,
    invokeInput: AntigravityInvokeSubagentInput | undefined,
  ): AcpInvokeInvocation | null {
    let best: AcpInvokeInvocation | null = null;
    let bestScore = 0;
    const args = {
      role: invokeInput?.role,
      typeName: invokeInput?.typeName,
      prompt: invokeInput?.prompt,
    };
    for (const candidate of this.acpInvocations.values()) {
      if (candidate.matchedChildId !== null) continue;
      if (candidate.status === "failed" || candidate.status === "canceled") continue;
      const score = invokeMatchScore(candidate, args);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    if (best) best.matchedChildId = childId;
    return best;
  }

  private emitMatchedInvocation(invocation: AcpInvokeInvocation): void {
    if (!invocation.matchedChildId) return;
    const child = this.children.get(invocation.matchedChildId);
    if (child) this.emitParentSubagentToolCall(invocation, child);
  }

  // --- ACP tool-call lifecycle triggers ---

  private handleSendMessage(input: JsonValue): boolean {
    const recipient = parseSendMessageInput(input)?.recipient;
    if (!recipient) return false;
    if (!isSafeSessionId(recipient)) return true;
    this.enqueueWake(recipient);
    return true;
  }

  private enqueueWake(childId: string): void {
    const scheduledRevision = this.children.get(childId)?.lifecycleRevision;
    void this.enqueue(() => this.wakeChild(childId, scheduledRevision));
  }

  private async wakeChild(childId: string, scheduledRevision: number | undefined): Promise<void> {
    if (!this.isEnabled()) return;
    const target = this.children.get(childId);
    let wasHidden = false;
    if (target && target.kind === "subagent" && target.lifecycle.phase === "hidden") {
      wasHidden = true;
      this.openChildAncestors(target);
      if (this.openChild(target)) this.startChildTurn(target);
    }
    const turnBefore = this.children.get(childId)?.turnNumber ?? 0;
    await this.pollAll(false);
    if (!this.isEnabled()) return;
    const child = this.children.get(childId);
    if (!child || child.kind !== "subagent" || child.lifecycle.phase === "closed") return;
    if (child.lifecycle.phase === "hidden") this.openChild(child);
    const unchanged =
      scheduledRevision === undefined
        ? child.turnNumber === turnBefore
        : child.lifecycleRevision === scheduledRevision;
    if (!wasHidden && child.lifecycle.phase === "idle" && unchanged) {
      this.startChildTurn(child);
    }
    await this.pollAll(false);
  }

  private handleManageSubagents(input: JsonValue): boolean {
    const parsed = parseManageSubagentsInput(input);
    if (!parsed) return false;
    if (parsed.action === "kill" && parsed.conversationIds) {
      const ids = parsed.conversationIds;
      this.enqueueAfterPoll(() => {
        for (const id of ids) this.closeChildTree(id);
      });
    } else if (parsed.action === "kill_all") {
      const targets = [...(this.childrenByParent.get(this.rootOwner.id) ?? [])]
        .filter((child) => child.kind === "subagent")
        .map((child) => child.id);
      this.enqueueAfterPoll(() => {
        for (const id of targets) this.closeChildTree(id);
      });
    } else if (parsed.action === "list") {
      this.schedulePoll();
    }
    return true;
  }

  // --- Polling and serialization lane ---

  private requestPollAfterActivity(): void {
    if (this.inReplay || !this.isEnabled()) return;
    this.schedulePoll();
    this.syncPollingTimer();
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const next = this.lane.then(() => (this.closed ? undefined : operation()));
    this.lane = next.catch(() => undefined);
    return next;
  }

  private enqueueAfterPoll(action: () => void): void {
    void this.enqueue(async () => {
      if (!this.isEnabled()) return;
      await this.pollAll(false);
      if (!this.isEnabled()) return;
      action();
      this.syncPollingTimer();
    });
  }

  private schedulePoll(): void {
    if (!this.isActive() || this.inReplay || this.pollQueued) return;
    this.pollQueued = true;
    void this.enqueue(async () => {
      this.pollQueued = false;
      if (!this.isEnabled()) return;
      await this.pollAll(false);
    });
  }

  private syncPollingTimer(): void {
    if (!this.isActive() || this.inReplay) {
      this.stopPollingTimer();
      return;
    }
    const now = Date.now();
    const hasRunningChild = [...this.children.values()].some(
      (child) => child.lifecycle.phase === "running",
    );
    const hasLiveSwarmWorker = [...this.children.values()].some(
      (child) => child.kind === "swarm" && child.lifecycle.phase !== "closed",
    );
    const hasPendingInvoke = [...this.acpInvocations.values()].some(
      (inv) =>
        inv.matchedChildId === null &&
        (inv.finishedAt === null || now - inv.finishedAt < UNMATCHED_INVOKE_GRACE_MS),
    );
    const hasRecentSwarmTool =
      this.lastSwarmToolAt !== null && now - this.lastSwarmToolAt < SWARM_ACTIVITY_GRACE_MS;

    if (hasRunningChild || hasPendingInvoke || hasLiveSwarmWorker || hasRecentSwarmTool) {
      if (!this.pollTimer) {
        this.pollTimer = setInterval(() => {
          if (!this.isEnabled()) {
            this.stopPollingTimer();
            return;
          }
          this.schedulePoll();
        }, this.pollIntervalMs);
        this.pollTimer.unref?.();
      }
    } else {
      this.stopPollingTimer();
    }
  }

  private stopPollingTimer(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async seedBaseline(): Promise<void> {
    const queue: TranscriptOwnerState[] = [this.rootOwner];
    const visited = new Set<string>([this.rootOwner.id]);
    for (let index = 0; index < queue.length; index += 1) {
      const owner = queue[index]!;
      const lines = await owner.reader.readNewLines();
      for (const line of lines) {
        const step = parseRawStep(line);
        if (!step) continue;
        await this.processStep(owner, step, { emit: false });
      }
      for (const child of this.childrenByParent.get(owner.id) ?? []) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        queue.push(child);
      }
    }
    await this.syncSwarmMembers({ emit: false });
    await Promise.all([...this.children.values()].map((child) => child.reader.seekToEnd()));
  }

  private async syncSwarmMembers(options: { emit: boolean }): Promise<boolean> {
    if (this.closed || (options.emit && !this.isEnabled())) return false;
    const state = await readSwarmMembersAndPlan(this.appDataDir, this.context.nativeSessionId);
    if (!state || state.members.length === 0) return false;

    let progressed = false;
    for (const member of state.members) {
      if (options.emit && !this.isActive()) return progressed;
      const workerId = member.conversationId;
      if (workerId === this.context.nativeSessionId || this.swarmKilledIds.has(workerId)) continue;

      let child = this.children.get(workerId);
      if (child && child.kind !== "swarm") continue;

      if (!child) {
        if (member.killed) {
          this.swarmKilledIds.add(workerId);
          continue;
        }
        const transcriptPath = defaultTranscriptPath(this.appDataDir, workerId);
        child = {
          kind: "swarm",
          swarmName: member.name,
          id: workerId,
          parentId: this.rootOwner.id,
          toolCallId: null,
          role: member.role,
          prompt: member.task,
          cwd: member.workspace ?? this.context.cwd,
          transcriptPath,
          reader: new JsonlFileReader(transcriptPath),
          pendingToolCalls: [],
          fallbackStepIndex: 0,
          depth: 1,
          lifecycle: { phase: "hidden" },
          turnNumber: 0,
          lifecycleRevision: 0,
          emittedItemIds: new Set(),
          emittedBytes: 0,
        };
        this.children.set(workerId, child);
        const siblings = this.childrenByParent.get(this.rootOwner.id) ?? [];
        siblings.push(child);
        this.childrenByParent.set(this.rootOwner.id, siblings);
        progressed = true;
      } else {
        child.swarmName = member.name;
        child.role = member.role;
        if (member.task !== undefined) child.prompt = member.task;
        if (member.workspace !== undefined) child.cwd = member.workspace;
      }

      if (!options.emit) continue;

      if (member.killed) {
        this.swarmKilledIds.add(workerId);
        if (isOpenChild(child)) await this.drainChildTranscript(child);
        this.closeChildTree(workerId);
        progressed = true;
        continue;
      }

      if (child.lifecycle.phase === "hidden") {
        if (!this.openChild(child)) continue;
        progressed = true;
        if (member.phase === "working") {
          this.startChildTurn(child);
        } else if (member.phase === "waiting" || member.phase === "stopped") {
          this.emitIdleInitialTurn(child);
        }
        continue;
      }

      if (child.lifecycle.phase === "idle" && member.phase === "working") {
        this.startChildTurn(child);
        progressed = true;
      } else if (
        child.lifecycle.phase === "running" &&
        (member.phase === "waiting" || member.phase === "stopped")
      ) {
        await this.drainChildTranscript(child);
        if (child.lifecycle.phase === "running") {
          this.finishChildTurn(child, "completed");
          progressed = true;
        }
      }
    }
    return progressed;
  }

  private async pollAll(finalizeReplay: boolean): Promise<void> {
    if (!this.isActive()) return;
    if (!this.baselineSeeded) {
      await this.seedBaseline();
      this.baselineSeeded = true;
    }
    await this.syncSwarmMembers({ emit: true });
    let progressed = true;
    while (progressed && this.isActive()) {
      progressed = await this.pollOwnersOnce();
    }

    if (this.isActive()) {
      this.settleChildTurns();
      if (finalizeReplay) this.finishReplayTurns();
    }
    this.syncPollingTimer();
  }

  private async pollOwnersOnce(): Promise<boolean> {
    let progressed = false;
    const owners: TranscriptOwnerState[] = [
      this.rootOwner,
      ...[...this.children.values()].filter(isOpenChild),
    ];
    for (const owner of owners) {
      if (!this.isActive()) return progressed;
      if (!this.isOpenOwner(owner.id)) continue;
      const lines = await owner.reader.readNewLines();
      if (lines.length === 0) continue;
      progressed = true;
      await this.processLines(owner, lines);
    }
    return progressed;
  }

  private async processLines(owner: TranscriptOwnerState, lines: string[]): Promise<void> {
    for (const line of lines) {
      if (!this.isActive() || !this.isOpenOwner(owner.id)) return;
      const step = parseRawStep(line);
      if (step) await this.processStep(owner, step, { emit: true });
    }
  }

  private isOpenOwner(ownerId: string): boolean {
    if (ownerId === this.rootOwner.id) return true;
    const child = this.children.get(ownerId);
    return child !== undefined && isOpenChild(child);
  }

  private settleChildTurns(): void {
    for (const child of this.children.values()) {
      if (!this.isActive()) return;
      if (child.kind === "swarm") continue;
      if (
        child.lifecycle.phase === "running" &&
        child.lifecycle.parentReceivedMessage &&
        isTurnSettled(child)
      ) {
        this.finishChildTurn(child, "completed");
      }
    }
  }

  private finishReplayTurns(): void {
    for (const child of this.children.values()) {
      if (!isOpenChild(child)) continue;
      if (child.pendingToolCalls.length > 0) {
        this.cancelPendingToolCalls(child);
        child.pendingToolCalls.length = 0;
      }
      if (child.lifecycle.phase === "running") {
        this.finishChildTurn(
          child,
          plannerTerminalState(child.lifecycle.lastPlannerStatus),
          child.lifecycle.lastError,
        );
      }
    }
  }

  // --- Transcript step dispatch ---

  private nextStepIndex(owner: TranscriptOwnerState, step: RawTranscriptStep): number {
    if (typeof step.step_index === "number" && Number.isFinite(step.step_index)) {
      owner.fallbackStepIndex = Math.max(owner.fallbackStepIndex, step.step_index + 1);
      return step.step_index;
    }
    const next = owner.fallbackStepIndex;
    owner.fallbackStepIndex += 1;
    return next;
  }

  private async processStep(
    owner: TranscriptOwnerState,
    step: RawTranscriptStep,
    options: { emit: boolean },
  ): Promise<void> {
    const ctx: StepContext = {
      owner,
      childOwner: owner.id === this.rootOwner.id ? null : (this.children.get(owner.id) ?? null),
      step,
      stepIndex: this.nextStepIndex(owner, step),
      stepStatus: typeof step.status === "string" ? step.status : undefined,
      timestamp: typeof step.created_at === "string" ? step.created_at : undefined,
      emit: options.emit,
    };
    switch (step.type) {
      case "USER_INPUT":
        this.processUserInput(ctx);
        return;
      case "SYSTEM_MESSAGE":
        await this.processSystemMessage(ctx);
        return;
      case "ERROR_MESSAGE":
        this.processErrorMessage(ctx);
        return;
      case "PLANNER_RESPONSE":
        this.processPlannerResponse(ctx);
        return;
      case "GENERIC":
        await this.processGenericStep(ctx);
        return;
    }
  }

  private processUserInput({ childOwner, step, stepIndex, timestamp, emit }: StepContext): void {
    if (!childOwner || !emit || typeof step.content !== "string") return;
    const text = extractUserInputText(step.content);
    if (!text) return;
    this.emitChildItem(
      childOwner,
      { type: "user_message", id: `${childOwner.id}:user:${stepIndex}`, text },
      timestamp,
    );
  }

  private async processSystemMessage(ctx: StepContext): Promise<void> {
    const content = ctx.step.content;
    if (typeof content !== "string") return;
    const sender = SENDER_RE.exec(content)?.[1];
    const idleMatch =
      sender === "system" ? IDLE_NOTICE_RE.exec(extractSystemMessageBody(content)) : null;
    if (idleMatch) {
      await this.settleIdleChild(
        idleMatch[1]!,
        ctx.emit,
        messageTimestamp(content) ?? parseIsoTimestamp(ctx.step.created_at),
      );
      return;
    }
    if (!sender || sender === "system") return;
    if (await this.handleSentChildMessage(ctx, sender, content)) return;
    this.handleParentMessage(ctx, sender, content);
  }

  private async settleIdleChild(
    childId: string,
    emit: boolean,
    idleTimestamp: number | null,
  ): Promise<void> {
    const target = this.children.get(childId);
    if (!target || target.kind !== "subagent" || !emit || !isOpenChild(target)) return;
    const crossed = await this.drainChildLines(target, idleTimestamp);
    if (crossed || target.lifecycle.phase !== "running") return;
    if (
      idleTimestamp !== null &&
      target.lifecycle.wakeTimestamp !== null &&
      idleTimestamp < target.lifecycle.wakeTimestamp
    ) {
      return;
    }
    if (target.pendingToolCalls.length > 0) return;
    this.finishChildTurn(
      target,
      plannerTerminalState(target.lifecycle.lastPlannerStatus),
      target.lifecycle.lastError,
    );
  }

  private async handleSentChildMessage(
    ctx: StepContext,
    senderId: string,
    content: string,
  ): Promise<boolean> {
    const { owner, step, emit } = ctx;
    const sentChild = this.children.get(senderId);
    if (
      !sentChild ||
      sentChild.kind !== "subagent" ||
      sentChild.parentId !== owner.id ||
      !isOpenChild(sentChild) ||
      !emit
    ) {
      return false;
    }
    if (sentChild.lifecycle.phase === "running") {
      sentChild.lifecycle.parentReceivedMessage = true;
    }
    await this.drainChildTranscript(sentChild);
    if (isTurnSettled(sentChild)) this.finishChildTurn(sentChild, "completed");
    const waking = this.children.get(owner.id);
    if (waking && waking.kind === "subagent" && waking.lifecycle.phase === "idle") {
      const wakeTimestamp = messageTimestamp(content) ?? parseIsoTimestamp(step.created_at);
      this.startChildTurn(waking, wakeTimestamp);
    }
    return true;
  }

  private isAncestorSender(child: ChildState, senderId: string): boolean {
    let parentId = child.parentId;
    for (;;) {
      if (parentId === this.rootOwner.id) return senderId === this.context.nativeSessionId;
      const parent = this.children.get(parentId);
      if (!parent) return false;
      if (parent.id === senderId) return true;
      parentId = parent.parentId;
    }
  }

  private handleParentMessage(ctx: StepContext, sender: string, content: string): void {
    const { childOwner, step, stepIndex, timestamp, emit } = ctx;
    if (!childOwner || !emit || !this.isAncestorSender(childOwner, sender)) return;
    const wakeTimestamp = messageTimestamp(content) ?? parseIsoTimestamp(step.created_at);
    if (childOwner.kind === "subagent") {
      if (childOwner.lifecycle.phase === "idle") {
        this.startChildTurn(childOwner, wakeTimestamp);
      } else if (childOwner.lifecycle.phase === "running" && wakeTimestamp !== null) {
        childOwner.lifecycle.wakeTimestamp = wakeTimestamp;
      }
    }
    const body = extractSystemMessageBody(content);
    if (!body) return;
    this.emitChildItem(
      childOwner,
      { type: "user_message", id: `${childOwner.id}:user:${stepIndex}`, text: body },
      timestamp,
    );
  }

  private processErrorMessage({ childOwner, stepIndex, step, timestamp, emit }: StepContext): void {
    if (!childOwner || !emit) return;
    const message = trimmedString(step.error) ?? trimmedString(step.content) ?? "Subagent error";
    if (childOwner.lifecycle.phase === "running") {
      childOwner.lifecycle.lastError = message;
    }
    this.emitChildItem(
      childOwner,
      { type: "error", id: `${childOwner.id}:err:${stepIndex}`, message },
      timestamp,
    );
  }

  private processPlannerResponse(ctx: StepContext): void {
    const { childOwner, step, stepIndex, timestamp, emit } = ctx;
    this.flushTrailingToolCalls(ctx);
    const toolCalls = parseRawToolCalls(step);
    this.recordPlannerState(ctx, toolCalls.length > 0);
    for (const [idx, rawCall] of toolCalls.entries()) {
      this.registerPlannerToolCall(ctx, rawCall, idx);
    }
    if (childOwner && emit && isNonBlankString(step.content)) {
      this.emitChildItem(
        childOwner,
        {
          type: "assistant_message",
          id: `${childOwner.id}:msg:${stepIndex}`,
          text: step.content,
        },
        timestamp,
      );
    }
    this.finishFailedPlannerTurn(ctx, toolCalls.length);
  }

  private flushTrailingToolCalls({ owner, childOwner, timestamp, emit }: StepContext): void {
    if (childOwner && emit) {
      for (const pending of owner.pendingToolCalls) {
        if (!pending.emittedRunning) continue;
        this.emitChildItem(
          childOwner,
          buildToolCallItem({
            id: pending.callId,
            name: pending.name,
            status: "completed",
            detail: mapTranscriptToolDetail(pending.name, pending.args),
          }),
          timestamp,
        );
      }
    }
    owner.pendingToolCalls.length = 0;
  }

  private recordPlannerState(ctx: StepContext, hadToolCalls: boolean): void {
    const { childOwner, step, stepStatus, stepIndex, timestamp, emit } = ctx;
    if (!childOwner) return;
    if (childOwner.lifecycle.phase === "running") {
      childOwner.lifecycle.sawPlannerResponse = true;
      childOwner.lifecycle.lastPlannerHadToolCalls = hadToolCalls;
      childOwner.lifecycle.lastPlannerStatus = stepStatus;
      if (isNonBlankString(step.error)) childOwner.lifecycle.lastError = step.error.trim();
    }
    if (emit && isNonBlankString(step.thinking)) {
      this.emitChildItem(
        childOwner,
        {
          type: "reasoning",
          id: `${childOwner.id}:reason:${stepIndex}`,
          text: step.thinking.trim(),
        },
        timestamp,
      );
    }
  }

  private registerPlannerToolCall(
    ctx: StepContext,
    rawCall: RawTranscriptToolCall,
    idx: number,
  ): void {
    const { owner, childOwner, stepIndex, timestamp, emit } = ctx;
    const name = typeof rawCall.name === "string" ? rawCall.name : "tool";
    const args = decodeTranscriptArgs(rawCall.args);
    const callId = `${owner.id}:call:${stepIndex}:${idx}`;
    const todoItem = name === "update_steps" ? mapUpdateStepsTodo(args) : null;
    let emittedRunning = false;
    if (childOwner && emit && !(name === "update_steps" && todoItem)) {
      emittedRunning = this.emitChildItem(
        childOwner,
        buildToolCallItem({
          id: callId,
          name,
          status: "running",
          detail: mapTranscriptToolDetail(name, args),
        }),
        timestamp,
      );
    }
    owner.pendingToolCalls.push({
      callId,
      name,
      args,
      isInvokeSubagent: name === "invoke_subagent",
      todoItem,
      emittedRunning,
    });
  }

  private finishFailedPlannerTurn(ctx: StepContext, toolCallCount: number): void {
    const { childOwner, stepStatus, emit } = ctx;
    if (
      !childOwner ||
      childOwner.kind !== "subagent" ||
      !emit ||
      childOwner.lifecycle.phase !== "running" ||
      toolCallCount > 0
    ) {
      return;
    }
    if (stepStatus === "CANCELED") {
      this.finishChildTurn(childOwner, "canceled", childOwner.lifecycle.lastError);
    } else if (stepStatus === "ERROR") {
      this.finishChildTurn(childOwner, "failed", childOwner.lifecycle.lastError);
    }
  }

  private async processGenericStep(ctx: StepContext): Promise<void> {
    const { owner, childOwner, step, stepStatus, timestamp, emit } = ctx;
    const pending = owner.pendingToolCalls.shift();
    const rawContent = typeof step.content === "string" ? stripTimestampHeaders(step.content) : "";
    const outputText = rawContent.trim().length > 0 ? rawContent : undefined;

    const status = genericToolStatus(stepStatus);
    if (pending?.isInvokeSubagent && rawContent.includes(SUBAGENT_CREATED_MARKER)) {
      const created = parseCreatedSubagent(rawContent);
      if (created) {
        if (
          !this.handleDiscoveredChild(owner, pending, created, { emit, timestamp }) &&
          childOwner &&
          emit
        ) {
          this.emitChildItem(
            childOwner,
            buildToolCallItem({
              id: pending.callId,
              name: pending.name,
              status: "completed",
              detail: {
                type: "plain_text",
                label: pending.name,
                text: `Subagent ${created.conversationId} was not expanded`,
              },
            }),
            timestamp,
          );
        }
        return;
      }
    }
    if (pending?.name === "manage_subagents" && status === "completed") {
      const listTimestamp = stepCompletedTimestamp(step.content, step.created_at);
      await this.applyManageSubagentsResult(owner, pending.args, rawContent, emit, listTimestamp);
    }
    this.scheduleTranscriptSendWake(childOwner, emit, pending, status);
    if (childOwner && emit && pending) {
      this.emitGenericToolResult(childOwner, pending, ctx, outputText);
    }
  }

  private async applyManageSubagentsResult(
    owner: TranscriptOwnerState,
    args: JsonValue,
    rawContent: string,
    emit: boolean,
    listTimestamp: number | null,
  ): Promise<void> {
    const managed = parseManageSubagentsInput(args);
    if (managed?.action === "kill" && managed.conversationIds) {
      for (const targetId of managed.conversationIds) {
        if (emit) {
          const target = this.children.get(targetId);
          if (target) await this.drainChildTree(target);
        }
        this.closeChildTree(targetId);
      }
    } else if (managed?.action === "kill_all") {
      const targets = (this.childrenByParent.get(owner.id) ?? []).filter(
        (child) => child.kind === "subagent",
      );
      if (emit) {
        for (const target of targets) {
          await this.drainChildTree(target);
        }
      }
      for (const target of targets) {
        this.closeChildTree(target.id);
      }
    } else if (managed?.action === "list" && emit) {
      const list = parseManagedSubagentsList(rawContent);
      if (!list) return;
      for (const entry of list) {
        if (entry.state === "idle") {
          await this.settleIdleChild(entry.conversationId, true, listTimestamp);
        }
      }
    }
  }

  private scheduleTranscriptSendWake(
    childOwner: ChildState | null,
    emit: boolean,
    pending: PendingTranscriptToolCall | undefined,
    status: "completed" | "canceled" | "failed",
  ): void {
    if (
      !childOwner ||
      !emit ||
      this.suppressTranscriptWakes ||
      pending?.name !== "send_message" ||
      status !== "completed"
    ) {
      return;
    }
    const recipient = parseSendMessageInput(pending.args)?.recipient;
    if (recipient && isSafeSessionId(recipient)) this.enqueueWake(recipient);
  }

  private emitGenericToolResult(
    childOwner: ChildState,
    pending: PendingTranscriptToolCall,
    { step, stepStatus, timestamp }: StepContext,
    outputText: string | undefined,
  ): void {
    const status = genericToolStatus(stepStatus);
    if (pending.name === "update_steps" && pending.todoItem && status === "completed") {
      this.emitChildItem(childOwner, pending.todoItem, timestamp);
      return;
    }
    const safeError =
      status === "failed"
        ? pending.name === "define_subagent"
          ? { message: "define_subagent failed" }
          : (trimmedString(step.error) ?? outputText ?? "Tool failed")
        : null;
    this.emitChildItem(
      childOwner,
      buildToolCallItem({
        id: pending.callId,
        name: pending.name,
        status,
        detail: mapTranscriptToolDetail(pending.name, pending.args, outputText),
        error: safeError,
      }),
      timestamp,
    );
  }

  // --- Child transcript draining ---

  private async drainChildTranscript(child: ChildState): Promise<void> {
    await this.drainChildLines(child, null);
  }

  private async drainChildLines(child: ChildState, idleTimestamp: number | null): Promise<boolean> {
    if (!isOpenChild(child) || !this.isActive()) return false;
    let crossed = false;
    let lines = await child.reader.readNewLines();
    while (lines.length > 0 && this.isActive() && isOpenChild(child)) {
      for (const line of lines) {
        if (!this.isActive() || !isOpenChild(child)) break;
        const step = parseRawStep(line);
        if (!step) continue;
        if (isIdleFollowUpStep(step, idleTimestamp, crossed)) {
          if (child.lifecycle.phase === "running") {
            this.finishChildTurn(
              child,
              plannerTerminalState(child.lifecycle.lastPlannerStatus),
              child.lifecycle.lastError,
            );
          }
          crossed = true;
        }
        await this.processStep(child, step, { emit: true });
      }
      lines = await child.reader.readNewLines();
    }
    return crossed;
  }

  private async drainChildTree(child: ChildState): Promise<void> {
    await this.drainChildTranscript(child);
    for (const descendant of this.childrenByParent.get(child.id) ?? []) {
      await this.drainChildTree(descendant);
    }
  }

  // --- Child discovery & explicit lifecycle transitions ---

  private handleDiscoveredChild(
    owner: TranscriptOwnerState,
    pending: PendingTranscriptToolCall,
    created: CreatedSubagentRecord,
    options: { emit: boolean; timestamp?: string },
  ): boolean {
    const childId = created.conversationId;
    if (childId === this.context.nativeSessionId || this.children.has(childId)) return false;
    if (!canHaveSubagents(owner)) return false;
    if (this.children.get(owner.id)?.lifecycle.phase === "closed") return false;

    const invokeInput = parseInvokeSubagentInput(pending.args);
    const isRootOwner = owner.id === this.rootOwner.id;
    const matchedInvocation =
      options.emit && isRootOwner ? this.claimAcpInvocation(childId, invokeInput) : null;
    const child = this.createChildState({
      childId,
      owner,
      created,
      invokeInput,
      matchedInvocation,
      toolCallId: matchedInvocation?.toolCallId ?? (isRootOwner ? null : pending.callId),
    });
    this.children.set(childId, child);
    const siblings = this.childrenByParent.get(owner.id) ?? [];
    siblings.push(child);
    this.childrenByParent.set(owner.id, siblings);

    if (!options.emit) return true;
    this.openChild(child);
    this.startChildTurn(child);
    if (matchedInvocation) {
      this.emitParentSubagentToolCall(matchedInvocation, child);
      return true;
    }
    this.announceNestedChild(owner, pending, child, options.timestamp);
    return true;
  }

  private createChildState(params: {
    childId: string;
    owner: TranscriptOwnerState;
    created: CreatedSubagentRecord;
    invokeInput: AntigravityInvokeSubagentInput | undefined;
    matchedInvocation: AcpInvokeInvocation | null;
    toolCallId: string | null;
  }): ChildState {
    const { childId, owner, created, invokeInput, matchedInvocation, toolCallId } = params;
    const parentCwd =
      owner.id === this.rootOwner.id
        ? this.context.cwd
        : (this.children.get(owner.id)?.cwd ?? this.context.cwd);
    const transcriptPath = resolveChildTranscriptPath(
      this.appDataDir,
      childId,
      created.logAbsoluteUri,
    );
    return {
      kind: "subagent",
      id: childId,
      parentId: owner.id,
      toolCallId,
      role: invokeInput?.role ?? matchedInvocation?.role,
      typeName: invokeInput?.typeName ?? matchedInvocation?.typeName,
      prompt: invokeInput?.prompt ?? matchedInvocation?.prompt,
      cwd: fileUriToLocalPath(created.workspaceUris?.[0]) ?? parentCwd,
      transcriptPath,
      reader: new JsonlFileReader(transcriptPath),
      pendingToolCalls: [],
      fallbackStepIndex: 0,
      depth: owner.depth + 1,
      lifecycle: { phase: "hidden" },
      turnNumber: 0,
      lifecycleRevision: 0,
      emittedItemIds: new Set(),
      emittedBytes: 0,
    };
  }

  private announceNestedChild(
    owner: TranscriptOwnerState,
    pending: PendingTranscriptToolCall,
    child: ChildState,
    timestamp: string | undefined,
  ): void {
    if (owner.id === this.rootOwner.id) return;
    const parentChild = this.children.get(owner.id);
    if (!parentChild || !isOpenChild(parentChild)) return;
    this.emitChildItem(
      parentChild,
      buildToolCallItem({
        id: pending.callId,
        name: pending.name,
        status: "completed",
        detail: buildSubAgentDetail({
          role: child.role,
          typeName: child.typeName,
          prompt: child.prompt,
          childSessionId: child.id,
        }),
      }),
      timestamp,
    );
  }

  private openChildAncestors(child: ChildState): void {
    const ancestors: ChildState[] = [];
    let parentId = child.parentId;
    while (parentId !== this.rootOwner.id) {
      const parent = this.children.get(parentId);
      if (!parent) break;
      ancestors.push(parent);
      parentId = parent.parentId;
    }
    for (const ancestor of ancestors.reverse()) {
      if (ancestor.lifecycle.phase !== "hidden" || this.closed) continue;
      if (!this.openChild(ancestor)) continue;
      this.emitIdleInitialTurn(ancestor);
    }
  }

  private emitIdleInitialTurn(child: ChildState): void {
    this.emitEvent({
      type: "session.turn",
      sessionId: child.id,
      turnId: `${child.id}:turn:${child.turnNumber}`,
      state: "completed",
    });
  }

  private openChild(child: ChildState): boolean {
    if (child.lifecycle.phase !== "hidden" || this.closed) return false;
    if (!this.isOpenOwner(child.parentId)) return false;
    child.lifecycle = { phase: "idle" };
    const title =
      child.kind === "swarm" && child.swarmName
        ? swarmWorkerTitle(child.swarmName, child.role)
        : (child.role ?? child.typeName);
    this.emitEvent({
      type: "session.opened",
      sessionId: child.id,
      parentSessionId: child.parentId,
      ...(child.toolCallId ? { toolCallId: child.toolCallId } : {}),
      capabilities: canHaveSubagents(child) ? ["session.subsession"] : [],
      restoration: "parent",
      ...(title ? { title } : {}),
      ...(child.prompt ? { description: child.prompt } : {}),
      cwd: child.cwd,
    });
    return true;
  }

  private startChildTurn(child: ChildState, wakeTimestamp: number | null = null): void {
    if (child.lifecycle.phase !== "idle" || this.closed) return;
    child.turnNumber += 1;
    child.lifecycleRevision += 1;
    child.lifecycle = {
      phase: "running",
      wakeTimestamp,
      sawPlannerResponse: false,
      lastPlannerHadToolCalls: false,
      parentReceivedMessage: false,
    };
    this.emitEvent({
      type: "session.turn",
      sessionId: child.id,
      turnId: `${child.id}:turn:${child.turnNumber}`,
      state: "started",
    });
  }

  private finishChildTurn(
    child: ChildState,
    state: "completed" | "canceled" | "failed",
    errorMessage?: string,
    options?: { allowClosed?: boolean },
  ): void {
    if (child.lifecycle.phase !== "running" || (this.closed && !options?.allowClosed)) return;
    child.lifecycle = { phase: "idle" };
    child.lifecycleRevision += 1;
    const turnId = `${child.id}:turn:${child.turnNumber}`;
    const event: ActivityObserverEvent =
      state === "failed"
        ? {
            type: "session.turn",
            sessionId: child.id,
            turnId,
            state: "failed",
            error: { message: errorMessage ?? "Subagent turn failed" },
          }
        : { type: "session.turn", sessionId: child.id, turnId, state };
    this.emitEvent(event, options);
  }

  private closeChildTree(childId: string, options?: { allowClosed?: boolean }): void {
    const child = this.children.get(childId);
    if (!child || child.lifecycle.phase === "closed") return;
    this.closeChildren(childId, options);
    if (isOpenChild(child)) {
      if (child.lifecycle.phase === "running") {
        this.finishChildTurn(child, "canceled", undefined, options);
      }
      this.cancelPendingToolCalls(child);
      this.emitEvent({ type: "session.closed", sessionId: child.id }, options);
    }
    child.pendingToolCalls.length = 0;
    child.lifecycle = { phase: "closed" };
  }

  private closeChildren(parentId: string, options?: { allowClosed?: boolean }): void {
    for (const child of this.childrenByParent.get(parentId) ?? []) {
      this.closeChildTree(child.id, options);
    }
  }

  private cancelPendingToolCalls(child: ChildState): void {
    for (const pending of child.pendingToolCalls) {
      if (!pending.emittedRunning) continue;
      this.emitChildItem(
        child,
        buildToolCallItem({
          id: pending.callId,
          name: pending.name,
          status: "canceled",
          detail: mapTranscriptToolDetail(pending.name, pending.args),
        }),
        undefined,
        { allowClosed: true },
      );
    }
  }

  // --- Event emission & child history budgets ---

  private emitEvent(event: ActivityObserverEvent, options?: { allowClosed?: boolean }): void {
    if (!options?.allowClosed && !this.isActive()) return;
    this.context.emit(event);
  }

  private emitParentSubagentToolCall(invocation: AcpInvokeInvocation, child: ChildState): void {
    this.emitEvent({
      type: "timeline.item",
      sessionId: this.context.sessionId,
      item: buildToolCallItem({
        id: invocation.toolCallId,
        name: invocation.rawName,
        status: invocation.status,
        detail: buildSubAgentDetail({
          role: child.role ?? invocation.role,
          typeName: child.typeName ?? invocation.typeName,
          prompt: child.prompt ?? invocation.prompt,
          childSessionId: child.id,
        }),
        error: invocation.error,
      }),
    });
  }

  private emitChildItem(
    child: ChildState,
    item: ProviderTimelineItem,
    timestamp?: string,
    options?: { allowClosed?: boolean },
  ): boolean {
    if ((!options?.allowClosed && !this.isActive()) || !isOpenChild(child)) {
      return false;
    }
    const seen = child.emittedItemIds.has(item.id);
    if (!seen && child.emittedItemIds.size >= MAX_CHILD_ITEMS) return false;
    let outgoing = item;
    if (child.emittedBytes + JSON.stringify(item).length > MAX_CHILD_EMITTED_BYTES) {
      if (item.type !== "tool_call" || !seen || item.status === "running") return false;
      outgoing = omitToolCallPayload(item);
    }
    child.emittedItemIds.add(item.id);
    child.emittedBytes += JSON.stringify(outgoing).length;
    this.emitEvent(
      {
        type: "timeline.item",
        sessionId: child.id,
        item: outgoing,
        ...(timestamp ? { timestamp } : {}),
      },
      options,
    );
    return true;
  }
}

export function createAntigravityActivityObserver(
  context: ActivityObserverContext,
  options: ActivityObserverOptions,
): ActivityObserver | undefined {
  if (context.wrap && context.wrap.length > 0) return undefined;
  if (!context.launch) return undefined;
  if (!isSafeSessionId(context.nativeSessionId)) return undefined;
  const appDataDir = resolveAntigravityAppDataDir(context.launch);
  if (!appDataDir) return undefined;
  return new AntigravityActivityObserver(context, appDataDir, options);
}
