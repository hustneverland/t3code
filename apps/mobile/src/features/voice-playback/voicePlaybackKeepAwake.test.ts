import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: vi.fn(async () => {}),
  deactivateKeepAwake: vi.fn(async () => {}),
}));

import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import {
  VOICE_PLAYBACK_KEEP_AWAKE_GRACE_MS,
  createVoicePlaybackKeepAwakeController,
  setAutoSpeakWaitKeepAwake,
  setVoicePlaybackKeepAwake,
} from "./voicePlaybackKeepAwake";

function createFakeScheduler() {
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  return {
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return { id };
    },
    clearTimeout(handle: unknown) {
      const id = (handle as { id: number }).id;
      timers.delete(id);
    },
    pendingCount() {
      return timers.size;
    },
    flushNext() {
      const first = timers.entries().next().value;
      if (!first) return false;
      const [id, entry] = first;
      timers.delete(id);
      entry.fn();
      return true;
    },
    lastDelayMs() {
      let last: number | null = null;
      for (const entry of timers.values()) last = entry.ms;
      return last;
    },
  };
}

describe("voicePlaybackKeepAwake", () => {
  afterEach(() => {
    vi.clearAllMocks();
    setVoicePlaybackKeepAwake(false, { immediateRelease: true });
    setAutoSpeakWaitKeepAwake(false, { immediateRelease: true });
  });

  it("holds keep-awake during playback and releases after the 90s grace window", () => {
    const scheduler = createFakeScheduler();
    const acquire = vi.fn();
    const release = vi.fn();
    const controller = createVoicePlaybackKeepAwakeController({
      keepAwake: () => {
        acquire();
        return release;
      },
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    controller.setPlaybackActive(true);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(controller.isHoldingKeepAwake()).toBe(true);
    expect(controller.isInGracePeriod()).toBe(false);

    controller.setPlaybackActive(false);
    expect(release).not.toHaveBeenCalled();
    expect(controller.isHoldingKeepAwake()).toBe(true);
    expect(controller.isInGracePeriod()).toBe(true);
    expect(scheduler.lastDelayMs()).toBe(VOICE_PLAYBACK_KEEP_AWAKE_GRACE_MS);

    expect(scheduler.flushNext()).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(controller.isHoldingKeepAwake()).toBe(false);
    expect(controller.isInGracePeriod()).toBe(false);
  });

  it("cancels the grace countdown without re-acquiring when playback or thinking resumes", () => {
    const scheduler = createFakeScheduler();
    const acquire = vi.fn();
    const release = vi.fn();
    const controller = createVoicePlaybackKeepAwakeController({
      keepAwake: () => {
        acquire();
        return release;
      },
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    controller.setPlaybackActive(true);
    controller.setPlaybackActive(false);
    expect(scheduler.pendingCount()).toBe(1);

    controller.setAutoSpeakWaiting(true);
    expect(scheduler.pendingCount()).toBe(0);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(controller.isHoldingKeepAwake()).toBe(true);
    expect(controller.isInGracePeriod()).toBe(false);

    controller.dispose();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("bridges thinking into playback and only starts the grace timer once both end", () => {
    const scheduler = createFakeScheduler();
    const acquire = vi.fn();
    const release = vi.fn();
    const controller = createVoicePlaybackKeepAwakeController({
      keepAwake: () => {
        acquire();
        return release;
      },
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    controller.setAutoSpeakWaiting(true);
    controller.setPlaybackActive(true);
    expect(acquire).toHaveBeenCalledTimes(1);

    // Assistant finishes generating, but TTS is still reading the tail.
    controller.setAutoSpeakWaiting(false);
    expect(scheduler.pendingCount()).toBe(0);
    expect(release).not.toHaveBeenCalled();

    // TTS finishes reading naturally -> start 90s grace window.
    controller.setPlaybackActive(false);
    expect(scheduler.pendingCount()).toBe(1);
    expect(release).not.toHaveBeenCalled();

    scheduler.flushNext();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("releases immediately on manual stop, blur, or backgrounding, even mid-grace", () => {
    const scheduler = createFakeScheduler();
    const release = vi.fn();
    const controller = createVoicePlaybackKeepAwakeController({
      keepAwake: () => release,
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    controller.setPlaybackActive(true);
    controller.setPlaybackActive(false);
    expect(controller.isInGracePeriod()).toBe(true);

    controller.setPlaybackActive(false, { immediateRelease: true });
    expect(scheduler.pendingCount()).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(controller.isHoldingKeepAwake()).toBe(false);
  });

  it("never acquires keep-awake when an idle screen stays inactive", () => {
    const scheduler = createFakeScheduler();
    const acquire = vi.fn();
    const controller = createVoicePlaybackKeepAwakeController({
      keepAwake: () => {
        acquire();
        return () => {};
      },
      setTimeout: scheduler.setTimeout,
      clearTimeout: scheduler.clearTimeout,
    });

    controller.setAutoSpeakWaiting(false);
    controller.setPlaybackActive(false);
    expect(acquire).not.toHaveBeenCalled();
    expect(scheduler.pendingCount()).toBe(0);
    expect(controller.isHoldingKeepAwake()).toBe(false);
  });

  it("waits for activateKeepAwakeAsync to settle before calling deactivateKeepAwake with the same tag", async () => {
    const activation = Promise.withResolvers<void>();
    vi.mocked(activateKeepAwakeAsync).mockImplementationOnce(() => activation.promise);

    setVoicePlaybackKeepAwake(true);
    expect(activateKeepAwakeAsync).toHaveBeenCalledTimes(1);
    const acquiredTag = vi.mocked(activateKeepAwakeAsync).mock.calls[0]?.[0];
    expect(acquiredTag).toMatch(/^voice-playback:\d+$/);

    setVoicePlaybackKeepAwake(false, { immediateRelease: true });
    expect(deactivateKeepAwake).not.toHaveBeenCalled();

    activation.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(deactivateKeepAwake).toHaveBeenCalledTimes(1);
    expect(deactivateKeepAwake).toHaveBeenCalledWith(acquiredTag);
  });
});
