import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  ACCOUNT_ID_PATTERN,
  DEFAULT_ACCOUNT_ID,
  DEFAULT_ACCOUNT_NAME,
  MAX_ACCOUNT_ID_LENGTH,
  MAX_ACCOUNT_NAME_LENGTH,
  type Account,
} from "../shared/accounts";

export { DEFAULT_ACCOUNT_ID, DEFAULT_ACCOUNT_NAME, type Account };

/** Safe, path-free error message suitable for RPC responses, provider diagnostics, and UI. */
export class AccountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountError";
  }
}

/**
 * Antigravity resolves its config root as `$HOME/.gemini`. Each non-Default account uses an
 * isolated shadow home under `~/.paseo/plugin-data/better-paseo-antigravity/accounts/<id>/home`:
 * top-level entries of the real home are mirrored as symlinks (excluding `.gemini` and macOS
 * keychain paths), `.gemini` is a real directory with symlinks to shared config/skills/agents and
 * its own copied `antigravity-cli/settings.json`, and macOS creates/unlocks a dedicated
 * `account.keychain-db` so `agy` never touches the real login keychain.
 *
 * The plugin process's own `HOME` is never mutated; only spawned `agy` processes receive the
 * shadow home in their environment.
 */

export interface AccountsState {
  active: string;
  accounts: Account[];
}

const PLUGIN_DATA_DIR_NAME = "better-paseo-antigravity";
const STATE_VERSION = 1;
const GEMINI_DIR = ".gemini";
const SETTINGS_RELATIVE = join("antigravity-cli", "settings.json");

interface MirrorSpec {
  readonly exclude: readonly string[];
  readonly partial: Readonly<Record<string, MirrorSpec>>;
}

const HOME_MIRROR: MirrorSpec = {
  exclude: [GEMINI_DIR],
  partial: {
    Library: {
      exclude: ["Keychains"],
      partial: {
        Preferences: { exclude: ["com.apple.security.plist"], partial: {} },
      },
    },
  },
};

const GEMINI_LINKS: ReadonlyArray<{
  readonly path: readonly string[];
  readonly target: readonly string[];
  readonly kind: "dir" | "file";
}> = [
  { path: ["config"], target: [GEMINI_DIR, "config"], kind: "dir" },
  { path: ["skills"], target: [GEMINI_DIR, "skills"], kind: "dir" },
  {
    path: ["antigravity-cli", "skills"],
    target: [GEMINI_DIR, "antigravity-cli", "skills"],
    kind: "dir",
  },
  {
    path: ["antigravity-cli", "agents"],
    target: [GEMINI_DIR, "antigravity-cli", "agents"],
    kind: "dir",
  },
];

/**
 * Root directory for files owned by this plugin. Resolved per call (never cached) so tests and
 * reloads can repoint `PASEO_HOME`.
 */
export function pluginDataDir(...segments: readonly string[]): string {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(home, "plugin-data", PLUGIN_DATA_DIR_NAME, ...segments);
}

/**
 * Shadow homes cannot isolate `agy` accounts on Windows (`agy` resolves `.gemini` from
 * `USERPROFILE` and stores credentials under one Credential Manager target per Windows user).
 * Windows therefore stays Default-only.
 */
export function multiAccountSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32";
}

export function slugifyAccountName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function readAccounts(platform: NodeJS.Platform = process.platform): AccountsState {
  if (!multiAccountSupported(platform)) return { active: DEFAULT_ACCOUNT_ID, accounts: [] };
  const stored = readStateFile();
  const accounts: Account[] = [];
  const seen = new Set<string>([DEFAULT_ACCOUNT_ID]);
  for (const entry of stored.accounts) {
    const account = toAccount(entry);
    if (account === null || seen.has(account.id)) continue;
    seen.add(account.id);
    accounts.push(account);
  }
  const active = seen.has(stored.active) ? stored.active : DEFAULT_ACCOUNT_ID;
  return { active, accounts };
}

/** Default first, then stored accounts in the order they were added. */
export function listAccounts(platform: NodeJS.Platform = process.platform): Account[] {
  return [
    { id: DEFAULT_ACCOUNT_ID, name: DEFAULT_ACCOUNT_NAME },
    ...readAccounts(platform).accounts,
  ];
}

