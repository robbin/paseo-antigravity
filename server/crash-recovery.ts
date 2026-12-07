import { randomUUID } from "node:crypto";
import type {
  ProviderEvent,
  ProviderInput,
  ProviderPersistence,
} from "@getpaseo/plugin/server/provider";
import type { FailureInfo, OwnedTransport } from "./transport";

type SessionOpen = Extract<ProviderInput, { type: "session.open" }>;

export interface CrashRecoveryConfig {
  enabled: boolean;
  maxRetries: number;
}

export interface CrashRecoveryOptions {
  enabled?: boolean;
  maxRetries?: number;
  backoffBaseMs?: number;
  getConfig?: () => CrashRecoveryConfig;
}

export const crashRecoveryDefaults = {
  maxRetries: 3,
  backoffBaseMs: 2_000,
} as const;

const MAX_BACKOFF_MS = 60_000;

export function formatExitDetail(info?: Pick<FailureInfo, "code" | "signal">): string {
  if (info?.signal) return `signal ${info.signal}`;
  if (typeof info?.code === "number") return `exit code ${info.code}`;
  return "";
}

export function crashContinuationPrompt(exitDetail?: string): string {
  const detail = exitDetail ? ` (${exitDetail})` : "";
  return `[System Auto-Recovery] The previous Antigravity CLI process exited unexpectedly${detail}, so the session was automatically reconnected. Strictly continue remaining steps based on existing tool outputs and current disk state—do not repeat completed writes, commands, or external actions. Verify any uncertain side effects first, ask the user if unsure, and do not retry blindly; if the task is already complete, report the result directly. Continue in the same language as the conversation.`;
}

export type CrashEventDecision =
  | { kind: "pass" }
  | { kind: "suppress" }
  | { kind: "replace"; event: ProviderEvent };

export type CrashInputDecision =
  | { kind: "pass" }
  | { kind: "wait"; gate: Promise<void> }
  | { kind: "handled" };

interface ActiveRecovery {
  id: number;
  attempt: number;
  maxRetries: number;
  crashedTurnId: string;
  failureMessage: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  phase: "backoff" | "closing" | "opening";
  timer?: ReturnType<typeof setTimeout>;
  closeRequestId?: string;
  openRequestId?: string;
  skipAutoPrompt: boolean;
  continuationDisabled: boolean;
  turnCanceledEmitted: boolean;
  runtimeFailedEmitted: boolean;
  hostCloseRequestId?: string;
  gate: Promise<void>;
  releaseGate: () => void;
}

interface SessionRecord {
  openInput: SessionOpen;
  persistence?: ProviderPersistence;
  model?: string;
  mode?: string;
  thinkingOption?: string;
  providerOptions?: Readonly<Record<string, unknown>>;
  activeTurnId?: string;
  reconnectedTurnId?: string;
  outputSeen: boolean;
  attempts: number;
  exhaustedNotified: boolean;
  userStopped: boolean;
  recovery?: ActiveRecovery;
}

interface CrashRecoveryPorts {
  transport(sessionId: string): OwnedTransport | undefined;
  send(input: ProviderInput): Promise<void>;
  emit(event: ProviderEvent): void;
  onTakeover?(sessionId: string): void;
}

function isRecoverableFailure(info?: FailureInfo): boolean {
  if (!info) return false;
  return info.kind === "process-exit" || info.kind === "pipe";
}

/**
 * Provider-level coordinator for unexpected `agy acp` process exits.
 * Reopens the same native session via `session/load` (`history: "skip"`) and
 * sends a deduplicated continuation prompt under strict safety gates.
 */
export class CrashRecovery {
  private sessions = new Map<string, SessionRecord>();
  private internalCloses = new Map<string, { sessionId: string; recovery: ActiveRecovery }>();
  private internalOpens = new Map<string, { sessionId: string; recovery: ActiveRecovery }>();
  private orphanInternalRequests = new Set<string>();
  private closingSessions = new Set<string>();
  private promptRequests = new Map<string, { sessionId: string; attempt: number; maxRetries: number }>();
  private nextRecoveryId = 1;
  private readonly defaultEnabled: boolean;
  private readonly defaultMaxRetries: number;
  private readonly backoffBaseMs: number;
  private readonly getConfig?: () => CrashRecoveryConfig;

