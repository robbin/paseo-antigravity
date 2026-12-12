import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { preapproval, preapprovalReply, resolveWireTool, type ToolGrants } from "../server/tool-policy.ts";
import { MetaToolCalls } from "../server/meta-tool-calls.ts";
import { provider } from "../server/provider.ts";

const ONCE = { optionId: "yes", name: "Allow", kind: "allow_once" };
const ALWAYS = { optionId: "always", name: "Always allow", kind: "allow_always" };
const DENY = { optionId: "no", name: "Deny", kind: "reject_once" };
const ask = (name: unknown, options: unknown[] = [DENY, ALWAYS, ONCE], id: unknown = 7) => ({
  jsonrpc: "2.0", id, method: "session/request_permission",
  params: { sessionId: "native", toolCall: { toolCallId: "t", name, title: "x", rawInput: {} }, options },
}) as AcpStreamMessage;
const grants: ToolGrants = [
  { kind: "mcp", server: "linear", tool: "get_issue" },
  { kind: "mcp", server: "paseo", tool: "list_agents" },
];
const servers = ["linear", "paseo"];

test("an exact grant is answered with the one-time allow option, never a lasting one", () => {
  const got = preapproval(ask("mcp_linear_get_issue"), grants, servers);
  assert.deepEqual(got, { id: 7, optionId: "yes", server: "linear", tool: "get_issue" });
  assert.deepEqual(preapprovalReply(got!),
    { jsonrpc: "2.0", id: 7, result: { outcome: { outcome: "selected", optionId: "yes" } } });
});

test("a tool that is not granted still asks", () => {
  for (const name of ["mcp_linear_delete_issue", "mcp_linear_get_issues", "mcp_linear_get_issu",
    "mcp_linear_", "mcp_paseo_kill_agent", "mcp_github_get_issue", "linear_get_issue",
    "mcp_Linear_get_issue", "get_issue", "edit_file", "", undefined, 3])
    assert.equal(preapproval(ask(name), grants, servers), undefined, String(name));
});

test("a grant names a server and tool exactly; a same-named tool on another server still asks", () => {
  assert.equal(preapproval(ask("mcp_paseo_get_issue"), grants, servers), undefined);
  assert.equal(preapproval(ask("mcp_linear_list_agents"), grants, servers), undefined);
});

test("a wire name two servers could claim is never approved", () => {
  // `mcp_linear_get_issue` is also `linear_get` + `issue`.
  const both = ["linear", "linear_get"];
  assert.equal(resolveWireTool("mcp_linear_get_issue", both), undefined);
  assert.equal(preapproval(ask("mcp_linear_get_issue"), grants, both), undefined);
  assert.equal(preapproval(ask("mcp_linear_get_issue"),
    [{ kind: "mcp", server: "linear_get", tool: "issue" }], both), undefined);
  // A server the session was not opened with claims nothing.
  assert.equal(preapproval(ask("mcp_linear_get_issue"), grants, ["paseo"]), undefined);
});

test("a server agy renames claims its renamed tools, and a rename that collides asks", () => {
  const dotted: ToolGrants = [{ kind: "mcp", server: "team.ops", tool: "list" }];
  assert.equal(preapproval(ask("mcp_team_ops_list"), dotted, ["team.ops"])?.server, "team.ops");
  assert.equal(preapproval(ask("mcp_agent_mail_send"),
    [{ kind: "mcp", server: "agent-mail", tool: "send" }], ["agent-mail"])?.tool, "send");
  // `team` + `ops_list` and `team.ops` + `list` share agy's wire name.
  const both = ["team", "team.ops"];
  assert.equal(preapproval(ask("mcp_team_ops_list"), [{ kind: "mcp", server: "team", tool: "ops_list" }], both), undefined);
  assert.equal(preapproval(ask("mcp_team_ops_list"), dotted, both), undefined);
  assert.equal(preapproval(ask("mcp_team_ops_list"), [{ kind: "mcp", server: "Team", tool: "ops_list" }], ["Team", "team.ops"]), undefined);
});

test("a session with a server whose agy alias is unknown answers nothing itself", () => {
  for (const odd of ["équipe", "a b", "x/y", "名字"])
    assert.equal(preapproval(ask("mcp_linear_get_issue"), grants, [...servers, odd]), undefined, odd);
});

