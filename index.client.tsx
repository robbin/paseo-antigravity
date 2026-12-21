import type { PluginAgentPanelProps, PluginClientContext } from "@getpaseo/plugin/client";
import { messages } from "./client/messages";
import { PluginSettingsScreen } from "./client/settings-screen";
import { createSwarmBoardPanel } from "./client/swarm-board-panel";
import { createSwarmPillItem } from "./client/swarm-pill";
import { swarmWatch } from "./shared/swarm";

const SwarmBoardPanelContent = createSwarmBoardPanel({
  contract: swarmWatch,
  mapInput: ({ agentId }) => ({ agentId: agentId ?? "" }),
});

function SwarmBoardPanel(props: PluginAgentPanelProps) {
  return <SwarmBoardPanelContent {...props} />;
}

const SwarmPillItem = createSwarmPillItem({
  contract: swarmWatch,
  panelId: "swarm-board",
  mapInput: ({ agentId }) => ({ agentId: agentId ?? "" }),
});

type ClientWithComposerPillItem = PluginClientContext & {
  addComposerPillItem?: (contribution: {
    id: string;
    title: ReturnType<typeof messages.message>;
    Component: typeof SwarmPillItem;
  }) => () => void | Promise<void>;
};

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void | Promise<void>> = [];
  cleanups.push(
    client.addSettingsScreen({
      id: "stall-recovery",
      title: messages.message("screenTitle"),
      icon: "SlidersHorizontal",
      Component: PluginSettingsScreen,
    }),
  );
  cleanups.push(
    client.addAgentPanel({
      id: "swarm-board",
      title: messages.message("swarmPanelTitle"),
      icon: "Network",
      locations: ["workspace", "explorer"],
      Component: SwarmBoardPanel,
    }),
  );
  const addComposerPillItem = (client as ClientWithComposerPillItem).addComposerPillItem;
  if (typeof addComposerPillItem === "function") {
    cleanups.push(
      addComposerPillItem.call(client, {
        id: "swarm-status",
        title: messages.message("swarmPillLabel"),
        Component: SwarmPillItem,
      }),
    );
  }

  return async () => {
    for (const cleanup of cleanups) await cleanup();
  };
}