  constructor(
    private readonly ports: CrashRecoveryPorts,
    options: CrashRecoveryOptions = {},
  ) {
    const max = options.maxRetries ?? crashRecoveryDefaults.maxRetries;
    const base = options.backoffBaseMs ?? crashRecoveryDefaults.backoffBaseMs;
    if (!Number.isInteger(max) || max < 1)
      throw new Error("CrashRecovery maxRetries must be a positive integer.");
    if (!Number.isFinite(base) || base < 0)
      throw new Error("CrashRecovery backoffBaseMs must be a non-negative finite number.");
    this.defaultEnabled = options.enabled ?? false;
    this.defaultMaxRetries = max;
    this.backoffBaseMs = base;
    this.getConfig = options.getConfig;
  }

  private currentConfig(): CrashRecoveryConfig {
    if (!this.getConfig) {
      return {
        enabled: this.defaultEnabled,
        maxRetries: this.defaultMaxRetries,
      };
    }
    const raw = this.getConfig();
    return {
      enabled: raw.enabled === true,
      maxRetries:
        Number.isInteger(raw.maxRetries) && raw.maxRetries >= 1
          ? raw.maxRetries
          : this.defaultMaxRetries,
    };
  }

  private backoffMs(attempt: number): number {
    if (this.backoffBaseMs === 0) return 0;
    return Math.min(MAX_BACKOFF_MS, this.backoffBaseMs * 2 ** (attempt - 1));
  }

  private notice(
    sessionId: string,
    phase: string,
    title: string,
    severity: "info" | "warning" = "warning",
  ) {
    this.ports.emit({
      type: "session.notice",
      sessionId,
      notice: { id: `antigravity-crash-recovery-${phase}`, severity, title },
    });
  }

  private log(
    sessionId: string,
    phase: string,
    meta: {
      turnId?: string;
      attempt: number;
      maxRetries: number;
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
    },
  ) {
    console.log(
      "[antigravity:crash-recovery]",
      JSON.stringify({
        sessionId,
        ...(meta.turnId ? { turnId: meta.turnId } : {}),
        phase,
        attempt: meta.attempt,
        maxRetries: meta.maxRetries,
        ...(meta.exitCode !== undefined ? { exitCode: meta.exitCode } : {}),
        ...(meta.signal !== undefined ? { signal: meta.signal } : {}),
      }),
    );
  }

  /** Whether an unexpected process crash on this session is currently owned by CrashRecovery. */
  isRecovering(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.recovery !== undefined;
  }

  /** Apply runtime settings updates immediately to in-flight/backoff crash recoveries. */
  onConfigChange() {
    const cfg = this.currentConfig();
    for (const [sessionId, record] of [...this.sessions.entries()]) {
      const recovery = record.recovery;
      if (!recovery) continue;
      if (!cfg.enabled) {
        recovery.continuationDisabled = true;
        if (recovery.phase === "backoff") {
          this.cancelBackoffAndEmitFailure(
            sessionId,
            record,
            recovery,
            "disabled",
            "Antigravity CLI exited unexpectedly; automatic reconnect stopped (crash auto-recovery disabled). Refresh the session to continue.",
          );
        }
      }
    }
  }

