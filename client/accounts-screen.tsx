import {
  type PluginSurfaceProps,
  useRpc,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  DEFAULT_ACCOUNT_ID,
  accountsAdd,
  accountsList,
  accountsRemove,
  accountsSetActive,
  accountsSignIn,
  type Account,
} from "../shared/accounts";
import { messages } from "./messages";

interface AccountsData {
  active: string;
  accounts: Account[];
  multiAccount: boolean;
}

interface SignInNotice {
  id: string;
  name: string;
  launched: boolean;
  host: string;
  command: string;
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.length > 0) return error;
  return "Unknown error.";
}

export function AccountsSettingsScreen({ theme, layout, host }: PluginSurfaceProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();

  const listAccounts = useRpc(accountsList);
  const setActiveAccount = useRpc(accountsSetActive);
  const addAccount = useRpc(accountsAdd);
  const removeAccount = useRpc(accountsRemove);
  const signInAccount = useRpc(accountsSignIn);

  const inputRef = useRef<SettingsInputHandle>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [data, setData] = useState<AccountsData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [signInNotice, setSignInNotice] = useState<SignInNotice | null>(null);

  const load = async (): Promise<boolean> => {
    const seq = ++loadSeqRef.current;
    setLoadError(null);
    try {
      const next = await listAccounts({});
      if (!mountedRef.current || seq !== loadSeqRef.current) return false;
      setData(next);
      setStatus("ready");
      return true;
    } catch (error) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return false;
      setLoadError(errorText(error));
      setStatus("error");
      return false;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    setStatus("loading");
    setData(null);
    setActionError(null);
    setDraftError(null);
    setConfirmRemoveId(null);
    setSignInNotice(null);
    void load();
    return () => {
      mountedRef.current = false;
      loadSeqRef.current++;
    };
  }, [host.id]);

  const styles = useMemo(
    () => ({
      root: {
        gap: layout.compact ? 16 : 24,
      },
      sectionGap: {
        gap: layout.compact ? 12 : 16,
      },
      actionsRow: {
        flexDirection: (layout.compact ? "column" : "row") as "column" | "row",
        gap: 8,
        marginTop: 8,
        flexWrap: "wrap" as const,
      },
      inlineActions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        marginTop: 8,
      },
      activeBadge: {
        borderWidth: 1,
        borderColor: theme.colors.accent,
        borderRadius: 999,
        paddingHorizontal: 10,
        paddingVertical: 4,
      },
      activeBadgeText: {
        color: theme.colors.accent,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      primaryButton: {
        backgroundColor: theme.colors.accent,
        paddingHorizontal: 14,
        paddingVertical: 9,
        borderRadius: 8,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      primaryButtonDisabled: {
        backgroundColor: theme.colors.surface2,
        paddingHorizontal: 14,
        paddingVertical: 9,
        borderRadius: 8,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      primaryButtonText: {
        color: theme.colors.accentForeground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      primaryButtonDisabledText: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      secondaryButton: {
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 8,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      secondaryButtonText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "500" as const,
      },
      dangerButton: {
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 8,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      dangerButtonText: {
        color: theme.colors.statusDanger,
        fontSize: 13,
        fontWeight: "500" as const,
      },
      confirmBox: {
        marginTop: 10,
        padding: 10,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        borderRadius: 8,
        backgroundColor: theme.colors.surface0,
        gap: 8,
      },
      confirmText: {
        color: theme.colors.foreground,
        fontSize: 13,
        lineHeight: 18,
      },
      commandText: {
        marginTop: 8,
        padding: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 6,
        backgroundColor: theme.colors.surface0,
        color: theme.colors.foreground,
        fontFamily: layout.platform === "ios" ? "Courier" : "monospace",
        fontSize: 12,
      },
      errorBanner: {
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        borderRadius: 10,
        padding: layout.compact ? 12 : 14,
        gap: 6,
      },
      errorBannerTitle: {
        color: theme.colors.statusDanger,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      errorBannerBody: {
        color: theme.colors.foreground,
        fontSize: 13,
      },
      footerText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 18,
      },
    }),
    [theme, layout.compact, layout.platform],
  );

  const busy = busyKey !== null;

  const handleUseAccount = async (account: Account) => {
    setActionError(null);
    setBusyKey(`use:${account.id}`);
    try {
      await setActiveAccount({ id: account.id });
      const refreshed = await load();
      if (!mountedRef.current || !refreshed) return;
      toast.show(t("accountsSwitchedToast", { name: account.name }), { variant: "success" });
    } catch (error) {
      if (mountedRef.current) setActionError(errorText(error));
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const handleSignIn = async (account: Account) => {
    setActionError(null);
    setBusyKey(`signin:${account.id}`);
    try {
      const result = await signInAccount({ id: account.id });
      if (!mountedRef.current) return;
      setSignInNotice({ id: account.id, name: account.name, ...result });
    } catch (error) {
      if (mountedRef.current) setActionError(errorText(error));
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const handleRemoveAccount = async (account: Account) => {
    setActionError(null);
    setBusyKey(`remove:${account.id}`);
    try {
      await removeAccount({ id: account.id });
      if (!mountedRef.current) return;
      setConfirmRemoveId(null);
      setSignInNotice((current) => (current?.id === account.id ? null : current));
      const refreshed = await load();
      if (!mountedRef.current || !refreshed) return;
      toast.show(t("accountsRemovedToast", { name: account.name }), { variant: "info" });
    } catch (error) {
      if (mountedRef.current) setActionError(errorText(error));
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const handleAddAccount = async () => {
    const trimmed = draftName.trim();
    if (!trimmed) {
      setDraftError(t("accountsNameRequired"));
      return;
    }
    setDraftError(null);
    setActionError(null);
    setBusyKey("add");
    try {
      const created = await addAccount({ name: trimmed });
      if (!mountedRef.current) return;
      setDraftName("");
      inputRef.current?.replaceText("");
      const refreshed = await load();
      if (!mountedRef.current) return;
      if (refreshed) {
        toast.show(t("accountsAddedToast", { name: created.name }), { variant: "success" });
      }
      try {
        const result = await signInAccount({ id: created.id });
        if (mountedRef.current) {
          setSignInNotice({ id: created.id, name: created.name, ...result });
        }
      } catch (signInError) {
        if (mountedRef.current) {
          setActionError(
            t("accountsCreatedSignInError", {
              name: created.name,
              error: errorText(signInError),
            }),
          );
        }
      }
    } catch (error) {
      if (mountedRef.current) setActionError(errorText(error));
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const handleCopyCommand = async () => {
    if (!signInNotice) return;
    try {
      await copyText(signInNotice.command);
      if (!mountedRef.current) return;
      setActionError(null);
      toast.show(t("accountsCopiedToast"), { variant: "success" });
    } catch {
      if (!mountedRef.current) return;
      setActionError(t("accountsCopyError"));
    }
  };

  if (status === "loading") {
    return (
      <SettingsSection title={t("accountsSectionTitle")}>
        <Loading />
      </SettingsSection>
    );
  }

  if (status === "error" || !data) {
    return (
      <SettingsSection title={t("accountsSectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("accountsLoadErrorTitle")}
            hint={loadError ?? undefined}
            actionLabel={t("reloadButton")}
            disabled={busy}
            onPress={() => void load()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const canAdd = !busy && draftName.trim().length > 0;

  return (
    <View style={styles.root}>
      <View style={styles.sectionGap}>
        <SettingsSection title={t("accountsSectionTitle")}>
          <SettingsCard>
            {data.accounts.map((account) => {
              const isActive = account.id === data.active;
              const isDefault = account.id === DEFAULT_ACCOUNT_ID;
              const confirming = confirmRemoveId === account.id;
              return (
                <SettingsRow
                  key={account.id}
                  label={account.name}
                  hint={isDefault ? t("accountsDefaultHint") : t("accountsShadowHint")}
                >
                  <View style={styles.inlineActions}>
                    {isActive ? (
                      <View style={styles.activeBadge}>
                        <Text accessibilityLanguage={locale} style={styles.activeBadgeText}>
                          {t("accountsActiveBadge")}
                        </Text>
                      </View>
                    ) : (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ disabled: busy }}
                        disabled={busy}
                        onPress={() => void handleUseAccount(account)}
                        style={styles.secondaryButton}
                      >
                        <Text accessibilityLanguage={locale} style={styles.secondaryButtonText}>
                          {busyKey === `use:${account.id}`
                            ? t("accountsUsingButton")
                            : t("accountsUseButton")}
                        </Text>
                      </Pressable>
                    )}
                    {isDefault ? null : (
                      <>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ disabled: busy }}
                          disabled={busy}
                          onPress={() => void handleSignIn(account)}
                          style={styles.secondaryButton}
                        >
                          <Text accessibilityLanguage={locale} style={styles.secondaryButtonText}>
                            {busyKey === `signin:${account.id}`
                              ? t("accountsSigningInButton")
                              : t("accountsSignInButton")}
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ disabled: busy }}
                          disabled={busy}
                          onPress={() => setConfirmRemoveId(account.id)}
                          style={styles.dangerButton}
                        >
                          <Text accessibilityLanguage={locale} style={styles.dangerButtonText}>
                            {t("accountsRemoveButton")}
                          </Text>
                        </Pressable>
                      </>
                    )}
                  </View>
                  {confirming ? (
                    <View style={styles.confirmBox}>
                      <Text accessibilityLanguage={locale} style={styles.confirmText}>
                        {t("accountsRemoveConfirm", { name: account.name })}
                      </Text>
                      <View style={styles.inlineActions}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ disabled: busy }}
                          disabled={busy}
                          onPress={() => void handleRemoveAccount(account)}
                          style={styles.dangerButton}
                        >
                          <Text accessibilityLanguage={locale} style={styles.dangerButtonText}>
                            {busyKey === `remove:${account.id}`
                              ? t("accountsRemovingButton")
                              : t("accountsRemoveConfirmButton")}
                          </Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ disabled: busy }}
                          disabled={busy}
                          onPress={() => setConfirmRemoveId(null)}
                          style={styles.secondaryButton}
                        >
                          <Text accessibilityLanguage={locale} style={styles.secondaryButtonText}>
                            {t("accountsCancelButton")}
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : null}
                </SettingsRow>
              );
            })}
          </SettingsCard>
        </SettingsSection>

        <Text accessibilityLanguage={locale} style={styles.footerText}>
          {t("accountsIntro")}
        </Text>
      </View>

      {signInNotice ? (
        <SettingsSection
          title={
            signInNotice.launched
              ? t("accountsSignInLaunchedTitle", { host: signInNotice.host })
              : t("accountsSignInManualTitle", { host: signInNotice.host })
          }
        >
          <SettingsCard>
            <SettingsRow
              label={signInNotice.name}
              hint={
                signInNotice.launched
                  ? t("accountsSignInLaunchedHint")
                  : t("accountsSignInManualHint")
              }
            >
              <Text selectable style={styles.commandText}>
                {signInNotice.command}
              </Text>
              <View style={styles.actionsRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void handleCopyCommand()}
                  style={styles.primaryButton}
                >
                  <Text accessibilityLanguage={locale} style={styles.primaryButtonText}>
                    {t("accountsCopyCommandButton")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setSignInNotice(null)}
                  style={styles.secondaryButton}
                >
                  <Text accessibilityLanguage={locale} style={styles.secondaryButtonText}>
                    {t("accountsDismissButton")}
                  </Text>
                </Pressable>
              </View>
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <View style={styles.sectionGap}>
        <SettingsSection title={t("accountsAddSectionTitle")}>
          <SettingsCard>
            {data.multiAccount ? (
              <>
                <SettingsInput
                  ref={inputRef}
                  label={t("accountsAddLabel")}
                  hint={t("accountsAddHint")}
                  initialValue=""
                  placeholder={t("accountsAddPlaceholder")}
                  error={draftError}
                  disabled={busy}
                  onChangeText={(next) => {
                    setDraftName(next);
                    setDraftError(null);
                  }}
                />
                <SettingsRow
                  label={t("accountsAddActionLabel")}
                  hint={t("accountsAddActionHint")}
                >
                  <View style={styles.actionsRow}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ disabled: !canAdd }}
                      disabled={!canAdd}
                      onPress={() => void handleAddAccount()}
                      style={canAdd ? styles.primaryButton : styles.primaryButtonDisabled}
                    >
                      <Text
                        accessibilityLanguage={locale}
                        style={canAdd ? styles.primaryButtonText : styles.primaryButtonDisabledText}
                      >
                        {busyKey === "add" ? t("accountsAddingButton") : t("accountsAddButton")}
                      </Text>
                    </Pressable>
                  </View>
                </SettingsRow>
              </>
            ) : (
              <SettingsRow
                label={t("accountsWindowsUnsupportedTitle")}
                hint={t("accountsWindowsUnsupportedHint")}
              />
            )}
          </SettingsCard>
        </SettingsSection>

        {actionError ? (
          <View style={styles.errorBanner}>
            <Text accessibilityLanguage={locale} style={styles.errorBannerTitle}>
              {t("accountsActionErrorTitle")}
            </Text>
            <Text accessibilityLanguage={locale} style={styles.errorBannerBody}>
              {actionError}
            </Text>
          </View>
        ) : null}

        <Text accessibilityLanguage={locale} style={styles.footerText}>
          {t("accountsFooterNote")}
        </Text>
      </View>
    </View>
  );
}