test("a proxied call is not approved when another server could own its tool_call name", () => {
  const both = ["paseo", "paseo.tool"];
  const wire = { jsonrpc: "2.0", id: 9, method: "session/request_permission", params: { sessionId: "native",
    options: [ONCE], toolCall: { toolCallId: "p", name: "mcp_paseo_tool_call",
      rawInput: { name: "list_agents", arguments: {} } } } } as AcpStreamMessage;
  const frame = new MetaToolCalls().map(wire, () => true);
  assert.equal(preapproval(frame, grants, both, "proxy", wire), undefined);
  assert.equal(preapproval(frame, grants, ["paseo"], "proxy", wire)?.tool, "list_agents");
});

test("agy 1.5.26 call_mcp_tool requests are matched by their ServerName and ToolName", () => {
  const explicit = (input: unknown, name = "call_mcp_tool") => ({
    jsonrpc: "2.0", id: 5, method: "session/request_permission",
    params: { sessionId: "native", options: [DENY, ALWAYS, ONCE],
      toolCall: { toolCallId: "c", name, title: "MCP Tool x", kind: "execute", rawInput: input } },
  }) as AcpStreamMessage;
  const call = (ServerName: unknown, ToolName: unknown) => explicit({ ServerName, ToolName, Arguments: { id: "PAT-1" } });
  assert.deepEqual(preapproval(call("linear", "get_issue"), grants, servers),
    { id: 5, optionId: "yes", server: "linear", tool: "get_issue" });
  for (const [server, tool] of [["linear", "delete_issue"], ["linear", "get_issue "], ["Linear", "get_issue"],
    ["github", "get_issue"], ["paseo", "get_issue"], ["linear", ""], [undefined, "get_issue"], ["linear", 7]])
    assert.equal(preapproval(call(server, tool), grants, servers), undefined, `${String(server)}.${String(tool)}`);
  // A server agy names differently than Paseo configured it asks.
  assert.equal(preapproval(call("team_ops", "list"), [{ kind: "mcp", server: "team.ops", tool: "list" }], ["team.ops"]), undefined);
  assert.equal(preapproval(call("team.ops", "list"), [{ kind: "mcp", server: "team.ops", tool: "list" }], ["team.ops"])?.server, "team.ops");
  // A server the session was not opened with, and an unreadable input, ask.
  assert.equal(preapproval(call("linear", "get_issue"), grants, ["paseo"]), undefined);
  for (const input of [undefined, null, "linear.get_issue", [], {}])
    assert.equal(preapproval(explicit(input), grants, servers), undefined, JSON.stringify(input));
  // With the proxy on, its meta-tools are never answered, even if granted.
  const meta: ToolGrants = [{ kind: "mcp", server: "paseo", tool: "tool_call" }];
  assert.equal(preapproval(call("paseo", "tool_call"), meta, servers, "proxy"), undefined);
  assert.equal(preapproval(call("paseo", "tool_call"), meta, servers)?.tool, "tool_call");
});

test("without a one-time allow option, or without grants, Paseo is asked", () => {
  assert.equal(preapproval(ask("mcp_linear_get_issue", [DENY, ALWAYS]), grants, servers), undefined);
  assert.equal(preapproval(ask("mcp_linear_get_issue", []), grants, servers), undefined);
  assert.equal(preapproval(ask("mcp_linear_get_issue", [{ ...ONCE, optionId: 1 }]), grants, servers), undefined);
  assert.equal(preapproval(ask("mcp_linear_get_issue"), [], servers), undefined);
  assert.equal(preapproval(ask("mcp_linear_get_issue"), undefined, servers), undefined);
});

test("only an approval request with an id is answered", () => {
  assert.equal(preapproval(ask("mcp_linear_get_issue", undefined, null), grants, servers), undefined);
  const update = { jsonrpc: "2.0", method: "session/update", params: { sessionId: "native",
    update: { sessionUpdate: "tool_call", toolCallId: "t", name: "mcp_linear_get_issue" } } } as AcpStreamMessage;
  assert.equal(preapproval(update, grants, servers), undefined);
});