  /** Handle host-originated input before forwarding to the SDK connection. */
  beforeHostInput(input: ProviderInput): CrashInputDecision {
    if (!("sessionId" in input)) return { kind: "pass" };
    const sessionId = input.sessionId;
    if (input.type === "session.open") {
      this.clearSession(sessionId);
      this.sessions.set(sessionId, {
        openInput: input,
        persistence: input.persistence,
        model: input.config.model,
        mode: input.config.mode,
        thinkingOption: input.config.thinkingOption,
        providerOptions: input.config.providerOptions,
        outputSeen: false,
        attempts: 0,
        exhaustedNotified: false,
        userStopped: false,
      });
      return { kind: "pass" };
    }
    const record = this.sessions.get(sessionId);
    if (!record) return { kind: "pass" };

    if (input.type === "session.close") {
      record.userStopped = true;
      const recovery = record.recovery;
      if (!recovery) {
        this.clearSession(sessionId);
        return { kind: "pass" };
      }
      recovery.skipAutoPrompt = true;
      recovery.continuationDisabled = true;
      if (recovery.phase === "backoff") {
        clearTimeout(recovery.timer);
        recovery.timer = undefined;
        record.recovery = undefined;
        recovery.releaseGate();
        this.clearSession(sessionId);
        return { kind: "pass" };
      }
      // Reconnect is mid-flight: absorb the close request now and finish closing as soon as
      // the in-flight close/open settles, without spawning a new process or hitting a missing session.
      recovery.hostCloseRequestId = input.requestId;
      return { kind: "handled" };
    }

    if (input.type === "session.interrupt") {
      record.userStopped = true;
      const recovery = record.recovery;
      if (!recovery) return { kind: "pass" };
      recovery.skipAutoPrompt = true;
      recovery.continuationDisabled = true;
      if (recovery.phase === "backoff") {
        this.cancelBackoffAndEmitFailure(
          sessionId,
          record,
          recovery,
          "stopped-by-user",
          "Automatic reconnect canceled. Refresh the session to continue.",
        );
        this.ports.emit({ type: "request.completed", requestId: input.requestId });
        return { kind: "handled" };
      }
      // Mid-reconnect: acknowledge stop without hitting dead/opening transport;
      // continuation is suppressed once open finishes.
      this.ports.emit({ type: "request.completed", requestId: input.requestId });
      return { kind: "handled" };
    }

    if (input.type === "session.prompt") {
      record.userStopped = false;
      record.attempts = 0;
      record.exhaustedNotified = false;
      record.reconnectedTurnId = undefined;
      record.outputSeen = false;
      const recovery = record.recovery;
      if (!recovery) return { kind: "pass" };
      // User prompt supersedes automatic continuation; reconnect immediately so the
      // user's message runs on the freshly loaded session instead of failing.
      recovery.skipAutoPrompt = true;
      if (recovery.phase === "backoff") {
        clearTimeout(recovery.timer);
        recovery.timer = undefined;
        this.startCloseAndReopen(sessionId, record, recovery);
      }
      return { kind: "wait", gate: recovery.gate };
    }

    if (input.type === "session.configure") {
      const recovery = record.recovery;
      if (!recovery) return { kind: "pass" };
      // Do not enqueue an automatic prompt behind a user config mutation.
      recovery.skipAutoPrompt = true;
      if (recovery.phase === "backoff") {
        clearTimeout(recovery.timer);
        recovery.timer = undefined;
        this.startCloseAndReopen(sessionId, record, recovery);
      }
      return { kind: "wait", gate: recovery.gate };
    }

    return { kind: "pass" };
  }

