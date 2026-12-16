import { useFocusEffect } from "@react-navigation/native";
import { useCallback } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import { Monitor, Refresh, Smartphone } from "../app/icons";
import { radii, spacing, typography } from "../app/theme";
import { Button, Caption, GroupHeading, Heading, ListRow, Notice, Screen } from "../app/ui";
import { allowsPairing, type DeviceRow, gateMessageKey } from "../features/account/account-view-model";
import { isActionableRequest, isLiveRequest } from "../features/account/directed-pairing";
import type { AccountController } from "../features/account/use-account";
import { ControlCodePanel } from "./AccountSheets";
import { SignOutAction } from "./SignOutAction";
import type { ScreenProps } from "./types";

/*
 * The Devices destination (pairing design 2026-12-15 §3, §5).
 *
 * It lists the account's verified device directory, which is not the list of
 * connectable computers, and it owns the request inbox, the code display and
 * the explicit manual fallback. Nothing here opens a session transport, and
 * nothing issues a code without the user asking for one.
 */

export type DevicesScreenProps = ScreenProps & {
  readonly account: AccountController;
  readonly onOpenSignIn: () => void;
  readonly onOpenRecovery: () => void;
  /** After a grant: the phone never opens a session by itself (§5). */
  readonly onOpenSessions?: () => void;
  readonly onOpenSettings?: () => void;
  /** §5: really reconnect the Host list and re-read its sessions. */
  readonly onCheckConnection?: () => Promise<void>;
};

function statusKey(device: DeviceRow): string {
  if (device.status === "online") return "mobile.account.online";
  if (device.status === "offline") return "mobile.account.offline";
  // §3: no fresh presence is “unknown”, never “offline” or “sharing off”.
  return "mobile.devices.statusUnknown";
}

