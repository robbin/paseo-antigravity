import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { Watch, defaults, type Limits, type StallWatchConfig } from "./watch";
import { stopProcessGroup } from "./process-group";
import { ToolResultMapper } from "./tool-results";
import { NativeToolCards } from "./subagent-definitions";
import { LoadBoundary } from "./load-boundary";
import { JOB_SETUP_FAILED, JOB_START_FAILED, windowsJobLaunch } from "./windows-job";
import { MetaToolCalls } from "./meta-tool-calls";
import { ambiguousServer } from "./mcp-tools";
import type { McpProxy } from "./mcp-proxy";
import { PromptSanitizer } from "./prompt-sanitize";
import { WireSteer, type WireSteerInbound, type WireSteerResult } from "./wire-steer";

export interface Context {
  cwd: string;
  env: Readonly<Record<string, string>>;
  sessionId?: string;
  /** The MCP server names this session was opened with. */
  mcpServerNames?: readonly string[];
  /**
   * Whose tools the wire names of `tool_search` and `tool_call` are in this session: the lazy
   * proxy's when the session's `paseo` server is the proxy, the upstream's when Paseo itself
   * was found to have tools of those names. Unset when neither is known.
   */
  metaTools?: "proxy" | "upstream";
  coerceToolArgs?: McpProxy["coerce"];
}
export interface OwnedTransport {
  stream: AcpStream;
  close(): Promise<void>;
  finished: Promise<void>;
  pid: number | undefined;
  watch: Watch;
  readonly usable: boolean;
  canWireSteer(nativeSessionId?: string): boolean;
  steerPrompt(
    nativeSessionId: string,
    prompt: readonly Record<string, unknown>[],
    options?: { timeoutMs?: number },
  ): Promise<WireSteerResult>;
}
const MAX_FRAME = 16 * 1024 * 1024;
function parse(line: string): AcpStreamMessage {
  if (
    line.startsWith("Open the following link to authenticate") ||
    line.startsWith("https://accounts.google.com/")
  )
    throw new Error(
      "Official CLI requires sign-in. Sign in with agy in a terminal on this host; the plugin does not collect authorization codes.",
    );
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    throw new Error(
      "Antigravity stdout returned non-ACP data. Check the CLI version and sign-in state.",
    );
  }
  if (!v || typeof v !== "object" || !("jsonrpc" in v) || v.jsonrpc !== "2.0")
    throw new Error("Invalid ACP message.");
  if (
    "method" in v &&
    v.method === "session/request_permission" &&
    "params" in v
  ) {
    const params = v.params as { toolCall?: Record<string, unknown> };
    if (params?.toolCall && params.toolCall.rawInput === undefined)
      params.toolCall.rawInput = null;
  }
  return v as AcpStreamMessage;
}

