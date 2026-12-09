import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  AccountError,
  DEFAULT_ACCOUNT_ID,
  accountHome,
  accountKeychainPath,
  pluginDataDir,
  readAccounts,
  syncShadowHome,
} from "./accounts";

export interface SignInResult {
  /** Whether a native terminal window was launched on the daemon host. */
  launched: boolean;
  /** Host name of the daemon machine where sign-in runs. */
  host: string;
  /** Exact shell command to run in a terminal on that host. */
  command: string;
}

export interface SignInOptions {
  platform?: NodeJS.Platform;
  open?: (file: string) => Promise<void>;
  hostname?: () => string;
  binary?: string;
}

function requireSignInHome(id: string): string {
  if (id === DEFAULT_ACCOUNT_ID) {
    throw new AccountError(
      "The Default account uses the real home directory; run agy directly in a terminal to sign in.",
    );
  }
  if (!readAccounts().accounts.some((account) => account.id === id)) {
    throw new AccountError("Unknown account.");
  }
  const home = accountHome(id);
  if (home === null) throw new AccountError("Unknown account.");
  return home;
}

/** POSIX single-quoting: only single quotes need escaping inside single quotes. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function signInScript(home: string, binary: string): string {
  return (
    `#!/bin/sh\n` +
    `# Antigravity sign-in: this account's HOME and Keychain, then the CLI's own flow.\n` +
    `export HOME=${shellQuote(home)}\n` +
    `/usr/bin/security unlock-keychain -p '' ${shellQuote(accountKeychainPath(home))} >/dev/null 2>&1\n` +
    `exec ${shellQuote(binary)}\n`
  );
}

export function signInCommand(home: string, binary: string): string {
  return `HOME=${shellQuote(home)} ${shellQuote(binary)}`;
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyBinary(pathEnv: string | undefined = process.env.PATH): string {
  const dirs = [
    ...(pathEnv ? pathEnv.split(delimiter).filter(Boolean) : []),
    join(homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const candidate = join(dir, "agy");
    if (isExecutableFile(candidate)) return candidate;
  }
  return "agy";
}

function openFile(file: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile("open", [file], (error) => (error ? reject(error) : resolve()));
  });
}

/**
 * Prepares the account's shadow home and launches a native macOS terminal window running `agy`
 * with that account's `HOME` and unlocked Keychain. Off macOS or if `open` fails, returns
 * `launched: false` alongside the exact command for the user to run on `host`.
 */
export async function launchSignIn(id: string, options: SignInOptions = {}): Promise<SignInResult> {
  const platform = options.platform ?? process.platform;
  const open = options.open ?? openFile;
  const host = (options.hostname ?? hostname)();
  const home = requireSignInHome(id);
  syncShadowHome(id);
  const binary = options.binary ?? resolveAgyBinary();
  const command = signInCommand(home, binary);
  if (platform !== "darwin") return { launched: false, host, command };

  const file = join(pluginDataDir("accounts", id), "sign-in.command");
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(temp, signInScript(home, binary), { mode: 0o700 });
    chmodSync(temp, 0o700);
    renameSync(temp, file);
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
    throw new AccountError(
      "Failed to prepare the Antigravity sign-in launcher script. Check filesystem permissions and available disk space.",
    );
  }
  try {
    await open(file);
    return { launched: true, host, command };
  } catch {
    return { launched: false, host, command };
  }
}
