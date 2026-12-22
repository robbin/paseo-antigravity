import { AsyncLocalStorage } from "node:async_hooks";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { type AcpToolCallSnapshot, runAcpProvider } from "@getpaseo/plugin/server/acp";
import { ProviderInputSchema } from "@getpaseo/plugin/server/provider";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderRegistration,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import { toWireSteerBlocks } from "./wire-steer";
import {
  createTransport,
  type Context,
  type OwnedTransport,
} from "./transport";
import { DEFAULT_PROVIDER_ID } from "./provider-config";
import { vendor, options } from "./vendor";
import { defaults, turnMetadata, type Limits } from "./watch";
import { normalizeSessionCwds } from "./session-cwd";
import { checkCliVersion, cliVersion } from "./cli-version";
import { prepareWindowsHelper, WindowsHelperError } from "./windows-job";
import { createCatalogCacheKey, getCatalogCacheKey, invalidCatalogCwd } from "./catalog-cache-key";
import { Recovery, type RecoveryConfig, type RecoveryOptions } from "./recovery";
import { STALL_RECOVERY_DEFAULTS } from "../shared/settings";
import {
  createRecoverySettingsStore,
  type LocalActivitySettingsStore,
  type McpProxySettingsStore,
  type RecoverySettingsStore,
  type StallRecoverySettingsHandle,
} from "./settings-store";
import { createMcpProxy, MetaToolCollision, paseoUpstream, type McpProxy } from "./mcp-proxy";
import { definitionIdentity } from "./subagent-definitions";
import { ambiguousServer } from "./mcp-tools";
import type { SessionRegistry } from "./session-registry";
import { isSafeSessionId, resolveAntigravityAppDataDir } from "./subagent-transcript";
import {
  createAntigravityActivityObserver,
  type ActivityObserver,
  type ActivityObserverEvent,
} from "./subagents";

// Capture diagnostics per request object so reused IDs cannot inherit old failures.
interface RequestState {
  type: ProviderInput["type"];
  cancelling?: boolean;
  failure?: string;
  sessionId?: string;
  /** A `session.open` that has not settled; "proxied" when it may get the Paseo MCP proxy. */
  open?: "plain" | "proxied";
  /** The session's Paseo MCP proxy, until the transport that owns its lifetime exists. */
  proxy?: McpProxy;
  proxyOwned?: boolean;
  history?: "replay" | "skip";
  env?: Context["env"];
  replayCalls?: Map<string, AcpToolCallSnapshot>;
  wrap?: readonly [string, ...string[]];
}
// Defer initial local subagent projection briefly past `session.ready` so Paseo's
// `registerSession` finishes awaiting DB/state setup and calls `subscribeToSession`
// before child `session.opened` descriptors are emitted.
const DEFAULT_SUBAGENT_READY_DELAY_MS = 500;

interface SessionActivityState {
  parentOpened: boolean;
  readyEmitted: boolean;
  closed: boolean;
  observer?: ActivityObserver;
  buffered: ActivityObserverEvent[];
  linkedCalls: Map<string, ProviderToolCallDetail>;
  readyTimer?: ReturnType<typeof setTimeout>;
}
/** How a session's proxy start ended: the proxy, or why the session opens without one. */
interface ProxyStart {
  proxy?: McpProxy;
  note?: string;
  /** Paseo itself has a tool named like a meta-tool. */
  upstreamOwnsNames?: boolean;
}
// Added after our minimum SDK. Only negotiated connections accept this input.
type Cancel = { type: "request.cancel"; requestId: string };
type SessionOpen = Extract<ProviderInput, { type: "session.open" }>;