export function setActive(id: string, platform: NodeJS.Platform = process.platform): void {
  const state = readAccounts(platform);
  if (id !== DEFAULT_ACCOUNT_ID && !state.accounts.some((account) => account.id === id)) {
    throw new AccountError("Unknown account.");
  }
  if (!multiAccountSupported(platform)) return;
  writeState({ active: id, accounts: state.accounts });
}

export function addAccount(name: string, platform: NodeJS.Platform = process.platform): Account {
  if (!multiAccountSupported(platform)) {
    throw new AccountError(
      "Multiple accounts are not supported on Windows: agy keeps one sign-in per Windows user.",
    );
  }
  const trimmed = name.trim();
  if (trimmed.length === 0) throw new AccountError("An account needs a name.");
  if (trimmed.length > MAX_ACCOUNT_NAME_LENGTH) {
    throw new AccountError(`Account name must be at most ${MAX_ACCOUNT_NAME_LENGTH} characters.`);
  }
  const id = slugifyAccountName(trimmed);
  if (id.length === 0) {
    throw new AccountError("Account name must contain at least one ASCII letter or digit.");
  }
  if (id.length > MAX_ACCOUNT_ID_LENGTH) {
    throw new AccountError(`Account ID must be at most ${MAX_ACCOUNT_ID_LENGTH} characters.`);
  }
  if (id === DEFAULT_ACCOUNT_ID) {
    throw new AccountError(`"${DEFAULT_ACCOUNT_NAME}" is reserved for the Default account.`);
  }
  const state = readAccounts(platform);
  if (state.accounts.some((account) => account.id === id)) {
    throw new AccountError(`An account named "${trimmed}" already exists.`);
  }

  writeShadowLinks(shadowHomePath(id), id);
  const account: Account = { id, name: trimmed };
  writeState({ active: state.active, accounts: [...state.accounts, account] });
  return account;
}

export function removeAccount(id: string, platform: NodeJS.Platform = process.platform): void {
  if (id === DEFAULT_ACCOUNT_ID) throw new AccountError("The Default account cannot be removed.");
  const state = readAccounts(platform);
  if (!state.accounts.some((account) => account.id === id)) {
    throw new AccountError("Unknown account.");
  }
  // Persist the updated account list first so a state-write failure never leaves a
  // dangling store entry pointing at a deleted shadow home.
  writeState({
    active: state.active === id ? DEFAULT_ACCOUNT_ID : state.active,
    accounts: state.accounts.filter((account) => account.id !== id),
  });
  try {
    rmSync(pluginDataDir("accounts", id), { recursive: true, force: true });
  } catch {
    throw new AccountError(
      "Removed the account from settings, but failed to clean up its local folder.",
    );
  }
}

/** `null` for Default, which uses the real home directory without a `HOME` override. */
export function accountHome(id: string): string | null {
  return id === DEFAULT_ACCOUNT_ID ? null : shadowHomePath(id);
}

/** Idempotently ensures the shadow home links, copied settings, and macOS keychain are current. */
export function syncShadowHome(id: string): void {
  if (id === DEFAULT_ACCOUNT_ID) return;
  requireStoredAccount(id);
  writeShadowLinks(shadowHomePath(id), id);
}

/**
 * True when `env.HOME` is explicitly overridden to a custom path rather than inherited as the
 * daemon's own real home directory.
 */
export function hasExplicitHome(
  env: Readonly<Record<string, string>>,
  realHome: string = homedir(),
): boolean {
  const value = env.HOME;
  if (typeof value !== "string" || value.length === 0) return false;
  if (!isAbsolute(value)) return true;
  return resolve(value) !== resolve(realHome);
}

export interface ResolvedAccountEnv {
  env: Record<string, string>;
  /** Set when an account from the store was selected; undefined when an explicit HOME won. */
  accountId?: string;
  /** Display name of a non-default account, when resolved. */
  accountName?: string;
}

/**
 * Resolves the effective environment for a launch + optional session env while respecting any
 * explicit `HOME` override (from session config or custom provider `config.json`).
 */
