import { createHash } from "node:crypto";
import type { AcpTransformer, AcpOptions, AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import type { ProviderMode, ProviderError, ProviderPersistence } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { mapToolCall } from "./tool-calls";

// Retain the official Paseo adapter's vendor mappings instead of reducing its capabilities.
const commands = new Set([
  "goal",
  "compact",
  "schedule",
  "browser",
  "plan",
  "grill-me",
  "teamwork",
  "learn",
  "boost",
  "swarm",
  "thinking",
]);
const capability = z.object({
  antigravity: z.object({
    systemPrompt: z.object({ append: z.literal(true) }),
  }),
});
// Newer host metadata/hooks, kept local so the 0.17.3 SDK remains supported.
type NativeModeMetadata = {
  permissionTier: "safe" | "moderate" | "dangerous";
  icon: string;
  isUnattended?: boolean;
};
type CompatibleTransformer = AcpTransformer & {
  turnEnd(context: { stopReason: string; lastAssistantMessage?: string }):
    { state: "failed"; error: ProviderError } | null;
};
type CompatibleOptions = AcpOptions & {
  includeToolCall: (toolCall: AcpToolCallSnapshot) => boolean;
  autoAcceptMode: NonNullable<AcpOptions["autoAcceptMode"]> & {
    mode: ProviderMode & { permissionTier: "dangerous" };
  };
};

const nativeModeMetadata = new Map<string, NativeModeMetadata>([
  ["default", { permissionTier: "safe", icon: "Shield" }],
  ["plan", { permissionTier: "safe", icon: "ShieldEllipsis" }],
  ["accept-edits", { permissionTier: "moderate", icon: "ShieldPlus" }],
  ["auto", { permissionTier: "dangerous", isUnattended: false, icon: "ShieldAlert" }],
]);
const fullAccessMode = {
  id: "full-access",
  label: "Full access",
  description: "Approve tool requests without asking.",
  icon: "ShieldOff",
  colorTier: "dangerous",
  permissionTier: "dangerous",
} as const;

export const modeMetadataFingerprint = createHash("sha256")
  .update(JSON.stringify([[...nativeModeMetadata.entries()], fullAccessMode]))
  .digest("hex")
  .slice(0, 12);

function decorateModes(modes: readonly ProviderMode[]): ProviderMode[] {
  return modes.map(mode => {
    const metadata = nativeModeMetadata.get(mode.id);
    return metadata ? { ...mode, ...metadata } : mode;
  });
}

export const relayedSubagentToolCallId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:.+$/i;
const trailingExecutorError = /\n⚠ ((?:agent executor error|failed to construct executor): [^\r\n]+)\n$/;
const standaloneExecutorError = /^(?:⚠\ufe0f?\s*)?((?:agent executor error|failed to construct executor): [^\r\n]+)\n?$/;

// Match the SDK's readNativeSessionId + truthiness branch: agy persists the
// session/new append and stacks any session/load append. Revisit this check
// if a transformer ever supplies a native ID for legacy sessions.
function hasNativeSessionId(persistence: ProviderPersistence | undefined): boolean {
  const data = persistence?.data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return false;
  return typeof data.sessionId === "string" && data.sessionId.length > 0;
}

export const vendor: CompatibleTransformer = {
  discover(catalog) {
    return { ...catalog, modes: decorateModes(catalog.modes) };
  },
  config(state) {
    return { ...state, modes: decorateModes(state.modes) };
  },
  turnEnd({ stopReason, lastAssistantMessage }) {
    if (stopReason !== "end_turn" || !lastAssistantMessage) return null;
    const match = trailingExecutorError.exec(lastAssistantMessage) ??
      standaloneExecutorError.exec(lastAssistantMessage);
    return match ? { state: "failed", error: { message: match[1] } } : null;
  },
  command(command) {
    return {
      ...command,
      // ACP currently omits skill provenance. Match the official adapter's
      // fallback so non-built-ins remain available in inline skill completion.
      kind: command.kind ?? (commands.has(command.name) ? "command" : "skill"),
    };
  },
  toolCall: mapToolCall,
  sessionOpen({ persistence, systemPrompt, agentMetadata }) {
    return {
      metadata:
        !hasNativeSessionId(persistence) && systemPrompt && capability.safeParse(agentMetadata).success
          ? { antigravity: { systemPrompt: { append: systemPrompt } } }
          : undefined,
    };
  },
};
export const options: CompatibleOptions = {
  includeToolCall: toolCall => !relayedSubagentToolCallId.test(toolCall.id),
  startupTimeoutMs: 95000,
  perModelThinkingOptions: true,
  waitForInitialCommands: true,
  initialCommandsTimeoutMs: 1000,
  // agy >=1.5.15 completes history before the load reply. Keep autonomous
  // output visible between restoration and the next user prompt.
  loadReplayQuietPeriodMs: 0,
  deferTurnOnRunningTools: {
    keepsTurnOpen(tool) {
      const input = tool.input;
      if (!input || typeof input !== "object" || Array.isArray(input))
        return true;
      return (
        input.IsDaemon !== true &&
        !(
          tool.name === "schedule" &&
          typeof input.CronExpression === "string" &&
          input.CronExpression.trim().length > 0
        )
      );
    },
  },
  autoAcceptMode: {
    mode: fullAccessMode,
    nativeMode: "default",
    default: false,
  },
};
