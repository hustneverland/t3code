import { Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";
import { AccessibilityInfo, AppState, Platform } from "react-native";

type Listener = () => void;

export function subscribeAppState(onChange: Listener): () => void {
  const subscription = AppState.addEventListener("change", () => onChange());
  return () => subscription.remove();
}

export function isAppActive(): boolean {
  return AppState.currentState === "active";
}

/** Runs `onActive` each time the app returns to the foreground. */
export function subscribeAppActive(onActive: Listener): () => void {
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "active") onActive();
  });
  return () => subscription.remove();
}

export function useAppActive(): boolean {
  return useSyncExternalStore(subscribeAppState, isAppActive);
}

/**
 * Whether the user can see the app: false while it is in the background, locked, or behind the
 * app switcher, a notification shade, or a call. For work that must not count as the user
 * looking, such as reporting a thread visit.
 */
export const appActiveAtom = Atom.make((get) => {
  // Android keeps reporting "active" under the notification shade. A focus event may
  // precede the app's return from the background, so neither signal alone implies a visit.
  let focused = true;
  const visible = () => focused && isAppActive();
  const update = () => get.setSelf(visible());
  get.addFinalizer(subscribeAppState(update));
  if (Platform.OS === "android") {
    const blur = AppState.addEventListener("blur", () => {
      focused = false;
      update();
    });
    const focus = AppState.addEventListener("focus", () => {
      focused = true;
      update();
    });
    get.addFinalizer(() => {
      blur.remove();
      focus.remove();
    });
  }
  return visible();
}).pipe(Atom.withLabel("mobile-app-active"));

function isAppForeground(): boolean {
  return AppState.currentState !== "background";
}

/**
 * True unless the app is backgrounded. Unlike useAppActive, the transient
 * "inactive" state (Control Center, the app switcher, a system prompt) still
 * counts as foreground, so live streams do not reconnect around it.
 */
export function useAppForeground(): boolean {
  return useSyncExternalStore(subscribeAppState, isAppForeground);
}

// Null until the native seed resolves; read as reduced so animated consumers
// never start motion a reduce-motion user has turned off.
let reduceMotionEnabled: boolean | null = null;
const reduceMotionListeners = new Set<Listener>();
let reduceMotionSubscription: { remove: () => void } | null = null;

function setReduceMotionEnabled(next: boolean) {
  if (next === reduceMotionEnabled) return;
  reduceMotionEnabled = next;
  for (const listener of reduceMotionListeners) listener();
}

export function subscribeReduceMotion(onChange: Listener): () => void {
  reduceMotionListeners.add(onChange);
  if (reduceMotionSubscription === null) {
    const subscription = AccessibilityInfo.addEventListener(
      "reduceMotionChanged",
      setReduceMotionEnabled,
    );
    reduceMotionSubscription = subscription;
    // The native event only reports changes; seed the current value once per
    // observation, and drop a seed that resolves after observation stopped.
    void AccessibilityInfo.isReduceMotionEnabled().then(
      (enabled) => {
        if (reduceMotionSubscription === subscription) setReduceMotionEnabled(enabled);
      },
      () => undefined,
    );
  }
  return () => {
    reduceMotionListeners.delete(onChange);
    if (reduceMotionListeners.size === 0) {
      reduceMotionSubscription?.remove();
      reduceMotionSubscription = null;
      // Changes made while nobody observed were never reported, so the cached
      // value can be stale; the next subscriber reseeds from native.
      reduceMotionEnabled = null;
    }
  };
}

export function readReduceMotionEnabled(): boolean {
  return reduceMotionEnabled ?? true;
}

export function useReduceMotionEnabled(): boolean {
  return useSyncExternalStore(subscribeReduceMotion, readReduceMotionEnabled);
}
