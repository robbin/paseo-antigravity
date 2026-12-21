import type {
  AcpToolCallSnapshot,
  AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type { ProviderTimelineItem, ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { definitionIdentity, publicDefinition } from "./subagent-definitions";

// Optional on newer hosts; keep the minimum public SDK importable.
type McpCall = AcpToolCallSnapshot & { mcp?: { server: string; tool: string } };
const wrappedMcpInput = z.object({
  ServerName: z.string().min(1),
  ToolName: z.string().min(1),
  Arguments: z.json().optional(),
});
const updateSteps = z.object({
  steps: z.array(z.object({
    title: z.string(),
    status: z.enum(["pending", "in_progress", "done", "completed", "skipped", "failed"]),
  })),
});
const shellInput = z.object({ CommandLine: z.string() });
const shellOutput = z.object({
  output: z.string().optional(),
  exit_code: z.number().nullable().optional(),
});
const fileRead = z.object({
  Path: z.string().optional(),
  StartLine: z.int().positive().optional(),
  EndLine: z.int().positive().optional(),
});
const fileWrite = z.object({
  Path: z.string(),
  Content: z.string().optional(),
});
const webSearch = z.object({ query: z.string() });
const fileEdit = z.object({
  Path: z.string().optional(),
  Target: z.string().optional(),
  Replacement: z.string().optional(),
}).passthrough();

function outputText(output: AcpToolCallSnapshot["output"]): string | undefined {
  if (typeof output === "string") return output;
  const parsed = z.object({ content: z.string().optional(), text: z.string().optional() })
    .safeParse(output).data;
  return parsed?.content ?? parsed?.text;
}

type Todo = Extract<ProviderTimelineItem, { type: "todo" }>;

export function mapUpdateStepsTodo(input: unknown): Todo | null {
  const parsed = updateSteps.safeParse(input);
  if (!parsed.success) return null;
  const counts = new Map<string, number>();
  const items: Todo["items"] = [];
  for (const step of parsed.data.steps) {
    const title = step.title.trim();
    if (!title) continue;
    const occurrence = (counts.get(title) ?? 0) + 1;
    counts.set(title, occurrence);
    // IDs survive status changes and cannot collide with literal "#2" suffixes.
    const id = JSON.stringify([title, occurrence]);
    const completed = step.status === "done" || step.status === "completed" || step.status === "skipped";
    const text = step.status === "skipped" || step.status === "failed" ? `${title} (${step.status})` : title;
    items.push({ id, text, completed,
      status: completed ? "completed" : step.status === "in_progress" ? "in_progress" : "pending" });
  }
  return { type: "todo", id: "acp-plan", items };
}

export function mapToolCallTimeline(call: AcpToolCallSnapshot): { items: Todo[] } | undefined {
  if (call.name !== "update_steps" || call.status === "failed") return undefined;
  if (call.status === "pending" || call.status === "in_progress") return { items: [] };
  const todo = mapUpdateStepsTodo(call.input);
  return todo ? { items: [todo] } : undefined;
}

export const mapToolCall: NonNullable<AcpTransformer["toolCall"]> = (
  call,
  context,
) => {
  if (call.name === "call_mcp_tool") {
    const wrapped = wrappedMcpInput.safeParse(call.input).data;
    if (wrapped) {
      const mcp = { server: wrapped.ServerName, tool: wrapped.ToolName };
      const mapped: McpCall = {
        ...call,
        name: `${mcp.server}.${mcp.tool}`,
        mcp,
        detail: { type: "unknown", input: wrapped.Arguments ?? null, output: call.output },
      };
      return mapped;
    }
  }
  const mcp = (call as McpCall).mcp ?? (call.name
    ? readMcpIdentity(call.name, [...(context.mcpServerNames ?? []), "paseo"])
    : undefined);
  if (mcp || call.name?.startsWith("mcp_")) {
    return mapMcpCall(call, mcp);
  }
  const identity = definitionIdentity(call.name, call.title, call.input);
  if (identity === "definition") {
    // Defense in depth for snapshots provided without our transport. Do not
    // spread an untrusted snapshot: errors and content can echo the prompt.
    const input = publicDefinition(call.input);
    return { id: call.id, status: call.status, name: "define_subagent", title: "define_subagent",
      input, output: null, locations: [],
      detail: botCard(field(input.Name) ?? "Define subagent", field(input.Description)) };
  }
  if (call.name === "edit_file") {
    const input = fileEdit.safeParse(call.input).data;
    if (input) {
      // Normalize only the presentation snapshot. Let each SDK prefer native
      // diff blocks; setting detail here would conceal them in 0.17.3.
      return { ...call, input: {
        ...(input.Path !== undefined ? { filePath: input.Path } : {}),
        ...(input.Target !== undefined ? { oldString: input.Target } : {}),
        ...(input.Replacement !== undefined ? { newString: input.Replacement } : {}),
        ...input,
      } };
    }
  }
  const detail = mapNativeDetail(call);
  if (detail?.type === "plain_text") {
    // Both SDKs copy snapshot.output into failed rows, bypassing detail.
    if (call.status === "failed") return { ...call, output: agentOutput(call.output) ?? null, detail };
  }
  return detail ? { ...call, detail } : call;
};

function clipped(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function field(value: unknown, limit = 4096): string | undefined {
  if (typeof value !== "string") return;
  const text = value.trim();
  return text ? clipped(text, limit) : undefined;
}

function agentOutput(value: AcpToolCallSnapshot["output"]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return field(value);
  return field(value.content) ?? field(value.text) ?? field(value.output);
}

function botCard(label: string, ...sections: (string | undefined)[]): ProviderToolCallDetail {
  const text = sections.filter(Boolean).join("\n\n");
  return { type: "plain_text", icon: "bot", label: clipped(label, 120),
    ...(text ? { text: clipped(text, 4096) } : {}) };
}

function mapNativeDetail(
  call: AcpToolCallSnapshot,
): ProviderToolCallDetail | undefined {
  const args = call.input && typeof call.input === "object" && !Array.isArray(call.input) ? call.input : {};
  switch (call.name) {
    case "invoke_subagent": {
      const role = field(args.Role), type = field(args.TypeName), model = field(args.Model);
      const workspace = field(args.Workspace);
      const label = [role ?? type ?? "Invoke subagent", model && `(${model})`].filter(Boolean).join(" ");
      const header = [role && `Role: ${role}`, type && `Type: ${type}`,
        model && `Model: ${model}`, workspace && `Workspace: ${workspace}`].filter(Boolean).join("\n");
      return botCard(label, header, field(args.Prompt), agentOutput(call.output));
    }
    case "send_message": {
      const recipient = field(args.Recipient);
      return botCard(recipient ? `To ${recipient}` : "Send message", field(args.Message));
    }
    case "manage_subagents": {
      const action = field(args.Action);
      const ids = Array.isArray(args.ConversationIds)
        ? args.ConversationIds.slice(0, 32).map(id => field(id, 128)).filter(Boolean) : [];
      const more = Array.isArray(args.ConversationIds) && args.ConversationIds.length > 32;
      const count = ids.length ? ` (${ids.length}${more ? "+" : ""})` : "";
      const header = [action && `Action: ${action}`,
        ids.length && `Conversation IDs: ${ids.join(", ")}${more ? ", …" : ""}`].filter(Boolean).join("\n");
      return botCard((action ?? "Manage subagents") + count, header, agentOutput(call.output));
    }
    case "swarm": {
      const action = field(args.action), name = field(args.name);
      const workspace = field(args.workspace), model = field(args.model);
      const label = action ? `Swarm: ${action}${name ? ` ${name}` : ""}` :
        name ? `Swarm: ${name}` : "Swarm";
      const header = [action && `Action: ${action}`, name && `Name: ${name}`,
        workspace && `Workspace: ${workspace}`, model && `Model: ${model}`].filter(Boolean).join("\n");
      return botCard(label, header, field(args.brief), agentOutput(call.output));
    }
    case "post_message": {
      return botCard("Post message", field(args.text), agentOutput(call.output));
    }
    case "read_board": {
      const channel = field(args.channel);
      const since = typeof args.since === "number" && Number.isFinite(args.since)
        ? String(args.since) : field(args.since, 64);
      const header = [channel && `Channel: ${channel}`, since && `Since: ${since}`].filter(Boolean).join("\n");
      return botCard("Read board", header, agentOutput(call.output));
    }
    case "swarm_wait": {
      const since = typeof args.since === "number" && Number.isFinite(args.since)
        ? String(args.since) : field(args.since, 64);
      const mentionsOnly = typeof args.mentions_only === "boolean" ? String(args.mentions_only) : undefined;
      const header = [since && `Since: ${since}`, mentionsOnly && `Mentions only: ${mentionsOnly}`].filter(Boolean).join("\n");
      return botCard("Wait for board", header, agentOutput(call.output));
    }
    case "run_command": {
      const input = shellInput.safeParse(call.input).data;
      if (!input) break;
      const output = shellOutput.safeParse(call.output).data;
      return {
        type: "shell",
        command: input.CommandLine,
        output: typeof call.output === "string" ? call.output : output?.output,
        exitCode: output?.exit_code,
      };
    }
    case "write_file": {
      const input = fileWrite.safeParse(call.input).data;
      if (input)
        return { type: "write", filePath: input.Path, content: input.Content };
      break;
    }
    case "search_web": {
      const input = webSearch.safeParse(call.input).data;
      if (input)
        return { type: "search", toolName: "web_search", query: input.query,
          content: outputText(call.output) };
      break;
    }
  }
  if (call.kind !== "read") return undefined;
  const input = fileRead.safeParse(call.input).data;
  const filePath = call.locations[0] ?? input?.Path;
  if (!filePath) return undefined;
  const { StartLine: offset, EndLine: end } = input ?? {};
  return {
    type: "read",
    filePath,
    content: outputText(call.output),
    offset,
    limit:
      offset !== undefined && end !== undefined && end >= offset
        ? end - offset + 1
        : undefined,
  };
}

// Match the public SDK's parser without importing its newer-only export.
// Only a known server can split a qualified name; ambiguous matches stay unread.
function readMcpIdentity(name: string, serverNames: readonly string[]): McpCall["mcp"] {
  const matches = [...new Set(serverNames)].flatMap(server => {
    const prefix = [`mcp__${server}__`, `mcp_${server}_`, `${server}.`].find(
      candidate => name.startsWith(candidate) && name.length > candidate.length,
    );
    return prefix ? [{ server, tool: name.slice(prefix.length) }] : [];
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function mapMcpCall(call: AcpToolCallSnapshot, mcp: McpCall["mcp"]): McpCall {
  let input = call.input;
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const { toolSummary: _summary, ...args } = input;
    input = args;
  }
  return {
    ...call,
    name: mcp ? `${mcp.server}.${mcp.tool}` : call.name,
    ...(mcp ? { mcp } : {}),
    detail: { type: "unknown", input, output: call.output },
  };
}
