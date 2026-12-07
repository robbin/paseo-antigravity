import type { PluginSettings, PluginSettingsState } from "@getpaseo/plugin/server";
import {
  CRASH_RECOVERY_DEFAULTS,
  MCP_LAZY_PROXY_DEFAULTS,
  STALL_RECOVERY_DEFAULTS,
  type CrashRecoverySettings,
  type McpLazyProxySettings,
  type StallRecoverySettings,
  type UsageQuotaSettings,
  type crashRecoverySettingsSchema,
  type mcpLazyProxySettingsSchema,
  type stallRecoverySettingsSchema,
  type usageQuotaSettingsSchema,
} from "../shared/settings";

export type StallRecoverySettingsHandle = PluginSettings<typeof stallRecoverySettingsSchema>;
export type StallRecoverySettingsState = PluginSettingsState<typeof stallRecoverySettingsSchema>;
export type CrashRecoverySettingsHandle = PluginSettings<typeof crashRecoverySettingsSchema>;
export type CrashRecoverySettingsState = PluginSettingsState<typeof crashRecoverySettingsSchema>;
export type UsageQuotaSettingsHandle = PluginSettings<typeof usageQuotaSettingsSchema>;
export type UsageQuotaSettingsState = PluginSettingsState<typeof usageQuotaSettingsSchema>;

export type McpLazyProxySettingsHandle = PluginSettings<typeof mcpLazyProxySettingsSchema>;
export type McpLazyProxySettingsState = PluginSettingsState<typeof mcpLazyProxySettingsSchema>;

export type UsageSettingsSnapshot =
  | { status: "ready"; values: UsageQuotaSettings }
  | { status: "invalid"; error: string }
  | { status: "error"; error: string };

export interface RecoverySettingsStore {
  get(): StallRecoverySettings;
  ready(): Promise<StallRecoverySettings>;
  onChange(listener: (values: StallRecoverySettings) => void): () => void;
  dispose(): void;
}

export interface CrashRecoverySettingsStore {
  get(): CrashRecoverySettings;
  ready(): Promise<CrashRecoverySettings>;
  onChange(listener: (values: CrashRecoverySettings) => void): () => void;
  dispose(): void;
}

/** Read once per session open; a live session never changes its tool interface. */
export interface McpProxySettingsStore {
  get(): McpLazyProxySettings;
  ready(): Promise<McpLazyProxySettings>;
  dispose(): void;
}

export interface UsageSettingsStore {
  get(): UsageSettingsSnapshot;
  ready(): Promise<UsageSettingsSnapshot>;
  refresh(): Promise<UsageSettingsSnapshot>;
  onChange(listener: (snapshot: UsageSettingsSnapshot) => void): () => void;
  dispose(): void;
}

function sameSettings(a: StallRecoverySettings, b: StallRecoverySettings): boolean {
  return (
    a.enabled === b.enabled &&
    a.stallTimeoutSeconds === b.stallTimeoutSeconds &&
    a.maxContinuations === b.maxContinuations
  );
}

export function createRecoverySettingsStore(
  handle: StallRecoverySettingsHandle,
): RecoverySettingsStore {
  let current: StallRecoverySettings = { ...STALL_RECOVERY_DEFAULTS };
  let disposed = false;
  let receivedUpdate = false;
  const listeners = new Set<(values: StallRecoverySettings) => void>();

  const notify = (next: StallRecoverySettings) => {
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch {
        // Isolate subscriber errors so one connection cannot break others.
      }
    }
  };

  const apply = (next: StallRecoverySettings) => {
    const copy: StallRecoverySettings = {
      enabled: next.enabled,
      stallTimeoutSeconds: next.stallTimeoutSeconds,
      maxContinuations: next.maxContinuations,
    };
    if (sameSettings(current, copy)) return;
    current = copy;
    notify(current);
  };

  const unsubscribe = handle.subscribe((state) => {
    if (disposed || state.status !== "ready") return;
    receivedUpdate = true;
    apply(state.values);
  });

  const initialRead = Promise.resolve()
    .then(() => handle.read())
    .then((state) => {
      if (!disposed && !receivedUpdate && state.status === "ready") {
        apply(state.values);
      }
      return current;
    })
    .catch(() => current);

  return {
    get() {
      return current;
    },
    ready() {
      return initialRead;
    },
    onChange(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      try {
        void unsubscribe();
      } catch {
        // Ignore cleanup failures during plugin teardown.
      }
    },
  };
}

function sameCrashSettings(a: CrashRecoverySettings, b: CrashRecoverySettings): boolean {
  return a.enabled === b.enabled && a.maxRetries === b.maxRetries;
}

