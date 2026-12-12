import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configuredProviderIds } from "../server/provider-config.ts";

test("reads only configured plugin IDs, re-evaluating on each contribution", t => {
  const home = mkdtempSync(join(tmpdir(), "antigravity-config-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = join(home, "config.json");
  assert.deepEqual(configuredProviderIds(home), []);
  const prefix = "better-paseo-antigravity-";
  const providers = {
    "better-paseo-antigravity": {},
    "antigravity-other": {},
    [prefix]: {},
    [prefix + "no spaces"]: {},
    [prefix + "UPPER"]: {},
    [prefix + "build.bot"]: {},
    [prefix + "demo_1"]: {},
    [prefix + "foreign"]: { extends: "acp" },
    [prefix + "off"]: { enabled: false },
    [prefix + "bad"]: [],
    [prefix + "null"]: null,
    [prefix + "work"]: { env: { PRIVATE_SENTINEL: "never returned" } },
    [prefix + "42"]: {},
  };
  writeFileSync(config, "\uFEFF" + JSON.stringify({ agents: { providers } }));
  assert.deepEqual(configuredProviderIds(home), [prefix + "42", prefix + "work"]);
  writeFileSync(config, JSON.stringify({ agents: { providers: { [prefix + "new"]: {} } } }));
  assert.deepEqual(configuredProviderIds(home), [prefix + "new"]);
  for (const raw of ["null", "{}", '{"agents":{"providers":[]}}']) {
    writeFileSync(config, raw);
    assert.deepEqual(configuredProviderIds(home), []);
  }
  const warn = t.mock.method(console, "warn", () => {});
  writeFileSync(config, "PRIVATE_SENTINEL invalid config");
  assert.deepEqual(configuredProviderIds(home), []);
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls[0]!.arguments), /PRIVATE_SENTINEL/);
});