export function resolveAccountEnv(options: {
  launchEnv: Readonly<Record<string, string>>;
  sessionEnv?: Readonly<Record<string, string>>;
  accountId?: string;
  sync?: boolean;
  realHome?: string;
}): ResolvedAccountEnv {
  const { launchEnv, sessionEnv, accountId, sync = false } = options;
  const realHome = options.realHome ?? homedir();
  const merged = { ...launchEnv, ...sessionEnv };

  // Session-level HOME/ANTIGRAVITY_HOME or an explicit non-default launch HOME/ANTIGRAVITY_HOME
  // (e.g. custom provider config) wins over plugin-managed shadow homes.
  if (
    (typeof sessionEnv?.HOME === "string" && sessionEnv.HOME.length > 0) ||
    (typeof sessionEnv?.ANTIGRAVITY_HOME === "string" && sessionEnv.ANTIGRAVITY_HOME.length > 0)
  ) {
    return { env: merged };
  }
  if (
    hasExplicitHome(launchEnv, realHome) ||
    (typeof launchEnv.ANTIGRAVITY_HOME === "string" && launchEnv.ANTIGRAVITY_HOME.length > 0)
  ) {
    return { env: merged };
  }

  const state = readAccounts();
  const targetId = accountId ?? state.active;
  if (targetId === DEFAULT_ACCOUNT_ID) {
    return { env: merged, accountId: DEFAULT_ACCOUNT_ID };
  }

  const account = state.accounts.find((candidate) => candidate.id === targetId);
  if (!account) {
    throw new AccountError("Antigravity account is no longer configured.");
  }

  const home = shadowHomePath(account.id);
  if (sync) writeShadowLinks(home, account.id);
  return {
    env: { ...merged, HOME: home },
    accountId: account.id,
    accountName: account.name,
  };
}

function shadowHomePath(id: string): string {
  if (!ACCOUNT_ID_PATTERN.test(id) || id.length > MAX_ACCOUNT_ID_LENGTH) {
    throw new AccountError("Invalid account ID.");
  }
  return pluginDataDir("accounts", id, "home");
}

function writeShadowLinks(home: string, accountId: string): void {
  try {
    const real = homedir();

    mkdirSync(home, { recursive: true });
    mirrorDir(home, real, HOME_MIRROR);

    const gemini = join(home, GEMINI_DIR);
    mkdirSync(gemini, { recursive: true });
    for (const link of GEMINI_LINKS) {
      linkEntry(join(gemini, ...link.path), join(real, ...link.target), link.kind);
    }
    syncSettingsFile(home);
    ensureAccountKeychain(home, accountId);
  } catch (error) {
    if (error instanceof AccountError) throw error;
    throw new AccountError(
      "Failed to prepare the Antigravity account shadow home. Check filesystem permissions and available disk space.",
    );
  }
}

const SECURITY = "/usr/bin/security";
const SECURITY_TIMEOUT_MS = 10_000;

export interface KeychainRuntime {
  platform: NodeJS.Platform;
  run: (args: readonly string[], env: NodeJS.ProcessEnv) => void;
}

function runSecurity(args: readonly string[], env: NodeJS.ProcessEnv): void {
  execFileSync(SECURITY, args, { env, stdio: "ignore", timeout: SECURITY_TIMEOUT_MS });
}

let keychainRuntime: KeychainRuntime = { platform: process.platform, run: runSecurity };

/** Test hook to mock macOS `/usr/bin/security` and platform; pass `null` to restore defaults. */
export function setKeychainRuntime(runtime: KeychainRuntime | null): void {
  keychainRuntime = runtime ?? { platform: process.platform, run: runSecurity };
}

export function accountKeychainPath(home: string): string {
  return join(home, "Library", "Keychains", "account.keychain-db");
}