export function DevicesScreen({ account, t, theme, onOpenSignIn, onOpenRecovery, onOpenSessions, onOpenSettings, onCheckConnection }: DevicesScreenProps) {
  const { view, directed, refreshDirected, leaveCodeSurface } = account;
  const p = theme.palette;
  const gate = view.gate;
  const messageKey = gateMessageKey(gate);
  const pairing = allowsPairing(gate) && account.capabilities?.directedPairing === true;
  const self = view.devices.find((device) => device.isSelf) ?? null;
  const computers = view.devices.filter((device) => !device.isSelf && device.host);
  const others = view.devices.filter((device) => !device.isSelf && !device.host);
  const disabled = account.busy || directed.busy || directed.stale;
  const divider = [styles.section, { borderColor: p.border }];
  // §5: a real reconnect needs this phone's trust and sharing on both sides;
  // `view.hosts` is empty without them, so nothing here may pretend otherwise.
  const canConnect = gate.kind === "ready" && view.sharing.enabled;

  // §5: the controller object is new on every render. Depending on it would
  // re-run the focus effect on each one, refresh in a loop and clear the code.
  useFocusEffect(useCallback(() => {
    void refreshDirected();
    return leaveCodeSurface;
  }, [refreshDirected, leaveCodeSurface]));

  function pair(device: DeviceRow) {
    // §5: the direction is spelled out before anything is sent.
    Alert.alert(t("mobile.devices.pairConfirmTitle"), t("mobile.devices.pairConfirmBody", { label: device.label }), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("mobile.devices.pair"), onPress: () => { void account.startDirectedPairing(device.deviceId); } },
    ], { cancelable: true });
  }

  /**
   * §5: a grant is a hint, not a session. The relay's own record and this
   * phone's trust are re-read first, then the Host list really reconnects and
   * re-reads its sessions — including a second Host that stayed online and was
   * never authorized before, whose row did not change at all. Nothing here
   * opens a session, changes sharing or reports a success of its own.
   */
  async function checkConnection() {
    await refreshDirected();
    if (!canConnect) return;
    await account.refreshTrust?.();
    await onCheckConnection?.();
  }

  function requestRow(request: (typeof directed.requests)[number]) {
    const peer = view.devices.find((device) => device.deviceId === request.hostDeviceId);
    const label = peer?.label ?? request.hostDeviceId.slice(0, 8);
    // This phone is always the controller, so a Host's invitation is incoming.
    const incoming = request.initiator === "host";
    // §5: the relay's phase decides what may be shown and done here, never a
    // local flag — a redeemed `confirming` row is read-only until the Host reports.
    const actionable = isActionableRequest(request);
    const code = actionable && directed.code?.requestId === request.id ? directed.code : null;
    const canAccept = actionable && incoming && request.phase === "waiting";
    const canDecline = actionable && incoming;
    const canCancel = actionable && !incoming;
    return (
      <View key={request.id} style={[styles.request, { backgroundColor: p.surfaceRaised }]}>
        <Text style={[typography.subtitle, { color: p.textPrimary }]}>
          {t(incoming ? "mobile.devices.requestIncoming" : "mobile.devices.requestOutgoing", { label })}
        </Text>
        <Caption theme={theme}>
          {t(`mobile.devices.phase.${request.phase}`)} · {t("mobile.devices.requestExpires", {
            time: new Date(request.expiresAt).toLocaleTimeString(),
          })}
        </Caption>
        {code && (
          <View style={styles.codePanel}>
            <Text accessibilityLabel={code.code.split("").join(" ")} adjustsFontSizeToFit numberOfLines={1}
              style={[styles.code, { color: p.textPrimary }]}>{code.code}</Text>
            <Caption theme={theme}>{t("mobile.devices.codeHint", { label })}</Caption>
          </View>
        )}
        {canAccept && (
          <View style={styles.actions}>
            <Button theme={theme} label={t("mobile.devices.acceptShowCode")} disabled={disabled}
              onPress={() => { void account.respondDirectedPairing(request.id, "accept"); }} />
            <Button theme={theme} variant="secondary" label={t("mobile.devices.decline")} disabled={disabled}
              onPress={() => { void account.respondDirectedPairing(request.id, "decline"); }} />
          </View>
        )}
        {canDecline && !canAccept && (
          // §5: an invitation this phone already accepted can only be declined,
          // which leaves the pair and lets it pair again — also after the
          // background hid the code.
          <Button theme={theme} variant="secondary" label={t("mobile.devices.decline")} disabled={disabled}
            onPress={() => { void account.respondDirectedPairing(request.id, "decline"); }} />
        )}
        {canCancel && (
          // §5: the side that asked may take its own request back.
          <Button theme={theme} variant="secondary" label={t("mobile.devices.cancel")} disabled={disabled}
            onPress={() => { void account.respondDirectedPairing(request.id, "cancel"); }} />
        )}
      </View>
    );
  }

  return (
    <Screen theme={theme}>
      <Heading theme={theme}>{t("mobile.nav.devices")}</Heading>
      {messageKey && gate.kind !== "ready" && gate.kind !== "waitingForDesktop" && (
        <Notice theme={theme} tone={gate.kind === "unusable" || gate.kind === "blocked" ? "danger" : "muted"}>
          {t(messageKey)}
        </Notice>
      )}
      {account.failureKey && <Notice theme={theme} tone="danger">{t(account.failureKey)}</Notice>}
      {account.failureDetail && <Caption theme={theme}>{account.failureDetail}</Caption>}

      <View style={divider}>
        <GroupHeading theme={theme}>{t("mobile.devices.self")}</GroupHeading>
        <ListRow theme={theme} icon={Smartphone}
          title={self?.label || view.deviceLabel || t("mobile.devices.thisPhone")}
          detail={self?.fingerprint || view.ownFingerprint || undefined}
          meta={t(view.signedIn
            ? (gate.kind === "waitingForDesktop" ? "mobile.devices.notTrusted" : "mobile.devices.signedIn")
            : "mobile.devices.signedOut")} />
      </View>

      {!view.signedIn && (
        <View style={styles.actions}>
          <Button theme={theme} label={t("mobile.account.signInAction")} onPress={onOpenSignIn} />
          <Button theme={theme} variant="secondary" label={t("mobile.recovery.title")} onPress={onOpenRecovery} />
        </View>
      )}

      {view.signedIn && (
        <>
          <View style={divider}>
            <GroupHeading theme={theme}>{t("mobile.devices.requests")} · {directed.requests.length}</GroupHeading>
            {directed.stale && <Notice theme={theme}>{t("mobile.devices.stale")}</Notice>}
            {directed.failureKey && <Notice theme={theme} tone="danger">{t(directed.failureKey)}</Notice>}
            {!directed.loaded && !directed.stale && <Caption theme={theme}>{t("mobile.account.starting")}</Caption>}
            {directed.loaded && directed.requests.length === 0 && (
              <Caption theme={theme}>{t("mobile.devices.noRequests")}</Caption>
            )}
            {directed.requests.map(requestRow)}
            <Button theme={theme} variant="secondary" icon={Refresh} label={t("mobile.devices.refresh")}
              disabled={account.busy} onPress={() => { void refreshDirected(); }} />
          </View>

          {directed.granted !== null && gate.kind === "ready" && (
            <View style={divider}>
              <GroupHeading theme={theme}>{t("mobile.devices.granted")}</GroupHeading>
              <Button theme={theme} variant="secondary" icon={Refresh} label={t("mobile.devices.checkConnection")}
                disabled={account.busy} onPress={() => { void checkConnection(); }} />
              {view.sharing.enabled && onOpenSessions !== undefined
                ? <Button theme={theme} label={t("mobile.nav.sessions")} onPress={onOpenSessions} />
                : onOpenSettings !== undefined && (
                  <Button theme={theme} label={t("mobile.devices.enableSharing")} onPress={onOpenSettings} />
                )}
            </View>
          )}

          <View style={divider}>
            <GroupHeading theme={theme}>{t("mobile.devices.computers")} · {computers.length}</GroupHeading>
            {computers.length === 0 && <Caption theme={theme}>{t("mobile.devices.noComputers")}</Caption>}
            {computers.map((device) => {
              const live = directed.requests.some((request) =>
                isLiveRequest(request) && request.hostDeviceId === device.deviceId);
              return (
                <ListRow key={device.deviceId} theme={theme} icon={Monitor} title={device.label}
                  detail={[device.platform, device.fingerprint, t(statusKey(device))].filter(Boolean).join(" · ")}
                  meta={live ? t("mobile.devices.viewRequest") : undefined}
                  onPress={pairing && !live ? () => pair(device) : undefined} />
              );
            })}
            {!pairing && gate.kind !== "unusable" && (
              <Notice theme={theme}>{t("mobile.devices.pairingUnavailable")}</Notice>
            )}
          </View>

          {others.length > 0 && (
            <View style={divider}>
              <GroupHeading theme={theme}>{t("mobile.devices.other")} · {others.length}</GroupHeading>
              {others.map((device) => (
                <ListRow key={device.deviceId} theme={theme} icon={Smartphone} title={device.label}
                  detail={device.platform} meta={t(statusKey(device))} />
              ))}
            </View>
          )}

          {allowsPairing(gate) && (
            <View style={divider}>
              <ControlCodePanel account={account} t={t} theme={theme} />
            </View>
          )}
          <SignOutAction account={account} theme={theme} t={t} disabled={account.busy} />
        </>
      )}
      {gate.kind === "unusable" && (
        <Caption theme={theme}>{t("mobile.devices.unusableHint")}</Caption>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  section: { borderTopWidth: StyleSheet.hairlineWidth, gap: spacing.sm, paddingVertical: spacing.md },
  actions: { gap: spacing.sm },
  request: { gap: spacing.sm, padding: spacing.md, borderRadius: radii.sm },
  codePanel: { alignItems: "center", gap: spacing.xs },
  code: { fontFamily: "monospace", fontWeight: "700", fontSize: 42, textAlign: "center", width: "100%" },
});