test("a proxied tool_call is approved only as the Paseo tool it runs", () => {
  const proxied = (target: unknown) => ({
    jsonrpc: "2.0", id: 7, method: "session/request_permission",
    params: { sessionId: "native", options: [DENY, ALWAYS, ONCE],
      toolCall: { toolCallId: `t-${String(target)}`, name: "mcp_paseo_tool_call",
        rawInput: { name: target, arguments: {} } } },
  }) as AcpStreamMessage;
  const calls = new MetaToolCalls();
  const live = proxied("list_agents");
  assert.equal(preapproval(calls.map(live, () => true), grants, servers, "proxy", live)?.tool, "list_agents");
  const other = proxied("kill_agent");
  assert.equal(preapproval(calls.map(other, () => true), grants, servers, "proxy", other), undefined);
  // An unreadable target stays the meta-tool, which a grant on it must not approve.
  const meta: ToolGrants = [{ kind: "mcp", server: "paseo", tool: "tool_call" }];
  const unreadable = proxied(7);
  assert.equal(preapproval(calls.map(unreadable, () => true), meta, servers, "proxy", unreadable), undefined);
  // A target remembered from an earlier row never approves a request that does not name it.
  const replayed = new MetaToolCalls();
  replayed.map({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "native", update: {
    sessionUpdate: "tool_call", toolCallId: "r", name: "mcp_paseo_tool_call",
    rawInput: { name: "list_agents", arguments: {} } } } } as AcpStreamMessage, () => true);
  for (const name of ["mcp_paseo_tool_call", undefined]) {
    const wire = { jsonrpc: "2.0", id: 9, method: "session/request_permission", params: { sessionId: "native",
      options: [ONCE], toolCall: { toolCallId: "r", ...(name ? { name } : {}) } } } as AcpStreamMessage;
    const frame = replayed.map(wire, () => true);
    assert.equal((frame as { params: { toolCall: { name?: string } } }).params.toolCall.name, "mcp_paseo_list_agents");
    assert.equal(preapproval(frame, grants, servers, "proxy", wire), undefined, String(name));
  }
  // Without the proxy a Paseo tool of that name is the real tool.
  assert.equal(preapproval(ask("mcp_paseo_tool_call"), meta, servers, "upstream")?.tool, "tool_call");
});

const mock = String.raw`
const rl=require('node:readline');let prompt,stop;
const send=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m}));
rl.createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l),r=result=>send({id:m.id,result});
if(m.method==='initialize')r({protocolVersion:1,agentCapabilities:{loadSession:true}});
if(m.method==='session/new')r({sessionId:'native',configOptions:[]});
if(m.method==='session/load'||m.method==='session/close')r({});
if(m.method==='session/cancel'&&stop){const name=stop;stop=undefined;
send({id:'ask',method:'session/request_permission',params:{sessionId:'native',toolCall:{toolCallId:name,
  name,title:name,status:'pending',rawInput:{}},options:[{optionId:'yes',name:'Allow',kind:'allow_once'}]}});}
if(m.method==='session/prompt'){prompt=m.id;let name=m.params.prompt[0].text;
if(name.startsWith('stop:')){stop=name.slice(5);return;}
const explicit=name.startsWith('call:'),[server,tool]=name.slice(5).split('.');
send({id:'ask',method:'session/request_permission',params:{sessionId:'native',toolCall:{toolCallId:name,
  ...(explicit?{name:'call_mcp_tool',title:'MCP Tool '+tool,kind:'execute',rawInput:{ServerName:server,ToolName:tool,Arguments:{}}}
    :{name,title:name,rawInput:{}}),status:'pending'},options:[{optionId:'no',name:'Deny',kind:'reject_once'},
  {optionId:'always',name:'Always',kind:'allow_always'},{optionId:'yes',name:'Allow',kind:'allow_once'}]}});}
if(m.id==='ask'&&!m.method){
send({method:'session/update',params:{sessionId:'native',update:{sessionUpdate:'agent_message_chunk',
  content:{type:'text',text:'reply:'+JSON.stringify(m.result)}}}});send({id:prompt,result:{stopReason:'end_turn'}});}
});`;

const connect = (capabilities: string[]) => provider({ checkVersion: async () => "1.5.15" }).connect({
  versions: [1], capabilities,
  launch: { command: process.execPath, args: ["-e", mock], env: { PATH: process.env.PATH! } },
} as Parameters<ReturnType<typeof provider>["connect"]>[0]);
const config = (toolPolicy?: { preapproved: ToolGrants }) => ({
  cwd: tmpdir(), env: {}, settings: {}, persist: false,
  mcpServers: { linear: { type: "http" as const, url: "http://127.0.0.1:9/mcp" } },
  ...(toolPolicy ? { toolPolicy } : {}),
});