  /**
   * Observe SDK events and decide whether to pass, suppress, or rewrite them.
   * Must run before public listeners receive the event.
   */
  event(event: ProviderEvent, failureInfo?: FailureInfo): CrashEventDecision {
    if (event.type === "request.completed" || event.type === "request.failed") {
      if (this.orphanInternalRequests.delete(event.requestId)) {
        return { kind: "suppress" };
      }
      const closeReq = this.internalCloses.get(event.requestId);
      if (closeReq) {
        this.internalCloses.delete(event.requestId);
        const { sessionId, recovery } = closeReq;
        const record = this.sessions.get(sessionId);
        if (record?.recovery === recovery) {
          recovery.closeRequestId = undefined;
          this.startReopen(sessionId, record, recovery);
        }
        return { kind: "suppress" };
      }
      const openReq = this.internalOpens.get(event.requestId);
      if (openReq) {
        this.internalOpens.delete(event.requestId);
        const { sessionId, recovery } = openReq;
        const record = this.sessions.get(sessionId);
        if (record?.recovery === recovery && event.type === "request.failed") {
          recovery.openRequestId = undefined;
          if (recovery.hostCloseRequestId) {
            this.completeHostClose(sessionId, recovery, recovery.hostCloseRequestId);
          } else {
            this.failRecovery(
              sessionId,
              record,
              recovery,
              "reopen-failed",
              event.error?.message ?? recovery.failureMessage,
            );
          }
        }
        return { kind: "suppress" };
      }
      return { kind: "pass" };
    }

    if (!("sessionId" in event)) return { kind: "pass" };
    const sessionId = event.sessionId;

    if (event.type === "session.closed") {
      if (this.closingSessions.delete(sessionId)) {
        return { kind: "suppress" };
      }
      this.clearSession(sessionId);
      return { kind: "pass" };
    }

    const record = this.sessions.get(sessionId);
    if (!record) return { kind: "pass" };

    if (event.type === "session.opened") {
      if (event.persistence) record.persistence = event.persistence;
      if (
        (record.recovery?.openRequestId && event.requestId === record.recovery.openRequestId) ||
        (typeof event.requestId === "string" && this.orphanInternalRequests.has(event.requestId))
      ) {
        return { kind: "suppress" };
      }
      return { kind: "pass" };
    }

    if (event.type === "session.persistence") {
      record.persistence = event.persistence;
      return { kind: "pass" };
    }

    if (event.type === "session.config") {
      if (event.config.model !== undefined) record.model = event.config.model;
      if (event.config.mode !== undefined) record.mode = event.config.mode;
      if (event.config.thinkingOption !== undefined) {
        record.thinkingOption = event.config.thinkingOption;
      }
      if (event.config.providerOptions !== undefined) {
        record.providerOptions = event.config.providerOptions;
      }
      if (record.recovery?.phase === "opening") return { kind: "suppress" };
      return { kind: "pass" };
    }

    if (event.type === "session.commands") {
      if (record.recovery?.phase === "opening") return { kind: "suppress" };
      return { kind: "pass" };
    }

    if (event.type === "session.ready") {
      if (typeof event.requestId === "string" && this.orphanInternalRequests.delete(event.requestId)) {
        return { kind: "suppress" };
      }
      const recovery = record.recovery;
      if (recovery?.openRequestId && event.requestId === recovery.openRequestId) {
        this.internalOpens.delete(recovery.openRequestId);
        recovery.openRequestId = undefined;
        this.finishReopen(sessionId, record, recovery);
        return { kind: "suppress" };
      }
      return { kind: "pass" };
    }

    if (event.type === "timeline.item") {
      if (record.recovery?.phase === "opening") return { kind: "suppress" };
      if (record.reconnectedTurnId && !record.outputSeen) {
        const state = this.ports.transport(sessionId)?.watch.turnProgress(record.reconnectedTurnId);
        if (state?.resumed) {
          record.outputSeen = true;
          const cfg = this.currentConfig();
          const displayMax = Math.max(record.attempts, cfg.maxRetries);
          this.log(sessionId, "output-resumed", {
            turnId: record.reconnectedTurnId,
            attempt: record.attempts,
            maxRetries: displayMax,
          });
          this.notice(
            sessionId,
            "resumed",
            `Crash auto-recovery active: session reconnected and model resumed work (${record.attempts}/${displayMax}).`,
            "info",
          );
        }
      }
      return { kind: "pass" };
    }

    if (event.type === "session.prompt_result") {
      const pending = this.promptRequests.get(event.clientMessageId);
      if (pending && pending.sessionId === sessionId) {
        this.promptRequests.delete(event.clientMessageId);
        if (event.result.type === "turn") {
          record.reconnectedTurnId = event.result.turnId;
          record.activeTurnId = event.result.turnId;
          record.outputSeen = false;
        } else {
          this.log(sessionId, "prompt-failed", {
            attempt: pending.attempt,
            maxRetries: pending.maxRetries,
          });
          this.notice(
            sessionId,
            "aborted",
            "Session reconnected after CLI exit, but automatic continuation could not start. Check the current state and continue manually.",
          );
        }
        return { kind: "suppress" };
      }
      return { kind: "pass" };
    }

    if (event.type === "session.turn") {
      if (event.state === "started") {
        record.activeTurnId = event.turnId;
        return { kind: "pass" };
      }
      if (event.state === "failed") {
        const existing = record.recovery;
        if (existing && existing.crashedTurnId === event.turnId) {
          record.activeTurnId = undefined;
          if (!existing.turnCanceledEmitted) {
            existing.turnCanceledEmitted = true;
            return {
              kind: "replace",
              event: {
                type: "session.turn",
                sessionId,
                turnId: event.turnId,
                state: "canceled",
              },
            };
          }
          return { kind: "suppress" };
        }
        const started = this.tryStartRecovery(
          sessionId,
          record,
          event.turnId,
          failureInfo,
          event.error?.message,
        );
        record.activeTurnId = undefined;
        if (started) {
          started.turnCanceledEmitted = true;
          return {
            kind: "replace",
            event: {
              type: "session.turn",
              sessionId,
              turnId: event.turnId,
              state: "canceled",
            },
          };
        }
        return { kind: "pass" };
      }
      if (record.activeTurnId === event.turnId) record.activeTurnId = undefined;
      if (record.reconnectedTurnId === event.turnId) {
        if (event.state === "completed") {
          const cfg = this.currentConfig();
          this.log(sessionId, "finished", {
            turnId: event.turnId,
            attempt: record.attempts,
            maxRetries: Math.max(record.attempts, cfg.maxRetries),
          });
        }
        record.reconnectedTurnId = undefined;
      }
      return { kind: "pass" };
    }

    if (event.type === "session.runtime_failed") {
      if (record.recovery) {
        if (record.recovery.phase === "opening") {
          // The newly spawned process died during reopen.
          this.failRecovery(
            sessionId,
            record,
            record.recovery,
            "reopen-crashed",
            event.error?.message ?? record.recovery.failureMessage,
          );
          return { kind: "suppress" };
        }
        // Expected runtime_failed from the already-captured crashed transport.
        return { kind: "suppress" };
      }
      if (record.activeTurnId) {
        const started = this.tryStartRecovery(
          sessionId,
          record,
          record.activeTurnId,
          failureInfo,
          event.error?.message,
        );
        if (started) return { kind: "suppress" };
      }
      // Unhandled terminal failure: drop session state and let host handle it.
      this.clearSession(sessionId);
      return { kind: "pass" };
    }

    return { kind: "pass" };
  }

