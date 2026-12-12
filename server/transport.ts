import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { Watch, defaults, type Limits, type StallWatchConfig } from "./watch";
import { stopProcessGroup } from "./process-group";
import { ToolResultMapper } from "./tool-results";
import { LoadBoundary } from "./load-boundary";
import { JOB_SETUP_FAILED, JOB_START_FAILED, windowsJobLaunch } from "./windows-job";
import { MetaToolCalls } from "./meta-tool-calls";
import { ambiguousServer } from "./mcp-tools";
import { preapproval, preapprovalReply, type ToolGrants } from "./tool-policy";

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
  /** Exact MCP tools Paseo preapproved for this session; their approvals are answered here. */
  toolGrants?: ToolGrants;
}
export interface OwnedTransport {
  stream: AcpStream;
  close(): Promise<void>;
  finished: Promise<void>;
  pid: number | undefined;
  watch: Watch;
  readonly usable: boolean;
  /** Stop was asked for: answer no approval here until the next prompt is written. */
  holdPreapproval(): void;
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
): OwnedTransport {
  for (const [key, value] of Object.entries(limits)) {
    if ((key === "quietDiag" || key === "stall") && value === undefined) continue;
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
  const toolResults = new ToolResultMapper();
  const metaToolCalls = new MetaToolCalls();
  /** Set from the moment Stop is asked for, before its cancel is written; cleared by the next prompt. */
  let stopping = false;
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
      toolResults.clear();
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
  const deliver = (wire: AcpStreamMessage) => {
    // Restore proxied Paseo calls first so the watch, the SDK and replay all see the real tool.
    const frame = metaToolCalls.map(wire, restoreMetaTool);
    // A preapproved tool is allowed once, here, exactly as Claude's allowedTools would run it:
    // the request never reaches Paseo, and every other approval still does.
    // After Stop, an approval goes to the SDK, which answers it as cancelled.
    const granted = closed || stopping
      ? undefined
      : preapproval(frame, context.toolGrants, context.mcpServerNames ?? [], context.metaTools, wire);
    if (granted) {
      console.log("[antigravity:tool-policy]", JSON.stringify({
        sessionId: context.sessionId, server: granted.server, tool: granted.tool }));
      // The Watch sees the approval and its answer, as it would for one Paseo answered.
      const now = Date.now();
      watch.observe("in", frame, now);
      const reply = preapprovalReply(granted);
      watch.observe("out", reply, now);
      const seq = watch.activity.writeStart(undefined, now);
      stdin.write(JSON.stringify(reply) + "\n", (error) => {
        watch.activity.writeEnd(seq, !error, Date.now());
        if (error && !closed) {
          recordFailure("Antigravity stdin pipe closed.");
          drainThenClose();
        }
      });
      return;
    }
    watch.observe("in", frame, Date.now());
    controller.enqueue(toolResults.map(frame));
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
      limits.stall ?? defaults.stall!),
  );
  let lastTick = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    if (now - lastTick > interval + 5000 || now < lastTick)
      watch.resume(now, lastTick);
    lastTick = now;
    const result = watch.check(now);
    if (result.failure) fail(result.failure);
    else if (result.stall && !closed && !failure && !ending) onStall(result.stall);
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
        loadBoundary.outgoing(frame);
        if ("method" in frame && frame.method === "session/cancel") stopping = true;
        if ("method" in frame && frame.method === "session/prompt") stopping = false;
        watch.observe("out", frame, Date.now());
        const seq = watch.activity.writeStart("method" in frame ? frame.method : undefined, Date.now());
        const cancelWritten = "method" in frame && frame.method === "session/cancel" &&
          "params" in frame && frame.params && typeof frame.params === "object" &&
          "sessionId" in frame.params && typeof frame.params.sessionId === "string"
          ? watch.beginCancelWrite(frame.params.sessionId) : undefined;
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
            stdin.write(JSON.stringify(frame) + "\n", error => {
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
  return {
    stream,
    close,
    finished,
    pid: child.pid,
    watch,
    get usable() { return !closed && !failure && !ending && !exitInfo; },
    holdPreapproval() { stopping = true; },
  };
}
