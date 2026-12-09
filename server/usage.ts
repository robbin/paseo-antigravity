import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import {
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  hashAccountKey,
  type UsageAccount,
  type UsageReport,
  type UsageSourceRegistration,
} from "@getpaseo/plugin/server/usage";
import { stopProcessGroup } from "./process-group";
import { CUSTOM_PROVIDER_ID, DEFAULT_PROVIDER_ID } from "./provider";
import {
  DEFAULT_ACCOUNT_ID,
  DEFAULT_ACCOUNT_NAME,
  hasExplicitHome,
  listAccounts,
  readAccounts,
  resolveAccountEnv,
  syncShadowHome,
  type ResolvedAccountEnv,
} from "./accounts";
import type { UsageSettingsSnapshot, UsageSettingsStore } from "./settings-store";

const DEFAULT_TIMEOUT_MS = 18_000;
const DEFAULT_KILL_GRACE_MS = 500;
const DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_MAX_LAUNCHES = 64;

const input = z
  .object({
    launch: z.string(),
    generation: z.number().int().nonnegative(),
  })
  .strict();

const response = z.object({
  status: z.string(),
  error: z.string().optional(),
  response: z.string().optional(),
  command: z
    .object({
      name: z.literal("usage"),
      data: z.object({
        groups: z.array(
          z.object({
            name: z.string(),
            buckets: z.array(
              z.object({
                id: z.string().min(1),
                name: z.string(),
                window: z.string(),
                remaining_fraction: z.number().min(0).max(1).nullish(),
                reset_time: z.string().nullish(),
                disabled: z.boolean().optional(),
              }),
            ),
          }),
        ),
      }),
    })
    .optional(),
});

// Failure envelopes need not contain a valid success payload (command can be null).
// Only recognized official JSON errors are classified; raw output is never shown.
const failureResponse = z.object({
  status: z.literal("ERROR"),
  error: z.string().nullish(),
  response: z.string().nullish(),
});