  private tryStartRecovery(
    sessionId: string,
    record: SessionRecord,
    turnId: string,
    failureInfo?: FailureInfo,
    fallbackMessage?: string,
  ): ActiveRecovery | undefined {
    const cfg = this.currentConfig();
    if (!cfg.enabled) return undefined;
    if (record.userStopped) return undefined;
    if (!record.persistence) return undefined;
    if (!isRecoverableFailure(failureInfo)) return undefined;

    if (record.attempts >= cfg.maxRetries) {
      if (!record.exhaustedNotified) {
        record.exhaustedNotified = true;
        this.log(sessionId, "exhausted", {
          turnId,
          attempt: record.attempts,
          maxRetries: cfg.maxRetries,
          exitCode: failureInfo?.code,
          signal: failureInfo?.signal,
        });
        this.notice(
          sessionId,
          "stopped",
          `Antigravity CLI exited unexpectedly again after ${record.attempts}/${cfg.maxRetries} automatic reconnects; stopped automatically. Refresh the session to continue manually.`,
        );
      }
      return undefined;
    }

    const attempt = record.attempts + 1;
    record.attempts = attempt; // Consume before scheduling; never refund.
    record.reconnectedTurnId = undefined;
    record.outputSeen = false;

    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const failureMessage =
      failureInfo?.message ??
      fallbackMessage ??
      "Antigravity CLI closed output or exited. Refresh the session to continue; the message was not resent.";

    const recovery: ActiveRecovery = {
      id: this.nextRecoveryId++,
      attempt,
      maxRetries: cfg.maxRetries,
      crashedTurnId: turnId,
      failureMessage,
      exitCode: failureInfo?.code,
      signal: failureInfo?.signal,
      phase: "backoff",
      skipAutoPrompt: false,
      continuationDisabled: false,
      turnCanceledEmitted: false,
      runtimeFailedEmitted: false,
      gate,
      releaseGate,
    };
    record.recovery = recovery;
    this.ports.onTakeover?.(sessionId);

    const exitDetail = formatExitDetail(failureInfo);
    const detailSuffix = exitDetail ? ` (${exitDetail})` : "";
    this.log(sessionId, "scheduled", {
      turnId,
      attempt,
      maxRetries: cfg.maxRetries,
      exitCode: failureInfo?.code,
      signal: failureInfo?.signal,
    });
    this.notice(
      sessionId,
      "reconnecting",
      `Antigravity CLI exited unexpectedly${detailSuffix}; automatically reconnecting session and continuing (${attempt}/${cfg.maxRetries}).`,
    );

    // Notice listeners may synchronously deliver Stop / close / new prompt.
    if (record.recovery !== recovery || recovery.phase !== "backoff") {
      return recovery;
    }

    const delay = this.backoffMs(attempt);
    recovery.timer = setTimeout(() => {
      recovery.timer = undefined;
      if (this.sessions.get(sessionId) !== record || record.recovery !== recovery) return;
      const latest = this.currentConfig();
      if (!latest.enabled || recovery.continuationDisabled) {
        this.cancelBackoffAndEmitFailure(
          sessionId,
          record,
          recovery,
          "disabled",
          "Antigravity CLI exited unexpectedly; automatic reconnect stopped (crash auto-recovery disabled). Refresh the session to continue.",
        );
        return;
      }
      this.startCloseAndReopen(sessionId, record, recovery);
    }, delay);
    recovery.timer.unref();
    return recovery;
  }

