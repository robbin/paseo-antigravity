import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderLaunch } from "@getpaseo/plugin/server/provider";
import {
  AccountError,
  DEFAULT_ACCOUNT_ID,
  DEFAULT_ACCOUNT_NAME,
  accountHome,
  accountKeychainPath,
  addAccount,
  hasExplicitHome,
  listAccounts,
  multiAccountSupported,
  pluginDataDir,
  readAccounts,
  removeAccount,
  resolveAccountEnv,
  setActive,
  setKeychainRuntime,
  slugifyAccountName,
  syncShadowHome,
} from "../server/accounts.ts";
import { launchSignIn, shellQuote, signInCommand, signInScript } from "../server/signin.ts";
import { createCatalogCacheKey, getCatalogCacheKey } from "../server/catalog-cache-key.ts";
import { CUSTOM_PROVIDER_ID, provider } from "../server/provider.ts";
import { Usage } from "../server/usage.ts";
import { posixOnly } from "./platform.ts";

function withTempEnv(t: test.TestContext): { root: string; realHome: string; paseoHome: string } {
  const root = mkdtempSync(join(tmpdir(), "agy-accounts-test-"));
  const realHome = join(root, "real-home");
  const paseoHome = join(root, "paseo-home");
  mkdirSync(realHome, { recursive: true });
  mkdirSync(paseoHome, { recursive: true });

  const prevPaseo = process.env.PASEO_HOME;
  const prevHome = process.env.HOME;
  process.env.PASEO_HOME = paseoHome;
  if (process.platform !== "win32") process.env.HOME = realHome;

  t.after(() => {
    setKeychainRuntime(null);
    if (prevPaseo === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseo;
    if (process.platform !== "win32") {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
    rmSync(root, { recursive: true, force: true });
  });

  return { root, realHome, paseoHome };
}

test("multiAccountSupported returns false on win32 and true on POSIX platforms", () => {
  assert.equal(multiAccountSupported("win32"), false);
  assert.equal(multiAccountSupported("darwin"), true);
  assert.equal(multiAccountSupported("linux"), true);
});

test("Windows fallback stays Default-only even if accounts.json contains extra accounts", (t) => {
  withTempEnv(t);
  const statePath = pluginDataDir("accounts.json");
  mkdirSync(pluginDataDir(), { recursive: true });
  writeFileSync(
    statePath,
    JSON.stringify({
      version: 1,
      active: "nvm",
      accounts: [{ id: "nvm", name: "nvm" }],
    }),
    "utf8",
  );

  assert.deepEqual(readAccounts("win32"), { active: DEFAULT_ACCOUNT_ID, accounts: [] });
  assert.deepEqual(listAccounts("win32"), [{ id: DEFAULT_ACCOUNT_ID, name: DEFAULT_ACCOUNT_NAME }]);
  assert.throws(() => addAccount("nvm", "win32"), /not supported on Windows/i);
  assert.throws(() => setActive("nvm", "win32"), /Unknown account/);
  assert.doesNotThrow(() => setActive(DEFAULT_ACCOUNT_ID, "win32"));
  assert.throws(() => removeAccount(DEFAULT_ACCOUNT_ID, "win32"), /cannot be removed/i);
});

test("slugifyAccountName normalizes labels cleanly", () => {
  assert.equal(slugifyAccountName("nvm"), "nvm");
  assert.equal(slugifyAccountName("Ada Lovelace"), "ada-lovelace");
  assert.equal(slugifyAccountName("  Work / Café 2026!  "), "work-cafe-2026");
  assert.equal(slugifyAccountName("!!!"), "");
});

test("hasExplicitHome distinguishes inherited real home from explicit overrides", () => {
  const real = homedir();
  assert.equal(hasExplicitHome({}, real), false);
  assert.equal(hasExplicitHome({ HOME: "" }, real), false);
  assert.equal(hasExplicitHome({ HOME: real }, real), false);
  assert.equal(hasExplicitHome({ HOME: join(real, "..", "other-home") }, real), true);
  assert.equal(hasExplicitHome({ HOME: "./relative-home" }, real), true);
});

test("shellQuote and signInCommand quote paths safely", () => {
  assert.equal(shellQuote("/tmp/plain"), "'/tmp/plain'");
  assert.equal(shellQuote("/tmp/it's here"), "'/tmp/it'\\''s here'");
  assert.equal(
    signInCommand("/tmp/my'home", "/opt/bin/agy"),
    "HOME='/tmp/my'\\''home' '/opt/bin/agy'",
  );
  const script = signInScript("/tmp/shadow", "/opt/bin/agy");
  assert.match(script, /^#!\/bin\/sh\n/);
  assert.match(script, /export HOME='\/tmp\/shadow'/);
  assert.match(script, /\/usr\/bin\/security unlock-keychain -p '' '\/tmp\/shadow\/Library\/Keychains\/account\.keychain-db'/);
  assert.match(script, /exec '\/opt\/bin\/agy'/);
});

test("account store CRUD, validation, corrupt file recovery, and active fallback", posixOnly("shadow home symlinks"), (t) => {
  withTempEnv(t);
  setKeychainRuntime({ platform: "linux", run: () => {} });

  // Clean start: Default only.
  assert.deepEqual(readAccounts(), { active: DEFAULT_ACCOUNT_ID, accounts: [] });
  assert.deepEqual(listAccounts(), [{ id: DEFAULT_ACCOUNT_ID, name: DEFAULT_ACCOUNT_NAME }]);
  assert.equal(accountHome(DEFAULT_ACCOUNT_ID), null);

  // Validation errors.
  assert.throws(() => addAccount("   "), /needs a name/i);
  assert.throws(() => addAccount("!!!"), /ASCII letter or digit/i);
  assert.throws(() => addAccount("Default"), /reserved/i);
  assert.throws(() => addAccount("default"), /reserved/i);
  assert.throws(() => addAccount("a".repeat(65)), /at most 64/i);

  // Add accounts and verify ordering + duplicate slug rejection.
  const nvm = addAccount("nvm");
  assert.deepEqual(nvm, { id: "nvm", name: "nvm" });
  const work = addAccount("Work Team");
  assert.deepEqual(work, { id: "work-team", name: "Work Team" });
  assert.throws(() => addAccount("NVM"), /already exists/i);

  assert.deepEqual(listAccounts(), [
    { id: DEFAULT_ACCOUNT_ID, name: DEFAULT_ACCOUNT_NAME },
    nvm,
    work,
  ]);
  assert.equal(readAccounts().active, DEFAULT_ACCOUNT_ID);

  // Switching active account and removing active resets to Default.
  setActive("nvm");
  assert.equal(readAccounts().active, "nvm");
  assert.throws(() => setActive("missing"), /Unknown account/);
  assert.throws(() => removeAccount(DEFAULT_ACCOUNT_ID), /cannot be removed/i);
  assert.throws(() => removeAccount("missing"), /Unknown account/);

  removeAccount("nvm");
  assert.equal(readAccounts().active, DEFAULT_ACCOUNT_ID);
  assert.deepEqual(listAccounts(), [
    { id: DEFAULT_ACCOUNT_ID, name: DEFAULT_ACCOUNT_NAME },
    work,
  ]);

  // Corrupt or tampered accounts.json degrades cleanly without throwing.
  const statePath = pluginDataDir("accounts.json");
  writeFileSync(statePath, "{not valid json", "utf8");
  assert.deepEqual(readAccounts(), { active: DEFAULT_ACCOUNT_ID, accounts: [] });

  writeFileSync(
    statePath,
    JSON.stringify({
      version: 1,
      active: "../escape",
      accounts: [
        { id: "../escape", name: "Escape" },
        { id: "default", name: "Fake Default" },
        { id: "valid-one", name: "Valid One" },
        { id: "valid-one", name: "Duplicate" },
        { id: "empty-name", name: "   " },
      ],
    }),
    "utf8",
  );
  assert.deepEqual(readAccounts(), {
    active: DEFAULT_ACCOUNT_ID,
    accounts: [{ id: "valid-one", name: "Valid One" }],
  });
});

test("shadow home mirrors real home, isolates .gemini & macOS keychains, copies settings, and removes safely", posixOnly("POSIX symlinks and permissions"), (t) => {
  const { realHome } = withTempEnv(t);

  // Seed real home with files, directories, .gemini, and macOS Library structure.
  writeFileSync(join(realHome, ".gitconfig"), "[user]\nname = Test\n", "utf8");
  mkdirSync(join(realHome, ".ssh"), { recursive: true });
  writeFileSync(join(realHome, ".ssh", "sentinel"), "keep-me", "utf8");
  mkdirSync(join(realHome, ".gemini", "config"), { recursive: true });
  writeFileSync(join(realHome, ".gemini", "config", "mcp.json"), '{"shared":true}', "utf8");
  mkdirSync(join(realHome, ".gemini", "skills"), { recursive: true });
  writeFileSync(join(realHome, ".gemini", "skills", "skill.md"), "# shared skill", "utf8");
  mkdirSync(join(realHome, ".gemini", "antigravity-cli", "skills"), { recursive: true });
  mkdirSync(join(realHome, ".gemini", "antigravity-cli", "agents"), { recursive: true });
  writeFileSync(
    join(realHome, ".gemini", "antigravity-cli", "settings.json"),
    JSON.stringify({ toolPermission: "request-review" }),
    "utf8",
  );
  mkdirSync(join(realHome, "Library", "Keychains"), { recursive: true });
  writeFileSync(join(realHome, "Library", "Keychains", "login.keychain-db"), "real-keychain", "utf8");
  mkdirSync(join(realHome, "Library", "Preferences"), { recursive: true });
  writeFileSync(join(realHome, "Library", "Preferences", "com.apple.security.plist"), "real-plist", "utf8");
  writeFileSync(join(realHome, "Library", "Preferences", "other.plist"), "other", "utf8");

  const securityCalls: Array<{ args: readonly string[]; home: string | undefined }> = [];
  setKeychainRuntime({
    platform: "darwin",
    run(args, env) {
      securityCalls.push({ args, home: env.HOME });
      if (args[0] === "create-keychain") {
        writeFileSync(args[3]!, "mock-account-keychain", "utf8");
      }
    },
  });

  const account = addAccount("nvm");
  const shadow = accountHome(account.id)!;
  assert.ok(existsSync(shadow));

  // Top-level entries symlinked.
  assert.ok(lstatSync(join(shadow, ".gitconfig")).isSymbolicLink());
  assert.equal(readlinkSync(join(shadow, ".gitconfig")), join(realHome, ".gitconfig"));
  assert.ok(lstatSync(join(shadow, ".ssh")).isSymbolicLink());

  // .gemini is an isolated real directory with shared symlinks and copied settings.json.
  assert.ok(lstatSync(join(shadow, ".gemini")).isDirectory());
  assert.equal(lstatSync(join(shadow, ".gemini")).isSymbolicLink(), false);
  for (const rel of [
    ["config"],
    ["skills"],
    ["antigravity-cli", "skills"],
    ["antigravity-cli", "agents"],
  ]) {
    const linkPath = join(shadow, ".gemini", ...rel);
    assert.ok(lstatSync(linkPath).isSymbolicLink(), `expected symlink for ${rel.join("/")}`);
    assert.equal(readlinkSync(linkPath), join(realHome, ".gemini", ...rel));
  }
  const copiedSettings = join(shadow, ".gemini", "antigravity-cli", "settings.json");
  assert.equal(lstatSync(copiedSettings).isSymbolicLink(), false);
  assert.deepEqual(JSON.parse(readFileSync(copiedSettings, "utf8")), {
    toolPermission: "request-review",
  });
  // Mutating the account copy does not affect the real settings.json.
  writeFileSync(copiedSettings, JSON.stringify({ toolPermission: "turbo" }), "utf8");
  assert.deepEqual(
    JSON.parse(readFileSync(join(realHome, ".gemini", "antigravity-cli", "settings.json"), "utf8")),
    { toolPermission: "request-review" },
  );

  // macOS Library isolation: Keychains & com.apple.security.plist are NEVER symlinked from real home.
  assert.equal(lstatSync(join(shadow, "Library")).isSymbolicLink(), false);
  assert.equal(lstatSync(join(shadow, "Library", "Preferences")).isSymbolicLink(), false);
  assert.equal(existsSync(join(shadow, "Library", "Keychains", "login.keychain-db")), false);
  assert.equal(existsSync(join(shadow, "Library", "Preferences", "com.apple.security.plist")), false);
  assert.ok(lstatSync(join(shadow, "Library", "Preferences", "other.plist")).isSymbolicLink());

  // Keychain creation + settings + default + unlock ran with HOME=shadow (not process.env.HOME).
  const expectedKeychain = accountKeychainPath(shadow);
  assert.deepEqual(
    securityCalls.map((c) => c.args[0]),
    ["create-keychain", "set-keychain-settings", "default-keychain", "unlock-keychain"],
  );
  assert.ok(securityCalls.every((c) => c.home === shadow));
  assert.equal(process.env.HOME, realHome);
  assert.ok(existsSync(expectedKeychain));

  // Second sync skips create-keychain / set-keychain-settings, mirrors new entries, removes dangling links,
  // converts a legacy settings.json symlink to a real file, and keeps account-local files.
  securityCalls.length = 0;
  writeFileSync(join(realHome, ".zshrc"), "# zshrc", "utf8");
  rmSync(join(realHome, ".gitconfig"));
  writeFileSync(join(shadow, ".local-only"), "account-only", "utf8");
  rmSync(copiedSettings);
  symlinkSync(join(realHome, ".gemini", "antigravity-cli", "settings.json"), copiedSettings);

  syncShadowHome(account.id);

  assert.deepEqual(
    securityCalls.map((c) => c.args[0]),
    ["default-keychain", "unlock-keychain"],
  );
  assert.ok(lstatSync(join(shadow, ".zshrc")).isSymbolicLink());
  assert.equal(existsSync(join(shadow, ".gitconfig")), false);
  assert.equal(readFileSync(join(shadow, ".local-only"), "utf8"), "account-only");
  assert.equal(lstatSync(copiedSettings).isSymbolicLink(), false);
  assert.deepEqual(JSON.parse(readFileSync(copiedSettings, "utf8")), {
    toolPermission: "request-review",
  });

  // Removing the account deletes the shadow dir without touching real home sentinels.
  removeAccount(account.id);
  assert.equal(existsSync(shadow), false);
  assert.equal(readFileSync(join(realHome, ".ssh", "sentinel"), "utf8"), "keep-me");
  assert.equal(readFileSync(join(realHome, ".gemini", "config", "mcp.json"), "utf8"), '{"shared":true}');
  assert.equal(readFileSync(join(realHome, ".gemini", "skills", "skill.md"), "utf8"), "# shared skill");
});

test("launchSignIn handles darwin launch, open failure fallback, non-darwin fallback, and refuses Default", posixOnly("sign-in script permissions"), async (t) => {
  withTempEnv(t);
  setKeychainRuntime({ platform: "linux", run: () => {} });

  await assert.rejects(() => launchSignIn(DEFAULT_ACCOUNT_ID), /Default account/);
  await assert.rejects(() => launchSignIn("unknown"), /Unknown account/);

  const account = addAccount("nvm");
  const shadow = accountHome(account.id)!;

  // Non-darwin returns launched: false with copyable command.
  const linuxRes = await launchSignIn("nvm", {
    platform: "linux",
    hostname: () => "devbox",
    binary: "/opt/bin/agy",
  });
  assert.deepEqual(linuxRes, {
    launched: false,
    host: "devbox",
    command: signInCommand(shadow, "/opt/bin/agy"),
  });

  // Darwin writes executable 0700 .command script and opens it.
  let openedFile: string | undefined;
  const darwinRes = await launchSignIn("nvm", {
    platform: "darwin",
    hostname: () => "macbook",
    binary: "/opt/bin/agy",
    open: async (file) => {
      openedFile = file;
    },
  });
  assert.equal(darwinRes.launched, true);
  assert.equal(darwinRes.host, "macbook");
  assert.ok(openedFile && openedFile.endsWith("sign-in.command"));
  assert.equal(statSync(openedFile!).mode & 0o777, 0o700);
  assert.match(readFileSync(openedFile!, "utf8"), /unlock-keychain/);

  // Open failure degrades cleanly to launched: false.
  const fallbackRes = await launchSignIn("nvm", {
    platform: "darwin",
    hostname: () => "macbook",
    binary: "/opt/bin/agy",
    open: async () => {
      throw new Error("no GUI");
    },
  });
  assert.equal(fallbackRes.launched, false);
  assert.equal(fallbackRes.command, darwinRes.command);
});

test("catalog cache key separates active accounts while preserving explicit HOME overrides", posixOnly("shadow home"), async (t) => {
  const { realHome } = withTempEnv(t);
  setKeychainRuntime({ platform: "linux", run: () => {} });

  const baseLaunch: ProviderLaunch = {
    command: "/opt/bin/agy",
    args: ["acp", "--disable-telemetry"],
    env: { HOME: realHome, PATH: "/usr/bin:/bin" },
  };
  const customHomeLaunch: ProviderLaunch = {
    command: "/opt/bin/agy",
    args: ["acp", "--disable-telemetry"],
    env: { HOME: "/custom/explicit-home", PATH: "/usr/bin:/bin" },
  };

  const defaultKey = await getCatalogCacheKey({ scope: "global", launch: baseLaunch });
  const customBefore = await createCatalogCacheKey(CUSTOM_PROVIDER_ID)({
    scope: "global",
    launch: customHomeLaunch,
  });

  addAccount("nvm");
  setActive("nvm");

  const nvmKey = await getCatalogCacheKey({ scope: "global", launch: baseLaunch });
  const customAfter = await createCatalogCacheKey(CUSTOM_PROVIDER_ID)({
    scope: "global",
    launch: customHomeLaunch,
  });

  assert.match(defaultKey!, /^v1:[a-f0-9]{64}$/);
  assert.match(nvmKey!, /^v1:[a-f0-9]{64}$/);
  assert.notEqual(nvmKey, defaultKey);
  assert.equal(customAfter, customBefore);
});

test("provider status, session open/resume persistence, sessions list, and explicit HOME overrides", posixOnly("shadow home"), async (t) => {
  const { root, realHome } = withTempEnv(t);
  setKeychainRuntime({ platform: "linux", run: () => {} });

  const mock = String.raw`
const rl = require('node:readline');
const send = m => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
rl.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line), reply = result => send({ id: m.id, result });
  if (m.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } });
  if (m.method === 'session/new') reply({ sessionId: 'native-new', configOptions: [] });
  if (m.method === 'session/load') reply({});
  if (m.method === 'session/close') reply({});
  if (m.method === 'session/list') reply({ sessions: [{ sessionId: 'listed-1', cwd: process.env.TEST_CWD, title: 'Listed' }] });
  if (m.method === 'session/prompt') {
    send({
      method: 'session/update',
      params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: process.env.HOME ?? '' } } },
    });
    reply({ stopReason: 'end_turn' });
  }
});`;

  addAccount("nvm");
  const nvmHome = accountHome("nvm")!;
  setActive("nvm");

  // Status probe uses active account shadow HOME (verified via checkVersion inspection).
  let seenStatusHome: string | undefined;
  const statusRes = await provider({
    checkVersion: async (l) => {
      seenStatusHome = l.env.HOME;
      return "1.5.15";
    },
  }).status!({
    launch: {
      command: process.execPath,
      args: ["-e", mock, "--", "acp"],
      env: { HOME: realHome, PATH: process.env.PATH! },
    },
  });
  assert.equal(statusRes.available, true, statusRes.diagnostic);
  assert.equal(seenStatusHome, nvmHome);

  // Explicit custom HOME on launch is preserved in status probe.
  let seenCustomStatusHome: string | undefined;
  const customHome = join(root, "explicit-custom-home");
  await provider({
    id: CUSTOM_PROVIDER_ID,
    checkVersion: async (l) => {
      seenCustomStatusHome = l.env.HOME;
      return "1.5.15";
    },
  }).status!({
    launch: {
      command: process.execPath,
      args: ["-e", mock, "--", "acp"],
      env: { HOME: customHome, PATH: process.env.PATH! },
    },
  });
  assert.equal(seenCustomStatusHome, customHome);

  // Connect and exercise new session, persistence resume across account switch, legacy resume,
  // explicit session HOME, sessions list tagging, and removed account rejection.
  const conn = await provider({ checkVersion: async () => "1.5.15" }).connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "session.list"],
    launch: {
      command: process.execPath,
      args: ["-e", mock],
      env: { HOME: realHome, PATH: process.env.PATH!, TEST_CWD: root },
    },
  });
  const events: ProviderEvent[] = [];
  const listeners = new Set<() => void>();
  conn.onEvent((e) => {
    events.push(e);
    for (const notify of [...listeners]) notify();
  });
  const wait = (predicate: (e: ProviderEvent) => boolean, from = 0) =>
    new Promise<ProviderEvent>((resolve, reject) => {
      const check = () => {
        const hit = events.slice(from).find(predicate);
        if (hit) {
          clearTimeout(timer);
          listeners.delete(check);
          resolve(hit);
        }
      };
      const timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error("Missing event: " + JSON.stringify(events.slice(from))));
      }, 5000);
      listeners.add(check);
      check();
    });

  const promptHome = async (sessionId: string): Promise<string> => {
    const from = events.length;
    await conn.send({
      type: "session.prompt",
      sessionId,
      prompt: {
        clientMessageId: crypto.randomUUID(),
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "who" }] },
      },
    });
    await wait((e) => e.type === "session.turn" && e.sessionId === sessionId && e.state === "completed", from);
    const msg = events
      .slice(from)
      .find((e) => e.type === "timeline.item" && e.sessionId === sessionId && e.item.type === "assistant_message");
    assert.ok(msg && msg.type === "timeline.item" && msg.item.type === "assistant_message");
    return msg.item.text;
  };

  try {
    // 1. Sessions list under active "nvm" stamps accountId: "nvm" on returned persistence.
    let from = events.length;
    await conn.send({ type: "sessions", requestId: "list-nvm" });
    const listed = await wait((e) => e.type === "sessions" && e.requestId === "list-nvm", from);
    assert.equal(listed.type, "sessions");
    if (listed.type === "sessions") {
      assert.deepEqual(listed.sessions[0]?.persistence, {
        version: 1,
        data: { sessionId: "listed-1", accountId: "nvm" },
      });
    }

    // 2. New session under active "nvm" uses nvm shadow HOME and stamps accountId: "nvm".
    from = events.length;
    await conn.send({
      type: "session.open",
      requestId: "open-nvm",
      sessionId: "s-nvm",
      history: "skip",
      config: { cwd: root, env: {}, mcpServers: {}, settings: {}, persist: true },
    });
    const openedNvm = await wait((e) => e.type === "session.opened" && e.sessionId === "s-nvm", from);
    await wait((e) => e.type === "session.ready" && e.sessionId === "s-nvm", from);
    assert.equal(openedNvm.type, "session.opened");
    assert.deepEqual(openedNvm.type === "session.opened" ? openedNvm.persistence : null, {
      version: 1,
      data: { sessionId: "native-new", accountId: "nvm" },
    });
    assert.equal(await promptHome("s-nvm"), nvmHome);

    // 3. Explicit session env.HOME overrides active account.
    from = events.length;
    await conn.send({
      type: "session.open",
      requestId: "open-explicit",
      sessionId: "s-explicit",
      history: "skip",
      config: { cwd: root, env: { HOME: customHome }, mcpServers: {}, settings: {}, persist: true },
    });
    const openedExplicit = await wait((e) => e.type === "session.opened" && e.sessionId === "s-explicit", from);
    await wait((e) => e.type === "session.ready" && e.sessionId === "s-explicit", from);
    assert.deepEqual(openedExplicit.type === "session.opened" ? openedExplicit.persistence : null, {
      version: 1,
      data: { sessionId: "native-new" },
    });
    assert.equal(await promptHome("s-explicit"), customHome);

    // 4. Legacy/default persistence (without accountId) resumes in real home even while "nvm" is active.
    from = events.length;
    await conn.send({
      type: "session.open",
      requestId: "open-legacy",
      sessionId: "s-legacy",
      history: "skip",
      persistence: { version: 1, data: { sessionId: "native-old" } },
      config: { cwd: root, env: {}, mcpServers: {}, settings: {}, persist: true },
    });
    await wait((e) => e.type === "session.ready" && e.sessionId === "s-legacy", from);
    assert.equal(await promptHome("s-legacy"), realHome);

    // 5. Switch active back to "default" and resume the "nvm" session via its persisted handle:
    // it MUST still launch under nvmHome!
    setActive(DEFAULT_ACCOUNT_ID);
    from = events.length;
    await conn.send({
      type: "session.open",
      requestId: "resume-nvm",
      sessionId: "s-nvm-resumed",
      history: "skip",
      persistence: openedNvm.type === "session.opened" ? openedNvm.persistence : undefined,
      config: { cwd: root, env: {}, mcpServers: {}, settings: {}, persist: true },
    });
    await wait((e) => e.type === "session.ready" && e.sessionId === "s-nvm-resumed", from);
    assert.equal(await promptHome("s-nvm-resumed"), nvmHome);

    // 6. Removing "nvm" rejects resuming a session tied to "nvm" cleanly.
    removeAccount("nvm");
    await assert.rejects(
      conn.send({
        type: "session.open",
        requestId: "resume-deleted",
        sessionId: "s-nvm-deleted",
        history: "skip",
        persistence: openedNvm.type === "session.opened" ? openedNvm.persistence : undefined,
        config: { cwd: root, env: {}, mcpServers: {}, settings: {}, persist: true },
      }),
      /no longer configured/,
    );
  } finally {
    await conn.close();
  }
});