export function provider(
  testOptions: {
    id?: string;
    label?: string;
    description?: string;
    requiresConfiguration?: boolean;
    limits?: Limits;
    recovery?: RecoveryOptions;
    settings?: StallRecoverySettingsHandle;
    settingsStore?: RecoverySettingsStore;
    // Opt-in Paseo MCP lazy proxy. Absent or disabled leaves session.open untouched.
    mcpProxyStore?: McpProxySettingsStore;
    // Opt-in read-only local transcript and swarm subsession observer (off by default).
    localActivityStore?: LocalActivitySettingsStore;
    sessionRegistry?: SessionRegistry;
    // Explicit dependency injection for a proxy that cannot start, never a daemon setting.
    createMcpProxy?: typeof createMcpProxy;
    // Test-only time scale override for converting stallTimeoutSeconds to ms.
    stallMsFromSeconds?: (seconds: number) => number;
    closeTimeoutMs?: number;
    statusTimeoutMs?: number;
    subagentReadyDelayMs?: number;
    // Explicit dependency injection for mock executables, never a daemon setting.
    checkVersion?: typeof checkCliVersion;
    runAcpProvider?: typeof runAcpProvider;
    prepareHelper?: () => Promise<unknown>;
  } = {},
): ProviderRegistration {
  const id = testOptions.id ?? DEFAULT_PROVIDER_ID;
  const label = testOptions.label ?? "Better Paseo Antigravity";
  const prepareHelper =
    testOptions.prepareHelper ??
    (process.platform === "win32" ? prepareWindowsHelper : undefined);
  return {
    id,
    label,
    icon: "icon.svg",
    description: testOptions.description ?? "Reuses official CLI sign-in and configuration; optional SSE stall auto-recovery (off by default, configurable in plugin settings).",
    ...(testOptions.requiresConfiguration === undefined
      ? {}
      : { requiresConfiguration: testOptions.requiresConfiguration }),
    command: ["agy", "acp", "--disable-telemetry"],
    getCatalogCacheKey: id === DEFAULT_PROVIDER_ID ? getCatalogCacheKey : createCatalogCacheKey(id),
    docsUrl: "https://paseo.sh/docs/supported-providers/antigravity",
    installation: {
      installUrl: "https://antigravity.google/docs/getting-started?tab=cli",
      async inspect({ launch, signal }) {
        if (!launch?.resolved) return { status: "not_installed" };
        const prefix = launch.args.indexOf("acp");
        try {
          const { stdout } = await execCommand(
            launch.command,
            [...(prefix < 0 ? launch.args : launch.args.slice(0, prefix)), "--version"],
            { env: launch.env, signal, timeout: 10000, maxBuffer: 8192 },
          );
          return { status: "installed", version: cliVersion(stdout) };
        } catch {
          // Preserve cancellation without exposing the caller's reason or exec output.
          if (signal.aborted) {
            const error = new Error("CLI installation inspection cancelled.");
            error.name = "AbortError";
            throw error;
          }
          throw new Error("CLI installation inspection failed or timed out.");
        }
      },
    },
    async status({ launch }) {
      if (!launch)
        return { available: false, diagnostic: "Official agy CLI not found." };
      const ssh = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"].find(
        (key) => launch.env[key],
      );
      const signIn = ssh
        ? `SSH environment (${ssh}): CLI sign-in source may differ from a local terminal.`
        : "Non-SSH environment: uses the CLI's existing sign-in source.";
      const deadline =
        Date.now() +
        (testOptions.statusTimeoutMs ?? options.startupTimeoutMs ?? 95000);
      const remaining = () => Math.max(1, deadline - Date.now());
      let phase = "CLI version check";
      let safeFailure: string | undefined;
      try {
        const version = await (testOptions.checkVersion ?? checkCliVersion)(launch, remaining());
        phase = "ACP handshake";
        const probes = new Set<OwnedTransport>();
        try {
          const probe = runAcpProvider({
            id,
            label,
            acpOptions: { startupTimeoutMs: remaining() },
            connector: async () => {
              if (prepareHelper) {
                try {
                  await prepareHelper();
                } catch (error) {
                  if (error instanceof WindowsHelperError) safeFailure ??= error.message;
                  throw error;
                }
              }
              const t = createTransport(
                launch,
                { cwd: homedir(), env: {} },
                () => {},
                {
                  ...defaults,
                  startup: Math.min(defaults.startup, remaining()),
                },
                (message) => {
                  safeFailure ??= message;
                },
                () => {},
                () => ({ enabled: false, stallMs: defaults.stall! }),
              );
              probes.add(t);
              return t.stream;
            },
          });
          const connection = await probe.connect({
            launch,
            versions: [1],
            capabilities: [],
          });
          await connection.close();
        } finally {
          await Promise.allSettled([...probes].map((t) => t.close()));
        }
        return {
          available: true,
          diagnostic: `CLI ${version} and ACP handshake succeeded. Account and model access are still verified when opening a session.\n${signIn}`,
        };
      } catch (error) {
        if (phase === "CLI version check" && error instanceof Error)
          safeFailure = error.message;
        return {
          available: false,
          // Only our fixed transport diagnostics are safe to show. Never echo raw
          // exec/SDK errors, which can contain command output or an authorization URL.
          diagnostic: `${safeFailure ?? `${phase} failed or exceeded the startup timeout. Check the executable, acp arguments, and sign-in environment.`}\n${signIn}`,
        };
      }
    },
    async connect(request): Promise<ProviderConnection> {
      if (!request.launch) throw new Error("Missing official CLI launch configuration.");
      const launch = request.launch;
      await (testOptions.checkVersion ?? checkCliVersion)(launch);
      const scope = new AsyncLocalStorage<Context & { request?: RequestState; transport?: OwnedTransport }>();
      const owned = new Set<OwnedTransport>();
      const proxies = new Set<McpProxy>();
      const releaseProxy = (proxy: McpProxy) => {
        proxies.delete(proxy);
        return proxy.close();
      };
      const mcpProxyStore = testOptions.mcpProxyStore;
      const localActivityStore = testOptions.localActivityStore;
      const sessionRegistry = testOptions.sessionRegistry;
      const defaultAppDataDir = resolveAntigravityAppDataDir(launch);
      sessionRegistry?.setDefaultAppDataDir(id, defaultAppDataDir);
      const waitStoreReady = async (target: { ready(): Promise<unknown> } | undefined) => {
        if (!target) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          target.ready(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2000);
            timer.unref();
          }),
        ]);
        clearTimeout(timer);
      };
      // Stores read their defaults until loaded, so a slow or stuck first read only delays
      // startup briefly; it must not hold up the provider.
      await Promise.all([waitStoreReady(mcpProxyStore), waitStoreReady(localActivityStore)]);
      const readyDelayMs = Math.max(0, testOptions.subagentReadyDelayMs ?? DEFAULT_SUBAGENT_READY_DELAY_MS);
      const activities = new Map<string, SessionActivityState>();
      const pendingReady = new Set<string>();
      const stopSessionActivity = (sessionId: string) => {
        const activity = activities.get(sessionId);
        if (!activity) return;
        if (activity.readyTimer !== undefined) {
          clearTimeout(activity.readyTimer);
          activity.readyTimer = undefined;
        }
        // onClose synchronously cancels reads and forwards child terminal events.
        void activity.observer?.onClose();
        sessionRegistry?.unregister(sessionId, id);
        activities.delete(sessionId);
        activity.closed = true;
        activity.buffered.length = 0;
      };
      const markActivityReady = (sessionId: string, activity: SessionActivityState) => {
        if (closed || activities.get(sessionId) !== activity || activity.closed) return;
        if (activity.readyTimer !== undefined) {
          clearTimeout(activity.readyTimer);
          activity.readyTimer = undefined;
        }
        if (activity.readyEmitted) return;
        activity.readyEmitted = true;
        const buffered = activity.buffered.splice(0);
        for (const childEvent of buffered) emit(childEvent as ProviderEvent);
        void activity.observer?.onReady();
      };
      const scheduleActivityReady = (sessionId: string, activity: SessionActivityState) => {
        if (closed || activities.get(sessionId) !== activity || activity.closed) return;
        if (activity.readyEmitted || activity.readyTimer !== undefined) return;
        if (readyDelayMs === 0) {
          markActivityReady(sessionId, activity);
          return;
        }
        const timer = setTimeout(() => {
          if (activity.readyTimer === timer) activity.readyTimer = undefined;
          markActivityReady(sessionId, activity);
        }, readyDelayMs);
        timer.unref?.();
        activity.readyTimer = timer;
      };
      // While a session's open waits for its proxy to listen, later requests for that
      // session wait too, so they reach the SDK in the order they were sent.
      const opening = new Map<string, Promise<void>>();
      // Proxies that are still reading the upstream list; closing the provider stops them.
      const starting = new Set<{ controller: AbortController; done: Promise<ProxyStart> }>();
      const listeners = new Set<(e: ProviderEvent) => void>();
      const transports = new Map<string, OwnedTransport>();
      const sessionCapabilities = new Map<string, readonly string[]>();
      const failures = new Map<string, string>();
      // All host request IDs share the SDK acknowledgement namespace, not only
      // Stop IDs. Reserve before dispatch to reject collisions in either order.
      const requests = new Map<string, RequestState>();
      const stops = new Map<string, { transport: OwnedTransport; token: number }>();
      const settleStop = (id: string, phase: "acknowledged" | "rejected" | "disposed" = "acknowledged", succeeded = true) => {
        const stop = stops.get(id);
        if (!stop) return;
        stops.delete(id);
        if (phase === "acknowledged") stop.transport.watch.acknowledgeStop(stop.token, succeeded);
        else stop.transport.watch.settleStop(stop.token, phase);
      };
      // send() acknowledges admission, not execution. prompt_result settles
      // each queued request, including failures reported asynchronously.
      const replacements = new Map<string, Set<string>>();
      const forgetReplacement = (sessionId: string, messageId: string) => {
        const pending = replacements.get(sessionId);
        pending?.delete(messageId);
        if (!pending?.size) replacements.delete(sessionId);
      };
      let closed = false;
      let connectionClosing: Promise<void> | undefined;
      const emit = (e: ProviderEvent) => {
        if (!closed) for (const l of listeners) l(e);
      };
      const store = testOptions.settingsStore ??
        (testOptions.settings ? createRecoverySettingsStore(testOptions.settings) : undefined);
      const ownsStore = !testOptions.settingsStore && store !== undefined;
      if (store) await store.ready();
      const stallMsFromSeconds = testOptions.stallMsFromSeconds ?? ((seconds: number) => seconds * 1000);
      const getRecoveryConfig = (): RecoveryConfig => {
        if (testOptions.recovery?.getConfig) return testOptions.recovery.getConfig();
        if (store) {
          const s = store.get();
          return {
            enabled: s.enabled,
            stallMs: stallMsFromSeconds(s.stallTimeoutSeconds),
            maxContinuations: s.maxContinuations,
          };
        }
        return {
          enabled: testOptions.recovery?.enabled ?? STALL_RECOVERY_DEFAULTS.enabled,
          stallMs: testOptions.limits?.stall ?? defaults.stall!,
          maxContinuations: testOptions.recovery?.maxContinuations ?? STALL_RECOVERY_DEFAULTS.maxContinuations,
        };
      };
      const pending = (sessionId: string) => (replacements.get(sessionId)?.size ?? 0) > 0 ||
        [...requests.values()].some(r => r.sessionId === sessionId);
      const recovery = new Recovery({
        transport: sessionId => transports.get(sessionId),
        // Do not enqueue an automatic prompt behind configure/open/close work in
        // the SDK mutation lane: an admitted queued prompt cannot be retracted.
        pending,
        send: input => connection.send(input, true),
        emit,
      }, testOptions.limits?.stall ?? defaults.stall!, {
        ...testOptions.recovery,
        getConfig: getRecoveryConfig,
      });
      const offSettings = store?.onChange(() => {
        const now = Date.now();
        for (const t of transports.values()) t.watch.syncRecovery(now);
        recovery.onConfigChange();
      });
      const offLocalActivity = localActivityStore?.onChange((values) => {
        if (!values.enabled) {
          for (const request of requests.values()) {
            if (!request.open) continue;
            request.history = "skip";
            delete request.replayCalls;
          }
        }
        for (const activity of activities.values()) {
          activity.observer?.setEnabled(values.enabled);
        }
      });
      const cleanupSettings = () => {
        offSettings?.();
        offLocalActivity?.();
        if (ownsStore) store?.dispose();
      };
      const mcpProxyNotice = (sessionId: string, title: string) => emit({ type: "session.notice",
        sessionId, notice: { id: "antigravity-mcp-proxy", severity: "warning", title } });
      /** Set only for an open that gets the proxy path: setting on, and Paseo's own server. */
      const mcpProxyTarget = (input: ProviderInput) => {
        if (input.type !== "session.open") return;
        const settings = mcpProxyStore?.get();
        const upstream = settings?.enabled ? paseoUpstream("paseo", input.config.mcpServers.paseo) : undefined;
        return settings && upstream ? { settings, upstream } : undefined;
      };
      /** Never rejects: without a proxy the session opens exactly as it would with the setting off. */
      const startMcpProxy = (
        input: SessionOpen,
        target: NonNullable<ReturnType<typeof mcpProxyTarget>>,
      ): Promise<ProxyStart> => {
        const { sessionId } = input;
        const inactive = "The Paseo MCP lazy proxy is inactive for this session: ";
        const other = ambiguousServer(Object.keys(input.config.mcpServers));
        // Its tools share agy's wire names with the meta-tools, so a call could not be
        // attributed. Leave this session unproxied.
        if (other !== undefined)
          return Promise.resolve({ note: `${inactive}the MCP server "${other}" makes its tool names ambiguous.` });
        const server = input.config.mcpServers.paseo;
        const controller = new AbortController();
        const done = (testOptions.createMcpProxy ?? createMcpProxy)({
          upstream: target.upstream,
          headers: "headers" in server ? server.headers : undefined,
          directTools: target.settings.directTools,
          signal: controller.signal,
          // Tool names, counts and redacted schema paths only; never arguments or credentials.
          onCoerced: event => console.log("[antigravity:mcp-proxy:coerced]", JSON.stringify({ sessionId, ...event })),
          onExposure: exposure => console.log("[antigravity:mcp-proxy]", JSON.stringify({ sessionId, ...exposure })),
          onShadowed: names => mcpProxyNotice(sessionId,
            `A Paseo tool named ${names.join(" and ")} appeared after this session started and is hidden in it. Reconnect the session to use it.`),
        }).then((proxy): ProxyStart => {
          proxies.add(proxy);
          return { proxy };
        }, (error): ProxyStart => error instanceof MetaToolCollision
          ? { upstreamOwnsNames: true, note: `${inactive}a Paseo tool is already named ${error.names.join(" and ")}.` }
          : { note: "The Paseo MCP lazy proxy could not start. This session uses the full Paseo tool list." });
        const entry = { controller, done };
        starting.add(entry);
        void done.then(() => starting.delete(entry));
        return done;
      };
      // The ACP reader inherits the connector's session.open context. Use
      // that transport identity, not just a host ID that can be reopened.
      const transformer: typeof vendor = {
        ...vendor,
        toolCall(call, context) {
          // Some agy history frames identify native calls by title alone.
          const named = !call.name && call.title === "invoke_subagent" &&
            !("mcp" in call && call.mcp) && !definitionIdentity(call.name, call.title, call.input)
            ? { ...call, name: call.title } : call;
          const mapped = vendor.toolCall ? vendor.toolCall(named, context) : named;
          const origin = scope.getStore()?.transport;
          const current = transports.get(context.sessionId);
          if (!origin || origin === current) {
            const activity = activities.get(context.sessionId);
            if (activity) activity.observer?.onToolCall(mapped);
            else if (mapped.name === "invoke_subagent" && localActivityStore?.get().enabled) {
              // session/load can deliver history before the SDK opens its parent.
              const open = scope.getStore()?.request;
              if (open?.sessionId === context.sessionId) open.replayCalls?.set(mapped.id, mapped);
            }
          }
          return mapped;
        },
        toolCallTimeline(call, context) {
          const result = vendor.toolCallTimeline(call, context);
          const transport = scope.getStore()?.transport;
          const native = transport?.watch.sdkNativeSessionId;
          if (native && transport && transports.get(context.sessionId) === transport)
            transport.watch.toolTimeline(native, call.id, !result ? "ordinary" : result.items.length ? "todo" : "hidden");
          return result;
        },
      };
      const shim = (testOptions.runAcpProvider ?? runAcpProvider)({
        id,
        label,
        acpOptions: options,
        transformers: [transformer],
        connector: async () => {
          const context = scope.getStore() ?? { cwd: homedir(), env: {} };
          if (context.sessionId) failures.delete(context.sessionId);
          if (prepareHelper) {
            try {
              await prepareHelper();
            } catch (error) {
              if (error instanceof WindowsHelperError) {
                if (context.request) context.request.failure ??= error.message;
                if (context.sessionId && !failures.has(context.sessionId))
                  failures.set(context.sessionId, error.message);
              }
              throw error;
            }
          }
          if (closed) throw new Error("Provider is closed.");
          const transport = createTransport(
            launch,
            context,
            (message) => {
              if (context.sessionId) {
                emit({
                  type: "session.notice",
                  sessionId: context.sessionId,
                  notice: {
                    id: "antigravity-progress",
                    severity: "warning",
                    title: message,
                  },
                });
              }
            },
            testOptions.limits,
            (message) => {
              if (context.request) context.request.failure ??= message;
              if (context.sessionId && !failures.has(context.sessionId))
                failures.set(context.sessionId, message);
            },
            turnId => {
              if (context.sessionId && transports.get(context.sessionId) === transport)
                recovery.stall(context.sessionId, turnId);
            },
            () => {
              const cfg = getRecoveryConfig();
              return { enabled: cfg.enabled, stallMs: cfg.stallMs };
            },
            turnId => {
              const { sessionId } = context;
              if (closed || !sessionId || transports.get(sessionId) !== transport || !transport.usable ||
                  transport.watch.turn?.turnId !== turnId) return;
              if (pending(sessionId)) {
                transport.watch.deferBlockedNotice(turnId);
                return;
              }
              emit({ type: "session.notice", sessionId, notice: {
                id: "antigravity-blocked-turn",
                severity: "warning",
                title: "Antigravity has been silent for 5 minutes after replying. A run_command tool is still open. Check whether it is still running, or use Stop if needed.",
              } });
            },
          );
          if (context.sessionId) {
            context.transport = transport;
            transports.set(context.sessionId, transport);
          }
          owned.add(transport);
          // The proxy lives exactly as long as the agy process that was told its address:
          // close, cancel-retire, crash and plugin shutdown all end here.
          const proxy = context.request?.proxy;
          if (proxy && context.request) {
            context.request.proxyOwned = true;
            void transport.finished.then(() => releaseProxy(proxy));
          }
          void transport.finished.then(() => {
            owned.delete(transport);
            for (const [id, stop] of stops)
              if (stop.transport === transport) settleStop(id, "disposed");
            // SDK terminal events may arrive after process cleanup. Keep its Watch
            // until session.closed/reopen so the terminal turn diagnostic survives.
          });
          return transport.stream;
        },
      });
      let core: ProviderConnection;
      try {
        core = await shim.connect(request);
      } catch (e) {
        cleanupSettings();
        await Promise.allSettled([...owned].map((t) => t.close()));
        throw e;
      }
      const capabilities =
        request.capabilities.includes("session.subsession") &&
        !core.capabilities.includes("session.subsession")
          ? [...core.capabilities, "session.subsession"]
          : core.capabilities;
      const subsessionEnabled = capabilities.includes("session.subsession");
      const cancel = async (input: Cancel) => {
        if (!core.capabilities.includes("request.cancel")) return;
        const original = requests.get(input.requestId);
        if (!original || original.cancelling ||
            (original.type !== "catalog" && original.type !== "sessions")) return;
        original.cancelling = true;
        try {
          await (core as ProviderConnection & { send(input: Cancel): Promise<void> }).send(input);
        } catch (error) {
          original.cancelling = false;
          throw error;
        }
        // The SDK suppresses aborted probes' terminal events. A racing reply
        // may already have released this ID and the host may have reused it.
        if (requests.get(input.requestId) === original) requests.delete(input.requestId);
      };
      const off = core.onEvent((e) => {
        const wireStopReason = "sessionId" in e
          ? transports.get(e.sessionId)?.watch.turn?.stopReason : undefined;
        const requestFailure = e.type === "request.failed"
          ? requests.get(e.requestId)?.failure : undefined;
        const openRequest = e.type === "session.opened" && e.restoration === "core" && !e.parentSessionId
          ? ((typeof e.requestId === "string" ? requests.get(e.requestId) : undefined) ?? scope.getStore()?.request)
          : undefined;
        if ((e.type === "request.completed" || e.type === "request.failed" ||
            e.type === "catalog" || e.type === "sessions" || e.type === "session.ready") &&
            typeof e.requestId === "string") {
          const settled = requests.get(e.requestId);
          // ACP publishes probe results (including failures) from the async
          // dispatch that admitted them. A late reply must not settle a new
          // probe or Stop that has since taken the same host ID.
          const origin = scope.getStore()?.request;
          if ((origin?.type === "catalog" || origin?.type === "sessions") && origin !== settled) return;
          if ((e.type === "catalog" || e.type === "sessions") && settled?.type !== e.type) return;
          // An open that settled before any agy process started leaves nothing to own its proxy.
          if (settled?.proxy && !settled.proxyOwned) void releaseProxy(settled.proxy);
          requests.delete(e.requestId);
          if (settled?.type === "session.interrupt")
            settleStop(e.requestId, "acknowledged", e.type !== "request.failed");
          if (settled?.cancelling) return;
        }
        if (e.type === "session.prompt_result")
          forgetReplacement(e.sessionId, e.clientMessageId);
        if (e.type === "session.closed" || e.type === "session.runtime_failed") {
          stopSessionActivity(e.sessionId);
          pendingReady.delete(e.sessionId);
          sessionCapabilities.delete(e.sessionId);
          replacements.delete(e.sessionId);
        }
        // Paseo validates the import directory before sending session.open.
        if (e.type === "sessions")
          e = {
            ...e,
            sessions: normalizeSessionCwds(e.sessions),
          };
        if (
          e.type === "request.failed" ||
          e.type === "session.runtime_failed" ||
          (e.type === "session.turn" && e.state === "failed")
        ) {
          const reason = e.type === "request.failed" ? requestFailure : failures.get(e.sessionId);
          if (
            reason &&
            [
              "ACP transport closed unexpectedly",
              "Connection closed",
              "ACP connection closed",
              "ACP turn failed",
            ].includes(e.error?.message ?? "")
          )
            e = { ...e, error: { ...e.error, message: reason } };
        }
        if (e.type === "session.opened" && !e.parentSessionId) {
          sessionCapabilities.set(e.sessionId, e.capabilities);
        }
        if (e.type === "session.closed") {
          transports.delete(e.sessionId);
          failures.delete(e.sessionId);
        }
        if (
          e.type === "session.opened" &&
          !e.parentSessionId &&
          subsessionEnabled &&
          !e.capabilities.includes("session.subsession")
        ) {
          e = { ...e, capabilities: [...e.capabilities, "session.subsession"] };
        }
        let openedActivity: { sessionId: string; activity: SessionActivityState } | undefined;
        if (e.type === "session.opened" && e.restoration === "core" && !e.parentSessionId) {
          const history = openRequest?.history ?? "skip";
          const wrap = openRequest?.wrap;
          const sessionLaunch = { ...launch, env: { ...launch.env, ...openRequest?.env } };
          const transport = transports.get(e.sessionId);
          const persistenceData = e.persistence?.data;
          const persistedId =
            persistenceData &&
            typeof persistenceData === "object" &&
            !Array.isArray(persistenceData) &&
            typeof persistenceData.sessionId === "string"
              ? persistenceData.sessionId
              : undefined;
          const nativeSessionId = transport?.watch.sdkNativeSessionId ?? persistedId;
          stopSessionActivity(e.sessionId);
          const activity: SessionActivityState = {
            parentOpened: false,
            readyEmitted: false,
            closed: false,
            buffered: [],
            linkedCalls: new Map(),
          };
          activities.set(e.sessionId, activity);
          openedActivity = { sessionId: e.sessionId, activity };
          const appDataDir = wrap?.length ? null : resolveAntigravityAppDataDir(sessionLaunch);
          sessionRegistry?.register(e.sessionId, appDataDir && nativeSessionId && isSafeSessionId(nativeSessionId)
            ? { nativeSessionId, appDataDir, cwd: e.cwd, providerId: id }
            : { observable: false, nativeSessionId, cwd: e.cwd, providerId: id });
          if (subsessionEnabled && nativeSessionId) {
            const sessionId = e.sessionId;
            activity.observer = createAntigravityActivityObserver(
              {
                sessionId,
                nativeSessionId,
                cwd: e.cwd,
                launch: sessionLaunch,
                wrap,
                history,
                emit(obsEvent) {
                  if (closed || activities.get(sessionId) !== activity || activity.closed) return;
                  if (obsEvent.type === "timeline.item" && obsEvent.sessionId === sessionId &&
                      obsEvent.item.type === "tool_call" && obsEvent.item.detail.type === "sub_agent") {
                    activity.linkedCalls.set(obsEvent.item.callId, obsEvent.item.detail);
                  }
                  if (!activity.readyEmitted) {
                    activity.buffered.push(obsEvent);
                    return;
                  }
                  emit(obsEvent as ProviderEvent);
                },
              },
              {
                enabled: () => (localActivityStore ? localActivityStore.get().enabled : false),
              },
            );
            openRequest?.replayCalls?.forEach((call) => activity.observer?.onToolCall(call));
          }
          if (openRequest) delete openRequest.replayCalls;
        }
        if (e.type === "session.turn") {
          const watch = transports.get(e.sessionId)?.watch;
          if (e.state === "started") watch?.startTurn(e.turnId);
          else {
            activities.get(e.sessionId)?.observer?.onTurnEnd({ turnId: e.turnId, state: e.state });
            if (watch?.turn?.turnId === e.turnId) {
              const t = watch.turn;
              // A successor can retire a deferred turn without wire cancel. Read
              // the queue at settlement, not when callers enqueue against an old turn.
              t.replaced ||= (replacements.get(e.sessionId)?.size ?? 0) > 0;
              const metadata = turnMetadata(t);
              console.log("[antigravity:turn-end]", JSON.stringify({ sessionId: e.sessionId,
                state: e.state, ...metadata, endedAt: Date.now() }));
              const silentCompact =
                t.stopReason === "end_turn" &&
                t.errorCode === undefined &&
                (t.bareCompact === true || (t.bareCompact === undefined && t.compacted));
              const empty = !t.text && !t.results && !t.todo && !silentCompact;
              if (e.state === "completed" && !metadata.canceled && !t.replaced &&
                  (empty || watch.hasUnansweredTools()))
                emit({
                  type: "session.notice",
                  sessionId: e.sessionId,
                  notice: {
                    id: empty ? "antigravity-empty" : "antigravity-tool-only",
                    severity: empty ? "warning" : "info",
                    title: empty
                      ? "Turn ended without returning text or tool results. Check the official CLI for errors; the message was not resent."
                      : `Turn ended after foreground tools ${t.failed ? "failed" : "completed"} without returning a follow-up reply; the message was not resent.`,
                  },
                });
              watch.endTurn(e.turnId, e.state);
            }
          }
        }
        if (e.type === "timeline.item" && e.item.type === "tool_call") {
          const transport = transports.get(e.sessionId);
          const origin = scope.getStore()?.transport;
          const watch = !origin || origin === transport ? transport?.watch : undefined;
          const native = watch?.sdkNativeSessionId;
          if (native && watch) {
            if (e.item.status !== "canceled") watch.toolPublished(native, e.item.callId);
            if (["completed", "failed", "canceled"].includes(e.item.status)) watch.finishTool(native, e.item.callId);
          }
          // Both SDKs publish the ordinary card *after* the transformer.
          // Keep their status/error and watch accounting, but never lose a link.
          const linked = !origin || origin === transport
            ? activities.get(e.sessionId)?.linkedCalls.get(e.item.callId) : undefined;
          if (linked && e.item.name === "invoke_subagent" && e.item.detail.type === "plain_text") {
            e = { ...e, item: { ...e.item, detail: linked } };
          }
        }
        if (!recovery.event(e, wireStopReason)) emit(e);
        if (
          openedActivity &&
          !closed &&
          activities.get(openedActivity.sessionId) === openedActivity.activity &&
          !openedActivity.activity.closed
        ) {
          openedActivity.activity.parentOpened = true;
          if (pendingReady.delete(openedActivity.sessionId)) {
            scheduleActivityReady(openedActivity.sessionId, openedActivity.activity);
          }
        }
        if (e.type === "session.ready") {
          const activity = activities.get(e.sessionId);
          if (activity?.parentOpened && !activity.closed) {
            scheduleActivityReady(e.sessionId, activity);
          } else {
            pendingReady.add(e.sessionId);
          }
        }
      });
      const connection = {
        version: core.version,
        capabilities,
        onEvent(l: (e: ProviderEvent) => void) {
          listeners.add(l);
          return () => {
            listeners.delete(l);
          };
        },
        send(input: ProviderInput | Cancel, automatic = false): Promise<void> {
          if (closed) return Promise.reject(new Error("Provider is closed."));
          if (input.type === "request.cancel") return cancel(input);
          const requestId = "requestId" in input && typeof input.requestId === "string"
            ? input.requestId : undefined;
          const target = mcpProxyTarget(input);
          if (input.type === "session.open") {
            // The SDK registers a session only when its open has finished, and until then it
            // admits a second open of the same ID. A proxied session must have one runtime,
            // so its ID is taken from the moment its open is received.
            const opens = [...requests.values()].filter(r => r.open && r.sessionId === input.sessionId);
            if (opens.some(r => r.open === "proxied") || (target && opens.length))
              return Promise.reject(new Error(`Session already exists: ${input.sessionId}`));
          }
          const gatedSession = "sessionId" in input ? input.sessionId : undefined;
          const gate = gatedSession === undefined ? undefined : opening.get(gatedSession);
          if (gate) {
            // Only the dispatch waits. The request ID is taken now, as for any request.
            if (requestId !== undefined && requests.has(requestId))
              return Promise.reject(new Error("Request ID is already in use."));
            const held: RequestState = { type: input.type, sessionId: gatedSession };
            if (requestId !== undefined) requests.set(requestId, held);
            return gate.then(() => {
              if (requestId !== undefined && requests.get(requestId) === held) requests.delete(requestId);
              return connection.send(input, automatic);
            });
          }
          if (requestId !== undefined && requests.has(requestId))
            return Promise.reject(new Error("Request ID is already in use."));
          if (input.type === "catalog" && input.cwd !== undefined && !isAbsolute(input.cwd))
            return Promise.reject(new Error(invalidCatalogCwd));
          if (!automatic) recovery.userInput(input);
          if (input.type === "session.prompt") {
            const readyActivity = activities.get(input.sessionId);
            if (readyActivity?.readyTimer !== undefined) {
              markActivityReady(input.sessionId, readyActivity);
            }
          }
          if (
            !automatic &&
            input.type === "session.prompt" &&
            input.prompt.delivery === "steer" &&
            input.prompt.outputSchema === undefined
          ) {
            const transport = transports.get(input.sessionId);
            const turn = transport?.watch.turn;
            const nativeSessionId = turn?.nativeSessionId;
            const negotiated = sessionCapabilities.get(input.sessionId);
            if (
              transport?.usable &&
              nativeSessionId &&
              negotiated?.includes("prompt.steer") &&
              transport.canWireSteer(nativeSessionId) &&
              ProviderInputSchema.safeParse(input).success
            ) {
              const acpBlocks = toWireSteerBlocks(input.prompt.input, negotiated);
              if (acpBlocks) {
                const turnId = turn.turnId;
                const clientMessageId = input.prompt.clientMessageId;
                const userText = acpBlocks
                  .filter(
                    (block): block is { type: "text"; text: string } =>
                      block.type === "text" && typeof block.text === "string",
                  )
                  .map((block) => block.text)
                  .join("\n");
                return transport.steerPrompt(nativeSessionId, acpBlocks).then((res) => {
                  if (closed || transports.get(input.sessionId) !== transport) return;
                  if (res.ok) {
                    emit({
                      type: "timeline.item",
                      sessionId: input.sessionId,
                      item: {
                        type: "user_message",
                        id: clientMessageId,
                        text: userText,
                        clientMessageId,
                      },
                    });
                    emit({
                      type: "session.prompt_result",
                      sessionId: input.sessionId,
                      clientMessageId,
                      result: { type: "steer", turnId },
                    });
                  } else {
                    emit({
                      type: "session.prompt_result",
                      sessionId: input.sessionId,
                      clientMessageId,
                      result: {
                        type: "failed",
                        error: { message: res.error },
                      },
                    });
                  }
                });
              }
            }
          }
          const reservation: RequestState = {
            type: input.type,
            sessionId: "sessionId" in input ? input.sessionId : undefined,
            ...(input.type === "session.open"
              ? {
                  open: target ? "proxied" as const : "plain" as const,
                  history: localActivityStore?.get().enabled ? input.history : "skip" as const,
                  env: input.config.env,
                  replayCalls: subsessionEnabled && input.history === "replay" && localActivityStore?.get().enabled
                    ? new Map<string, AcpToolCallSnapshot>() : undefined,
                  wrap: (input.config as { wrap?: readonly [string, ...string[]] }).wrap,
                }
              : {}),
          };
          // Capture identity before dispatch. Admission is async but immediate;
          // its rejection rolls back only this provisional Stop token. Request
          // completion may arrive before send().then(), so never arm in then().
          let stopId: string | undefined;
          let stopEntry: {transport: OwnedTransport; token: number} | undefined;
          if (input.type === "session.interrupt" && typeof input.requestId === "string" &&
              input.requestId.length > 0 && !stops.has(input.requestId)) {
            const transport = transports.get(input.sessionId);
            const token = transport?.watch.requestStop(undefined, automatic ? "recovery" : "user");
            if (transport && token !== undefined) {
              stopId = input.requestId;
              stopEntry = {transport, token};
              stops.set(stopId, stopEntry);
            }
          }
          const rollbackStop = () => {
            if (requestId !== undefined && requests.get(requestId) === reservation)
              requests.delete(requestId);
            if (stopId !== undefined && stops.get(stopId) === stopEntry) settleStop(stopId, "rejected");
          };
          const replacement = input.type === "session.prompt" && input.prompt.delivery !== "steer"
            ? { sessionId: input.sessionId, id: input.prompt.clientMessageId } : undefined;
          if (replacement) {
            let pending = replacements.get(replacement.sessionId);
            if (!pending) replacements.set(replacement.sessionId, pending = new Set());
            pending.add(replacement.id);
          }
          const context: Context =
            input.type === "session.open"
              ? {
                  cwd: input.config.cwd,
                  env: input.config.env,
                  sessionId: input.sessionId,
                  mcpServerNames: Object.keys(input.config.mcpServers),
                }
              : {
                  // sessions.cwd is an ACP query filter, not a launch directory.
                  cwd: input.type === "catalog" && input.cwd !== undefined ? input.cwd : homedir(),
                  env: {},
                };
          if (requestId !== undefined) requests.set(requestId, reservation);
          try {
            // Only an open that needs a proxy waits; every other request, and every request
            // while the setting is off, keeps its original synchronous dispatch.
            if (target) {
              const open = input as SessionOpen;
              let admitted!: () => void;
              const waiting = new Promise<void>(resolve => { admitted = resolve; });
              opening.set(open.sessionId, waiting);
              const admit = () => {
                if (opening.get(open.sessionId) === waiting) opening.delete(open.sessionId);
                admitted();
              };
              return startMcpProxy(open, target).then(started => {
                if (closed) {
                  if (started.proxy) void releaseProxy(started.proxy);
                  throw new Error("Provider is closed.");
                }
                let sent: Promise<void>;
                try {
                  if (started.proxy) {
                    reservation.proxy = started.proxy;
                    const paseo = open.config.mcpServers.paseo;
                    sent = scope.run({ ...context, metaTools: "proxy", coerceToolArgs: started.proxy.coerce, request: reservation },
                      () => core.send({ ...open,
                        config: { ...open.config, mcpServers: { ...open.config.mcpServers,
                          paseo: { ...paseo, url: started.proxy!.url, headers: started.proxy!.headers } } },
                      } as SessionOpen));
                  } else sent = scope.run({ ...context, request: reservation,
                    ...(started.upstreamOwnsNames ? { metaTools: "upstream" as const } : {}) },
                    () => core.send(open));
                } finally {
                  // The SDK has admitted or refused the open by now.
                  admit();
                }
                // Said only once the SDK has taken the open: a refused one must not leave a
                // notice on the session that already has this ID.
                const { note } = started;
                return note === undefined ? sent : sent.then(() => mcpProxyNotice(open.sessionId, note));
              }).catch(error => {
                admit();
                if (reservation.proxy && !reservation.proxyOwned) void releaseProxy(reservation.proxy);
                rollbackStop();
                throw error;
              });
            }
            return scope.run({ ...context, request: reservation }, () => core.send(input)).catch(error => {
              if (replacement) forgetReplacement(replacement.sessionId, replacement.id);
              rollbackStop();
              throw error;
            });
          } catch (error) {
            if (replacement) forgetReplacement(replacement.sessionId, replacement.id);
            rollbackStop();
            return Promise.reject(error);
          }
        },
        close() {
          return (connectionClosing ??= (async () => {
            for (const sessionId of [...activities.keys()]) stopSessionActivity(sessionId);
            closed = true;
            pendingReady.clear();
            cleanupSettings();
            recovery.close();
            off();
            listeners.clear();
            // A proxy still reading the upstream list is stopped now, not left to finish
            // after this returns. Nothing is awaited before the SDK is closed: a request
            // queued just before this call must not be dispatched first.
            for (const { controller } of starting) controller.abort();
            const stopped = Promise.all([...starting].map(({ done }) => done));
            let timer: ReturnType<typeof setTimeout> | undefined;
            const graceful = core.close();
            try {
              await Promise.race([
                graceful,
                new Promise<void>((resolve) => {
                  timer = setTimeout(
                    resolve,
                    testOptions.closeTimeoutMs ?? 5000,
                  );
                  timer.unref();
                }),
              ]);
            } catch {
              /* force cleanup also runs when graceful close fails */
            } finally {
              clearTimeout(timer);
              await stopped;
              await Promise.allSettled([...owned].map((t) => t.close()));
              await Promise.allSettled([...proxies].map((p) => p.close()));
              owned.clear();
              proxies.clear();
              transports.clear();
              sessionCapabilities.clear();
              failures.clear();
              replacements.clear();
              stops.clear();
              requests.clear();
            }
            // Do not wait indefinitely for an SDK operation stuck outside the transport.
            void graceful.catch(() => {});
          })());
        },
      };
      return connection;
    },
  };
}
