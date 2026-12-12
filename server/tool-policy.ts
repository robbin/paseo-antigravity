import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderToolPolicy } from "@getpaseo/plugin/server/provider";
import { isMetaTool, parseCall, TOOL_CALL } from "./mcp-tools";

/** The exact MCP tools Paseo let a session run without asking. */
export type ToolGrants = ProviderToolPolicy["preapproved"];

export interface Preapproval {
  /** The JSON-RPC id of agy's `session/request_permission`. */
  id: string | number;
  optionId: string;
  server: string;
  tool: string;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Server names whose agy alias is known: ASCII letters, digits, `_`, `.` and `-`. */
const KNOWN_ALIAS = /^[A-Za-z0-9_.-]+$/u;

/** agy may rewrite characters outside `[A-Za-z0-9_]` and case in a server name; both keep its length. */
const forms = (server: string) => {
  const safe = server.replace(/[^A-Za-z0-9_]/gu, "_");
  return [server, safe, safe.toLowerCase()];
};

/**
 * The (server, tool) an agy wire name such as `mcp_linear_get_issue` names, read against the
 * session's own MCP servers. agy joins server and tool with `_`, so `mcp_a_b_c` is `a` + `b_c`
 * and also `a_b` + `c` when both servers exist; and it may rewrite a server name, so `team.ops`
 * can appear as `team_ops`. A server claims the name under any form it may take. Only a name
 * exactly one server can claim resolves; an ambiguous or unknown name resolves to nothing and
 * keeps its approval prompt.
 */
export function resolveWireTool(
  wireName: string,
  servers: readonly string[],
): { server: string; tool: string } | undefined {
  // How agy aliases other characters is not known, so one such server could claim any name.
  if (!servers.every((server) => KNOWN_ALIAS.test(server))) return undefined;
  const lower = wireName.toLowerCase();
  const claims = [...new Set(servers)].filter((server) => forms(server).some((form) => {
    const prefix = `mcp_${form}_`.toLowerCase();
    return lower.length > prefix.length && lower.startsWith(prefix);
  }));
  if (claims.length !== 1) return undefined;
  const server = claims[0]!;
  // Case only widens what counts as a collision; the name itself must be one of the server's forms.
  if (!forms(server).some((form) => wireName.startsWith(`mcp_${form}_`))) return undefined;
  return { server, tool: wireName.slice(`mcp_${server}_`.length) };
}

/** agy 1.5.26 and later ask for every MCP call under this one name, with the target in its input. */
export const CALL_MCP_TOOL = "call_mcp_tool";

/**
 * The (server, tool) a `call_mcp_tool` input names: `{ ServerName, ToolName, Arguments }`. The
 * server must be one of the session's own servers exactly as Paseo configured it.
 */
export function explicitTool(
  input: unknown,
  servers: readonly string[],
): { server: string; tool: string } | undefined {
  const raw = record(input);
  const server = raw?.ServerName, tool = raw?.ToolName;
  if (typeof server !== "string" || typeof tool !== "string" || !tool) return undefined;
  return servers.includes(server) ? { server, tool } : undefined;
}

/**
 * Whether agy's approval request is for a tool Paseo preapproved, and the one-time allow option
 * that answers it. Pure: same frame and grants, same answer.
 *
 * agy names the tool either as `mcp_<server>_<tool>` (older CLIs) or as `call_mcp_tool` with
 * `ServerName` and `ToolName` in its input (1.5.26 and later).
 *
 * Only an exact (server, tool) grant matches. The answer is always `allow_once`, never a lasting
 * option, so a grant never extends past this one call. Anything else, including a request with
 * no `allow_once`, a meta-tool whose target could not be read, or a name that is not unique,
 * is left for Paseo to ask about as before.
 *
 * `frame` must already be through `MetaToolCalls`, so a proxied `tool_call` carries the name of
 * the Paseo tool it actually runs; `wire` is the same request as agy sent it. A renamed call is
 * approved only when its own input names that tool, never from a target remembered earlier.
 */
export function preapproval(
  frame: AcpStreamMessage,
  grants: ToolGrants | undefined,
  servers: readonly string[],
  metaTools?: "proxy" | "upstream",
  wire: AcpStreamMessage = frame,
): Preapproval | undefined {
  if (!grants?.length) return undefined;
  const message = record(frame);
  if (message?.method !== "session/request_permission") return undefined;
  const id = message.id;
  if (typeof id !== "string" && typeof id !== "number") return undefined;
  const params = record(message.params);
  const call = record(params?.toolCall);
  if (typeof call?.name !== "string") return undefined;
  const sent = record(record(record(wire)?.params)?.toolCall);
  if (typeof sent?.name !== "string") return undefined;
  const target = call.name === CALL_MCP_TOOL
    ? (sent.name === CALL_MCP_TOOL ? explicitTool(call.rawInput, servers) : undefined)
    : resolveWireTool(call.name, servers);
  if (!target) return undefined;
  if (sent.name !== call.name) {
    // The name agy sent must itself be the proxy's tool_call and no other server's tool.
    const meta = resolveWireTool(sent.name, servers);
    const parsed = parseCall(sent.rawInput);
    if (meta?.server !== "paseo" || meta.tool !== TOOL_CALL || target.server !== "paseo" ||
      "error" in parsed || parsed.name !== target.tool) return undefined;
  }
  // With the proxy on, a meta-tool name still on the wire is a call whose target was unreadable:
  // approving it would approve whatever tool it reaches.
  if (metaTools === "proxy" && target.server === "paseo" && isMetaTool(target.tool)) return undefined;
  if (!grants.some((g) => g.kind === "mcp" && g.server === target.server && g.tool === target.tool))
    return undefined;
  const options = Array.isArray(params?.options) ? params.options : [];
  const once = options.map(record).find((option) => option?.kind === "allow_once");
  if (typeof once?.optionId !== "string") return undefined;
  return { id, optionId: once.optionId, ...target };
}

/** agy's reply selecting the one-time allow option. */
export const preapprovalReply = (p: Preapproval): AcpStreamMessage =>
  ({ jsonrpc: "2.0", id: p.id, result: { outcome: { outcome: "selected", optionId: p.optionId } } }) as AcpStreamMessage;