  private startCloseAndReopen(
    sessionId: string,
    record: SessionRecord,
    recovery: ActiveRecovery,
  ) {
    if (record.recovery !== recovery) return;
    recovery.phase = "closing";
    const closeRequestId = `antigravity-crash-close:${randomUUID()}`;
    recovery.closeRequestId = closeRequestId;
    this.internalCloses.set(closeRequestId, { sessionId, recovery });
    this.closingSessions.add(sessionId);
    this.log(sessionId, "closing-stale", {
      turnId: recovery.crashedTurnId,
      attempt: recovery.attempt,
      maxRetries: recovery.maxRetries,
    });
    void this.ports
      .send({ type: "session.close", sessionId, requestId: closeRequestId })
      .catch(() => {
        this.internalCloses.delete(closeRequestId);
        this.closingSessions.delete(sessionId);
        if (this.sessions.get(sessionId) === record && record.recovery === recovery) {
          recovery.closeRequestId = undefined;
          // Old session may already have been retired by SDK; still attempt reopen.
          this.startReopen(sessionId, record, recovery);
        }
      });
  }

  private startReopen(
    sessionId: string,
    record: SessionRecord,
    recovery: ActiveRecovery,
  ) {
    if (record.recovery !== recovery) return;
    if (recovery.hostCloseRequestId) {
      // Host requested session.close while we were closing the crashed runtime.
      // The crashed runtime is now closed; complete the host close without spawning a new process.
      this.completeHostClose(sessionId, recovery, recovery.hostCloseRequestId);
      return;
    }
    recovery.phase = "opening";
    const openRequestId = `antigravity-crash-open:${randomUUID()}`;
    recovery.openRequestId = openRequestId;
    this.internalOpens.set(openRequestId, { sessionId, recovery });

    const reopenInput: SessionOpen = {
      ...record.openInput,
      requestId: openRequestId,
      history: "skip",
      persistence: record.persistence,
      config: {
        ...record.openInput.config,
        ...(record.model !== undefined ? { model: record.model } : {}),
        ...(record.mode !== undefined ? { mode: record.mode } : {}),
        ...(record.thinkingOption !== undefined ? { thinkingOption: record.thinkingOption } : {}),
        ...(record.providerOptions !== undefined
          ? { providerOptions: record.providerOptions }
          : {}),
      },
    };

    this.log(sessionId, "reopening", {
      turnId: recovery.crashedTurnId,
      attempt: recovery.attempt,
      maxRetries: recovery.maxRetries,
    });
    void this.ports.send(reopenInput).catch((error: unknown) => {
      this.internalOpens.delete(openRequestId);
      if (this.sessions.get(sessionId) === record && record.recovery === recovery) {
        recovery.openRequestId = undefined;
        const msg = error instanceof Error ? error.message : recovery.failureMessage;
        this.failRecovery(sessionId, record, recovery, "reopen-rejected", msg);
      }
    });
  }

