import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";

export const VOICE_PLAYBACK_KEEP_AWAKE_GRACE_MS = 90_000;

export interface VoicePlaybackKeepAwakeReleaseOptions {
  readonly immediateRelease?: boolean;
}

export interface VoicePlaybackKeepAwakeController {
  setPlaybackActive(active: boolean, options?: VoicePlaybackKeepAwakeReleaseOptions): void;
  setAutoSpeakWaiting(waiting: boolean, options?: VoicePlaybackKeepAwakeReleaseOptions): void;
  isHoldingKeepAwake(): boolean;
  isInGracePeriod(): boolean;
  dispose(): void;
}

interface TimerHandle {}

interface VoicePlaybackKeepAwakeDependencies {
  readonly keepAwake: () => () => void;
  readonly graceMs?: number;
  readonly setTimeout?: (fn: () => void, ms: number) => TimerHandle;
  readonly clearTimeout?: (handle: TimerHandle) => void;
}

let keepAwakeSequence = 0;

function acquireExpoKeepAwake(): () => void {
  const tag = `voice-playback:${++keepAwakeSequence}`;
  const activation = activateKeepAwakeAsync(tag);
  void activation.catch(() => {});
  // Wait for activation to settle before releasing so rapid start/stop cannot leak a wake lock.
  return () => {
    void activation.then(() => deactivateKeepAwake(tag)).catch(() => {});
  };
}

export function createVoicePlaybackKeepAwakeController(
  deps: VoicePlaybackKeepAwakeDependencies,
): VoicePlaybackKeepAwakeController {
  const graceMs = deps.graceMs ?? VOICE_PLAYBACK_KEEP_AWAKE_GRACE_MS;
  const scheduleTimer =
    deps.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const cancelTimer =
    deps.clearTimeout ??
    ((handle: TimerHandle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));

  let playbackActive = false;
  let autoSpeakWaiting = false;
  let releaseKeepAwake: (() => void) | null = null;
  let graceTimer: TimerHandle | null = null;

  const clearGraceTimer = () => {
    if (graceTimer !== null) {
      cancelTimer(graceTimer);
      graceTimer = null;
    }
  };

  const releaseNow = () => {
    clearGraceTimer();
    const release = releaseKeepAwake;
    releaseKeepAwake = null;
    release?.();
  };

  const ensureHeld = () => {
    clearGraceTimer();
    if (releaseKeepAwake === null) {
      releaseKeepAwake = deps.keepAwake();
    }
  };

  const reconcile = (immediateRelease: boolean) => {
    if (playbackActive || autoSpeakWaiting) {
      ensureHeld();
      return;
    }
    if (releaseKeepAwake === null) {
      clearGraceTimer();
      return;
    }
    if (immediateRelease || graceMs <= 0) {
      releaseNow();
      return;
    }
    // Reset the grace window when transitioning out of active playback/thinking,
    // without restarting an existing countdown if nothing was active.
    if (graceTimer === null) {
      graceTimer = scheduleTimer(() => {
        graceTimer = null;
        if (!playbackActive && !autoSpeakWaiting) {
          releaseNow();
        }
      }, graceMs);
    }
  };

  return {
    setPlaybackActive(active, options) {
      const wasActive = playbackActive;
      playbackActive = active;
      if (active) {
        reconcile(false);
        return;
      }
      if (
        wasActive &&
        !options?.immediateRelease &&
        !autoSpeakWaiting &&
        releaseKeepAwake !== null
      ) {
        clearGraceTimer();
      }
      reconcile(options?.immediateRelease === true);
    },
    setAutoSpeakWaiting(waiting, options) {
      const wasWaiting = autoSpeakWaiting;
      autoSpeakWaiting = waiting;
      if (waiting) {
        reconcile(false);
        return;
      }
      if (
        wasWaiting &&
        !options?.immediateRelease &&
        !playbackActive &&
        releaseKeepAwake !== null
      ) {
        clearGraceTimer();
      }
      reconcile(options?.immediateRelease === true);
    },
    isHoldingKeepAwake() {
      return releaseKeepAwake !== null;
    },
    isInGracePeriod() {
      return graceTimer !== null;
    },
    dispose() {
      playbackActive = false;
      autoSpeakWaiting = false;
      releaseNow();
    },
  };
}

const defaultController = createVoicePlaybackKeepAwakeController({
  keepAwake: acquireExpoKeepAwake,
});

export function setVoicePlaybackKeepAwake(
  active: boolean,
  options?: VoicePlaybackKeepAwakeReleaseOptions,
): void {
  defaultController.setPlaybackActive(active, options);
}

export function setAutoSpeakWaitKeepAwake(
  waiting: boolean,
  options?: VoicePlaybackKeepAwakeReleaseOptions,
): void {
  defaultController.setAutoSpeakWaiting(waiting, options);
}
