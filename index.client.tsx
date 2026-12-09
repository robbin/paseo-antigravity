import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AccountsSettingsScreen } from "./client/accounts-screen";
import { messages } from "./client/messages";
import { PluginSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "stall-recovery",
    title: messages.message("screenTitle"),
    icon: "SlidersHorizontal",
    Component: PluginSettingsScreen,
  });
  const removeAccounts = client.addSettingsScreen({
    id: "accounts",
    title: messages.message("accountsScreenTitle"),
    icon: "UserRound",
    Component: AccountsSettingsScreen,
  });

  return () => {
    removeSettings();
    removeAccounts();
  };
}