  private finishReopen(
    sessionId: string,
    record: SessionRecord,
    recovery: ActiveRecovery,
  ) {
    if (record.recovery !== recovery) return;
    record.recovery = undefined;
    recovery.releaseGate();

    if (recovery.hostCloseRequestId) {
      const hostCloseRequestId = recovery.hostCloseRequestId;
      this.clearSession(sessionId);
      // Close the newly opened runtime directly using the host's requestId so SDK
      // emits session.closed + request.completed cleanly.
      void this.ports
        .send({ type: "session.close", sessionId, requestId: hostCloseRequestId })
        .catch(() => {
          this.ports.emit({ type: "session.closed", sessionId });
          this.ports.emit({ type: "request.completed", requestId: hostCloseRequestId });
        });
      return;
    }

    if (recovery.skipAutoPrompt) {
      this.log(sessionId, "reconnected-without-continuation", {
        turnId: recovery.crashedTurnId,
        attempt: recovery.attempt,
        maxRetries: recovery.maxRetries,
      });
      if (recovery.continuationDisabled) {
        this.notice(
          sessionId,
          "stopped",
          "Session reconnected after CLI exit, but automatic continuation was skipped. You can continue manually.",
          "info",
        );
      }
      return;
    }

    const cfg = this.currentConfig();
    if (!cfg.enabled || recovery.continuationDisabled) {
      this.log(sessionId, "disabled-after-reopen", {
        turnId: recovery.crashedTurnId,
        attempt: recovery.attempt,
        maxRetries: recovery.maxRetries,
      });
      this.notice(
        sessionId,
        "stopped",
        "Session reconnected after CLI exit, but crash auto-recovery was disabled before continuation. You can continue manually.",
        "info",
      );
      return;
    }

    const exitDetail = formatExitDetail({ code: recovery.exitCode, signal: recovery.signal });
    const messageId = `antigravity-crash-continuation:${randomUUID()}`;
    this.promptRequests.set(messageId, {
      sessionId,
      attempt: recovery.attempt,
      maxRetries: recovery.maxRetries,
    });
    this.log(sessionId, "continuing", {
      turnId: recovery.crashedTurnId,
      attempt: recovery.attempt,
      maxRetries: recovery.maxRetries,
      exitCode: recovery.exitCode,
      signal: recovery.signal,
    });
    this.notice(
      sessionId,
      "continuing",
      `Session reconnected after CLI exit; started deduplicated continuation (${recovery.attempt}/${recovery.maxRetries}).`,
      "info",
    );

    // Notice listeners may synchronously submit user input.
    if (record.userStopped || this.sessions.get(sessionId) !== record) {
      this.promptRequests.delete(messageId);
      return;
    }

    void this.ports
      .send({
        type: "session.prompt",
        sessionId,
        prompt: {
          clientMessageId: messageId,
          delivery: "auto",
          input: {
            type: "message",
            content: [{ type: "text", text: crashContinuationPrompt(exitDetail) }],
          },
        },
      })
      .catch(() => {
        this.promptRequests.delete(messageId);
        this.log(sessionId, "prompt-rejected", {
          attempt: recovery.attempt,
          maxRetries: recovery.maxRetries,
        });
        this.notice(
          sessionId,
          "aborted",
          "Session reconnected after CLI exit, but automatic continuation failed to submit. Check the current state and continue manually.",
        );
      });
  }