test("Usage source discovers and fetches active account shadow HOME while respecting explicit HOME", posixOnly("shadow home"), async (t) => {
  const { root, realHome } = withTempEnv(t);
  setKeychainRuntime({ platform: "linux", run: () => {} });

  const usageScript = `
    console.log(JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [{
            name: "Gemini models",
            buckets: [{
              id: "5h",
              name: process.env.HOME || "missing",
              window: "weekly",
              remaining_fraction: 0.6,
            }],
          }],
        },
      },
    }));
  `;
  const baseLaunch: ProviderLaunch = {
    command: process.execPath,
    args: ["-e", usageScript, "--", "acp"],
    env: { HOME: realHome },
  };

  const usage = new Usage();
  t.after(() => usage.dispose());
  const source = usage.registration();

  // Default account discovery & fetch.
  const defaultDiscovered = await source.discover({ kind: "global", launch: baseLaunch });
  assert.equal(defaultDiscovered.length, 1);
  assert.equal(defaultDiscovered[0]!.label, undefined);

  // Adding "nvm": global discovery returns both Default and "nvm" with distinct keys and labels.
  addAccount("nvm");
  setActive("nvm");
  const nvmHome = accountHome("nvm")!;

  const multiDiscovered = await source.discover({ kind: "global", launch: baseLaunch });
  assert.equal(multiDiscovered.length, 2);
  assert.equal(multiDiscovered[0]!.label, "Default");
  assert.equal(multiDiscovered[0]!.key, defaultDiscovered[0]!.key);
  const nvmDiscovered = multiDiscovered[1]!;
  assert.equal(nvmDiscovered.label, "nvm");
  assert.notEqual(nvmDiscovered.key, defaultDiscovered[0]!.key);

  const report = await source.fetch(nvmDiscovered.input);
  assert.equal(report.status, "available");
  if (report.status === "available") {
    assert.equal(report.windows[0]?.label, `Gemini · ${nvmHome}`);
  }

  // Session discovery still resolves only the active/requested account.
  const sessionDiscovered = await source.discover({
    kind: "session",
    provider: "better-paseo-antigravity",
    launch: baseLaunch,
    env: {},
  });
  assert.equal(sessionDiscovered.length, 1);
  assert.equal(sessionDiscovered[0]!.key, nvmDiscovered.key);

  // When Default is active and >1 accounts exist, session discovery labels it "Default" consistently.
  setActive("default");
  const defaultSessionDiscovered = await source.discover({
    kind: "session",
    provider: "better-paseo-antigravity",
    launch: baseLaunch,
    env: {},
  });
  assert.equal(defaultSessionDiscovered.length, 1);
  assert.equal(defaultSessionDiscovered[0]!.label, "Default");
  assert.equal(defaultSessionDiscovered[0]!.key, defaultDiscovered[0]!.key);
  setActive("nvm");

  // Explicit custom HOME on launch or session env is respected even while "nvm" is active.
  const customHome = join(root, "custom-usage-home");
  const customSource = usage.registration(CUSTOM_PROVIDER_ID);
  const customDiscovered = await customSource.discover({
    kind: "global",
    launch: { ...baseLaunch, env: { HOME: customHome } },
  });
  assert.equal(customDiscovered.length, 1);
  assert.equal(customDiscovered[0]!.label, undefined);
  assert.notEqual(customDiscovered[0]!.key, nvmDiscovered.key);
  const customReport = await customSource.fetch(customDiscovered[0]!.input);
  assert.equal(customReport.status, "available");
  if (customReport.status === "available") {
    assert.equal(customReport.windows[0]?.label, `Gemini · ${customHome}`);
  }

  // Wrapper-only custom provider (no explicit HOME/ANTIGRAVITY_HOME) skips global discovery to avoid duplicates.
  assert.deepEqual(await customSource.discover({ kind: "global", launch: baseLaunch }), []);

  // Explicit ANTIGRAVITY_HOME does not fan out multi-account entries or collide on key.
  const agyHome = join(root, "explicit-agy-home");
  const agyDiscovered = await source.discover({
    kind: "global",
    launch: { ...baseLaunch, env: { ...baseLaunch.env, ANTIGRAVITY_HOME: agyHome } },
  });
  assert.equal(agyDiscovered.length, 1);
  assert.equal(agyDiscovered[0]!.label, undefined);
  assert.notEqual(agyDiscovered[0]!.key, defaultDiscovered[0]!.key);
  assert.notEqual(agyDiscovered[0]!.key, nvmDiscovered.key);

  // Removing "nvm" causes subsequent fetch of the stale locator to fail cleanly.
  removeAccount("nvm");
  await assert.rejects(() => source.fetch(nvmDiscovered.input), /no longer configured/);
});

