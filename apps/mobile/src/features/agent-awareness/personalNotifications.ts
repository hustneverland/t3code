import { type EnvironmentId } from "@t3tools/contracts";
import { requireOptionalNativeModule } from "expo";
import { applicationId } from "expo-application";
import Constants from "expo-constants";
import { Platform } from "react-native";
import { environmentCatalog } from "../../connection/catalog";
import { isAppActive, subscribeAppActive } from "../../lib/appState";
import type { SavedRemoteConnection } from "../../lib/connection";
import { appAtomRegistry } from "../../state/atom-registry";
import { savedConnectionsByIdAtom } from "../../state/use-remote-environment-registry";
import { hasCloudPublicConfig } from "../cloud/publicConfig";

interface PersonalNotifications {
  personalEnvironment(): EnvironmentId | null;
  personalStatus():
    | "connecting"
    | "connected"
    | "stopped"
    | "blocked"
    | "signerBlocked"
    | "invalid"
    | "unavailable"
    | "offline";
  addListener(event: "personalStatusChanged", listener: () => void): { remove(): void };
  configurePersonal(
    environmentId: EnvironmentId,
    baseUrl: string,
    token: string,
    scheme: string,
    enable: boolean,
    dpop: boolean,
  ): Promise<boolean>;
  clearPersonal(environmentId: EnvironmentId): Promise<void>;
}

const native =
  Platform.OS === "android" &&
  applicationId === "io.github.hustneverland.t3code" &&
  !hasCloudPublicConfig()
    ? requireOptionalNativeModule<PersonalNotifications>("T3AgentNotifications")
    : null;
export const supportsPersonalNotifications = typeof native?.configurePersonal === "function";

export function personalEnvironment() {
  return native?.personalEnvironment?.() ?? null;
}

export function personalStatus() {
  return native?.personalStatus?.() ?? "stopped";
}

export function subscribePersonalStatus(onChange: () => void) {
  const subscription = native?.addListener("personalStatusChanged", onChange);
  return () => subscription?.remove();
}

function directToken(connection: SavedRemoteConnection) {
  if (connection.relayManaged) return null;
  if (connection.authenticationMethod === "dpop") return connection.dpopAccessToken;
  return connection.authenticationMethod === "bearer" ? connection.bearerToken : null;
}

export function personalNotificationAvailability(
  connection: SavedRemoteConnection | undefined,
  enabled: boolean,
) {
  if (!enabled) return "disabled";
  if (!connection) return "waiting";
  if (connection.relayManaged) return "directRequired";
  try {
    const url = new URL(connection.httpBaseUrl);
    if (url.protocol === "http:") return "http";
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      return "directRequired";
    }
  } catch {
    return "directRequired";
  }
  return directToken(connection) ? "ready" : "waiting";
}

export function canReceivePersonalNotifications(connection: SavedRemoteConnection | undefined) {
  return personalNotificationAvailability(connection, true) === "ready";
}

function enabledConnection(environmentId: EnvironmentId) {
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return undefined;
  const entry = catalog.entries.get(environmentId);
  if (!entry?.enabled || entry.unsupportedReason !== undefined) return null;
  return appAtomRegistry.get(savedConnectionsByIdAtom)[environmentId];
}

async function configurePersonal(environmentId: EnvironmentId, enable: boolean) {
  const connection = enabledConnection(environmentId);
  if (!native || !connection || !canReceivePersonalNotifications(connection)) return false;
  const token = directToken(connection);
  if (!token) return false;
  const scheme = Constants.expoConfig?.scheme;
  return native.configurePersonal(
    environmentId,
    new URL(connection.httpBaseUrl).href.replace(/\/$/, ""),
    token,
    (Array.isArray(scheme) ? scheme[0] : scheme) ?? "t3code",
    enable,
    connection.authenticationMethod === "dpop",
  );
}

export async function setPersonalNotifications(environmentId: EnvironmentId, enabled: boolean) {
  if (!enabled) {
    await native?.clearPersonal(environmentId);
    return true;
  }
  const started = await configurePersonal(environmentId, true);
  // Removing a pairing can race the permission dialog or the keystore operation.
  if (started && enabledConnection(environmentId) === null) {
    await native?.clearPersonal(environmentId);
    return false;
  }
  return started;
}

export function installPersonalNotifications() {
  if (!supportsPersonalNotifications) return () => {};
  const refresh = async () => {
    const selected = personalEnvironment();
    if (selected === null) return;
    const connection = enabledConnection(selected);
    if (
      connection === null ||
      connection?.relayManaged ||
      (connection && directToken(connection) && !canReceivePersonalNotifications(connection))
    ) {
      await native?.clearPersonal(selected);
    } else if (isAppActive() && canReceivePersonalNotifications(connection)) {
      // A reconnect may replace the access token. A temporarily unprepared connection is still paired.
      await configurePersonal(selected, false);
    }
  };
  const update = () => {
    void refresh().catch(() => console.warn("Could not refresh personal notifications."));
  };
  const unsubscribeCatalog = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, update);
  const unsubscribeConnections = appAtomRegistry.subscribe(savedConnectionsByIdAtom, update, {
    immediate: true,
  });
  const unsubscribeActive = subscribeAppActive(update);
  return () => {
    unsubscribeCatalog();
    unsubscribeConnections();
    unsubscribeActive();
  };
}
