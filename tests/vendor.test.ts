import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { ProviderCatalog, ProviderConfigState, ProviderPersistence } from "@getpaseo/plugin/server/provider";
import { vendor, options, modeMetadataFingerprint } from "../server/vendor.ts";

const promptCapability = { antigravity: { systemPrompt: { append: true } } };
const newSession = { agentMetadata: promptCapability, systemPrompt: "ALPHA" };
const appended = (append: string) => ({ metadata: { antigravity: { systemPrompt: { append } } } });

for (const systemPrompt of ["ALPHA", "  first\nsecond\n  ", "   "]) {
  test(`sessionOpen appends the new prompt verbatim: ${JSON.stringify(systemPrompt)}`, () => {
    assert.deepEqual(vendor.sessionOpen!({ ...newSession, persistence: undefined, systemPrompt }),
      appended(systemPrompt));
  });
}

for (const persistence of [
  { version: 1, data: { sessionId: "native-1" } },
  { version: 2, data: { sessionId: "native-1" } },
  { version: 1, data: { sessionId: "   " } },
]) {
  test(`sessionOpen omits the prompt on resume: ${JSON.stringify(persistence)}`, () => {
    assert.deepEqual(vendor.sessionOpen!({ ...newSession, persistence }), { metadata: undefined });
  });
}

const nonResumingData: ProviderPersistence["data"][] = [
  null, [], "str", 123, {}, { sessionId: "" }, { sessionId: 42 }, { sessionId: null },
  { conversationId: "legacy-id" },
];
for (const data of nonResumingData) {
  test(`sessionOpen appends without a native session ID: ${JSON.stringify(data)}`, () => {
    assert.deepEqual(vendor.sessionOpen!({ ...newSession, persistence: { version: 1, data } }),
      appended(newSession.systemPrompt));
  });
}

const unsupportedCapabilities = [
  null,
  {},
  { antigravity: { systemPrompt: { append: false } } },
  { antigravity: { systemPrompt: { append: "true" } } },
] as const;
for (const agentMetadata of unsupportedCapabilities) {
  test(`sessionOpen requires the append capability: ${JSON.stringify(agentMetadata)}`, () => {
    assert.deepEqual(vendor.sessionOpen!({ ...newSession, agentMetadata }), { metadata: undefined });
  });
}

for (const systemPrompt of [undefined, ""]) {
  test(`sessionOpen omits a missing or empty prompt: ${JSON.stringify(systemPrompt)}`, () => {
    assert.deepEqual(vendor.sessionOpen!({ ...newSession, systemPrompt }), { metadata: undefined });
  });
}

const metadata = [
  ["default", { permissionTier: "safe", icon: "Shield" }],
  ["plan", { permissionTier: "safe", icon: "ShieldEllipsis" }],
  ["accept-edits", { permissionTier: "moderate", icon: "ShieldPlus" }],
  ["auto", { permissionTier: "dangerous", isUnattended: false, icon: "ShieldAlert" }],
] as const;

test("discovery and config decorate native modes without mutating or dropping fields", async () => {
  const unknown = { id: "custom", label: "Custom", icon: "Star", description: "Keep me", extra: 42 };
  const modes = [...metadata.map(([id]) => ({ id, label: id, description: "Native", icon: "Old", extra: true })), unknown];
  const source: ProviderCatalog = { models: [], modes, thinkingOptions: [], defaultMode: "default" };
  const before = structuredClone(source);
  const config: ProviderConfigState = { ...source, thinkingOptions: [], controls: [], providerOptions: {}, mode: "auto" };
  const context = { sessionId: "s", config: { read: async () => ({}), set: async () => {} }, request: async () => ({}) };
  const discovered = await vendor.discover!(source, context);
  const configured = vendor.config!(config, context);
  for (const result of [discovered, configured]) {
    for (const [index, [, fields]] of metadata.entries())
      assert.deepEqual(result.modes[index], { ...modes[index], ...fields });
    assert.equal(result.modes.at(-1), unknown);
    assert.equal(result.models, source.models);
  }
  assert.equal(configured.mode, "auto");
  assert.deepEqual(source, before);
  assert.equal(options.autoAcceptMode.default, false);
  assert.equal(options.autoAcceptMode.nativeMode, "default");
  assert.deepEqual(options.autoAcceptMode.mode, {
    id: "full-access", label: "Full access", description: "Approve tool requests without asking.",
    icon: "ShieldOff", colorTier: "dangerous", permissionTier: "dangerous",
  });
  assert.equal(modeMetadataFingerprint, createHash("sha256")
    .update(JSON.stringify([metadata, options.autoAcceptMode.mode])).digest("hex").slice(0, 12));
});

for (const prefix of ["agent executor error", "failed to construct executor"]) {
  for (const text of [`Reply\n⚠ ${prefix}: failed\n`, `${prefix}: failed`, `⚠ ${prefix}: failed\n`, `⚠️ ${prefix}: failed`])
    test(`executor failure is recognized: ${JSON.stringify(text)}`, () => {
      assert.deepEqual(vendor.turnEnd({ stopReason: "end_turn", lastAssistantMessage: text }),
        { state: "failed", error: { message: `${prefix}: failed` } });
    });
}
for (const text of [undefined, "", "done", "An agent executor error: example", "`agent executor error: example`",
  "> agent executor error: example", "Example:\n⚠ agent executor error: example\nMore explanation",
  "Reply ⚠ agent executor error: example\n", "Reply\n⚠ agent executor error: example",
  "agent executor error: first\nsecond"]) {
  test(`ordinary text is not an executor failure: ${JSON.stringify(text)}`, () => {
    assert.equal(vendor.turnEnd({ stopReason: "end_turn", lastAssistantMessage: text }), null);
  });
}
for (const stopReason of ["cancelled", "max_tokens", "max_turn_requests", "refusal", "unknown"])
  test(`executor text does not override ${stopReason}`, () => {
    assert.equal(vendor.turnEnd({ stopReason, lastAssistantMessage: "agent executor error: failed" }), null);
  });

test("only UUID-prefixed relayed tool IDs are excluded", () => {
  const include = (id: string) => options.includeToolCall({ id, title: "test", status: "pending", input: null, output: null, locations: [] });
  for (const id of ["deadbeef-1234-abcd-9876-0123456789AB:tool", "DEADBEEF-1234-ABCD-9876-0123456789AB:tool:2"])
    assert.equal(include(id), false);
  for (const id of ["tool", "invoke_subagent", "deadbeef-1234-abcd-9876-0123456789ab", "deadbeef-1234-abcd-9876-0123456789ab:", "not-a-uuid:tool"])
    assert.equal(include(id), true);
});