function ensureAccountKeychain(home: string, accountId: string): void {
  if (keychainRuntime.platform !== "darwin") return;
  const keychainPath = accountKeychainPath(home);
  mkdirSync(dirname(keychainPath), { recursive: true });
  mkdirSync(join(home, "Library", "Preferences"), { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  const steps: ReadonlyArray<readonly string[]> = [
    ...(existsSync(keychainPath)
      ? []
      : [
          ["create-keychain", "-p", "", keychainPath],
          ["set-keychain-settings", keychainPath],
        ]),
    ["default-keychain", "-s", keychainPath],
    ["unlock-keychain", "-p", "", keychainPath],
  ];
  for (const args of steps) {
    try {
      keychainRuntime.run(args, env);
    } catch {
      // Log allowlisted metadata only: never log paths, credentials, or raw error output.
      console.error("[antigravity:accounts]", JSON.stringify({ step: args[0], accountId }));
    }
  }
}

function writeFileAtomic(targetPath: string, data: Buffer | string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const temp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data);
    renameSync(temp, targetPath);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
}

function syncSettingsFile(home: string): void {
  const targetPath = join(home, GEMINI_DIR, SETTINGS_RELATIVE);
  const current = statOrNull(targetPath);
  if (current?.isSymbolicLink()) {
    let content: Buffer | null = null;
    try {
      content = readFileSync(targetPath);
    } catch {
      // Dangling symlink; nothing to copy from it.
    }
    if (content !== null) {
      // Atomic rename replaces the symlink itself without following it.
      writeFileAtomic(targetPath, content);
      return;
    }
    rmSync(targetPath, { force: true });
  } else if (current) {
    return;
  }

  let seed: Buffer | null = null;
  try {
    seed = readFileSync(join(homedir(), GEMINI_DIR, SETTINGS_RELATIVE));
  } catch {
    return;
  }
  writeFileAtomic(targetPath, seed);
}

function linkEntry(linkPath: string, target: string, kind: "dir" | "file"): void {
  const current = statOrNull(linkPath);
  if (current) {
    if (!current.isSymbolicLink()) return;
    if (readlinkSync(linkPath) === target) return;
    rmSync(linkPath, { force: true });
  }
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(target, linkPath, kind);
}

function mirrorDir(shadow: string, real: string, spec: MirrorSpec): void {
  for (const entry of readdirSync(shadow)) {
    const link = join(shadow, entry);
    if (!statOrNull(link)?.isSymbolicLink()) continue;
    if (spec.exclude.includes(entry) || !existsSync(link)) rmSync(link, { force: true });
  }

  let realEntries: string[];
  try {
    realEntries = readdirSync(real);
  } catch {
    return;
  }

  for (const entry of realEntries) {
    if (spec.exclude.includes(entry)) continue;
    const source = join(real, entry);
    const info = statOrNull(source, true);
    if (info === null) continue;
    const target = join(shadow, entry);
    const nested = spec.partial[entry];
    if (nested !== undefined && info.isDirectory()) {
      if (statOrNull(target)?.isSymbolicLink()) rmSync(target, { force: true });
      mkdirSync(target, { recursive: true });
      mirrorDir(target, source, nested);
      continue;
    }
    linkEntry(target, source, info.isDirectory() ? "dir" : "file");
  }
}

function requireStoredAccount(id: string): Account {
  const account = readAccounts().accounts.find((candidate) => candidate.id === id);
  if (!account) throw new AccountError("Unknown account.");
  return account;
}

function toAccount(value: unknown): Account | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = record.id;
  const name = record.name;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    id.length > MAX_ACCOUNT_ID_LENGTH ||
    !ACCOUNT_ID_PATTERN.test(id) ||
    id === DEFAULT_ACCOUNT_ID
  ) {
    return null;
  }
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ACCOUNT_NAME_LENGTH) return null;
  return { id, name: trimmed };
}

function readStateFile(): { active: string; accounts: unknown[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(pluginDataDir("accounts.json"), "utf8"));
  } catch {
    return { active: DEFAULT_ACCOUNT_ID, accounts: [] };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { active: DEFAULT_ACCOUNT_ID, accounts: [] };
  }
  const record = parsed as Record<string, unknown>;
  return {
    active: typeof record.active === "string" ? record.active : DEFAULT_ACCOUNT_ID,
    accounts: Array.isArray(record.accounts) ? record.accounts : [],
  };
}

function writeState(state: AccountsState): void {
  const statePath = pluginDataDir("accounts.json");
  const payload = `${JSON.stringify(
    { version: STATE_VERSION, active: state.active, accounts: state.accounts },
    null,
    2,
  )}\n`;
  try {
    writeFileAtomic(statePath, payload);
  } catch {
    throw new AccountError(
      "Failed to save Antigravity account state. Check filesystem permissions and available disk space.",
    );
  }
}

function statOrNull(filePath: string, follow = false): Stats | null {
  try {
    return follow ? statSync(filePath) : lstatSync(filePath);
  } catch {
    return null;
  }
}
