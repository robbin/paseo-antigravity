import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import React, { type ReactElement, type ReactNode } from "react";
import type { PluginSurfaceProps, SettingsState } from "@getpaseo/plugin/client";
import type {
  localActivitySettingsSchema,
  mcpLazyProxySettingsSchema,
  stallRecoverySettingsSchema,
  usageQuotaSettingsSchema,
} from "../shared/settings.ts";

// Shared harness state bridged to mocked client modules registered via Node module hooks.
type MockRecoveryState = SettingsState<typeof stallRecoverySettingsSchema>;
type MockUsageState = SettingsState<typeof usageQuotaSettingsSchema>;
type MockMcpState = SettingsState<typeof mcpLazyProxySettingsSchema>;
type MockLocalActivityState = SettingsState<typeof localActivitySettingsSchema>;
interface ClientHarness {
  settingsState: MockRecoveryState;
  usageSettingsState?: MockUsageState;
  // Defaults to ready and off: one extra switch after the other two sections.
  mcpSettingsState?: MockMcpState;
  localActivitySettingsState?: MockLocalActivityState;
  subscriptionInputs?: unknown[];
  subscriptionCalls?: unknown[];
  subscriptionEvent?: unknown;
  subscriptionClosed?: boolean;
  lastSubscriptionOnEvent?: (event: unknown) => void;
  toasts: Array<{ message: string; variant?: string }>;
  locale: string;
}

const g = globalThis as unknown as { __paseoClientTestHarness?: ClientHarness; React?: typeof React };
// tsx uses root tsconfig.json (classic JSX transform) when loading .tsx in Node tests.
g.React = React;
const CLIENT_ENTRY_PATH = "../index.client.tsx";
const SETTINGS_SCREEN_PATH = "../client/settings-screen.tsx";
const SWARM_BOARD_PANEL_PATH = "../client/swarm-board-panel.tsx";
const SWARM_PILL_PATH = "../client/swarm-pill.tsx";