  private cancelBackoffAndEmitFailure(
    sessionId: string,
    record: SessionRecord,
    recovery: ActiveRecovery,
    phase: string,
    noticeTitle: string,
  ) {
    clearTimeout(recovery.timer);
    recovery.timer = undefined;
    record.recovery = undefined;
    this.log(sessionId, phase, {
      turnId: recovery.crashedTurnId,
      attempt: recovery.attempt,
      maxRetries: recovery.maxRetries,
      exitCode: recovery.exitCode,
      signal: recovery.signal,
    });
    this.notice(sessionId, "stopped", noticeTitle);
    this.emitDeferredRuntimeFailed(sessionId, recovery, recovery.failureMessage);
    recovery.releaseGate();
    this.clearSession(sessionId);
  }

  private completeHostClose(
    sessionId: string,
    recovery: ActiveRecovery,
    hostCloseRequestId: string,
  ) {
    clearTimeout(recovery.timer);
    recovery.timer = undefined;
    if (recovery.closeRequestId) {
      this.internalCloses.delete(recovery.closeRequestId);
      this.orphanInternalRequests.add(recovery.closeRequestId);
    }
    if (recovery.openRequestId) {
      this.internalOpens.delete(recovery.openRequestId);
      this.orphanInternalRequests.add(recovery.openRequestId);
    }
    this.closingSessions.delete(sessionId);
    const record = this.sessions.get(sessionId);
    if (record?.recovery === recovery) record.recovery = undefined;
    recovery.releaseGate();
    this.clearSession(sessionId);
    this.ports.emit({ type: "session.closed", sessionId });
    this.ports.emit({ type: "request.completed", requestId: hostCloseRequestId });
  }

  private failRecovery(
    sessionId: string,
    record: SessionRecord,
    recovery: ActiveRecovery,
    phase: string,
    errorMessage: string,
  ) {
    clearTimeout(recovery.timer);
    recovery.timer = undefined;
    if (recovery.closeRequestId) {
      this.internalCloses.delete(recovery.closeRequestId);
      this.orphanInternalRequests.add(recovery.closeRequestId);
    }
    if (recovery.openRequestId) {
      this.internalOpens.delete(recovery.openRequestId);
      this.orphanInternalRequests.add(recovery.openRequestId);
    }
    this.closingSessions.delete(sessionId);
    record.recovery = undefined;
    if (recovery.hostCloseRequestId) {
      this.completeHostClose(sessionId, recovery, recovery.hostCloseRequestId);
      return;
    }
    this.log(sessionId, phase, {
      turnId: recovery.crashedTurnId,
      attempt: recovery.attempt,
      maxRetries: recovery.maxRetries,
      exitCode: recovery.exitCode,
      signal: recovery.signal,
    });
    this.notice(
      sessionId,
      "aborted",
      `Automatic reconnect after CLI exit failed (${recovery.attempt}/${recovery.maxRetries}). Refresh the session to continue manually.`,
    );
    this.emitDeferredRuntimeFailed(sessionId, recovery, errorMessage);
    recovery.releaseGate();
    this.clearSession(sessionId);
  }

  private emitDeferredRuntimeFailed(
    sessionId: string,
    recovery: ActiveRecovery,
    message: string,
  ) {
    if (recovery.runtimeFailedEmitted) return;
    recovery.runtimeFailedEmitted = true;
    this.ports.emit({
      type: "session.runtime_failed",
      sessionId,
      error: { message },
    });
  }

  private clearSession(sessionId: string) {
    const record = this.sessions.get(sessionId);
    if (!record) return;
    if (record.recovery) {
      clearTimeout(record.recovery.timer);
      if (record.recovery.closeRequestId) {
        this.internalCloses.delete(record.recovery.closeRequestId);
      }
      if (record.recovery.openRequestId) {
        this.internalOpens.delete(record.recovery.openRequestId);
      }
      record.recovery.releaseGate();
    }
    this.closingSessions.delete(sessionId);
    for (const [id, req] of this.promptRequests) {
      if (req.sessionId === sessionId) this.promptRequests.delete(id);
    }
    this.sessions.delete(sessionId);
  }

  close() {
    for (const sessionId of [...this.sessions.keys()]) {
      this.clearSession(sessionId);
    }
    this.internalCloses.clear();
    this.internalOpens.clear();
    this.orphanInternalRequests.clear();
    this.closingSessions.clear();
    this.promptRequests.clear();
  }
}
