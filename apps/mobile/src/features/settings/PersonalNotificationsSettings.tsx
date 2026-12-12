import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState, useSyncExternalStore } from "react";
import { Linking } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { environmentCatalog } from "../../connection/catalog";
import { runtime } from "../../lib/runtime";
import { useEnvironmentsWithScope } from "../../state/session";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import {
  personalEnvironment,
  personalNotificationAvailability,
  personalStatus,
  setPersonalNotifications,
  subscribePersonalStatus,
} from "../agent-awareness/personalNotifications";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

export function PersonalNotificationsSettings() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { savedConnectionsById, isLoadingSavedConnection } = useSavedRemoteConnections();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const connections = Object.values(savedConnectionsById);
  const readable = useEnvironmentsWithScope(connections, AuthOrchestrationReadScope);
  const operable = useEnvironmentsWithScope(connections, AuthOrchestrationOperateScope);
  const selected = useSyncExternalStore(subscribePersonalStatus, personalEnvironment);
  const status = useSyncExternalStore(subscribePersonalStatus, personalStatus);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);

  const statusLabels = {
    connecting: gt`Connecting…`,
    connected: gt`Connected`,
    offline: gt`Connection lost. Reconnecting…`,
    unavailable: gt`Check that notifications are running on the computer.`,
    blocked: gt`Check notification and background permissions.`,
    signerBlocked: gt`Cannot access the signing key. Unlock your phone and reopen the app.`,
    stopped: gt`Disconnected`,
    invalid: gt`Access expired. Reconnect and enable notifications again.`,
  };

  const updateSetting = async (id: EnvironmentId, enabled: boolean) => {
    try {
      if (enabled) {
        const permission = await runtime.runPromise(requestAgentNotificationPermission);
        if (permission.type !== "granted") {
          Dialog.alert(
            gt`Notification permission needed`,
            gt`Allow notifications in Android Settings and try again.`,
            [
              { text: gt`Cancel`, style: "cancel" },
              { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
            ],
          );
          return;
        }
      }
      if (!(await setPersonalNotifications(id, enabled))) {
        Dialog.alert(
          gt`Notifications unavailable`,
          gt`Check the connection and Android notification settings.`,
        );
      }
    } catch {
      Dialog.alert(
        gt`Could not update notifications`,
        gt`Check the connection and Android notification settings.`,
      );
    }
  };

  const toggle = (id: EnvironmentId, enabled: boolean) => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    void updateSetting(id, enabled).finally(() => {
      saving.current = false;
      setBusy(false);
    });
  };

  const rows = connections.map((connection) => {
    const id = connection.environmentId;
    const checked = selected === id;
    const entry = catalog.entries.get(id);
    const availability = personalNotificationAvailability(
      connection,
      entry?.enabled === true && entry.unsupportedReason === undefined,
    );
    const permitted = readable.has(id) && operable.has(id);
    const environment = connection.environmentLabel || connection.displayUrl;
    let subtitle = connection.displayUrl;
    if (checked) subtitle = statusLabels[status];
    else if (entry?.unsupportedReason !== undefined)
      subtitle = gt`Not available on this environment`;
    else if (availability === "disabled") subtitle = gt`${{ environment }} is switched off`;
    else if (availability === "waiting") subtitle = gt`Waiting for connection…`;
    else if (availability === "http") subtitle = gt`Using HTTP. Switch to HTTPS in Environments.`;
    else if (availability === "directRequired") subtitle = gt`Connect directly over HTTPS first.`;
    else if (!permitted) subtitle = gt`Connect with permission to read and operate threads.`;
    else if (selected !== null) subtitle = gt`Turn off the other connection first.`;
    return (
      <SettingsSwitchRow
        key={id}
        icon="desktopcomputer"
        label={environment}
        value={checked}
        subtitle={subtitle}
        disabled={
          busy || (!checked && (selected !== null || availability !== "ready" || !permitted))
        }
        onValueChange={(enabled) => toggle(id, enabled)}
      />
    );
  });

  return (
    <SettingsScreen title={gt`Notifications`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          title={gt`Direct notifications`}
          footer={gt`Keep one computer connected in the background and show inbox counts in an ongoing notification. Force stopping the app interrupts delivery.`}
        >
          {rows.length ? (
            rows
          ) : (
            <SettingsRow
              icon="desktopcomputer"
              label={isLoadingSavedConnection ? gt`Checking` : gt`Pair a computer`}
              target="SettingsEnvironments"
              disabled={isLoadingSavedConnection}
            />
          )}
        </SettingsSection>
        <SettingsSection
          footer={gt`On Xiaomi, allow background autostart and set battery use to No restrictions.`}
        >
          <SettingsRow
            icon="bell.badge"
            label={gt`Open Android Settings`}
            value={status === "invalid" ? statusLabels.invalid : undefined}
            onPress={() => void Linking.openSettings()}
          />
        </SettingsSection>
      </ScreenScrollView>
    </SettingsScreen>
  );
}