type ClientContributeFn = (client: {
  addSettingsScreen(contrib: { id: string; icon: unknown; title: unknown; Component: unknown }): () => void;
  addAgentPanel(contrib: { id: string; icon: unknown; title: unknown; locations?: readonly string[]; Component: unknown }): () => void;
  addComposerPillItem?: (contrib: { id: string; title: unknown; Component: unknown }) => () => void;
}) => () => void | Promise<void>;
type SettingsScreenComponent = (props: PluginSurfaceProps) => ReactElement | null;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === "react-native" ||
      specifier === "@getpaseo/plugin/client" ||
      specifier === "@getpaseo/plugin/client/ui"
    ) {
      return {
        shortCircuit: true,
        url: `paseo-test-mock:${specifier}`,
      };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "paseo-test-mock:react-native") {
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
    if (url === "paseo-test-mock:@getpaseo/plugin/client/ui") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export const Loading = "Loading";
          export const ScrollView = "ScrollView";
          export const SettingsSection = "SettingsSection";
          export const SettingsCard = "SettingsCard";
          export const SettingsSwitch = "SettingsSwitch";
          export const SettingsInput = "SettingsInput";
          export const SettingsRow = "SettingsRow";
          export const SettingsAction = "SettingsAction";
          export function useToast() {
            return {
              show(message, options) {
                globalThis.__paseoClientTestHarness?.toasts.push({ message, variant: options?.variant });
              },
              error(message) {
                globalThis.__paseoClientTestHarness?.toasts.push({ message, variant: "error" });
              },
            };
          }
        `,
      };
    }
    if (url === "paseo-test-mock:@getpaseo/plugin/client") {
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
            const locale = globalThis.__paseoClientTestHarness?.locale ?? "en";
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
          export function useSettings(definition) {
            const harness = globalThis.__paseoClientTestHarness;
            if (definition?.id === "usage-quota") {
              return harness.usageSettingsState ?? {
                status: "ready",
                revision: "usage-rev-default",
                values: { enabled: true },
                saving: false,
                saveError: null,
                save: async () => true,
                reset: async () => true,
                reload: async () => {},
              };
            }
            if (definition?.id === "mcp-lazy-proxy") {
              return harness.mcpSettingsState ?? {
                status: "ready",
                revision: "mcp-rev-default",
                values: { enabled: false, directTools: ["rename_workspace", "create_agent"] },
                saving: false,
                saveError: null,
                save: async () => true,
                reset: async () => true,
                reload: async () => {},
              };
            }
            if (definition?.id === "local-activity") {
              return harness.localActivitySettingsState ?? {
                status: "ready",
                revision: "activity-rev-default",
                values: { enabled: false },
                saving: false,
                saveError: null,
                save: async () => true,
                reset: async () => true,
                reload: async () => {},
              };
            }
            return harness.settingsState;
          }
          const deliveredSubscriptions = new WeakSet();
          export function useSubscription(_contract, input, onEvent) {
            const harness = globalThis.__paseoClientTestHarness;
            if (harness?.subscriptionClosed) return { status: "closed" };
            const key = JSON.stringify(input);
            if (!harness?.__seenSubKeys) harness && (harness.__seenSubKeys = new Set());
            if (harness?.subscriptionCalls) {
              harness.subscriptionCalls.push(input);
            }
            if (typeof onEvent === "function" && harness) {
              harness.lastSubscriptionOnEvent = onEvent;
            }
            const seenKey = key;
            if (harness?.subscriptionInputs && !harness.__seenSubKeys.has(seenKey)) {
              harness.__seenSubKeys.add(seenKey);
              harness.subscriptionInputs.push(input);
            }
            if (harness?.subscriptionEvent !== undefined && typeof onEvent === "function") {
              if (!harness.__emittedSubKeys) harness.__emittedSubKeys = new Set();
              if (!harness.__emittedSubKeys.has(seenKey)) {
                harness.__emittedSubKeys.add(seenKey);
                onEvent(harness.subscriptionEvent);
              }
              return { status: "connected" };
            }
            return { status: "connecting" };
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

// Minimal synchronous React functional-component renderer supporting hooks
// (useState, useRef, useMemo, useEffect) for deterministic tree inspection.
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
      if (!(idx in inst.hooks)) {
        inst.hooks[idx] = { current: initial };
      }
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
      const entry = inst.hooks[idx] as { deps?: unknown[] } | undefined;
      const changed =
        !entry ||
        !deps ||
        !entry.deps ||
        deps.length !== entry.deps.length ||
        deps.some((d, i) => !Object.is(d, entry.deps![i]));
      if (changed) {
        inst.hooks[idx] = { deps };
        inst.pendingEffects.push(() => {
          effect();
        });
      }
    },
  };

  function expand(node: ReactNode, path: string): Array<VNode | string> {
    if (node === null || node === undefined || typeof node === "boolean") return [];
    if (typeof node === "string" || typeof node === "number") return [String(node)];
    if (Array.isArray(node)) {
      return node.flatMap((child, idx) => expand(child, `${path}.${idx}`));
    }
    const el = node as ReactElement<Record<string, unknown>>;
    if (typeof el.type === "symbol") {
      return expand(el.props.children as ReactNode, `${path}.frag`);
    }
    if (typeof el.type === "function") {
      const fn = el.type as (props: Record<string, unknown>) => ReactNode;
      const key = `${path}:${fn.name || "anon"}:${el.key ?? ""}`;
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
      // Attach ref handles for SettingsInput so tests verify replaceText() syncs.
      const refObj = (rest as { ref?: { current: unknown } }).ref;
      if (vnode.type === "SettingsInput" && refObj && !refObj.current) {
        let text = String(rest.initialValue ?? "");
        const replaced: string[] = [];
        refObj.current = {
          focus() {},
          blur() {},
          getText: () => text,
          replaceText(next: string) {
            text = next;
            replaced.push(next);
          },
          __replaced: replaced,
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

  return { render };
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

test("client entry registers settings screen, swarm board panel, and optional composer pill item", async () => {
  const { default: contributeClient } = (await import(CLIENT_ENTRY_PATH)) as {
    default: ClientContributeFn;
  };
  const settingsScreens: Array<{ id: string; icon: unknown; title: unknown; Component: unknown }> = [];
  const agentPanels: Array<{ id: string; icon: unknown; title: unknown; locations?: readonly string[]; Component: unknown }> = [];
  const pillItems: Array<{ id: string; title: unknown; Component: unknown }> = [];
  let removed = 0;

  // 0.17.3 host without addComposerPillItem
  const cleanupLegacy = contributeClient({
    addSettingsScreen(contrib) {
      settingsScreens.push(contrib);
      return () => {
        removed++;
      };
    },
    addAgentPanel(contrib) {
      agentPanels.push(contrib);
      return () => {
        removed++;
      };
    },
  });
  assert.equal(settingsScreens.length, 1);
  assert.equal(settingsScreens[0]!.id, "stall-recovery");
  assert.equal(settingsScreens[0]!.icon, "SlidersHorizontal");
  assert.equal(typeof settingsScreens[0]!.Component, "function");
  assert.equal(agentPanels.length, 1);
  assert.equal(agentPanels[0]!.id, "swarm-board");
  assert.equal(agentPanels[0]!.icon, "Network");
  assert.deepEqual(agentPanels[0]!.locations, ["workspace", "explorer"]);
  assert.equal(typeof agentPanels[0]!.Component, "function");
  await cleanupLegacy();
  assert.equal(removed, 2);

  // 0.22.0 host with addComposerPillItem
  const cleanupCurrent = contributeClient({
    addSettingsScreen(contrib) {
      settingsScreens.push(contrib);
      return () => {
        removed++;
      };
    },
    addAgentPanel(contrib) {
      agentPanels.push(contrib);
      return () => {
        removed++;
      };
    },
    addComposerPillItem(contrib) {
      pillItems.push(contrib);
      return () => {
        removed++;
      };
    },
  });
  assert.equal(pillItems.length, 1);
  assert.equal(pillItems[0]!.id, "swarm-status");
  assert.equal(typeof pillItems[0]!.Component, "function");
  await cleanupCurrent();
  assert.equal(removed, 5);
});

test("settings screen renders loading, error, and invalid states including reset failure feedback", async () => {
  const { PluginSettingsScreen } = (await import(SETTINGS_SCREEN_PATH)) as {
    PluginSettingsScreen: SettingsScreenComponent;
  };

  // 1) every section loading renders a single Loading and never pretends defaults are saved.
  g.__paseoClientTestHarness = {
    locale: "en",
    toasts: [],
    localActivitySettingsState: {
      status: "loading",
      saving: false,
      saveError: null,
      save: async () => false,
      reset: async () => false,
      reload: async () => {},
    },
    mcpSettingsState: {
      status: "loading",
      saving: false,
      saveError: null,
      save: async () => false,
      reset: async () => false,
      reload: async () => {},
    },
    usageSettingsState: {
      status: "loading",
      saving: false,
      saveError: null,
      save: async () => false,
      reset: async () => false,
      reload: async () => {},
    },
    settingsState: {
      status: "loading",
      saving: false,
      saveError: null,
      save: async () => false,
      reset: async () => false,
      reload: async () => {},
    },
  };
  let tree = createRenderer().render(React.createElement(PluginSettingsScreen, surfaceProps));
  assert.equal(findAll(tree, (n) => n.type === "Loading").length, 1);
  assert.equal(findAll(tree, (n) => n.type === "SettingsSwitch").length, 0);

  // 2) recovery error state shows error message and reload button while usage-quota stays usable.
  let reloaded = 0;
  g.__paseoClientTestHarness = {
    locale: "en",
    toasts: [],
    settingsState: {
      status: "error",
      error: "daemon disconnected",
      saving: false,
      saveError: null,
      save: async () => false,
      reset: async () => false,
      reload: async () => {
        reloaded++;
      },
    },
  };
  tree = createRenderer().render(React.createElement(PluginSettingsScreen, surfaceProps));
  assert.equal(findAll(tree, (n) => n.type === "SettingsSwitch").length, 3);
  const errActions = findAll(tree, (n) => n.type === "SettingsAction");
  assert.equal(errActions.length, 1);
  assert.equal(errActions[0]!.props.hint, "daemon disconnected");
  (errActions[0]!.props.onPress as () => void)();
  assert.equal(reloaded, 1);

  // 3) invalid state: reset success shows toast; reset failure (conflict/transport) renders saveError banner + reload.
  let resetResult = true;
  let invalidReloads = 0;
  g.__paseoClientTestHarness = {
    locale: "en",
    toasts: [],
    settingsState: {
      status: "invalid",
      revision: "rev-bad",
      error: "stallTimeoutSeconds must be >= 10",
      saving: false,
      saveError: null,
      save: async () => false,
      reset: async () => resetResult,
      reload: async () => {
        invalidReloads++;
      },
    },
  };
  const invalidRenderer = createRenderer();
  tree = invalidRenderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  assert.ok(!textContent(tree).includes("Could not reset settings"));
  const resetAction = findAll(tree, (n) => n.type === "SettingsAction")[0]!;
  await (resetAction.props.onPress as () => Promise<void>)();
  assert.equal(g.__paseoClientTestHarness.toasts.length, 1);
  assert.match(g.__paseoClientTestHarness.toasts[0]!.message, /reset to defaults/i);

  // Simulate revision conflict / transport failure during reset by invoking resetAction.
  resetResult = false;
  let resetCalls = 0;
  g.__paseoClientTestHarness.toasts = [];
  g.__paseoClientTestHarness.settingsState = {
    ...g.__paseoClientTestHarness.settingsState,
    reset: async () => {
      resetCalls++;
      g.__paseoClientTestHarness!.settingsState = {
        ...g.__paseoClientTestHarness!.settingsState,
        saveError: "Revision conflict: settings were modified on another client.",
      };
      return resetResult;
    },
  };
  tree = invalidRenderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  const resetActionFail = findAll(tree, (n) => n.type === "SettingsAction")[0]!;
  await (resetActionFail.props.onPress as () => Promise<void>)();
  assert.equal(resetCalls, 1);
  assert.equal(g.__paseoClientTestHarness.toasts.length, 0, "failed reset must not show success toast");

  tree = invalidRenderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  const renderedText = textContent(tree);
  assert.ok(renderedText.includes("Could not reset settings"));
  assert.ok(renderedText.includes("Revision conflict: settings were modified on another client."));
  const bannerReload = findAll(tree, (n) => n.type === "Pressable")[0]!;
  (bannerReload.props.onPress as () => void)();
  assert.equal(invalidReloads, 1);
});

test("settings screen ready state hides inputs when off, validates drafts, saves with draft revision, and handles conflict reload", async () => {
  const { PluginSettingsScreen } = (await import(SETTINGS_SCREEN_PATH)) as {
    PluginSettingsScreen: SettingsScreenComponent;
  };
  const renderer = createRenderer();
  const savedCalls: Array<{ values: unknown; revision: string }> = [];
  let reloads = 0;

  // Starts disabled -> usage-quota switch + stall-recovery switch (no SettingsInput).
  g.__paseoClientTestHarness = {
    locale: "en",
    toasts: [],
    settingsState: {
      status: "ready",
      revision: "rev-1",
      values: { enabled: false, stallTimeoutSeconds: 300, maxContinuations: 3 },
      saving: false,
      saveError: null,
      save: async (values, revision) => {
        savedCalls.push({ values, revision });
        return true;
      },
      reset: async () => true,
      reload: async () => {
        reloads++;
      },
    },
  };

  let tree = renderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  const switches = findAll(tree, (n) => n.type === "SettingsSwitch");
  // usage-quota, stall-recovery, lazy-proxy (off by default), then local-activity (off by default).
  assert.equal(switches.length, 4);
  assert.equal(switches[0]!.props.value, true);
  assert.equal(switches[1]!.props.value, false);
  assert.equal(switches[2]!.props.value, false);
  assert.equal(switches[3]!.props.value, false);
  assert.equal(findAll(tree, (n) => n.type === "SettingsInput").length, 0);

  // Toggle stall recovery enabled on -> immediate save with current revision.
  await (switches[1]!.props.onValueChange as (v: boolean) => Promise<void>)(true);
  assert.deepEqual(savedCalls[0], {
    values: { enabled: true, stallTimeoutSeconds: 300, maxContinuations: 3 },
    revision: "rev-1",
  });

  // Re-render as enabled (rev-2): recovery SettingsCard direct children are Switch, 2 Inputs, Row (no Fragment).
  g.__paseoClientTestHarness.settingsState = {
    ...g.__paseoClientTestHarness.settingsState,
    status: "ready",
    revision: "rev-2",
    values: { enabled: true, stallTimeoutSeconds: 300, maxContinuations: 3 },
  };
  tree = renderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  const cards = findAll(tree, (n) => n.type === "SettingsCard");
  assert.equal(cards.length, 4);
  assert.deepEqual(
    cards[0]!.children.map((c) => (typeof c === "string" ? c : c.type)),
    ["SettingsSwitch"],
  );
  assert.deepEqual(
    cards[1]!.children.map((c) => (typeof c === "string" ? c : c.type)),
    ["SettingsSwitch", "SettingsInput", "SettingsInput", "SettingsRow"],
  );

  // Enter invalid timeout ("5") -> error shown, save button disabled.
  const inputs = findAll(tree, (n) => n.type === "SettingsInput");
  const timeoutHandle = (inputs[0]!.props.ref as { current: { getText(): string; __replaced: string[] } }).current;
  const retriesHandle = (inputs[1]!.props.ref as { current: { getText(): string; __replaced: string[] } }).current;
  (inputs[0]!.props.onChangeText as (s: string) => void)("5");
  tree = renderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  const inputsAfterInvalid = findAll(tree, (n) => n.type === "SettingsInput");
  assert.match(String(inputsAfterInvalid[0]!.props.error), /between 10 and 3600/i);
  const saveBtnInvalid = findAll(tree, (n) => n.type === "Pressable")[0]!;
  assert.equal(saveBtnInvalid.props.disabled, true);

  // Enter valid draft (450s, 5 retries) while another client advances revision to rev-3.
  (inputsAfterInvalid[0]!.props.onChangeText as (s: string) => void)("450");
  (inputsAfterInvalid[1]!.props.onChangeText as (s: string) => void)("5");
  g.__paseoClientTestHarness.settingsState = {
    ...g.__paseoClientTestHarness.settingsState,
    status: "ready",
    revision: "rev-3",
    values: { enabled: true, stallTimeoutSeconds: 200, maxContinuations: 2 },
    save: async (values, revision) => {
      savedCalls.push({ values, revision });
      return false;
    },
  };
  tree = renderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  const saveBtn = findAll(tree, (n) => n.type === "Pressable")[0]!;
  assert.equal(saveBtn.props.disabled, false);
  await (saveBtn.props.onPress as () => Promise<void>)();
  // Dirty draft preserves its captured draftRevision ("rev-2") so host detects conflict!
  assert.deepEqual(savedCalls[1], {
    values: { enabled: true, stallTimeoutSeconds: 450, maxContinuations: 5 },
    revision: "rev-2",
  });

  // Render saveError banner from conflict and click reload -> resets draft & calls replaceText() with latest rev-3 values.
  g.__paseoClientTestHarness.settingsState = {
    ...g.__paseoClientTestHarness.settingsState,
    saveError: "Revision conflict",
  };
  tree = renderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  assert.ok(textContent(tree).includes("Could not save settings"));
  assert.ok(textContent(tree).includes("Revision conflict"));
  const buttons = findAll(tree, (n) => n.type === "Pressable");
  const reloadBtn = buttons[buttons.length - 1]!;
  await (reloadBtn.props.onPress as () => Promise<void>)();
  assert.equal(reloads, 1);

  // Re-render after reload clears saveError and syncs both draft state and SettingsInput refs back to rev-3 (200 / 2).
  g.__paseoClientTestHarness.settingsState = {
    ...g.__paseoClientTestHarness.settingsState,
    saveError: null,
  };
  tree = renderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  const saveBtnAfterReload = findAll(tree, (n) => n.type === "Pressable")[0]!;
  assert.equal(saveBtnAfterReload.props.disabled, true);
  assert.equal(timeoutHandle.getText(), "200");
  assert.equal(retriesHandle.getText(), "2");
  assert.ok(timeoutHandle.__replaced.includes("200"));
  assert.ok(retriesHandle.__replaced.includes("2"));
});

test("usage quota section toggles independently and handles error, saveError, failed toggle, one-sided loading, and invalid states", async () => {
  const { PluginSettingsScreen } = (await import(SETTINGS_SCREEN_PATH)) as {
    PluginSettingsScreen: SettingsScreenComponent;
  };
  const usageSaved: Array<{ values: unknown; revision: string }> = [];
  const recoverySaved: Array<{ values: unknown; revision: string }> = [];
  let usageReloads = 0;
  let usageResets = 0;

  // 1) One-sided loading: usage loading while recovery ready (and vice versa).
  g.__paseoClientTestHarness = {
    locale: "en",
    toasts: [],
    usageSettingsState: {
      status: "loading",
      saving: false,
      saveError: null,
      save: async () => false,
      reset: async () => false,
      reload: async () => {},
    },
    settingsState: {
      status: "ready",
      revision: "r-rev-1",
      values: { enabled: false, stallTimeoutSeconds: 300, maxContinuations: 3 },
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    },
  };
  let tree = createRenderer().render(React.createElement(PluginSettingsScreen, surfaceProps));
  assert.equal(findAll(tree, (n) => n.type === "Loading").length, 1);
  assert.equal(findAll(tree, (n) => n.type === "SettingsSwitch").length, 3);

  g.__paseoClientTestHarness = {
    locale: "en",
    toasts: [],
    usageSettingsState: {
      status: "ready",
      revision: "u-rev-1",
      values: { enabled: true },
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    },
    settingsState: {
      status: "loading",
      saving: false,
      saveError: null,
      save: async () => false,
      reset: async () => false,
      reload: async () => {},
    },
  };
  tree = createRenderer().render(React.createElement(PluginSettingsScreen, surfaceProps));
  assert.equal(findAll(tree, (n) => n.type === "Loading").length, 1);
  assert.equal(findAll(tree, (n) => n.type === "SettingsSwitch").length, 3);

  // 2) Usage error branch shows reload action while stall-recovery remains usable.
  g.__paseoClientTestHarness = {
    locale: "en",
    toasts: [],
    usageSettingsState: {
      status: "error",
      error: "usage store unreachable",
      saving: false,
      saveError: null,
      save: async () => false,
      reset: async () => false,
      reload: async () => {
        usageReloads++;
      },
    },
    settingsState: {
      status: "ready",
      revision: "r-rev-1",
      values: { enabled: false, stallTimeoutSeconds: 300, maxContinuations: 3 },
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    },
  };
  tree = createRenderer().render(React.createElement(PluginSettingsScreen, surfaceProps));
  assert.equal(findAll(tree, (n) => n.type === "SettingsSwitch").length, 3);
  const usageErrAction = findAll(tree, (n) => n.type === "SettingsAction")[0]!;
  assert.equal(usageErrAction.props.hint, "usage store unreachable");
  (usageErrAction.props.onPress as () => void)();
  assert.equal(usageReloads, 1);

  // 3) Ready state: independent simultaneous saves on both settings, plus failed toggle suppresses toast & displays saveError banner.
  let usageSaveResult = true;
  g.__paseoClientTestHarness = {
    locale: "zh-CN",
    toasts: [],
    usageSettingsState: {
      status: "ready",
      revision: "u-rev-1",
      values: { enabled: true },
      saving: false,
      saveError: null,
      save: async (values, revision) => {
        usageSaved.push({ values, revision });
        return usageSaveResult;
      },
      reset: async () => {
        usageResets++;
        return true;
      },
      reload: async () => {
        usageReloads++;
      },
    },
    settingsState: {
      status: "ready",
      revision: "r-rev-1",
      values: { enabled: false, stallTimeoutSeconds: 300, maxContinuations: 3 },
      saving: false,
      saveError: null,
      save: async (values, revision) => {
        recoverySaved.push({ values, revision });
        return true;
      },
      reset: async () => true,
      reload: async () => {},
    },
  };

  const renderer = createRenderer();
  tree = renderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  const [usageSwitch, recoverySwitch] = findAll(tree, (n) => n.type === "SettingsSwitch");
  assert.equal(usageSwitch!.props.value, true);
  assert.equal(recoverySwitch!.props.value, false);
  await Promise.all([
    (usageSwitch!.props.onValueChange as (v: boolean) => Promise<void>)(false),
    (recoverySwitch!.props.onValueChange as (v: boolean) => Promise<void>)(true),
  ]);
  assert.deepEqual(usageSaved[0], { values: { enabled: false }, revision: "u-rev-1" });
  assert.deepEqual(recoverySaved[0], {
    values: { enabled: true, stallTimeoutSeconds: 300, maxContinuations: 3 },
    revision: "r-rev-1",
  });
  assert.equal(g.__paseoClientTestHarness.toasts.length, 2);
  assert.match(g.__paseoClientTestHarness.toasts[0]!.message, /已关闭套餐用量查询/);

  // Failed usage toggle must NOT emit success toast, and ready saveError banner triggers reload.
  usageSaveResult = false;
  g.__paseoClientTestHarness.toasts = [];
  g.__paseoClientTestHarness.usageSettingsState = {
    ...g.__paseoClientTestHarness.usageSettingsState!,
    saveError: "Revision conflict on usage-quota",
  };
  tree = renderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  const usageSwitchAfterErr = findAll(tree, (n) => n.type === "SettingsSwitch")[0]!;
  await (usageSwitchAfterErr.props.onValueChange as (v: boolean) => Promise<void>)(false);
  assert.equal(g.__paseoClientTestHarness.toasts.length, 0, "failed usage save must not show success toast");
  assert.ok(textContent(tree).includes("Revision conflict on usage-quota"));
  const readyReloadBtn = findAll(tree, (n) => n.type === "Pressable")[0]!;
  (readyReloadBtn.props.onPress as () => void)();
  assert.equal(usageReloads, 2);

  // 4) Usage invalid state does not block stall-recovery ready state.
  g.__paseoClientTestHarness.toasts = [];
  g.__paseoClientTestHarness.usageSettingsState = {
    status: "invalid",
    revision: "u-bad",
    error: "enabled must be boolean",
    saving: false,
    saveError: "conflict",
    save: async () => false,
    reset: async () => {
      usageResets++;
      return true;
    },
    reload: async () => {
      usageReloads++;
    },
  };
  tree = renderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  assert.equal(findAll(tree, (n) => n.type === "SettingsSwitch").length, 3);
  const actions = findAll(tree, (n) => n.type === "SettingsAction");
  assert.equal(actions.length, 2);
  await (actions[0]!.props.onPress as () => Promise<void>)();
  assert.equal(usageResets, 1);
  const reloadBannerBtn = findAll(tree, (n) => n.type === "Pressable")[0]!;
  (reloadBannerBtn.props.onPress as () => void)();
  assert.equal(usageReloads, 3);
});

test("lazy proxy section toggles, validates the direct tool list, saves it and restores defaults", async () => {
  const { PluginSettingsScreen } = (await import(SETTINGS_SCREEN_PATH)) as {
    PluginSettingsScreen: SettingsScreenComponent;
  };
  const { MCP_LAZY_PROXY_DEFAULTS } = await import("../shared/settings.ts");
  const renderer = createRenderer();
  const saved: Array<{ values: unknown; revision: string }> = [];
  const mcp = (values: { enabled: boolean; directTools: string[] }, revision: string, ok = true): MockMcpState => ({
    status: "ready", revision, values, saving: false, saveError: null,
    save: async (next, rev) => {
      saved.push({ values: next, revision: rev });
      return ok;
    },
    reset: async () => true,
    reload: async () => {},
  });
  const recoveryOff: MockRecoveryState = {
    status: "ready", revision: "rev-1", saving: false, saveError: null,
    values: { enabled: false, stallTimeoutSeconds: 300, maxContinuations: 3 },
    save: async () => true, reset: async () => true, reload: async () => {},
  };
  const render = () => renderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  const lazySwitch = (tree: VNode[]) => findAll(tree, (n) => n.type === "SettingsSwitch")[2]!;
  const input = (tree: VNode[]) => findAll(tree, (n) => n.type === "SettingsInput")[0]!;
  const buttons = (tree: VNode[]) => findAll(tree, (n) => n.type === "Pressable");

  // Off: only the switch, with the upstream-issue wording and no absolute promise.
  g.__paseoClientTestHarness = { locale: "en", toasts: [], settingsState: recoveryOff,
    mcpSettingsState: mcp({ enabled: false, directTools: ["rename_workspace"] }, "m-1") };
  let tree = render();
  assert.equal(lazySwitch(tree).props.label, "Proxy the injected Paseo MCP tools");
  assert.match(String(lazySwitch(tree).props.hint), /greatly lowers the risk .* cannot rule it out/);
  assert.equal(findAll(tree, (n) => n.type === "SettingsInput").length, 0);
  assert.equal(buttons(tree).length, 0);
  assert.ok(textContent(tree).includes("never offers a lasting approval"));
  await (lazySwitch(tree).props.onValueChange as (v: boolean) => Promise<void>)(true);
  assert.deepEqual(saved[0], { values: { enabled: true, directTools: ["rename_workspace"] }, revision: "m-1" });
  assert.match(g.__paseoClientTestHarness.toasts[0]!.message, /enabled for new sessions/);

  // On: the saved list is editable; nothing to save until it changes.
  g.__paseoClientTestHarness.mcpSettingsState = mcp({ enabled: true, directTools: ["rename_workspace"] }, "m-2");
  tree = render();
  assert.equal(input(tree).props.initialValue, "rename_workspace");
  assert.match(String(input(tree).props.hint), /up to 32/);
  assert.equal(buttons(tree).length, 2);
  assert.equal(buttons(tree)[0]!.props.disabled, true);
  assert.equal(buttons(tree)[1]!.props.disabled, false);

  (input(tree).props.onChangeText as (s: string) => void)("rename_workspace, bad/name");
  tree = render();
  assert.match(String(input(tree).props.error), /"bad\/name" is not a valid tool name\. Use letters, digits, underscores, dots and hyphens, up to 128 characters\./);
  assert.equal(buttons(tree)[0]!.props.disabled, true);
  (input(tree).props.onChangeText as (s: string) => void)(Array.from({ length: 33 }, (_, i) => `tool_${i}`).join(" "));
  tree = render();
  assert.match(String(input(tree).props.error), /At most 32 tools/);

  // A valid edit saves the normalized list against the revision the draft started from.
  (input(tree).props.onChangeText as (s: string) => void)("paseo_progress,  create_agent\nrename_workspace paseo_progress");
  g.__paseoClientTestHarness.mcpSettingsState = mcp({ enabled: true, directTools: ["rename_workspace"] }, "m-3");
  tree = render();
  assert.equal(input(tree).props.error, null);
  assert.equal(buttons(tree)[0]!.props.disabled, false);
  (buttons(tree)[0]!.props.onPress as () => void)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(saved[1], {
    values: { enabled: true, directTools: ["paseo_progress", "create_agent", "rename_workspace"] },
    revision: "m-2",
  });
  assert.match(g.__paseoClientTestHarness.toasts[1]!.message, /Direct tool list saved/);
  g.__paseoClientTestHarness.mcpSettingsState = mcp(
    { enabled: true, directTools: ["paseo_progress", "create_agent", "rename_workspace"] }, "m-4");
  tree = render();
  const handle = (input(tree).props.ref as { current: { getText(): string } }).current;
  assert.equal(handle.getText(), "paseo_progress, create_agent, rename_workspace");
  assert.equal(buttons(tree)[0]!.props.disabled, true);

  // Restore defaults; once saved there is nothing left to reset.
  (buttons(tree)[1]!.props.onPress as () => void)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(saved[2], {
    values: { enabled: true, directTools: [...MCP_LAZY_PROXY_DEFAULTS.directTools] },
    revision: "m-4",
  });
  assert.equal(g.__paseoClientTestHarness.toasts[2]!.variant, "info");
  g.__paseoClientTestHarness.mcpSettingsState = mcp(
    { enabled: true, directTools: [...MCP_LAZY_PROXY_DEFAULTS.directTools] }, "m-5", false);
  tree = render();
  assert.equal(handle.getText(), MCP_LAZY_PROXY_DEFAULTS.directTools.join(", "));
  assert.equal(buttons(tree)[1]!.props.disabled, true);

  // A rejected save shows no success toast and surfaces the host error with a reload.
  (input(tree).props.onChangeText as (s: string) => void)("list_agents");
  tree = render();
  g.__paseoClientTestHarness.toasts = [];
  (buttons(tree)[0]!.props.onPress as () => void)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(g.__paseoClientTestHarness.toasts.length, 0);
  g.__paseoClientTestHarness.mcpSettingsState = {
    ...g.__paseoClientTestHarness.mcpSettingsState!, saveError: "Revision conflict" };
  tree = render();
  assert.ok(textContent(tree).includes("Could not save settings"));
  assert.ok(textContent(tree).includes("Revision conflict"));

  // Switching the proxy off and on remounts the input with the saved list; a draft typed
  // before must not stay behind it and get saved unseen.
  g.__paseoClientTestHarness.mcpSettingsState = mcp({ enabled: true, directTools: ["rename_workspace"] }, "m-6");
  const remount = createRenderer();
  const again = () => remount.render(React.createElement(PluginSettingsScreen, surfaceProps));
  tree = again();
  (input(tree).props.onChangeText as (s: string) => void)("rename_workspace, create_agent");
  tree = again();
  assert.equal(buttons(tree)[0]!.props.disabled, false);
  g.__paseoClientTestHarness.mcpSettingsState = mcp({ enabled: false, directTools: ["rename_workspace"] }, "m-7");
  tree = again();
  assert.equal(findAll(tree, (n) => n.type === "SettingsInput").length, 0);
  g.__paseoClientTestHarness.mcpSettingsState = mcp({ enabled: true, directTools: ["rename_workspace"] }, "m-8");
  tree = again();
  assert.equal(input(tree).props.initialValue, "rename_workspace");
  assert.equal(input(tree).props.error, null);
  assert.equal(buttons(tree)[0]!.props.disabled, true);

  // Error and invalid states offer reload and reset, in Chinese when the client is.
  let reloaded = 0;
  g.__paseoClientTestHarness = { locale: "zh-CN", toasts: [], settingsState: recoveryOff, mcpSettingsState: {
    status: "error", error: "daemon disconnected", saving: false, saveError: null,
    save: async () => false, reset: async () => false, reload: async () => { reloaded++; } } };
  tree = createRenderer().render(React.createElement(PluginSettingsScreen, surfaceProps));
  assert.ok(findAll(tree, (n) => n.type === "SettingsSection").some((n) => n.props.title === "Paseo MCP 延迟代理"));
  const errorAction = findAll(tree, (n) => n.type === "SettingsAction")[0]!;
  assert.equal(errorAction.props.hint, "daemon disconnected");
  (errorAction.props.onPress as () => void)();
  assert.equal(reloaded, 1);
  let resets = 0;
  g.__paseoClientTestHarness.mcpSettingsState = { status: "invalid", revision: "bad", error: "directTools: invalid",
    saving: false, saveError: null, save: async () => false, reset: async () => { resets++; return true; }, reload: async () => {} };
  tree = createRenderer().render(React.createElement(PluginSettingsScreen, surfaceProps));
  const invalidActions = findAll(tree, (n) => n.type === "SettingsAction");
  assert.equal(invalidActions.length, 2);
  assert.match(String(invalidActions[0]!.props.hint), /directTools: invalid/);
  await (invalidActions[0]!.props.onPress as () => Promise<void>)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(resets, 1);
  assert.equal(g.__paseoClientTestHarness.toasts.length, 1);
});

test("local activity section handles loading, error, invalid, and ready toggle states", async () => {
  const { PluginSettingsScreen } = (await import(SETTINGS_SCREEN_PATH)) as {
    PluginSettingsScreen: SettingsScreenComponent;
  };
  const recoveryOff: MockRecoveryState = {
    status: "ready",
    revision: "rev-1",
    values: { enabled: false, stallTimeoutSeconds: 300, maxContinuations: 3 },
    saving: false,
    saveError: null,
    save: async () => true,
    reset: async () => true,
    reload: async () => {},
  };

  // Loading
  g.__paseoClientTestHarness = {
    locale: "en",
    toasts: [],
    settingsState: recoveryOff,
    localActivitySettingsState: {
      status: "loading",
      saving: false,
      saveError: null,
      save: async () => false,
      reset: async () => false,
      reload: async () => {},
    },
  };
  let tree = createRenderer().render(React.createElement(PluginSettingsScreen, surfaceProps));
  assert.equal(findAll(tree, (n) => n.type === "Loading").length, 1);
  assert.equal(findAll(tree, (n) => n.type === "SettingsSwitch").length, 3);

  // Error
  let reloads = 0;
  g.__paseoClientTestHarness = {
    locale: "zh-CN",
    toasts: [],
    settingsState: recoveryOff,
    localActivitySettingsState: {
      status: "error",
      error: "activity store offline",
      saving: false,
      saveError: null,
      save: async () => false,
      reset: async () => false,
      reload: async () => {
        reloads++;
      },
    },
  };
  tree = createRenderer().render(React.createElement(PluginSettingsScreen, surfaceProps));
  assert.ok(findAll(tree, (n) => n.type === "SettingsSection").some((n) => n.props.title === "本地协作活动监控"));
  const errAction = findAll(tree, (n) => n.type === "SettingsAction")[0]!;
  assert.equal(errAction.props.hint, "activity store offline");
  (errAction.props.onPress as () => void)();
  assert.equal(reloads, 1);

  // Invalid + reset success + saveError banner
  let resets = 0;
  g.__paseoClientTestHarness = {
    locale: "en",
    toasts: [],
    settingsState: recoveryOff,
    localActivitySettingsState: {
      status: "invalid",
      revision: "a-bad",
      error: "enabled must be boolean",
      saving: false,
      saveError: "conflict",
      save: async () => false,
      reset: async () => {
        resets++;
        return true;
      },
      reload: async () => {
        reloads++;
      },
    },
  };
  tree = createRenderer().render(React.createElement(PluginSettingsScreen, surfaceProps));
  const invalidActions = findAll(tree, (n) => n.type === "SettingsAction");
  assert.equal(invalidActions.length, 2);
  await (invalidActions[0]!.props.onPress as () => Promise<void>)();
  assert.equal(resets, 1);
  assert.equal(g.__paseoClientTestHarness.toasts.length, 1);
  const bannerReload = findAll(tree, (n) => n.type === "Pressable")[0]!;
  (bannerReload.props.onPress as () => void)();
  assert.equal(reloads, 2);

  // Ready toggle success and failure
  const saved: Array<{ values: unknown; revision: string }> = [];
  let saveOk = true;
  g.__paseoClientTestHarness = {
    locale: "en",
    toasts: [],
    settingsState: recoveryOff,
    localActivitySettingsState: {
      status: "ready",
      revision: "a-1",
      values: { enabled: true },
      saving: false,
      saveError: null,
      save: async (values, revision) => {
        saved.push({ values, revision });
        return saveOk;
      },
      reset: async () => true,
      reload: async () => {
        reloads++;
      },
    },
  };
  const renderer = createRenderer();
  tree = renderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  const activitySwitch = findAll(tree, (n) => n.type === "SettingsSwitch")[3]!;
  assert.equal(activitySwitch.props.value, true);
  await (activitySwitch.props.onValueChange as (v: boolean) => Promise<void>)(false);
  assert.deepEqual(saved[0], { values: { enabled: false }, revision: "a-1" });
  assert.match(g.__paseoClientTestHarness.toasts[0]!.message, /disabled/i);

  saveOk = false;
  g.__paseoClientTestHarness.toasts = [];
  g.__paseoClientTestHarness.localActivitySettingsState = {
    ...g.__paseoClientTestHarness.localActivitySettingsState!,
    saveError: "Revision conflict",
  };
  tree = renderer.render(React.createElement(PluginSettingsScreen, surfaceProps));
  const switchAfterErr = findAll(tree, (n) => n.type === "SettingsSwitch")[3]!;
  await (switchAfterErr.props.onValueChange as (v: boolean) => Promise<void>)(true);
  assert.equal(g.__paseoClientTestHarness.toasts.length, 0);
  assert.ok(textContent(tree).includes("Revision conflict"));
  (findAll(tree, (n) => n.type === "Pressable")[0]!.props.onPress as () => void)();
  assert.equal(reloads, 3);
});

test("SwarmBoardView and SwarmPillView render states, filters, sorting, and pill popover actions", async () => {
  const { SwarmBoardView } = (await import(SWARM_BOARD_PANEL_PATH)) as {
    SwarmBoardView: (props: Record<string, unknown>) => ReactElement | null;
  };
  const { SwarmPillView } = (await import(SWARM_PILL_PATH)) as {
    SwarmPillView: (props: Record<string, unknown>) => ReactElement | null;
  };
  g.__paseoClientTestHarness = {
    locale: "en",
    toasts: [],
    settingsState: {
      status: "ready",
      revision: "r",
      values: { enabled: false, stallTimeoutSeconds: 300, maxContinuations: 3 },
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    },
  };

  // Loading / error / disabled / inactive states on board
  let boardTree = createRenderer().render(
    React.createElement(SwarmBoardView, { theme: surfaceProps.theme, layout: surfaceProps.layout, loading: true }),
  );
  assert.equal(findAll(boardTree, (n) => n.type === "Loading").length, 1);

  boardTree = createRenderer().render(
    React.createElement(SwarmBoardView, {
      theme: surfaceProps.theme,
      layout: surfaceProps.layout,
      errorMessage: "stream failed",
    }),
  );
  assert.ok(textContent(boardTree).includes("stream failed"));

  boardTree = createRenderer().render(
    React.createElement(SwarmBoardView, {
      theme: surfaceProps.theme,
      layout: surfaceProps.layout,
      event: { status: "disabled" },
    }),
  );
  assert.ok(textContent(boardTree).includes("Local activity monitoring is disabled"));

  boardTree = createRenderer().render(
    React.createElement(SwarmBoardView, {
      theme: surfaceProps.theme,
      layout: surfaceProps.layout,
      event: { status: "inactive" },
    }),
  );
  assert.ok(textContent(boardTree).includes("No active swarm"));

  // Active snapshot with plan, members, subagents, truncated board
  const activeEvent = {
    status: "active" as const,
    snapshot: {
      swarmId: "s1",
      title: "Build Feature",
      backend: "antigravity",
      plan: {
        goal: { title: "Ship UI", line: "Implement board and pill" },
        tasks: { t1: "Settings section" },
        threads: [{ id: "th1", title: "Client", goal: "UI components", tasks: ["t1"] }],
      },
      members: [
        { name: "ui", conversationId: "c1", role: "author", model: "opus", workspaceMode: "share", phase: "working" as const, killed: false, lastReadSeq: 4, task: "Build panel" },
        { name: "qa", conversationId: "c2", phase: "waiting" as const, killed: false },
      ],
      board: [
        { seq: 1, agent: "ui", text: "First update", time: "2026-12-21T03:00:00Z", kind: "status" },
        { seq: 2, agent: "qa", text: "Second update", time: "2026-12-21T03:01:00Z" },
      ],
      totalBoardCount: 10,
      boardTruncated: true,
      subagents: [{ conversationId: "sub1", role: "explorer", typeName: "research", status: "running" as const, prompt: "Inspect files" }],
      updatedAt: "2026-12-21T03:01:00Z",
    },
  };

  const boardRenderer = createRenderer();
  boardTree = boardRenderer.render(
    React.createElement(SwarmBoardView, { theme: surfaceProps.theme, layout: surfaceProps.layout, event: activeEvent }),
  );
  const fullBoardText = textContent(boardTree);
  assert.ok(fullBoardText.includes("Build Feature"));
  assert.ok(fullBoardText.includes("Ship UI"));
  assert.ok(fullBoardText.includes("Settings section"));
  assert.ok(fullBoardText.includes("explorer"));
  assert.ok(fullBoardText.includes("Showing the latest 2 posts. Earlier posts may be omitted."));
  assert.ok(fullBoardText.indexOf("Second update") < fullBoardText.indexOf("First update"));

  // Toggle sort order to oldest first and filter by agent "ui"
  const pressables = findAll(boardTree, (n) => n.type === "Pressable");
  (pressables[0]!.props.onPress as () => void)(); // sort button
  boardTree = boardRenderer.render(
    React.createElement(SwarmBoardView, { theme: surfaceProps.theme, layout: surfaceProps.layout, event: activeEvent }),
  );
  const oldestText = textContent(boardTree);
  assert.ok(oldestText.indexOf("First update") < oldestText.indexOf("Second update"));
  const uiFilter = findAll(boardTree, (n) => n.type === "Pressable").find((n) => textContent(n.children).trim() === "ui")!;
  (uiFilter.props.onPress as () => void)();
  boardTree = boardRenderer.render(
    React.createElement(SwarmBoardView, { theme: surfaceProps.theme, layout: surfaceProps.layout, event: activeEvent }),
  );
  const filteredText = textContent(boardTree);
  assert.ok(filteredText.includes("First update"));
  assert.ok(!filteredText.includes("Second update"));

  // Pill returns null when loading, error, disabled, inactive, or zero live members/subagents
  assert.equal(createRenderer().render(React.createElement(SwarmPillView, { theme: surfaceProps.theme, layout: surfaceProps.layout, loading: true })).length, 0);
  assert.equal(createRenderer().render(React.createElement(SwarmPillView, { theme: surfaceProps.theme, layout: surfaceProps.layout, errorMessage: "err" })).length, 0);
  assert.equal(createRenderer().render(React.createElement(SwarmPillView, { theme: surfaceProps.theme, layout: surfaceProps.layout, event: { status: "disabled" } })).length, 0);
  assert.equal(createRenderer().render(React.createElement(SwarmPillView, { theme: surfaceProps.theme, layout: surfaceProps.layout, event: { status: "inactive" } })).length, 0);
  assert.equal(
    createRenderer().render(
      React.createElement(SwarmPillView, {
        theme: surfaceProps.theme,
        layout: surfaceProps.layout,
        event: {
          status: "active",
          snapshot: {
            members: [{ name: "done", conversationId: "c9", phase: "killed", killed: true }],
            board: [],
            totalBoardCount: 0,
            boardTruncated: false,
            subagents: [{ conversationId: "s9", status: "closed" }],
            updatedAt: "2026-12-21T03:00:00Z",
          },
        },
      }),
    ).length,
    0,
  );

  // Active pill shows Swarm · 1/2, expands popover, and triggers onOpenBoard
  let opened = 0;
  const pillRenderer = createRenderer();
  let pillTree = pillRenderer.render(
    React.createElement(SwarmPillView, {
      theme: surfaceProps.theme,
      layout: surfaceProps.layout,
      event: activeEvent,
      onOpenBoard: () => {
        opened++;
      },
    }),
  );
  assert.ok(textContent(pillTree).includes("Swarm · 1/2"));
  (findAll(pillTree, (n) => n.type === "Pressable")[0]!.props.onPress as () => void)();
  pillTree = pillRenderer.render(
    React.createElement(SwarmPillView, {
      theme: surfaceProps.theme,
      layout: surfaceProps.layout,
      event: activeEvent,
      onOpenBoard: () => {
        opened++;
      },
    }),
  );
  assert.ok(textContent(pillTree).includes("Second update"));
  const scrollViews = findAll(pillTree, (n) => n.type === "ScrollView");
  assert.equal(scrollViews.length, 1);
  const insideScrollPressables = findAll(scrollViews[0]!.children, (n) => n.type === "Pressable");
  assert.ok(insideScrollPressables.length >= 2);
  // Clicking a member row or board post card inside ScrollView opens the board.
  (insideScrollPressables[0]!.props.onPress as () => void)();
  (insideScrollPressables.at(-1)!.props.onPress as () => void)();
  assert.equal(opened, 2);
  // Pinned "Open Swarm Board" button lives outside ScrollView.
  const openBtn = findAll(pillTree, (n) => n.type === "Pressable").find((n) =>
    textContent(n.children).includes("Open Swarm Board"),
  )!;
  assert.ok(openBtn);
  assert.equal(insideScrollPressables.includes(openBtn), false);
  (openBtn.props.onPress as () => void)();
  assert.equal(opened, 3);

  // Coordinator-only idle swarm hides stale pill; coordinator working stays visible.
  assert.equal(
    createRenderer().render(
      React.createElement(SwarmPillView, {
        theme: surfaceProps.theme,
        layout: surfaceProps.layout,
        event: {
          status: "active",
          snapshot: {
            members: [
              { name: "coordinator", conversationId: "c0", role: "coordinator", phase: "waiting", killed: false },
              { name: "w1", conversationId: "c1", role: "author", phase: "killed", killed: true },
            ],
            board: [],
            totalBoardCount: 0,
            boardTruncated: false,
            subagents: [],
            updatedAt: "2026-12-21T03:00:00Z",
          },
        },
      }),
    ).length,
    0,
  );
  const coordWorkingTree = createRenderer().render(
    React.createElement(SwarmPillView, {
      theme: surfaceProps.theme,
      layout: surfaceProps.layout,
      event: {
        status: "active",
        snapshot: {
          members: [
            { name: "coordinator", conversationId: "c0", role: "coordinator", phase: "working", killed: false },
          ],
          board: [],
          totalBoardCount: 0,
          boardTruncated: false,
          subagents: [],
          updatedAt: "2026-12-21T03:00:00Z",
        },
      },
    }),
  );
  assert.ok(textContent(coordWorkingTree).includes("Swarm · 1/1"));

  // Coordinator-only idle swarm with active subagent falls through to Agents · 1/1 and shows subagent in popover.
  const subFallbackRenderer = createRenderer();
  let subFallbackOpened = 0;
  let subOnlyTree = subFallbackRenderer.render(
    React.createElement(SwarmPillView, {
      theme: surfaceProps.theme,
      layout: surfaceProps.layout,
      event: {
        status: "active",
        snapshot: {
          members: [
            { name: "coordinator", conversationId: "c0", role: "coordinator", phase: "waiting", killed: false },
          ],
          board: [],
          totalBoardCount: 0,
          boardTruncated: false,
          subagents: [{ conversationId: "sub1", role: "Scout", status: "running" }],
          updatedAt: "2026-12-21T03:00:00Z",
        },
      },
      onOpenBoard: () => {
        subFallbackOpened++;
      },
    }),
  );
  assert.ok(textContent(subOnlyTree).includes("Agents · 1/1"));
  (findAll(subOnlyTree, (n) => n.type === "Pressable")[0]!.props.onPress as () => void)();
  subOnlyTree = subFallbackRenderer.render(
    React.createElement(SwarmPillView, {
      theme: surfaceProps.theme,
      layout: surfaceProps.layout,
      event: {
        status: "active",
        snapshot: {
          members: [
            { name: "coordinator", conversationId: "c0", role: "coordinator", phase: "waiting", killed: false },
          ],
          board: [],
          totalBoardCount: 0,
          boardTruncated: false,
          subagents: [{ conversationId: "sub1", role: "Scout", status: "running" }],
          updatedAt: "2026-12-21T03:00:00Z",
        },
      },
      onOpenBoard: () => {
        subFallbackOpened++;
      },
    }),
  );
  const subPopText = textContent(subOnlyTree);
  assert.ok(subPopText.includes("Scout"));
  assert.ok(!subPopText.includes("coordinator"));
  const subRow = findAll(subOnlyTree, (n) => n.type === "Pressable").find((n) =>
    textContent(n.children).includes("Scout"),
  )!;
  (subRow.props.onPress as () => void)();
  assert.equal(subFallbackOpened, 1);
});

test("SwarmBoardPanel and SwarmPillItem match 0.22.0 subscription, layout, ComposerPill, and popover contracts", async () => {
  const { createSwarmBoardPanel } = (await import(SWARM_BOARD_PANEL_PATH)) as {
    createSwarmBoardPanel: (options: { contract: unknown }) => (props: Record<string, unknown>) => ReactElement | null;
  };
  const { createSwarmPillItem } = (await import(SWARM_PILL_PATH)) as {
    createSwarmPillItem: (options: {
      contract: unknown;
      panelId: string;
      ComposerPillComponent?: unknown;
      useWorkspaceLayoutHook?: (workspaceId: string) => { open(target: unknown, options?: unknown): void };
      useAgentHook?: (
        ref: string,
        selector?: (agent: { provider?: string | null }) => string | null,
      ) => string | { provider?: string | null } | null | undefined;
    }) => (props: Record<string, unknown>) => ReactElement | null;
  };
  const { swarmWatch } = await import("../shared/swarm.ts");
  const activeEvent = {
    status: "active" as const,
    snapshot: {
      title: "SDK 0.22 Swarm",
      members: [{ name: "integrator", conversationId: "c1", phase: "working" as const, killed: false }],
      board: [{ seq: 1, agent: "integrator", text: "Wired", time: "2026-12-21T03:00:00Z" }],
      totalBoardCount: 1,
      boardTruncated: false,
      subagents: [],
      updatedAt: "2026-12-21T03:00:00Z",
    },
  };

  // Empty agentId skips useSubscription and renders inactive/null.
  g.__paseoClientTestHarness = {
    locale: "en",
    toasts: [],
    subscriptionInputs: [],
    subscriptionEvent: activeEvent,
    settingsState: {
      status: "ready",
      revision: "r",
      values: { enabled: false, stallTimeoutSeconds: 300, maxContinuations: 3 },
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    },
  };
  const Panel = createSwarmBoardPanel({ contract: swarmWatch });
  const emptyBoard = createRenderer().render(
    React.createElement(Panel, { ...surfaceProps, workspaceId: "ws-1", params: { agentId: "" } }),
  );
  assert.ok(textContent(emptyBoard).includes("No active swarm"));
  assert.equal(g.__paseoClientTestHarness.subscriptionInputs!.length, 0);

  // Non-empty agentId passes exact { agentId } input (no workspaceId).
  const activeBoard = createRenderer().render(
    React.createElement(Panel, { ...surfaceProps, workspaceId: "ws-1", params: { agentId: "agent-42" } }),
  );
  assert.deepEqual(g.__paseoClientTestHarness.subscriptionInputs, [{ agentId: "agent-42" }]);
  assert.ok(textContent(activeBoard).includes("SDK 0.22 Swarm"));

  // ComposerPill + openPopover + useWorkspaceLayout(workspaceId) + open({ panelId, params: { agentId } }, { placement: { type: "beside" } }).
  const layoutCalls: string[] = [];
  const openCalls: Array<{ target: unknown; options: unknown }> = [];
  let popoverClosed = 0;
  let capturedPopover: ((props: Record<string, unknown>) => ReactElement | null) | undefined;
  const PillItem = createSwarmPillItem({
    contract: swarmWatch,
    panelId: "swarm-board",
    ComposerPillComponent: (props: Record<string, unknown>) =>
      React.createElement("ComposerPill", props),
    useWorkspaceLayoutHook: (workspaceId: string) => {
      layoutCalls.push(workspaceId);
      return {
        open(target, options) {
          openCalls.push({ target, options });
        },
      };
    },
  });

  g.__paseoClientTestHarness.subscriptionInputs = [];
  g.__paseoClientTestHarness.subscriptionCalls = [];
  const emptyPill = createRenderer().render(
    React.createElement(PillItem, { ...surfaceProps, workspaceId: "ws-1", agentId: "" }),
  );
  assert.equal(emptyPill.length, 0);
  assert.equal(g.__paseoClientTestHarness.subscriptionInputs!.length, 0);
  assert.equal(g.__paseoClientTestHarness.subscriptionCalls!.length, 0);

  const pillTree = createRenderer().render(
    React.createElement(PillItem, {
      ...surfaceProps,
      workspaceId: "ws-9",
      agentId: "agent-99",
      openPopover: (Content: (props: Record<string, unknown>) => ReactElement | null) => {
        capturedPopover = Content;
      },
    }),
  );
  assert.ok(layoutCalls.length > 0 && layoutCalls.every((id) => id === "ws-9"));
  assert.deepEqual(g.__paseoClientTestHarness.subscriptionInputs, [{ agentId: "agent-99" }]);
  const callCountBeforePopover = g.__paseoClientTestHarness.subscriptionCalls!.length;
  assert.ok(callCountBeforePopover > 0);
  const pillNode = findAll(pillTree, (n) => n.type === "ComposerPill")[0]!;
  assert.equal(pillNode.props.icon, "Network");
  assert.equal(pillNode.props.label, "Swarm · 1/1");
  assert.equal(pillNode.props.title, "SDK 0.22 Swarm");
  assert.equal("children" in pillNode.props, false);
  assert.equal("tone" in pillNode.props, false);
  (pillNode.props.onPress as () => void)();
  assert.equal(typeof capturedPopover, "function");

  const popoverRenderer = createRenderer();
  let popoverTree = popoverRenderer.render(
    React.createElement(capturedPopover!, {
      ...surfaceProps,
      workspaceId: "ws-9",
      agentId: "agent-99",
      close: () => {
        popoverClosed++;
      },
      openScreen: () => {},
    }),
  );
  assert.equal(g.__paseoClientTestHarness.subscriptionCalls!.length, callCountBeforePopover);
  assert.ok(textContent(popoverTree).includes("Wired"));
  // Pushing a live update through the single parent subscription refreshes the open popover.
  g.__paseoClientTestHarness.lastSubscriptionOnEvent?.({
    status: "active",
    snapshot: {
      ...activeEvent.snapshot,
      board: [{ seq: 2, agent: "integrator", text: "Live update in popover", time: "2026-12-21T03:02:00Z" }],
      totalBoardCount: 2,
    },
  });
  popoverTree = popoverRenderer.render(
    React.createElement(capturedPopover!, {
      ...surfaceProps,
      workspaceId: "ws-9",
      agentId: "agent-99",
      close: () => {
        popoverClosed++;
      },
      openScreen: () => {},
    }),
  );
  assert.ok(textContent(popoverTree).includes("Live update in popover"));
  assert.equal(g.__paseoClientTestHarness.subscriptionCalls!.length, callCountBeforePopover);
  const popoverScroll = findAll(popoverTree, (n) => n.type === "ScrollView");
  assert.equal(popoverScroll.length, 1);
  const popoverRoot = findAll(popoverTree, (n) => n.type === "View")[0]!;
  assert.deepEqual(popoverRoot.props.style, { flex: 1, minHeight: 0 });
  const openBoardBtn = findAll(popoverTree, (n) => n.type === "Pressable").find((n) =>
    textContent(n.children).includes("Open Swarm Board"),
  )!;
  assert.ok(openBoardBtn);
  assert.equal(findAll(popoverScroll[0]!.children, (n) => n.type === "Pressable").includes(openBoardBtn), false);
  (openBoardBtn.props.onPress as () => void)();
  assert.deepEqual(openCalls, [
    {
      target: { panelId: "swarm-board", params: { agentId: "agent-99" } },
      options: { placement: { type: "beside" } },
    },
  ]);
  assert.equal(popoverClosed, 1);

  // Reusing one tree must isolate late callbacks even for identical wire inputs.
  for (const Component of [Panel, PillItem]) {
    const renderer = createRenderer();
    const harness = g.__paseoClientTestHarness;
    harness.subscriptionEvent = undefined;
    const render = (host: string, workspaceId: string, agentId: string) =>
      renderer.render(React.createElement(Component, {
        ...surfaceProps, host: { id: host, label: host }, workspaceId, agentId, openPopover: () => {},
      }));
    const active = (tree: VNode[]) => Component === Panel
      ? textContent(tree).includes(activeEvent.snapshot.title)
      : findAll(tree, n => n.type === "ComposerPill").length > 0;
    let late: ClientHarness["lastSubscriptionOnEvent"];
    for (const [host, workspace, agent] of [
      ["local", "ws", "a"], ["remote", "ws", "a"], ["remote", "other", "a"], ["remote", "other", "b"],
    ] as const) {
      assert.equal(active(render(host, workspace, agent)), false);
      late?.(activeEvent);
      assert.equal(active(render(host, workspace, agent)), false);
      late = harness.lastSubscriptionOnEvent!;
      late(activeEvent);
      assert.equal(active(render(host, workspace, agent)), true);
    }
    harness.subscriptionClosed = true;
    assert.equal(active(render("remote", "other", "b")), false);
    harness.subscriptionClosed = false;
  }

  const PreviewOnly = createSwarmPillItem({ contract: swarmWatch, panelId: "swarm-board" });
  const preview = createRenderer();
  const previewElement = React.createElement(PreviewOnly, {
    ...surfaceProps, agentId: "preview", workspaceId: "ws", openScreen: () => assert.fail("no screen"),
  });
  preview.render(previewElement);
  const publish = g.__paseoClientTestHarness.lastSubscriptionOnEvent!;
  publish({ ...activeEvent, snapshot: { ...activeEvent.snapshot,
    members: [{ ...activeEvent.snapshot.members[0], phase: "killed", killed: false }],
  } });
  assert.equal(preview.render(previewElement).length, 0);
  publish(activeEvent);
  const trigger = findAll(preview.render(previewElement), n => n.type === "Pressable")[0]!;
  (trigger.props.onPress as () => void)();
  const previewText = textContent(preview.render(previewElement));
  assert.ok(previewText.includes("Wired"));
  assert.ok(!previewText.includes("Open Swarm Board"));

  // Foreign providers skip mounting/subscribing when useAgentHook reports another provider.
  for (const foreignProvider of [
    "pi",
    { provider: "codex" },
  ]) {
    g.__paseoClientTestHarness = {
      locale: "en",
      toasts: [],
      subscriptionInputs: [],
      subscriptionCalls: [],
      subscriptionEvent: activeEvent,
      settingsState: g.__paseoClientTestHarness.settingsState,
    };
    const ForeignPill = createSwarmPillItem({
      contract: swarmWatch,
      panelId: "swarm-board",
      ComposerPillComponent: (props: Record<string, unknown>) =>
        React.createElement("ComposerPill", props),
      useAgentHook: (_ref, selector) =>
        typeof foreignProvider === "string"
          ? foreignProvider
          : selector
            ? selector(foreignProvider)
            : foreignProvider,
    });
    const tree = createRenderer().render(
      React.createElement(ForeignPill, { ...surfaceProps, workspaceId: "ws-f", agentId: "agent-foreign" }),
    );
    assert.equal(tree.length, 0);
    assert.equal(g.__paseoClientTestHarness.subscriptionCalls!.length, 0);
  }

  // Owned providers (default, custom prefix) and unknown/null snapshot still subscribe normally.
  for (const agentValue of [
    "better-paseo-antigravity",
    "better-paseo-antigravity-custom",
    null,
  ]) {
    g.__paseoClientTestHarness = {
      locale: "en",
      toasts: [],
      subscriptionInputs: [],
      subscriptionCalls: [],
      subscriptionEvent: activeEvent,
      settingsState: g.__paseoClientTestHarness.settingsState,
    };
    const OwnedPill = createSwarmPillItem({
      contract: swarmWatch,
      panelId: "swarm-board",
      ComposerPillComponent: (props: Record<string, unknown>) =>
        React.createElement("ComposerPill", props),
      useAgentHook: () => agentValue,
    });
    const tree = createRenderer().render(
      React.createElement(OwnedPill, {
        ...surfaceProps,
        workspaceId: "ws-o",
        agentId: "agent-owned",
        openPopover: () => {},
      }),
    );
    assert.equal(findAll(tree, (n) => n.type === "ComposerPill").length, 1);
    assert.ok(g.__paseoClientTestHarness.subscriptionCalls!.length > 0);
  }
});