test("the provider offers tool policy only when Paseo does, and refuses a policy otherwise", async () => {
  const off = await connect(["prompt.message", "permission"]);
  try {
    assert.ok(!off.capabilities.includes("permission.tool_policy"));
    await assert.rejects(off.send({ type: "session.open", sessionId: "s", requestId: "o", history: "skip",
      config: config({ preapproved: grants.slice(0, 1) }) }), /permission\.tool_policy/u);
  } finally { await off.close(); }
});

test("an Antigravity session answers a preapproved tool itself and asks Paseo for anything else",
  { timeout: 15000 }, async () => {
    const c = await connect(["prompt.message", "permission", "permission.tool_policy"]);
    assert.ok(c.capabilities.includes("permission.tool_policy"));
    const rows: ProviderEvent[] = [];
    const listeners = new Set<() => void>();
    c.onEvent((e) => { rows.push(e); for (const f of [...listeners]) f(); });
    const wait = (p: (e: ProviderEvent) => boolean, from = 0) => new Promise<ProviderEvent>((resolve, reject) => {
      const check = () => {
        const e = rows.slice(from).find(p);
        if (e) { clearTimeout(t); listeners.delete(check); resolve(e); }
      };
      const t = setTimeout(() => { listeners.delete(check); reject(Error(JSON.stringify(rows.slice(from)))); }, 3000);
      listeners.add(check);
      check();
    });
    const prompt = async (text: string) => {
      const from = rows.length;
      await c.send({ type: "session.prompt", sessionId: "s", prompt: { clientMessageId: crypto.randomUUID(),
        delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } } });
      return from;
    };
    const reply = (from: number) => {
      for (const e of rows.slice(from))
        if (e.type === "timeline.item" && e.item.type === "assistant_message") return e.item as { text?: string };
    };
    try {
      await c.send({ type: "session.open", sessionId: "s", requestId: "o", history: "skip",
        config: config({ preapproved: grants.slice(0, 1) }) });
      await wait((e) => e.type === "session.ready");

      let from = await prompt("mcp_linear_get_issue");
      await wait((e) => e.type === "session.turn" && e.state === "completed", from);
      assert.ok(!rows.slice(from).some((e) => e.type === "session.permission"));
      assert.equal(reply(from)?.text, 'reply:{"outcome":{"outcome":"selected","optionId":"yes"}}');

      from = await prompt("mcp_linear_delete_issue");
      const asked = await wait((e) => e.type === "session.permission", from);
      assert.ok(asked.type === "session.permission");
      await c.send({ type: "session.permission", sessionId: "s", permissionId: asked.request.id,
        response: { behavior: "deny", selectedActionId: "no" } });
      await wait((e) => e.type === "session.turn" && e.state === "completed", from);
      assert.equal(reply(from)?.text, 'reply:{"outcome":{"outcome":"selected","optionId":"no"}}');

      // agy 1.5.26 form: the same tools named by ServerName and ToolName.
      from = await prompt("call:linear.get_issue");
      await wait((e) => e.type === "session.turn" && e.state === "completed", from);
      assert.ok(!rows.slice(from).some((e) => e.type === "session.permission"));
      assert.equal(reply(from)?.text, 'reply:{"outcome":{"outcome":"selected","optionId":"yes"}}');
      from = await prompt("call:linear.delete_issue");
      const explicitAsk = await wait((e) => e.type === "session.permission", from);
      assert.ok(explicitAsk.type === "session.permission");
      await c.send({ type: "session.permission", sessionId: "s", permissionId: explicitAsk.request.id,
        response: { behavior: "deny", selectedActionId: "no" } });
      await wait((e) => e.type === "session.turn" && e.state === "completed", from);

      // A preapproved tool asked for after Stop is not allowed.
      from = await prompt("stop:mcp_linear_get_issue");
      await c.send({ type: "session.interrupt", sessionId: "s", requestId: "stop" });
      await wait((e) => e.type === "session.turn" && e.state !== "started", from);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.doesNotMatch(String(reply(from)?.text ?? ""), /"yes"/u);
    } finally { await c.close(); }
  });
