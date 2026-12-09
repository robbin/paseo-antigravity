import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import React, { type ReactElement, type ReactNode } from "react";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";

interface AccountsHarness {
  locale: string;
  toasts: Array<{ message: string; variant?: string }>;
  copied: string[];
  failCopy?: boolean;
  copyDelay?: Promise<void>;
  handlers: Record<string, (input: unknown) => Promise<unknown>>;
}

const g = globalThis as unknown as {
  __paseoAccountsTestHarness?: AccountsHarness;
  React?: typeof React;
};
g.React = React;
const ACCOUNTS_SCREEN_PATH = "../client/accounts-screen.tsx";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === "react-native" ||
      specifier === "@getpaseo/plugin/client" ||
      specifier === "@getpaseo/plugin/client/ui"
    ) {
      return {
        shortCircuit: true,
        url: `paseo-accounts-mock:${specifier}`,
      };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "paseo-accounts-mock:react-native") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export const View = "View";
          export const Text = "Text";
          export const Pressable = "Pressable";
        `,
      };
    }
    if (url === "paseo-accounts-mock:@getpaseo/plugin/client/ui") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export const Loading = "Loading";
          export const SettingsSection = "SettingsSection";
          export const SettingsCard = "SettingsCard";
          export const SettingsInput = "SettingsInput";
          export const SettingsRow = "SettingsRow";
          export const SettingsAction = "SettingsAction";
          export async function copyText(text) {
            const h = globalThis.__paseoAccountsTestHarness;
            if (h?.copyDelay) await h.copyDelay;
            if (h?.failCopy) throw new Error("clipboard unavailable");
            h?.copied.push(text);
          }
          export function useToast() {
            return {
              show(message, options) {
                globalThis.__paseoAccountsTestHarness?.toasts.push({ message, variant: options?.variant });
              },
              error(message) {
                globalThis.__paseoAccountsTestHarness?.toasts.push({ message, variant: "error" });
              },
            };
          }
        `,
      };
    }
    if (url === "paseo-accounts-mock:@getpaseo/plugin/client") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export function defineTranslations(def) {
            return {
              resources: def.resources,
              message(key) { return { __messageKey: key }; },
            };
          }
          export function useTranslation(messages) {
            const locale = globalThis.__paseoAccountsTestHarness?.locale ?? "en";
            const dict = messages.resources[locale] ?? messages.resources.en;
            return {
              locale,
              t(key, vars) {
                const raw = dict[key] ?? messages.resources.en[key] ?? String(key);
                if (!vars) return raw;
                return raw.replace(/\\{\\{(\\w+)\\}\\}/g, (_, k) => (k in vars ? String(vars[k]) : "{{" + k + "}}"));
              },
            };
          }
          export function useRpc(contract) {
            return async (input) => {
              const handler = globalThis.__paseoAccountsTestHarness?.handlers[contract.name];
              if (!handler) throw new Error("Missing mock RPC handler: " + contract.name);
              return handler(input);
            };
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

interface VNode {
  type: string;
  props: Record<string, unknown>;
  children: Array<VNode | string>;
}

interface ComponentInstance {
  hooks: unknown[];
  pendingEffects: Array<() => void>;
}

function createRenderer() {
  const instances = new Map<string, ComponentInstance>();
  let activeInstance: ComponentInstance | undefined;
  let hookIdx = 0;

  const prevDispatcher = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

  let stateDirty = false;
  const dispatcher = {
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const inst = activeInstance!;
      const idx = hookIdx++;
      if (!(idx in inst.hooks)) {
        inst.hooks[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = inst.hooks[idx] as T;
        const resolved = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        if (!Object.is(prev, resolved)) {
          inst.hooks[idx] = resolved;
          stateDirty = true;
        }
      };
      return [inst.hooks[idx] as T, setState];
    },
    useRef<T>(initial: T) {
      const inst = activeInstance!;
      const idx = hookIdx++;
      if (!(idx in inst.hooks)) inst.hooks[idx] = { current: initial };
      return inst.hooks[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const inst = activeInstance!;
      const idx = hookIdx++;
      const entry = inst.hooks[idx] as { value: T; deps?: unknown[] } | undefined;
      const changed =
        !entry ||
        !deps ||
        !entry.deps ||
        deps.length !== entry.deps.length ||
        deps.some((d, i) => !Object.is(d, entry.deps![i]));
      if (changed) {
        const value = factory();
        inst.hooks[idx] = { value, deps };
        return value;
      }
      return entry.value;
    },
    useEffect(effect: () => void | (() => void), deps?: unknown[]) {
      const inst = activeInstance!;
      const idx = hookIdx++;
      const entry = inst.hooks[idx] as { deps?: unknown[]; cleanup?: () => void } | undefined;
      const changed =
        !entry ||
        !deps ||
        !entry.deps ||
        deps.length !== entry.deps.length ||
        deps.some((d, i) => !Object.is(d, entry.deps![i]));
      if (changed) {
        const prevCleanup = entry?.cleanup;
        const nextEntry: { deps?: unknown[]; cleanup?: () => void } = { deps };
        inst.hooks[idx] = nextEntry;
        inst.pendingEffects.push(() => {
          prevCleanup?.();
          const cleanup = effect();
          if (typeof cleanup === "function") nextEntry.cleanup = cleanup;
        });
      }
    },
  };

  function expand(node: ReactNode, path: string): Array<VNode | string> {
    if (node === null || node === undefined || typeof node === "boolean") return [];
    if (typeof node === "string" || typeof node === "number") return [String(node)];
    if (Array.isArray(node)) return node.flatMap((child, idx) => expand(child, `${path}.${idx}`));
    const el = node as ReactElement<Record<string, unknown>>;
    if (typeof el.type === "symbol") return expand(el.props.children as ReactNode, `${path}.frag`);
    if (typeof el.type === "function") {
      const fn = el.type as (props: Record<string, unknown>) => ReactNode;
      const key = `${path}:${fn.name || "anon"}`;
      let inst = instances.get(key);
      if (!inst) {
        inst = { hooks: [], pendingEffects: [] };
        instances.set(key, inst);
      }
      const prevInst = activeInstance;
      const prevIdx = hookIdx;
      activeInstance = inst;
      hookIdx = 0;
      const rendered = fn(el.props);
      activeInstance = prevInst;
      hookIdx = prevIdx;
      return expand(rendered, key);
    }
    const { children, ...rest } = el.props;
    const vnode: VNode = {
      type: String(el.type),
      props: rest,
      children: expand(children as ReactNode, `${path}.${String(el.type)}`),
    };
    const refObj = (rest as { ref?: { current: unknown } }).ref;
    if (vnode.type === "SettingsInput" && refObj && !refObj.current) {
      let text = String(rest.initialValue ?? "");
      refObj.current = {
        focus() {},
        blur() {},
        getText: () => text,
        replaceText(next: string) {
          text = next;
        },
      };
    }
    return [vnode];
  }

  function render(element: ReactElement): VNode[] {
    const saved = prevDispatcher?.H;
    if (prevDispatcher) prevDispatcher.H = dispatcher;
    try {
      let tree: VNode[] = [];
      for (let pass = 0; pass < 10; pass++) {
        stateDirty = false;
        tree = expand(element, "root").filter((n): n is VNode => typeof n !== "string");
        for (const inst of instances.values()) {
          const effects = inst.pendingEffects.splice(0);
          for (const fn of effects) fn();
        }
        if (!stateDirty) break;
      }
      return tree;
    } finally {
      if (prevDispatcher) prevDispatcher.H = saved;
    }
  }

  function unmount() {
    for (const inst of instances.values()) {
      for (const hook of inst.hooks) {
        if (hook && typeof hook === "object" && "cleanup" in hook) {
          const cleanup = (hook as { cleanup?: () => void }).cleanup;
          cleanup?.();
        }
      }
    }
    instances.clear();
  }

  return { render, unmount };
}

function findAll(nodes: Array<VNode | string>, predicate: (n: VNode) => boolean): VNode[] {
  const out: VNode[] = [];
  for (const n of nodes) {
    if (typeof n === "string") continue;
    if (predicate(n)) out.push(n);
    out.push(...findAll(n.children, predicate));
  }
  return out;
}

function textContent(nodes: Array<VNode | string>): string {
  return nodes
    .map((n) => (typeof n === "string" ? n : textContent(n.children)))
    .join(" ");
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const surfaceProps: PluginSurfaceProps = {
  theme: {
    colors: {
      surface0: "#000",
      surface1: "#111",
      surface2: "#222",
      border: "#333",
      foreground: "#fff",
      foregroundMuted: "#aaa",
      accent: "#09f",
      accentForeground: "#fff",
      statusSuccess: "#0c0",
      statusWarning: "#fa0",
      statusDanger: "#f33",
    },
  },
  host: { id: "local", label: "Local" },
  layout: { compact: false, platform: "web" },
};

test("AccountsSettingsScreen lists accounts, switches active, adds with sign-in, copies command, and removes", async () => {
  const { AccountsSettingsScreen } = (await import(ACCOUNTS_SCREEN_PATH)) as {
    AccountsSettingsScreen: (props: PluginSurfaceProps) => ReactElement | null;
  };

  let active = "default";
  let accounts = [{ id: "default", name: "Default" }];

  g.__paseoAccountsTestHarness = {
    locale: "en",
    toasts: [],
    copied: [],
    handlers: {
      "accounts.list": async () => ({ active, accounts: [...accounts], multiAccount: true }),
      "accounts.add": async (raw) => {
        const { name } = raw as { name: string };
        const created = { id: name.toLowerCase(), name };
        accounts = [...accounts, created];
        return created;
      },
      "accounts.sign-in": async (raw) => {
        const { id } = raw as { id: string };
        return { launched: true, host: "macbook", command: `HOME='/tmp/${id}' '/opt/bin/agy'` };
      },
      "accounts.set-active": async (raw) => {
        active = (raw as { id: string }).id;
        return { active };
      },
      "accounts.remove": async (raw) => {
        const { id } = raw as { id: string };
        accounts = accounts.filter((a) => a.id !== id);
        if (active === id) active = "default";
        return { removed: id, active };
      },
    },
  };

  const renderer = createRenderer();
  let tree = renderer.render(React.createElement(AccountsSettingsScreen, surfaceProps));
  assert.equal(findAll(tree, (n) => n.type === "Loading").length, 1);

  await flush();
  tree = renderer.render(React.createElement(AccountsSettingsScreen, surfaceProps));
  assert.match(textContent(tree), /Active/);

  // Add account "nvm": creates account and displays sign-in notice.
  const input = findAll(tree, (n) => n.type === "SettingsInput")[0]!;
  (input.props.onChangeText as (v: string) => void)("nvm");
  tree = renderer.render(React.createElement(AccountsSettingsScreen, surfaceProps));
  const addButton = findAll(
    tree,
    (n) => n.type === "Pressable" && textContent(n.children).includes("Add account"),
  )[0]!;
  assert.equal(addButton.props.disabled, false);
  await (addButton.props.onPress as () => Promise<void>)();
  await flush();
  tree = renderer.render(React.createElement(AccountsSettingsScreen, surfaceProps));

  assert.match(textContent(tree), /HOME='\/tmp\/nvm' '\/opt\/bin\/agy'/);
  assert.match(textContent(tree), /Use/);

  // Copy command button invokes copyText and shows toast.
  const copyButton = findAll(
    tree,
    (n) => n.type === "Pressable" && textContent(n.children).includes("Copy command"),
  )[0]!;
  await (copyButton.props.onPress as () => Promise<void>)();
  assert.deepEqual(g.__paseoAccountsTestHarness.copied, ["HOME='/tmp/nvm' '/opt/bin/agy'"]);

  // Switch active to "nvm".
  const useButton = findAll(
    tree,
    (n) => n.type === "Pressable" && textContent(n.children).trim() === "Use",
  )[0]!;
  await (useButton.props.onPress as () => Promise<void>)();
  await flush();
  tree = renderer.render(React.createElement(AccountsSettingsScreen, surfaceProps));
  assert.equal(active, "nvm");

  // Click Remove -> confirm box appears -> confirm removal -> back to Default.
  const removeButton = findAll(
    tree,
    (n) => n.type === "Pressable" && textContent(n.children).trim() === "Remove",
  )[0]!;
  (removeButton.props.onPress as () => void)();
  tree = renderer.render(React.createElement(AccountsSettingsScreen, surfaceProps));
  assert.match(textContent(tree), /Yes, remove/);

  const confirmButton = findAll(
    tree,
    (n) => n.type === "Pressable" && textContent(n.children).includes("Yes, remove"),
  )[0]!;
  await (confirmButton.props.onPress as () => Promise<void>)();
  await flush();
  tree = renderer.render(React.createElement(AccountsSettingsScreen, surfaceProps));
  assert.equal(active, "default");
  assert.equal(accounts.length, 1);
});

test("AccountsSettingsScreen shows Windows Default-only message when multiAccount is false and supports zh-CN", async () => {
  const { AccountsSettingsScreen } = (await import(ACCOUNTS_SCREEN_PATH)) as {
    AccountsSettingsScreen: (props: PluginSurfaceProps) => ReactElement | null;
  };

  g.__paseoAccountsTestHarness = {
    locale: "zh-CN",
    toasts: [],
    copied: [],
    handlers: {
      "accounts.list": async () => ({
        active: "default",
        accounts: [{ id: "default", name: "Default" }],
        multiAccount: false,
      }),
    },
  };

  const renderer = createRenderer();
  renderer.render(React.createElement(AccountsSettingsScreen, surfaceProps));
  await flush();
  const tree = renderer.render(React.createElement(AccountsSettingsScreen, surfaceProps));

  assert.equal(findAll(tree, (n) => n.type === "SettingsInput").length, 0);
  const rows = findAll(tree, (n) => n.type === "SettingsRow");
  assert.ok(rows.some((r) => String(r.props.label).includes("Windows 仅支持 Default 账号")));
});

test("AccountsSettingsScreen reloads on host.id change, suppresses success toast when reload fails, and guards unmounted copy", async () => {
  const { AccountsSettingsScreen } = (await import(ACCOUNTS_SCREEN_PATH)) as {
    AccountsSettingsScreen: (props: PluginSurfaceProps) => ReactElement | null;
  };

  let currentHost = "local";
  let failList = false;
  let resolveCopy!: () => void;
  const hostAccounts: Record<string, { active: string; accounts: Array<{ id: string; name: string }> }> = {
    local: {
      active: "default",
      accounts: [
        { id: "default", name: "Default" },
        { id: "nvm", name: "nvm" },
      ],
    },
    remote: {
      active: "work",
      accounts: [
        { id: "default", name: "Default" },
        { id: "work", name: "Work" },
      ],
    },
  };

  g.__paseoAccountsTestHarness = {
    locale: "en",
    toasts: [],
    copied: [],
    handlers: {
      "accounts.list": async () => {
        if (failList) throw new Error("host unreachable");
        const entry = hostAccounts[currentHost]!;
        return { active: entry.active, accounts: entry.accounts, multiAccount: true };
      },
      "accounts.set-active": async () => {
        // Trigger a list failure on the refresh right after set-active succeeds.
        failList = true;
        return { active: "nvm" };
      },
      "accounts.sign-in": async () => ({
        launched: false,
        host: "remote",
        command: "HOME='/tmp/work' '/opt/bin/agy'",
      }),
    },
  };

  const renderer = createRenderer();
  renderer.render(React.createElement(AccountsSettingsScreen, surfaceProps));
  await flush();
  let tree = renderer.render(React.createElement(AccountsSettingsScreen, surfaceProps));
  assert.ok(findAll(tree, (n) => n.type === "SettingsRow" && n.props.label === "nvm").length === 1);

  // Switching active account when the subsequent load() fails must NOT fire a success toast.
  const useButton = findAll(
    tree,
    (n) => n.type === "Pressable" && textContent(n.children).trim() === "Use",
  )[0]!;
  await (useButton.props.onPress as () => Promise<void>)();
  await flush();
  assert.equal(g.__paseoAccountsTestHarness.toasts.length, 0);

  // Switching host.id reloads accounts for the new host instead of keeping stale state.
  failList = false;
  currentHost = "remote";
  const remoteProps: PluginSurfaceProps = {
    ...surfaceProps,
    host: { id: "remote", label: "Remote" },
  };
  tree = renderer.render(React.createElement(AccountsSettingsScreen, remoteProps));
  await flush();
  tree = renderer.render(React.createElement(AccountsSettingsScreen, remoteProps));
  assert.ok(findAll(tree, (n) => n.type === "SettingsRow" && n.props.label === "Work").length === 1);
  assert.equal(findAll(tree, (n) => n.type === "SettingsRow" && n.props.label === "nvm").length, 0);

  // Unmounting while copyText is in flight must not emit a toast after unmount.
  const signInButton = findAll(
    tree,
    (n) => n.type === "Pressable" && textContent(n.children).trim() === "Sign in",
  )[0]!;
  await (signInButton.props.onPress as () => Promise<void>)();
  await flush();
  tree = renderer.render(React.createElement(AccountsSettingsScreen, remoteProps));

  const copyPromise = new Promise<void>((resolve) => {
    resolveCopy = resolve;
  });
  g.__paseoAccountsTestHarness.copyDelay = copyPromise;
  const copyButton = findAll(
    tree,
    (n) => n.type === "Pressable" && textContent(n.children).includes("Copy command"),
  )[0]!;
  // Trigger copy, unmount while copyText is still pending, then resolve and verify no toast fires.
  const pendingCopy = (copyButton.props.onPress as () => Promise<void>)();
  renderer.unmount();
  resolveCopy();
  await pendingCopy;
  assert.equal(g.__paseoAccountsTestHarness.toasts.length, 0);
});
