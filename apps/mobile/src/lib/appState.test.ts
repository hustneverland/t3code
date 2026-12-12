import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  enabled: false,
  listeners: new Set<(enabled: boolean) => void>(),
  appState: "active",
  appStateListeners: new Set<(state: string) => void>(),
}));

vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return native.appState;
    },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      native.appStateListeners.add(listener);
      return { remove: () => native.appStateListeners.delete(listener) };
    },
  },
  AccessibilityInfo: {
    addEventListener: (_event: string, listener: (enabled: boolean) => void) => {
      native.listeners.add(listener);
      return { remove: () => native.listeners.delete(listener) };
    },
    isReduceMotionEnabled: () => Promise.resolve(native.enabled),
  },
}));

import { appActiveAtom, readReduceMotionEnabled, subscribeReduceMotion } from "./appState";

describe("appActiveAtom", () => {
  const setAppState = (state: string) => {
    native.appState = state;
    for (const listener of native.appStateListeners) listener(state);
  };

  it("holds only while the app is active, and stops listening when it is let go", () => {
    // Launched in the background, as a push notification does.
    native.appState = "background";
    const registry = AtomRegistry.make();
    registry.mount(appActiveAtom);
    expect(registry.get(appActiveAtom)).toBe(false);

    setAppState("active");
    expect(registry.get(appActiveAtom)).toBe(true);
    // iOS reports inactive behind the app switcher, a notification shade, or a call.
    setAppState("inactive");
    expect(registry.get(appActiveAtom)).toBe(false);
    setAppState("active");
    expect(registry.get(appActiveAtom)).toBe(true);

    registry.dispose();
    expect(native.appStateListeners.size).toBe(0);
  });
});

describe("reduce motion store", () => {
  it("reseeds from native after observation stops and restarts", async () => {
    native.enabled = false;
    const unsubscribe = subscribeReduceMotion(() => undefined);
    await Promise.resolve();
    expect(readReduceMotionEnabled()).toBe(false);
    unsubscribe();

    // Changed while nobody listened: no event reaches the store.
    native.enabled = true;
    const unsubscribeAgain = subscribeReduceMotion(() => undefined);
    // Unknown until the reseed lands, which reads as reduced, not the stale false.
    expect(readReduceMotionEnabled()).toBe(true);
    await Promise.resolve();
    expect(readReduceMotionEnabled()).toBe(true);
    unsubscribeAgain();
  });

  it("ignores a seed that resolves after the last unsubscribe", async () => {
    native.enabled = false;
    subscribeReduceMotion(() => undefined)();
    await Promise.resolve();
    expect(readReduceMotionEnabled()).toBe(true);
  });
});