/** Own the official CLI and its process group. No credentials or raw stderr are logged. */
export function createTransport(
  launch: ProviderLaunch,
  context: Context,
  hint: (message: string) => void,
  limits: Limits = defaults,
  onFailure: (message: string) => void = () => {},
  onStall: (turnId: string) => void = () => {},
  stallConfig?: () => StallWatchConfig,
  onBlockedTurn: (turnId: string) => void = () => {},
): OwnedTransport {
  for (const [key, value] of Object.entries(limits)) {
    if ((key === "quietDiag" || key === "stall" || key === "blockedNotice") && value === undefined) continue;
    if (value === undefined || !Number.isFinite(value) || value <= 0)
      throw new Error("Watch time limits must be positive numbers.");
  }
  const win = process.platform === "win32";
  const run = win
    ? windowsJobLaunch(launch.command, launch.args)
    : { command: launch.command, args: launch.args, env: {} };
  const child = spawn(run.command, run.args, {
    cwd: context.cwd,
    env: { ...launch.env, ...context.env, ...run.env },
    shell: false,
    // Windows: the Job Object helper owns the tree; detached would only open a console.
    detached: !win,
    windowsHide: true,
    // Windows: the CLI's pipes travel as fds 3-5 and the helper hands them over and
    // drops its copies, so pipe closure behaves exactly like a direct spawn. fd 6 is
    // a sentinel only the CLI inherits: its EOF means the CLI itself has exited.
    stdio: win ? ["ignore", "ignore", "ignore", "pipe", "pipe", "pipe", "pipe"] : "pipe",
  });
  const [stdin, stdout, stderr, sentinel] = (
    win ? child.stdio.slice(3, 7) : [child.stdin, child.stdout, child.stderr]
  ) as [Writable, Readable, Readable, Readable?];
  let treeExited = false;
  if (sentinel) {
    const exitedTree = () => { treeExited = true; };
    sentinel.once("end", exitedTree).once("close", exitedTree).once("error", exitedTree).resume();
  }
  const watch = new Watch(limits, stallConfig);
  const promptSanitizer = new PromptSanitizer();
  const wireSteer = new WireSteer(watch.handoffPrompt.bind(watch));
  const toolResults = new ToolResultMapper();
  const nativeCards = new NativeToolCards();
  const metaToolCalls = new MetaToolCalls(context.mcpServerNames);
  // With a server such as `paseo_tool` the wire name does not say whose call it is, and
  // where Paseo has its own tool of that name a recorded call may well be that tool's.
  const metaToolsAmbiguous = context.metaTools === "upstream" ||
    ambiguousServer(context.mcpServerNames ?? []) !== undefined;
  // A session with the proxy owns the meta-tool names from before agy starts. Without it,
  // an approval that can still be answered is never rewritten from a guess; only replayed
  // history rows are, because they do not say whether the proxy was on and must stay
  // readable after the setting is turned off.
  const restoreMetaTool = (nativeSessionId: string, permission: boolean) => !metaToolsAmbiguous &&
    (context.metaTools === "proxy" || (!permission && watch.replaying(nativeSessionId)));
  const loadBoundary = new LoadBoundary();
  let boundaryPending = false;
  let releaseBoundary: (() => void) | undefined;
  const yieldTurn = () => new Promise<void>((resolve) => {
    const timer = setTimeout(done, 0);
    function done() {
      clearTimeout(timer);
      releaseBoundary = undefined;
      resolve();
    }
    releaseBoundary = done;
  });
  let finish!: () => void;
  const finished = new Promise<void>((r) => {
    finish = r;
  });
  let controller: ReadableStreamDefaultController<AcpStreamMessage>;
  let closed = false,
    closing: Promise<void> | undefined,
    failure: string | undefined;
  let rejectPendingWrite: (() => void) | undefined;
  let groupClosing: Promise<string | undefined> | undefined;
  const stopOwned = () => (groupClosing ??= stopProcessGroup(child.pid, undefined, () => treeExited));
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let exitInfo:
    | { code: number | null; signal: NodeJS.Signals | null }
    | undefined;
  let exited!: () => void;
  const exitObserved = new Promise<void>((resolve) => {
    exited = resolve;
  });
  let ending: Promise<void> | undefined;
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const recordFailure = (message: string) => {
    if (!failure) {
      failure = message;
      onFailure(message);
    }
  };
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      if (!closed) {
        closed = true;
        try {
          controller.close();
        } catch {
          /* consumer already cancelled */
        }
      }
      releaseBoundary?.();
      promptSanitizer.clear();
      wireSteer.close(failure);
      toolResults.clear();
      nativeCards.clear();
      metaToolCalls.clear();
      clearInterval(timer);
      clearTimeout(exitTimer);
      // A Web Streams abort/close queues behind an in-flight write. Release it
      // from this owned, out-of-band close path before waiting for process reap.
      rejectPendingWrite?.();
      stdin.destroy();
      watch.dispose();
      try {
        const error = await stopOwned();
        if (error) {
          recordFailure(error);
          hint(error);
        }
      } finally {
        stdin.destroy();
        stdout.destroy();
        stderr.destroy();
        sentinel?.destroy();
      }
    })().finally(finish));
  const fail = (message: string) => {
    if (closed) return;
    recordFailure(message);
    closed = true;
    controller.error(new Error(message));
    void close();
  };
  const applyInbound = (step: WireSteerInbound, now: number) => {
    if (step.retain) {
      const { sessionId, predecessorId, wireId } = step.retain;
      watch.retainSteer(sessionId, predecessorId, wireId, now);
    }
    if (step.watchFrame) watch.observe("in", step.watchFrame, now);
    if (!step.swallow && step.coreFrame)
      controller.enqueue(toolResults.map(step.coreFrame));
    if (step.synthetic) {
      for (const frame of step.synthetic) controller.enqueue(frame);
    }
    if (step.followUp) applyInbound(step.followUp, now);
  };
  const deliver = (wire: AcpStreamMessage) => {
    // Restore proxied Paseo calls first so the watch, the SDK and replay all see the real tool.
    // Restoring historical tool names is safe; applying today's schema to old inputs is not.
    const nativeSessionId = (wire as { params?: { sessionId?: unknown } }).params?.sessionId;
    const coerce = !metaToolsAmbiguous && context.metaTools === "proxy" && context.coerceToolArgs &&
      typeof nativeSessionId === "string" && !watch.replaying(nativeSessionId) ? context.coerceToolArgs : undefined;
    const frame = nativeCards.map(metaToolCalls.map(wire, restoreMetaTool, coerce));
    promptSanitizer.observeInbound(frame);
    const now = clock();
    // A late response must not clear an expired Stop between watchdog ticks.
    if (wireSteer.trackingSteer) {
      const failure = watch.cancelFailure(now) ?? wireSteer.check(now);
      if (failure) throw new Error(failure);
    }
    applyInbound(wireSteer.inbound(frame, now), now);
  };
  // agy >=1.5.15 finishes history before the load response. Preserve wire order;
  // a live session need not become quiet after that boundary.
  const consume = () => {
    let pos: number;
    while ((pos = buffer.indexOf("\n")) >= 0) {
      if (pos > MAX_FRAME) throw new Error("Antigravity message exceeded the maximum frame size.");
      const line = buffer.slice(0, pos).trim();
      buffer = buffer.slice(pos + 1);
      if (line) deliver(parse(line));
    }
    if (buffer.length > MAX_FRAME)
      throw new Error("Antigravity message exceeded the maximum frame size.");
  };
  const endOutput = (): Promise<void> =>
    (ending ??= (async () => {
      if (closed) return;
      try {
        buffer += decoder.end();
        consume();
        if (buffer.trim()) deliver(parse(buffer.trim()));
        buffer = "";
        // stdout EOF can precede Node's exit event. Briefly wait for metadata without
        // delaying delivery of already parsed final replies or inventing a failure code.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            exitObserved,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 100);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        if (closed) return;
        const detail = exitInfo?.signal
          ? ` (signal ${exitInfo.signal})`
          : typeof exitInfo?.code === "number"
            ? ` (exit code ${exitInfo.code})`
            : "";
        recordFailure(
          `Antigravity CLI closed output or exited${detail}. Refresh the session to continue; the message was not resent.`,
        );
        // close() preserves queued replies; error() would discard them.
        void close();
      } catch (e) {
        fail(e instanceof Error ? e.message : "ACP trailing frame error.");
      }
    })());
  const drainThenClose = () => {
    if (!closed && !exitTimer) {
      // Do not manufacture EOF while stdout is paused with unread final frames.
      // Reap pipe-holding descendants; only the real stdout 'end' flushes the decoder.
      exitTimer = setTimeout(() => {
        void stopOwned().then((error) => {
          if (error) {
            recordFailure(error);
            hint(error);
            void close();
          }
        });
      }, 1000);
      exitTimer.unref();
    }
  };
  const interval = Math.max(
    10,
    Math.min(500, limits.startup, limits.cancel, limits.quietDiag ?? 120_000,
      limits.stall ?? defaults.stall!, limits.blockedNotice ?? defaults.blockedNotice!),
  );
  let lastTick = Date.now();
  const clock = () => {
    const now = Date.now();
    if (now - lastTick > interval + 5000 || now < lastTick)
      wireSteer.resume(watch.resume(now, lastTick));
    lastTick = now;
    return now;
  };
  const timer = setInterval(() => {
    const now = clock();
    const result = watch.check(now);
    const deadlineFailure = result.failure ?? wireSteer.check(now);
    if (deadlineFailure) fail(deadlineFailure);
    else if (result.stall && !closed && !failure && !ending) onStall(result.stall);
    else if (result.blockedTurn && !closed && !failure && !ending && !exitInfo && !treeExited)
      onBlockedTurn(result.blockedTurn);
  }, interval);
  timer.unref();
  const source = new ReadableStream<AcpStreamMessage>({
    start(c) {
      controller = c;
    },
    cancel() {
      return close();
    },
  });
  const reader = source.getReader();
  const stream: AcpStream = {
    readable: new ReadableStream<AcpStreamMessage>({
      async pull(c) {
        if (boundaryPending) {
          boundaryPending = false;
          // Fixed SDK 0.17.3 drains notifications via setTimeout(0) after load.
          // First yield lets its continuation register that timer; the second
          // lets it finish before live frames enter the RPC reader. Never wait
          // for upstream silence. Close interrupts either scheduling turn.
          await yieldTurn();
          if (!closed) await yieldTurn();
        }
        // Drain already-decoded frames before resuming the pipe. Resuming on
        // every read lets each consumed frame admit another whole pipe chunk,
        // so a slow consumer can otherwise accumulate the producer's output.
        if (
          !closed &&
          controller.desiredSize !== null &&
          controller.desiredSize > 0
        ) {
          stdout.resume();
        }
        try {
          const next = await reader.read();
          if (next.done) {
            loadBoundary.clear();
            c.close();
          }
          else {
            const mapped = loadBoundary.incoming(next.value);
            boundaryPending = mapped.boundary;
            c.enqueue(mapped.frame);
          }
        } catch (e) {
          c.error(e);
        }
      },
      cancel(reason) {
        loadBoundary.clear();
        return reader.cancel(reason);
      },
    }),
    writable: new WritableStream<AcpStreamMessage>({
      write(frame) {
        if (closed) throw new Error(failure ?? "Antigravity connection is closed.");
        const outbound = promptSanitizer.sanitizeOutbound(frame);
        loadBoundary.outgoing(outbound);
        const conflict = wireSteer.observeOutbound(outbound);
        if (conflict) {
          fail(conflict);
          throw new Error(conflict);
        }
        watch.observe("out", outbound, Date.now());
        const seq = watch.activity.writeStart("method" in outbound ? outbound.method : undefined, Date.now());
        const cancelWritten = "method" in outbound && outbound.method === "session/cancel" &&
          "params" in outbound && outbound.params && typeof outbound.params === "object" &&
          "sessionId" in outbound.params && typeof outbound.params.sessionId === "string"
          ? watch.beginCancelWrite(outbound.params.sessionId) : undefined;
        return new Promise<void>((resolve, reject) => {
          let settled = false;
          const complete = (error?: Error | null) => {
            if (settled) return;
            settled = true;
            rejectPendingWrite = undefined;
            watch.activity.writeEnd(seq, !error, Date.now());
            // A successful local write is not a CLI acknowledgement, but prevents
            // a premature SDK request.completed from hiding a blocked write queue.
            if (!error && !closed) cancelWritten?.();
            if (error) reject(new Error(failure ?? "Antigravity connection is closed."));
            else resolve();
          };
          rejectPendingWrite = () => complete(new Error("closed"));
          try {
            stdin.write(JSON.stringify(outbound) + "\n", error => {
              if (settled) return;
              if (error && !closed) {
                recordFailure("Antigravity stdin pipe closed.");
                drainThenClose();
              }
              complete(error);
            });
          } catch {
            recordFailure("Failed to write to Antigravity stdin pipe.");
            drainThenClose();
            complete(new Error("write failed"));
          }
        });
      },
      close,
      abort: close,
    }),
  };
  child.once("error", () =>
    fail("Failed to start official agy; check Paseo's executable path."),
  );
  stdin.on("error", () => {
    if (!closed) {
      recordFailure("Antigravity stdin pipe closed.");
      drainThenClose();
    }
  });
  stdout.on("error", () => fail("Failed to read from Antigravity stdout pipe."));
  stderr.resume();
  stdout.on("data", (chunk: Buffer) => {
    if (closed) return;
    try {
      buffer += decoder.write(chunk);
      consume();
      if (controller.desiredSize !== null && controller.desiredSize <= 0)
        stdout.pause();
    } catch (e) {
      fail(e instanceof Error ? e.message : "ACP protocol error.");
    }
  });
  stdout.once("end", endOutput);
  child.once("exit", (code, signal) => {
    exitInfo = { code, signal };
    // The Windows helper reports what a direct spawn would have raised itself.
    if (win && code === JOB_START_FAILED) fail("Failed to start official agy; check Paseo's executable path.");
    if (win && code === JOB_SETUP_FAILED) fail("Could not create a Windows Job Object; the CLI process tree cannot be managed.");
    exited();
    if (stdout.readableEnded) void endOutput();
    else drainThenClose();
  });
  const usable = () => !closed && !failure && !ending && !exitInfo && !wireSteer.draining;
  const canWireSteerNow = (nativeSessionId?: string): boolean => {
    if (!usable()) return false;
    const target = nativeSessionId ?? watch.turn?.nativeSessionId;
    if (!target) return false;
    const activePromptId = watch.steerTarget(target);
    return wireSteer.canSteer(target, activePromptId);
  };
  const canWireSteer = (nativeSessionId?: string): boolean => {
    if (!usable()) return false;
    const target = nativeSessionId ?? watch.turn?.nativeSessionId;
    if (!target) return false;
    return canWireSteerNow(target) || wireSteer.hasPendingSteer(target);
  };
  let steerTail: Promise<void> = Promise.resolve();
  const steerPromptOnce = (
    nativeSessionId: string,
    prompt: readonly Record<string, unknown>[],
    options?: { timeoutMs?: number },
  ): Promise<WireSteerResult> => {
    if (!canWireSteerNow(nativeSessionId))
      return Promise.resolve({ ok: false, error: "Wire steer is not available for this turn." });
    if (stdin.destroyed)
      return Promise.resolve({ ok: false, error: "Antigravity connection is closed." });
    const sanitizedPrompt = promptSanitizer.sanitizePromptBlocks(nativeSessionId, prompt);
    const started = wireSteer.begin(nativeSessionId, sanitizedPrompt, options?.timeoutMs);
    if (!started.ok) return Promise.resolve(started);
    try {
      stdin.write(JSON.stringify(started.frame) + "\n", (error) => {
        if (error) fail("Antigravity stdin pipe closed.");
      });
    } catch {
      fail("Failed to write to Antigravity stdin pipe.");
    }
    return started.promise;
  };
  const steerPrompt = (
    nativeSessionId: string,
    prompt: readonly Record<string, unknown>[],
    options?: { timeoutMs?: number },
  ): Promise<WireSteerResult> => {
    // The owner wire ID may change between serialized steers, but the SDK
    // turn and its original RPC must both still be the ones we queued for.
    const turn = watch.turn;
    const coreId = wireSteer.coreId;
    const run = steerTail.then(() => {
      if (!turn || turn !== watch.turn || coreId === undefined || coreId !== wireSteer.coreId)
        return { ok: false as const, error: "Wire steer is not available for this turn." };
      return steerPromptOnce(nativeSessionId, prompt, options);
    });
    steerTail = run.then(() => undefined, () => undefined);
    return run;
  };
  return {
    stream,
    close,
    finished,
    pid: child.pid,
    watch,
    get usable() { return usable(); },
    canWireSteer,
    steerPrompt,
  };
}
