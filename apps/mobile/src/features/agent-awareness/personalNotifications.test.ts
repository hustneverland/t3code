import { EnvironmentId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { SavedRemoteConnection } from "../../lib/connection";
import {
  canReceivePersonalNotifications,
  installPersonalNotifications,
  personalNotificationAvailability,
  setPersonalNotifications,
} from "./personalNotifications";

const state = vi.hoisted(() => ({
  selected: null as string | null,
  ready: true,
  enabled: true,
  connection: undefined as SavedRemoteConnection | undefined,
  update: () => {},
  configure: vi.fn(async (..._args: unknown[]) => true),
  clear: vi.fn(async (_id: string) => {}),
}));
vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    personalEnvironment: () => state.selected,
    configurePersonal: state.configure,
    clearPersonal: state.clear,
  }),
}));
vi.mock("expo-application", () => ({ applicationId: "io.github.hustneverland.t3code" }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { scheme: "t3code" } } }));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));
vi.mock("../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: "catalog" },
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  savedConnectionsByIdAtom: "saved",
}));
vi.mock("../../lib/appState", () => ({
  isAppActive: () => true,
  subscribeAppActive: () => () => {},
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: string) =>
      atom === "catalog"
        ? { isReady: state.ready, entries: new Map([["mac", { enabled: state.enabled }]]) }
        : { mac: state.connection },
    subscribe: (_atom: string, update: () => void, options?: { immediate?: boolean }) => {
      state.update = update;
      if (options?.immediate) update();
      return () => {};
    },
  },
}));

const id = EnvironmentId.make("mac");
const connection: SavedRemoteConnection = {
  environmentId: id,
  environmentLabel: "Mac",
  httpBaseUrl: "https://example.test:18444",
  displayUrl: "https://example.test:18444",
  pairingUrl: "",
  wsBaseUrl: "wss://example.test:18444",
  authenticationMethod: "bearer",
  bearerToken: "test-only",
};

beforeEach(() => {
  state.selected = null;
  state.enabled = true;
  state.ready = true;
  state.connection = connection;
  vi.clearAllMocks();
});

describe("direct notifications", () => {
  it("distinguishes switched-off computers from HTTP routes and pending credentials", () => {
    const http = { ...connection, httpBaseUrl: "http://example.test:3773/" };
    expect(personalNotificationAvailability(connection, false)).toBe("disabled");
    expect(personalNotificationAvailability(http, false)).toBe("disabled");
    expect(personalNotificationAvailability(http, true)).toBe("http");
    expect(personalNotificationAvailability({ ...connection, bearerToken: null }, true)).toBe(
      "waiting",
    );
    expect(personalNotificationAvailability({ ...connection, relayManaged: true }, true)).toBe(
      "directRequired",
    );
    expect(personalNotificationAvailability(connection, true)).toBe("ready");
  });

  it.each([
    { httpBaseUrl: "http://example.test" },
    { httpBaseUrl: "https://name@example.test" },
    { httpBaseUrl: "https://example.test?origin=mac" },
    { httpBaseUrl: "https://example.test/#fragment" },
    { httpBaseUrl: "bad" },
    { bearerToken: null },
    { relayManaged: true as const },
    { authenticationMethod: "dpop" as const },
  ])("rejects unsupported connections %o", (change) => {
    expect(canReceivePersonalNotifications({ ...connection, ...change })).toBe(false);
  });

  it("only starts a paired environment after an explicit opt-in", async () => {
    const dispose = installPersonalNotifications();
    expect(state.configure).not.toHaveBeenCalled();
    expect(await setPersonalNotifications(EnvironmentId.make("other"), true)).toBe(false);
    expect(await setPersonalNotifications(id, true)).toBe(true);
    expect(state.configure).toHaveBeenCalledExactlyOnceWith(
      id,
      connection.httpBaseUrl,
      "test-only",
      "t3code",
      true,
      false,
    );
    await setPersonalNotifications(id, false);
    expect(state.clear).toHaveBeenCalledWith(id);
    dispose();
  });

  it("does not forget opt-in before the catalog loads or while credentials are preparing", () => {
    state.ready = false;
    state.selected = id;
    const dispose = installPersonalNotifications();
    state.ready = true;
    state.connection = { ...connection, bearerToken: null };
    state.update();
    expect(state.clear).not.toHaveBeenCalled();
    expect(state.configure).not.toHaveBeenCalled();
    state.connection = { ...connection, bearerToken: "rotated" };
    state.update();
    expect(state.configure).toHaveBeenCalledExactlyOnceWith(
      id,
      connection.httpBaseUrl,
      "rotated",
      "t3code",
      false,
      false,
    );
    state.enabled = false;
    state.update();
    expect(state.clear).toHaveBeenCalledWith(id);
    dispose();
  });

  it("clears a pairing removed during keystore registration", async () => {
    state.configure.mockImplementationOnce(async () => {
      state.enabled = false;
      return true;
    });
    expect(await setPersonalNotifications(id, true)).toBe(false);
    expect(state.clear).toHaveBeenCalledExactlyOnceWith(id);
  });

  it("uses a direct key-bound session without ever downgrading it to bearer", async () => {
    state.connection = {
      ...connection,
      authenticationMethod: "dpop",
      bearerToken: null,
      dpopAccessToken: "bound",
    };
    expect(await setPersonalNotifications(id, true)).toBe(true);
    expect(state.configure).toHaveBeenCalledExactlyOnceWith(
      id,
      connection.httpBaseUrl,
      "bound",
      "t3code",
      true,
      true,
    );
    state.connection = { ...state.connection, relayManaged: true };
    expect(await setPersonalNotifications(id, true)).toBe(false);
    expect(state.configure).toHaveBeenCalledTimes(1);
  });

  it("normalizes the origin before the native signer binds its request URL", async () => {
    state.connection = { ...connection, httpBaseUrl: "https://MAC.example.test:443/a/../host/" };
    expect(await setPersonalNotifications(id, true)).toBe(true);
    expect(state.configure).toHaveBeenCalledWith(
      id,
      "https://mac.example.test/host",
      "test-only",
      "t3code",
      true,
      false,
    );
  });
});
