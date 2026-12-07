import readline from "node:readline";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const scenario = process.env.CRASH_SCENARIO ?? "crash-once";
const traceFile = process.env.TRACE_FILE;
const countFile = process.env.COUNT_FILE;
const pidFile = process.env.PID_FILE;

let launchNum = 0;

const recordSessionLaunch = () => {
  if (countFile) {
    try {
      launchNum = Number(readFileSync(countFile, "utf8").trim()) + 1;
    } catch {
      launchNum = 1;
    }
    writeFileSync(countFile, String(launchNum));
  } else {
    launchNum += 1;
  }
  if (pidFile) appendFileSync(pidFile, `${process.pid}\n`);
};

const trace = (entry) => {
  if (traceFile) appendFileSync(traceFile, JSON.stringify({ launch: launchNum, ...entry }) + "\n");
};

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const update = (u) => send({ method: "session/update", params: { sessionId: "native-1", update: u } });
const text = (t, thought = false) =>
  update({
    sessionUpdate: thought ? "agent_thought_chunk" : "agent_message_chunk",
    content: { type: "text", text: t },
  });
const tool = (extra) =>
  update({
    sessionUpdate: "tool_call",
    toolCallId: `tool-${launchNum}`,
    title: "run_command",
    kind: "execute",
    rawInput: {},
    status: "completed",
    ...extra,
  });

let currentMode = "default";
let currentModel = "model-a";
let feedback = "off";
let approvalTimer;

const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: currentModel,
    options: [
      { value: "model-a", name: "Model A" },
      { value: "model-b", name: "Model B" },
    ],
  },
  ...(scenario === "crash-keep-config" && currentModel === "model-a" ? [{
    id: "thinking", name: "Thinking", category: "thought_level", type: "select",
    currentValue: "high", options: [{ value: "high", name: "High" }],
  }] : []),
  ...(scenario === "crash-keep-config" ? [{
    id: "feedback", name: "Feedback", type: "select", currentValue: feedback,
    options: [{ value: "off", name: "Off" }, { value: "on", name: "On" }],
  }] : []),
];

const modes = () => ({
  currentModeId: currentMode,
  availableModes: [
    { id: "default", name: "Default" },
    { id: "plan", name: "Plan" },
  ],
});

const delayReopenMs = Number(process.env.DELAY_REOPEN_MS ?? "0");

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  const reply = (result) => send({ id: m.id, result });

  if (m.id === "approval" && !m.method) {
    clearTimeout(approvalTimer);
    trace({ method: "approval/result", outcome: m.result?.outcome?.outcome });
    process.exit(1);
  }

  if (m.method === "initialize") {
    reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    return;
  }

  if (m.method === "session/new" || m.method === "session/load") {
    recordSessionLaunch();
    trace({
      method: m.method,
      sessionId: m.params?.sessionId,
      mcpServers: (m.params?.mcpServers ?? []).map((s) => s.name),
    });

    const finishOpen = () => {
      if (scenario === "crash-reopen-fail" && m.method === "session/load" && launchNum >= 2) {
        process.exit(1);
      }
      if (m.method === "session/load") {
        // Replay prior history updates before replying to session/load (mirrors agy >= 1.5.15).
        update({
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "REPLAYED_HISTORY_USER" },
        });
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "REPLAYED_HISTORY_ASSISTANT" },
        });
      }
      reply(
        m.method === "session/new"
          ? { sessionId: "native-1", modes: modes(), configOptions: configOptions() }
          : { modes: modes(), configOptions: configOptions() },
      );
      update({ sessionUpdate: "available_commands_update", availableCommands: [] });
      if (scenario === "crash-idle" && launchNum === 1) {
        setTimeout(() => process.exit(1), 40);
      }
    };

    if (m.method === "session/load" && launchNum >= 2 && delayReopenMs > 0) {
      setTimeout(finishOpen, delayReopenMs);
    } else {
      finishOpen();
    }
    return;
  }

  if (m.method === "session/set_mode") {
    currentMode = m.params?.modeId ?? currentMode;
    trace({ method: m.method, modeId: currentMode });
    reply({});
    return;
  }

  if (m.method === "session/set_config_option") {
    if (m.params?.configId === "model" && typeof m.params?.value === "string") {
      currentModel = m.params.value;
    }
    if (m.params?.configId === "feedback") feedback = m.params.value;
    trace({ method: m.method, configId: m.params?.configId, value: m.params?.value });
    reply({ configOptions: configOptions() });
    return;
  }

  if (m.method === "session/close") {
    trace({ method: m.method });
    reply({});
    return;
  }

  if (m.method === "session/prompt") {
    const promptText = m.params?.prompt?.[0]?.text ?? "";
    trace({ method: m.method, text: promptText, mode: currentMode, model: currentModel, feedback });

    if (scenario === "crash-at-approval" && !promptText.startsWith("[System Auto-Recovery]")) {
      send({ id: "approval", method: "session/request_permission", params: {
        sessionId: "native-1",
        toolCall: { toolCallId: "approval-tool", title: "Approve test action", status: "pending", rawInput: {} },
        options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
      } });
      approvalTimer = setTimeout(() => process.exit(1), Number(process.env.APPROVAL_TIMEOUT_MS ?? "600"));
      return;
    }

    if (scenario === "auth-error") {
      process.stdout.write("Open the following link to authenticate: https://accounts.google.com/o/oauth2/auth\n", () => {
        process.exit(1);
      });
      return;
    }

    if (scenario === "protocol-error") {
      process.stdout.write("NOT_JSON_RPC_DATA\n", () => {
        process.exit(1);
      });
      return;
    }

    const shouldCrash =
      (scenario === "crash-once" && launchNum === 1) ||
      (scenario === "crash-new-session" && launchNum === 1) ||
      (scenario === "crash-keep-config" && launchNum === 1) ||
      (scenario === "crash-reopen-fail" && launchNum === 1) ||
      (scenario === "crash-twice-recover" && launchNum <= 2) ||
      (scenario === "crash-exhaust") ||
      (scenario === "crash-disabled" && launchNum === 1) ||
      (scenario === "crash-user-stop" && launchNum === 1) ||
      (scenario === "crash-user-prompt" && launchNum === 1) ||
      (scenario === "crash-disable-live" && launchNum === 1) ||
      (scenario === "crash-host-close" && launchNum === 1);

    if (shouldCrash) {
      tool({ name: "run_command", rawOutput: { exit_code: 0, output: "PRIVATE_TOOL_OUTPUT" } });
      setTimeout(() => {
        process.exit(1);
      }, 25);
      return;
    }

    text(`RECOVERED_ON_LAUNCH_${launchNum}:${promptText.startsWith("USER_TAKEOVER") ? "USER_TAKEOVER" : "AUTO"}`);
    reply({ stopReason: "end_turn" });
  }
});