test("resolveAccountEnv throws cleanly for missing explicit accountId", (t) => {
  withTempEnv(t);
  assert.throws(
    () => resolveAccountEnv({ launchEnv: {}, accountId: "nonexistent" }),
    /no longer configured/,
  );
});

test("filesystem errors are sanitized without leaking host paths, leave no temp files, and preserve shadow home when state write fails", posixOnly("POSIX filesystem semantics"), async (t) => {
  const { root, realHome, paseoHome } = withTempEnv(t);
  setKeychainRuntime({ platform: "linux", run: () => {} });

  const assertSanitized = (message: string) => {
    assert.doesNotMatch(message, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(message, new RegExp(paseoHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(message, new RegExp(realHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(message, /accounts\.json|sign-in\.command|EISDIR|ENOTDIR|EACCES|ENOENT/);
  };

  // 1) removeAccount writes state BEFORE deleting the shadow directory: if accounts.json
  // cannot be replaced (blocked by a directory), the shadow home survives and no .tmp leaks.
  addAccount("nvm");
  const nvmHome = accountHome("nvm")!;
  const statePath = pluginDataDir("accounts.json");
  rmSync(statePath);
  mkdirSync(statePath);
  assert.throws(() => setActive("nvm"), (error: Error) => {
    assert.ok(error instanceof AccountError);
    assertSanitized(error.message);
    return true;
  });
  assert.equal(
    readdirSync(pluginDataDir()).filter((name) => name.endsWith(".tmp")).length,
    0,
  );
  // Restore valid accounts.json, then make a read-only/directory conflict only for removeAccount.
  rmSync(statePath, { recursive: true, force: true });
  writeFileSync(
    statePath,
    JSON.stringify({ version: 1, active: "nvm", accounts: [{ id: "nvm", name: "nvm" }] }),
    "utf8",
  );
  // Verify shadow home exists before failing removeAccount by swapping statePath to a dir?
  // Wait: removeAccount reads statePath first, so we test writeShadowLinks failure + sign-in failure too.
  // Block shadow home creation by placing a regular file where `accounts/blocked` dir must be.
  const blockedDir = pluginDataDir("accounts", "blocked");
  writeFileSync(blockedDir, "not-a-dir", "utf8");
  assert.throws(() => addAccount("blocked"), (error: Error) => {
    assert.ok(error instanceof AccountError);
    assertSanitized(error.message);
    return true;
  });
  rmSync(blockedDir, { force: true });

  // 2) provider.status() sanitizes shadow-home fs failures instead of echoing raw paths.
  // Replace accounts/nvm/home with a regular file so writeShadowLinks fails during status().
  rmSync(nvmHome, { recursive: true, force: true });
  writeFileSync(nvmHome, "corrupted-file", "utf8");
  const statusRes = await provider({
    checkVersion: async () => "1.5.15",
  }).status!({
    launch: {
      command: process.execPath,
      args: ["-e", "", "--", "acp"],
      env: { HOME: realHome, PATH: process.env.PATH! },
    },
  });
  assert.equal(statusRes.available, false);
  assert.match(statusRes.diagnostic!, /shadow home/i);
  assertSanitized(statusRes.diagnostic!);

  // 3) launchSignIn sanitizes script-write failures and leaves no temp files behind.
  rmSync(nvmHome, { force: true });
  syncShadowHome("nvm");
  const scriptPath = join(pluginDataDir("accounts", "nvm"), "sign-in.command");
  mkdirSync(scriptPath);
  await assert.rejects(
    () =>
      launchSignIn("nvm", {
        platform: "darwin",
        hostname: () => "macbook",
        binary: "/opt/bin/agy",
      }),
    (error: Error) => {
      assert.ok(error instanceof AccountError);
      assertSanitized(error.message);
      return true;
    },
  );
  assert.equal(
    readdirSync(pluginDataDir("accounts", "nvm")).filter((name) => name.endsWith(".tmp")).length,
    0,
  );
});

test("removeAccount updates accounts.json before deleting shadow home (state write failure preserves shadow home)", posixOnly("POSIX directory permissions"), (t) => {
  const { root } = withTempEnv(t);
  setKeychainRuntime({ platform: "linux", run: () => {} });
  addAccount("nvm");
  const nvmHome = accountHome("nvm")!;
  assert.ok(existsSync(nvmHome));

  // Make the plugin data root read-only so readFileSync(accounts.json) succeeds but
  // creating the temp file in pluginDataDir() fails with EACCES.
  const dataDir = pluginDataDir();
  chmodSync(dataDir, 0o555);
  t.after(() => {
    try {
      chmodSync(dataDir, 0o755);
    } catch {
      // Ignore cleanup errors.
    }
  });

  // Skip assertion if running as root where 0o555 is still writable.
  if (process.getuid?.() === 0) return;

  assert.throws(() => removeAccount("nvm"), (error: Error) => {
    assert.ok(error instanceof AccountError);
    assert.doesNotMatch(error.message, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    return true;
  });
  chmodSync(dataDir, 0o755);
  // Shadow home must still exist because writeState failed before rmSync.
  assert.ok(existsSync(nvmHome));
  assert.deepEqual(
    readAccounts().accounts.map((a) => a.id),
    ["nvm"],
  );
});

test("session.runtime_failed clears sessionAccounts so a reused sessionId under default does not inherit stale accountId", posixOnly("shadow home"), async (t) => {
  const { root, realHome } = withTempEnv(t);
  setKeychainRuntime({ platform: "linux", run: () => {} });

  const mock = String.raw`
const rl = require('node:readline');
const send = m => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
rl.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line), reply = result => send({ id: m.id, result });
  if (m.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (m.method === 'session/new') reply({ sessionId: 'native-id', configOptions: [] });
  if (m.method === 'session/close') reply({});
  if (m.method === 'session/prompt') {
    const text = m.params.prompt[0].text;
    if (text === 'crash') { process.exit(1); }
    send({
      method: 'session/update',
      params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: process.env.HOME ?? '' } } },
    });
    reply({ stopReason: 'end_turn' });
  }
});`;

  addAccount("nvm");
  const nvmHome = accountHome("nvm")!;
  setActive("nvm");

  const conn = await provider({ checkVersion: async () => "1.5.15" }).connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence"],
    launch: {
      command: process.execPath,
      args: ["-e", mock],
      env: { HOME: realHome, PATH: process.env.PATH! },
    },
  });
  const events: ProviderEvent[] = [];
  const listeners = new Set<() => void>();
  conn.onEvent((e) => {
    events.push(e);
    for (const notify of [...listeners]) notify();
  });
  const wait = (predicate: (e: ProviderEvent) => boolean, from = 0) =>
    new Promise<ProviderEvent>((resolve, reject) => {
      const check = () => {
        const hit = events.slice(from).find(predicate);
        if (hit) {
          clearTimeout(timer);
          listeners.delete(check);
          resolve(hit);
        }
      };
      const timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error("Missing event: " + JSON.stringify(events.slice(from))));
      }, 5000);
      listeners.add(check);
      check();
    });

  try {
    // 1. Open "s-reuse" under active "nvm".
    let from = events.length;
    await conn.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "s-reuse",
      history: "skip",
      config: { cwd: root, env: {}, mcpServers: {}, settings: {}, persist: true },
    });
    const opened1 = await wait((e) => e.type === "session.opened" && e.sessionId === "s-reuse", from);
    await wait((e) => e.type === "session.ready" && e.sessionId === "s-reuse", from);
    assert.deepEqual(opened1.type === "session.opened" ? opened1.persistence : null, {
      version: 1,
      data: { sessionId: "native-id", accountId: "nvm" },
    });

    // 2. Crash the session so session.runtime_failed fires, then close the failed session.
    from = events.length;
    await conn.send({
      type: "session.prompt",
      sessionId: "s-reuse",
      prompt: {
        clientMessageId: "crash-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "crash" }] },
      },
    });
    await wait(
      (e) => e.type === "session.runtime_failed" && e.sessionId === "s-reuse",
      from,
    );
    from = events.length;
    await conn.send({ type: "session.close", requestId: "close-failed", sessionId: "s-reuse" });
    await wait((e) => e.type === "session.closed" && e.sessionId === "s-reuse", from);

    // 3. Switch back to default and reopen the SAME sessionId "s-reuse" without persistence.
    setActive(DEFAULT_ACCOUNT_ID);
    from = events.length;
    await conn.send({
      type: "session.open",
      requestId: "open-2",
      sessionId: "s-reuse",
      history: "skip",
      config: { cwd: root, env: {}, mcpServers: {}, settings: {}, persist: true },
    });
    const opened2 = await wait((e) => e.type === "session.opened" && e.sessionId === "s-reuse", from);
    await wait((e) => e.type === "session.ready" && e.sessionId === "s-reuse", from);
    assert.deepEqual(opened2.type === "session.opened" ? opened2.persistence : null, {
      version: 1,
      data: { sessionId: "native-id" },
    });

    // Prompt confirms the new session runs under realHome, NOT nvmHome.
    from = events.length;
    await conn.send({
      type: "session.prompt",
      sessionId: "s-reuse",
      prompt: {
        clientMessageId: "check-home",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "who" }] },
      },
    });
    await wait((e) => e.type === "session.turn" && e.sessionId === "s-reuse" && e.state === "completed", from);
    const msg = events
      .slice(from)
      .find((e) => e.type === "timeline.item" && e.sessionId === "s-reuse" && e.item.type === "assistant_message");
    assert.ok(msg && msg.type === "timeline.item" && msg.item.type === "assistant_message");
    assert.equal(msg.item.text, realHome);
    assert.notEqual(msg.item.text, nvmHome);
  } finally {
    await conn.close();
  }
});
