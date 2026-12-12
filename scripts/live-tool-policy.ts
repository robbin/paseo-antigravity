// Explicit opt-in: uses the existing official CLI subscription for one small prompt.
// Checks permission.tool_policy against the real agy: a granted MCP tool runs without an
// approval reaching Paseo, and an ungranted tool of the same server still asks.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { provider } from "../server/provider";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";

if (!process.argv.includes("--confirm-live"))
  throw new Error("Pass --confirm-live to use the existing CLI subscription.");

const SERVER = "policy_check";
const calls: string[] = [];
const tools = [
  { name: "say", description: "Echo text back.", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
  { name: "shout", description: "Echo text back in capitals.", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
];
const fake = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c)).on("end", () => {
    let rpc: Record<string, any> = {};
    try { rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* not JSON */ }
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST") return json(405, {});
    if (rpc.id === undefined) { res.writeHead(202).end(); return; }
    if (rpc.method === "tools/call") calls.push(String(rpc.params?.name));
    const result = rpc.method === "initialize"
      ? { protocolVersion: rpc.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: SERVER, version: "0" } }
      : rpc.method === "tools/list" ? { tools }
        : rpc.method === "tools/call" ? { content: [{ type: "text", text: `${rpc.params.name}: ${rpc.params.arguments?.text ?? ""}` }] }
          : rpc.method === "ping" ? {} : undefined;
    json(200, result ? { jsonrpc: "2.0", id: rpc.id, result }
      : { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } });
  });
});
await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/mcp`;

const cwd = await mkdtemp(join(tmpdir(), "agy-live-tool-policy-"));
const env = Object.fromEntries(Object.entries(process.env).filter((v): v is [string, string] => v[1] !== undefined));
const events: ProviderEvent[] = [];
const watchers = new Set<() => void>();
const wait = <T extends ProviderEvent>(pred: (e: ProviderEvent) => e is T, from = 0, timeout = 240000) =>
  new Promise<T>((resolve, reject) => {
    const check = () => {
      const found = events.slice(from).find(pred);
      if (!found) return;
      clearTimeout(timer);
      watchers.delete(check);
      resolve(found);
    };
    const timer = setTimeout(() => { watchers.delete(check); reject(new Error("Live operation timed out")); }, timeout);
    watchers.add(check);
    check();
  });

let c: ProviderConnection | undefined;
const asked: string[] = [];
try {
  c = await provider().connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "session.configure", "permission", "permission.tool_policy"],
    launch: { command: process.env.AGY_BINARY ?? "agy", args: ["acp", "--disable-telemetry"], env },
  });
  if (!c.capabilities.includes("permission.tool_policy")) throw new Error("permission.tool_policy not offered");
  c.onEvent((e) => {
    events.push(e);
    if (e.type === "session.permission") {
      asked.push(`${e.request.name} ${JSON.stringify(e.request.input ?? {}).slice(0, 120)}`);
      // Deny whatever reaches Paseo: only the ungranted tool should.
      void c!.send({ type: "session.permission", sessionId: e.sessionId, permissionId: e.request.id,
        response: { behavior: "deny", selectedActionId: e.request.actions?.find((a) => a.behavior === "deny")?.id } });
    }
    for (const w of [...watchers]) w();
  });
  await c.send({ type: "session.open", sessionId: "live", requestId: "open", history: "skip", config: {
    cwd, env: {}, settings: {}, persist: false, model: process.env.AGY_MODEL ?? "gemini-4-neon",
    mcpServers: { [SERVER]: { type: "http", url } },
    toolPolicy: { preapproved: [{ kind: "mcp", server: SERVER, tool: "say" }] },
  } });
  await wait((e): e is ProviderEvent => e.type === "session.ready");
  await c.send({ type: "session.prompt", sessionId: "live", prompt: { clientMessageId: crypto.randomUUID(), delivery: "auto",
    input: { type: "message", content: [{ type: "text", text:
      `Use only the MCP server ${SERVER}. First call its tool "say" with text "one". Then call its tool "shout" with text "two". ` +
      "Do not use any other tool. If a call is denied, do not retry it. Then reply DONE." }] } } });
  await wait((e): e is ProviderEvent => e.type === "session.turn" && e.state !== "started");
} finally {
  await c?.close();
  fake.close();
}
const result = {
  upstreamCalls: calls,
  approvalsAskedOfPaseo: asked,
  pass: calls.includes("say") && !asked.some((a) => /\bsay\b/u.test(a)) && asked.some((a) => /\bshout\b/u.test(a)) && !calls.includes("shout"),
};
console.log(JSON.stringify(result, null, 2));
if (!result.pass) process.exitCode = 1;