function usageJson(stdout: unknown): unknown {
  if (typeof stdout !== "string") return undefined;
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

type UsageFailureClassification =
  | { kind: "error"; message: string }
  | { kind: "unavailable"; report: UsageReport };

function classifyUsageFailure(value: unknown): UsageFailureClassification | undefined {
  const parsed = failureResponse.safeParse(value);
  if (!parsed.success) return undefined;
  const detail = `${parsed.data.error ?? ""}\n${parsed.data.response ?? ""}`;
  if (
    /\bnot (?:currently )?available in your location\b|\bnot eligible\b|\blocation is not supported\b/i.test(
      detail,
    )
  )
    return {
      kind: "error",
      message:
        "Headless agy /usage was rejected by its account/location eligibility check. Interactive /usage may behave differently; this does not by itself mean you are signed out.",
    };
  if (/\bGEMINI_API_KEY\b|\bapi[ _-]?key\b/i.test(detail))
    return {
      kind: "unavailable",
      report: unavailable({
        kind: "no_quota",
        detail:
          "Antigravity reports quota only for Google sign-in. API key billing has no subscription quota.",
      }),
    };
  if (
    /\bauthentication required\b|\bnot (?:logged|signed) in\b|\bplease (?:log|sign) in\b|\blogin required\b/i.test(
      detail,
    )
  )
    return {
      kind: "error",
      message:
        "Antigravity usage requires sign-in. Run agy in a terminal on this host and complete sign-in.",
    };
  return undefined;
}

function spawnErrorFailure(error: unknown): Error {
  const code =
    error !== null && typeof error === "object"
      ? (error as { code?: unknown }).code
      : undefined;
  // Do not retain the original error/cause: it may include paths or credentials.
  if (code === "ENOENT")
    return new Error(
      "Antigravity usage executable was not found. Check the daemon PATH or the configured command.",
    );
  if (code === "EACCES" || code === "EPERM")
    return new Error(
      "Antigravity usage executable could not be started. Check its execute permission and host policy.",
    );
  return new Error("Antigravity usage command failed. Check the official CLI on this host.");
}

// These ACP-only options have no verified equivalent for the top-level /usage
// command. Never silently query the default account when they are present.
function directoryArgs(args: readonly string[]): string[] {
  return args.flatMap((arg, index) =>
    /^(--app[-_]data[-_]dir|--gemini[-_]dir|--cli_dir_name)(=|$)/.test(arg)
      ? [arg, ...(arg.includes("=") ? [] : [args[index + 1] ?? ""])]
      : [],
  );
}

function resetTime(value: string | null | undefined): string | null {
  const timestamp = value == null ? NaN : Date.parse(value);
  return Number.isFinite(timestamp) && timestamp > 0 ? value! : null;
}

function hasExplicitAccountHome(env: Readonly<Record<string, string>>): boolean {
  return (
    hasExplicitHome(env) ||
    (typeof env.ANTIGRAVITY_HOME === "string" && env.ANTIGRAVITY_HOME.length > 0)
  );
}

function accountKey(env: ProviderLaunch["env"]): string {
  return hashAccountKey(
    path.resolve(
      env.ANTIGRAVITY_HOME ??
        path.join(env.HOME ?? homedir(), ".gemini", "antigravity-cli"),
    ),
  );
}

function formatWindowLabel(name: string, window: string): string {
  if (window.trim().toLowerCase() === "5h") return "5h";
  return name.trim().replace(/(?:\s+Limit)?\s+Remaining$/i, "");
}

function shortWindow(window: string): string {
  const trimmed = window.trim();
  const normalized = trimmed.toLowerCase();
  if (normalized === "weekly") return "wk";
  if (normalized === "monthly") return "mo";
  return trimmed;
}

function windowDurationSeconds(window: string): number | undefined {
  switch (window.trim().toLowerCase()) {
    case "5h":
      return 5 * 3600;
    case "weekly":
      return 7 * 86400;
    default:
      return undefined;
  }
}

function formatGroupLabel(name: string): string {
  return name
    .trim()
    .replace(/(?:^|\s+)models$/i, "")
    .trim();
}

function formatShortLabel(groupLabel: string, window: string): string {
  const period = shortWindow(window);
  return groupLabel ? `${groupLabel} ${period}` : period;
}

function isAllowedSnapshot(snapshot: UsageSettingsSnapshot): boolean {
  return snapshot.status === "ready" && snapshot.values.enabled;
}

function blockedReport(snapshot: UsageSettingsSnapshot | null): UsageReport {
  if (snapshot === null) {
    return unavailable({
      kind: "no_quota",
      detail: "Antigravity plan-quota usage source was stopped.",
    });
  }
  if (snapshot.status === "ready") {
    return unavailable({
      kind: "no_quota",
      detail: "Plan-quota usage queries are disabled in Better Paseo Antigravity settings.",
    });
  }
  return {
    status: "error",
    error:
      "Antigravity plan-quota settings could not be verified. Open Better Paseo Antigravity plugin settings to reload or reset defaults.",
  };
}

export interface UsageOptions {
  settingsStore?: UsageSettingsStore;
  timeoutMs?: number;
  killGraceMs?: number;
  maxLaunches?: number;
}

type CancelReason = "disabled" | "disposed";

interface ActiveRun {
  cancel(reason: CancelReason): void;
}

type RunCommandResult =
  | { cancelled: CancelReason }
  | { cancelled: null; stdout: string; exitCode: number | null };

interface RememberedLaunch {
  launch: ProviderLaunch;
  accountId?: string;
}

export class Usage {
  private readonly launches = new Map<string, RememberedLaunch>();
  private readonly activeRuns = new Set<ActiveRun>();
  private readonly settingsStore?: UsageSettingsStore;
  private readonly unsubscribeSettings?: () => void;
  private readonly timeoutMs: number;
  private readonly killGraceMs: number;
  private readonly maxLaunches: number;
  private generation = 1;
  private lastAllowed: boolean;
  private disposed = false;

  constructor(options?: UsageOptions) {
    this.settingsStore = options?.settingsStore;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.killGraceMs = options?.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.maxLaunches = Math.max(1, options?.maxLaunches ?? DEFAULT_MAX_LAUNCHES);
    this.lastAllowed = this.settingsStore ? isAllowedSnapshot(this.settingsStore.get()) : true;

    if (this.settingsStore) {
      this.unsubscribeSettings = this.settingsStore.onChange((snapshot) => {
        if (this.disposed) return;
        const allowed = isAllowedSnapshot(snapshot);
        if (allowed === this.lastAllowed) return;
        this.lastAllowed = allowed;
        this.generation++;
        if (!allowed) {
          this.cancelActiveRuns("disabled");
        }
      });
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    try {
      this.unsubscribeSettings?.();
    } catch {
      // Ignore cleanup failures during teardown.
    }
    this.cancelActiveRuns("disposed");
    this.launches.clear();
  }

  private cancelActiveRuns(reason: CancelReason): void {
    for (const run of [...this.activeRuns]) {
      try {
        run.cancel(reason);
      } catch {
        // Isolate cancellation failures across concurrent runs.
      }
    }
  }

  private async ensureSettingsLoaded(): Promise<void> {
    if (this.disposed || !this.settingsStore) return;
    await this.settingsStore.ready();
  }

  private currentSnapshotSync(): UsageSettingsSnapshot | null {
    if (this.disposed) return null;
    if (!this.settingsStore) return { status: "ready", values: { enabled: true } };
    return this.settingsStore.get();
  }

  forgetAccount(accountId: string): void {
    for (const [locator, entry] of this.launches) {
      if (entry.accountId === accountId) {
        this.launches.delete(locator);
      }
    }
  }

  private rememberLaunch(locator: string, entry: RememberedLaunch): void {
    if (this.launches.has(locator)) {
      this.launches.delete(locator);
    }
    this.launches.set(locator, entry);
    while (this.launches.size > this.maxLaunches) {
      const oldest = this.launches.keys().next().value;
      if (oldest === undefined) break;
      this.launches.delete(oldest);
    }
  }

  private getLaunch(locator: string): RememberedLaunch | undefined {
    const entry = this.launches.get(locator);
    if (!entry) return undefined;
    // Refresh LRU order so active cached locators stay resident.
    this.launches.delete(locator);
    this.launches.set(locator, entry);
    return entry;
  }

  private runUsageCommand(
    command: string,
    args: string[],
    env: ProviderLaunch["env"],
  ): Promise<RunCommandResult> {
    return new Promise<RunCommandResult>((resolve, reject) => {
      const useProcessGroup = process.platform !== "win32";
      let child;
      try {
        child = spawnProcess(command, args, {
          env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: useProcessGroup,
        });
      } catch (error) {
        reject(spawnErrorFailure(error));
        return;
      }

      let settled = false;
      let termination: "none" | "timeout" | "maxBuffer" | CancelReason = "none";
      let killing = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks: Buffer[] = [];

      const activeRun: ActiveRun = {
        cancel: (reason) => {
          if (settled || termination !== "none") return;
          termination = reason;
          void terminateAndSettle(() => resolve({ cancelled: reason }));
        },
      };
      this.activeRuns.add(activeRun);

      const cleanupTimersAndTracking = () => {
        clearTimeout(timer);
        this.activeRuns.delete(activeRun);
      };

      const finishResolve = (result: RunCommandResult) => {
        if (settled) return;
        settled = true;
        cleanupTimersAndTracking();
        resolve(result);
      };

      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanupTimersAndTracking();
        reject(error);
      };

      const terminateChildTree = async () => {
        if (killing) return;
        killing = true;
        try {
          if (useProcessGroup) {
            await stopProcessGroup(child.pid, this.killGraceMs);
          } else {
            await terminateProcess(child, "SIGKILL");
          }
        } catch {
          // Best-effort cleanup; final rejection uses our explicit termination reason.
        } finally {
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
      };

      const terminateAndSettle = async (onSettled: () => void) => {
        clearTimeout(timer);
        await terminateChildTree();
        onSettled();
      };

      const timer = setTimeout(() => {
        if (settled || termination !== "none") return;
        termination = "timeout";
        void terminateAndSettle(() =>
          finishReject(
            new Error("Antigravity usage exceeded the 18-second timeout or was interrupted."),
          ),
        );
      }, this.timeoutMs);
      timer.unref?.();

      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (settled || termination !== "none") return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        stdoutBytes += buf.byteLength;
        if (stdoutBytes > DEFAULT_MAX_BUFFER_BYTES) {
          termination = "maxBuffer";
          void terminateAndSettle(() =>
            finishReject(new Error("Antigravity usage output exceeded the size limit.")),
          );
          return;
        }
        stdoutChunks.push(buf);
      });

      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (settled || termination !== "none") return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        stderrBytes += buf.byteLength;
        if (stderrBytes > DEFAULT_MAX_BUFFER_BYTES) {
          termination = "maxBuffer";
          void terminateAndSettle(() =>
            finishReject(new Error("Antigravity usage output exceeded the size limit.")),
          );
        }
      });

      child.on("error", (error) => {
        if (settled) return;
        if (termination === "disabled" || termination === "disposed") {
          finishResolve({ cancelled: termination });
          return;
        }
        if (termination === "timeout") {
          finishReject(
            new Error("Antigravity usage exceeded the 18-second timeout or was interrupted."),
          );
          return;
        }
        if (termination === "maxBuffer") {
          finishReject(new Error("Antigravity usage output exceeded the size limit."));
          return;
        }
        finishReject(spawnErrorFailure(error));
      });

      child.on("close", (code, signal) => {
        if (settled) return;
        if (termination === "disabled" || termination === "disposed") {
          finishResolve({ cancelled: termination });
          return;
        }
        if (termination === "timeout") {
          finishReject(
            new Error("Antigravity usage exceeded the 18-second timeout or was interrupted."),
          );
          return;
        }
        if (termination === "maxBuffer") {
          finishReject(new Error("Antigravity usage output exceeded the size limit."));
          return;
        }
        if (signal !== null) {
          finishReject(new Error("Antigravity usage command was interrupted by a signal."));
          return;
        }
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        finishResolve({ cancelled: null, stdout, exitCode: code });
      });
    });
  }

  registration(providerId: string = DEFAULT_PROVIDER_ID): UsageSourceRegistration {
    const isCustom = providerId === CUSTOM_PROVIDER_ID;
    const toUsageAccount = (
      baseLaunch: ProviderLaunch,
      resolved: ResolvedAccountEnv,
      hasMultipleAccounts: boolean,
    ): UsageAccount => {
      const launch: ProviderLaunch = {
        ...baseLaunch,
        env: resolved.env,
      };
      const directories = directoryArgs(launch.args);
      const key = directories.length
        ? hashAccountKey(JSON.stringify([accountKey(launch.env), directories]))
        : accountKey(launch.env);
      const locator = hashAccountKey(JSON.stringify([launch, resolved.accountId ?? null]));
      this.rememberLaunch(locator, { launch, accountId: resolved.accountId });
      const label =
        resolved.accountName ??
        (resolved.accountId === DEFAULT_ACCOUNT_ID && hasMultipleAccounts
          ? DEFAULT_ACCOUNT_NAME
          : undefined);
      return {
        key,
        ...(label ? { label } : {}),
        input: { launch: locator, generation: this.generation },
      };
    };

    return {
      id: providerId,
      label: isCustom ? "Better Paseo Antigravity (Custom)" : "Better Paseo Antigravity",
      icon: "icon.svg",
      input,
      provider: providerId,
      providers: [providerId],
      discover: async (scope) => {
        await this.ensureSettingsLoaded();
        // Synchronous snapshot read after the final await: zero microtask gap before return.
        const snapshot = this.currentSnapshotSync();
        if (!snapshot || !isAllowedSnapshot(snapshot)) return [];
        if (scope.kind === "session" && scope.provider !== providerId) {
          return [];
        }
        if (!scope.launch) return [];

        const hasExplicitLaunchHome = hasExplicitAccountHome(scope.launch.env);
        const hasDirectoryArgs = directoryArgs(scope.launch.args).length > 0;
        if (isCustom && scope.kind === "global" && !hasExplicitLaunchHome && !hasDirectoryArgs) {
          // A wrapper-only custom provider shares the default account store, so skip global
          // discovery to avoid duplicating the default source's accounts.
          return [];
        }

        const accounts = listAccounts();
        const hasMultipleAccounts = accounts.length > 1;
        if (
          !isCustom &&
          scope.kind === "global" &&
          !hasExplicitLaunchHome &&
          !hasDirectoryArgs &&
          hasMultipleAccounts
        ) {
          return accounts.flatMap((account) => {
            try {
              const resolved = resolveAccountEnv({
                launchEnv: scope.launch!.env,
                accountId: account.id,
                sync: false,
              });
              return [toUsageAccount(scope.launch!, resolved, true)];
            } catch {
              return [];
            }
          });
        }

        const resolved = resolveAccountEnv({
          launchEnv: scope.launch.env,
          sessionEnv: scope.kind === "session" ? scope.env : undefined,
          sync: false,
        });
        return [toUsageAccount(scope.launch, resolved, hasMultipleAccounts)];
      },
      fetch: async (value) => {
        await this.ensureSettingsLoaded();
        // Synchronous snapshot check + generation capture with zero awaits before spawn & activeRuns registration.
        const startSnapshot = this.currentSnapshotSync();
        if (!startSnapshot || !isAllowedSnapshot(startSnapshot)) {
          return blockedReport(startSnapshot);
        }
        const startGeneration = this.generation;
        const { launch: locator } = input.parse(value);
        const remembered = this.getLaunch(locator);
        if (!remembered) throw new Error("Antigravity launch no longer exists");
        const { launch, accountId } = remembered;
        if (accountId && accountId !== DEFAULT_ACCOUNT_ID) {
          if (!readAccounts().accounts.some((account) => account.id === accountId)) {
            throw new Error("Antigravity account is no longer configured.");
          }
          syncShadowHome(accountId);
        }
        const acpIndex = launch.args.indexOf("acp");
        if (acpIndex < 0)
          throw new Error("Antigravity launch does not contain the acp subcommand");
        if (directoryArgs(launch.args).length)
          throw new Error(
            "Usage queries with custom ACP data directories are not supported; no default account was queried.",
          );

        const result = await this.runUsageCommand(
          launch.command,
          [
            ...launch.args.slice(0, acpIndex),
            "-p",
            "/usage",
            "--output-format",
            "json",
          ],
          launch.env,
        );
        if (result.cancelled !== null) {
          return blockedReport(
            result.cancelled === "disposed" ? null : this.currentSnapshotSync(),
          );
        }
        // Discard any late result if disabled/re-enabled or disposed while the CLI was running.
        const endSnapshot = this.currentSnapshotSync();
        if (
          this.disposed ||
          this.generation !== startGeneration ||
          !endSnapshot ||
          !isAllowedSnapshot(endSnapshot)
        ) {
          return blockedReport(
            this.disposed
              ? null
              : !endSnapshot || !isAllowedSnapshot(endSnapshot)
                ? endSnapshot
                : { status: "ready", values: { enabled: false } },
          );
        }

        const payload = usageJson(result.stdout);
        const failure = classifyUsageFailure(payload);
        if (failure) {
          if (failure.kind === "unavailable") return failure.report;
          throw new Error(failure.message);
        }
        if (result.exitCode !== 0) {
          const exit =
            typeof result.exitCode === "number" && Number.isInteger(result.exitCode)
              ? ` (exit ${result.exitCode})`
              : "";
          throw new Error(
            `Antigravity usage command failed${exit}. Check the official CLI on this host.`,
          );
        }
        let data: z.infer<typeof response>;
        try {
          data = response.parse(payload);
        } catch {
          throw new Error("Antigravity usage returned invalid data.");
        }
        if (data.status !== "SUCCESS")
          throw new Error("Antigravity usage query was not successful.");
        if (!data.command) throw new Error("agy did not return usage data");
        const groups = data.command.data.groups;
        const includeGroup = groups.length > 1;
        const windows = groups.flatMap((group) => {
          const groupLabel = formatGroupLabel(group.name);
          return group.buckets.flatMap((bucket) => {
            if (!bucket.disabled && bucket.remaining_fraction == null) return [];
            const used = bucket.disabled ? null : (1 - bucket.remaining_fraction!) * 100;
            return [
              windowFromUsedPct({
                id: bucket.id,
                label: [
                  groupLabel,
                  formatWindowLabel(bucket.name, bucket.window),
                  bucket.disabled ? "Disabled" : null,
                ]
                  .filter(Boolean)
                  .join(" · "),
                shortLabel: formatShortLabel(
                  includeGroup ? groupLabel : "",
                  bucket.window,
                ),
                summary:
                  !bucket.disabled && bucket.window.trim().toLowerCase() === "weekly",
                utilizationPct: used,
                durationSeconds: windowDurationSeconds(bucket.window),
                resetsAt: bucket.disabled ? null : resetTime(bucket.reset_time),
                tone: used === null ? "default" : toneFromUsedPct(used),
              }),
            ];
          });
        });
        if (windows.length === 0)
          return unavailable({
            kind: "no_quota",
            detail: "No usage quota reported by agy",
          });
        return { status: "available", windows };
      },
    };
  }
}