export function createCrashRecoverySettingsStore(
  handle: CrashRecoverySettingsHandle,
): CrashRecoverySettingsStore {
  let current: CrashRecoverySettings = { ...CRASH_RECOVERY_DEFAULTS };
  let disposed = false;
  let receivedUpdate = false;
  const listeners = new Set<(values: CrashRecoverySettings) => void>();

  const notify = (next: CrashRecoverySettings) => {
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch {
        // Isolate subscriber errors so one connection cannot break others.
      }
    }
  };

  const apply = (next: CrashRecoverySettings) => {
    const copy: CrashRecoverySettings = {
      enabled: next.enabled,
      maxRetries: next.maxRetries,
    };
    if (sameCrashSettings(current, copy)) return;
    current = copy;
    notify(current);
  };

  const unsubscribe = handle.subscribe((state) => {
    if (disposed || state.status !== "ready") return;
    receivedUpdate = true;
    apply(state.values);
  });

  const initialRead = Promise.resolve()
    .then(() => handle.read())
    .then((state) => {
      if (!disposed && !receivedUpdate && state.status === "ready") {
        apply(state.values);
      }
      return current;
    })
    .catch(() => current);

  return {
    get() {
      return current;
    },
    ready() {
      return initialRead;
    },
    onChange(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      try {
        void unsubscribe();
      } catch {
        // Ignore cleanup failures during plugin teardown.
      }
    },
  };
}

export function createMcpProxySettingsStore(
  handle: McpLazyProxySettingsHandle,
): McpProxySettingsStore {
  // Off until the host reports saved settings, and off again if they become invalid.
  const off: McpLazyProxySettings = {
    enabled: false,
    directTools: [...MCP_LAZY_PROXY_DEFAULTS.directTools],
  };
  let current = off;
  let disposed = false;
  let receivedUpdate = false;
  const apply = (state: McpLazyProxySettingsState) => {
    current = state.status === "ready"
      ? { enabled: state.values.enabled, directTools: [...state.values.directTools] }
      : off;
  };
  const unsubscribe = handle.subscribe((state) => {
    if (disposed) return;
    receivedUpdate = true;
    apply(state);
  });
  const initialRead = Promise.resolve()
    .then(() => handle.read())
    .then((state) => {
      if (!disposed && !receivedUpdate) apply(state);
      return current;
    })
    .catch(() => current);
  return {
    get() {
      return current;
    },
    ready() {
      return initialRead;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        void unsubscribe();
      } catch {
        // Ignore cleanup failures during plugin teardown.
      }
    },
  };
}

function sameUsageSnapshot(a: UsageSettingsSnapshot, b: UsageSettingsSnapshot): boolean {
  if (a.status !== b.status) return false;
  if (a.status === "ready" && b.status === "ready") {
    return a.values.enabled === b.values.enabled;
  }
  if (a.status !== "ready" && b.status !== "ready") {
    return a.error === b.error;
  }
  return false;
}

function toUsageSnapshot(state: UsageQuotaSettingsState): UsageSettingsSnapshot {
  if (state.status === "ready") {
    return { status: "ready", values: { enabled: state.values.enabled } };
  }
  return { status: "invalid", error: state.error };
}

export function createUsageSettingsStore(
  handle: UsageQuotaSettingsHandle,
): UsageSettingsStore {
  // Fail closed until host settings are explicitly read or pushed.
  // First-time installs receive status="ready" with schema defaults (enabled: true).
  let current: UsageSettingsSnapshot = {
    status: "error",
    error: "Usage settings have not been loaded yet.",
  };
  let disposed = false;
  let subscribeEpoch = 0;
  let inFlightRead: Promise<UsageSettingsSnapshot> | null = null;
  const listeners = new Set<(snapshot: UsageSettingsSnapshot) => void>();

  const notify = (next: UsageSettingsSnapshot) => {
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch {
        // Isolate subscriber errors so one consumer cannot break others.
      }
    }
  };

  const apply = (next: UsageSettingsSnapshot) => {
    if (sameUsageSnapshot(current, next)) return;
    current = next;
    notify(current);
  };

  const unsubscribe = handle.subscribe((state) => {
    if (disposed) return;
    subscribeEpoch++;
    apply(toUsageSnapshot(state));
  });

  const readFromHandle = (): Promise<UsageSettingsSnapshot> => {
    if (disposed) return Promise.resolve(current);
    if (inFlightRead) return inFlightRead;
    const epochAtStart = subscribeEpoch;
    const pending = Promise.resolve()
      .then(() => handle.read())
      .then((state) => {
        if (!disposed && subscribeEpoch === epochAtStart) {
          apply(toUsageSnapshot(state));
        }
        return current;
      })
      .catch(() => {
        if (!disposed && subscribeEpoch === epochAtStart) {
          apply({ status: "error", error: "Failed to read usage settings." });
        }
        return current;
      })
      .finally(() => {
        if (inFlightRead === pending) {
          inFlightRead = null;
        }
      });
    inFlightRead = pending;
    return pending;
  };

  // Trigger initial load immediately on startup.
  void readFromHandle();

  return {
    get() {
      return current;
    },
    ready() {
      if (disposed) return Promise.resolve(current);
      if (inFlightRead) return inFlightRead.then(() => current);
      // Recover automatically after transient read errors or externally repaired invalid files,
      // while avoiding redundant reads in steady-state ready mode.
      if (current.status !== "ready") {
        return readFromHandle().then(() => current);
      }
      return Promise.resolve(current);
    },
    refresh() {
      return readFromHandle().then(() => current);
    },
    onChange(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      try {
        void unsubscribe();
      } catch {
        // Ignore cleanup failures during plugin teardown.
      }
    },
  };
}
