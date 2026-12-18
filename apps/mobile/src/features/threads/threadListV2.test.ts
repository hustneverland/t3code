import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import { createInboxReturnTracker } from "@t3tools/client-runtime/state/thread-inbox";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { planPinnedReorder } from "@t3tools/client-runtime/state/thread-sort";
import {
  createPendingThreadOrder,
  createThreadMovePlanner,
  threadOrderAfterMove,
  threadDropLifecycle,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
  type ThreadMoveAvailability,
} from "./threadOrder";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { canSnooze, resolveSnoozePresets } from "@t3tools/client-runtime/state/thread-settled";
import {
  CommandId,
  DecisionRequestId,
  EnvironmentId,
  MessageId,
  OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type CenterApprovalCard,
  type DecisionRequest,
} from "@t3tools/contracts";
import type { MenuAction } from "@react-native-menu/menu";
import { describe, expect, it, vi } from "vite-plus/test";

import { m } from "../../i18n/messages";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { makeRawThreadShell, makeThreadShellFixture } from "../../test-fixtures";
import { threadJumpTarget } from "../keyboard/threadKeyboardShortcuts";
import { formatMessageTimestamp } from "./messageTimestamp";
import {
  approvalCardTimeLeftLabel,
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  getThreadListV2OrderedSection,
  layoutThreadListV2RowMenuActions,
  nextSnoozeWakeAfter,
  resolveThreadArrangementSections,
  threadListV2BelowTitle,
  threadListV2LayoutTime,
  threadListV2ShowsIdleOwnerStatus,
  resolveThreadListV2SnoozeMenuSelection,
  resolveThreadListV2SwipeActions,
  resolveThreadListV2SnoozePresets,
  resolveThreadListV2SnoozePresetsByEnvironment,
  resolveThreadListV2RowStatus,
  resolveThreadListV2Status,
  resolveThreadListV2WokeAt,
  threadListV2ListItemsAreEqual,
  threadListV2RowAccessibilityLabel,
  threadListV2ShowMoreAccessibilityLabel,
  threadHasUnseenCompletion,
  type ThreadListV2InboxSource,
  type ThreadListV2ListItem,
} from "./threadListV2";

const environmentId = EnvironmentId.make("environment-1");
const decodeThreadShell = Schema.decodeUnknownSync(OrchestrationV2ThreadShell);

function makeThread(
  input: Partial<EnvironmentThreadShell> & Pick<EnvironmentThreadShell, "id" | "title">,
): EnvironmentThreadShell {
  return makeThreadShellFixture({
    environmentId,
    ...input,
  });
}

const NOW = "2026-06-02T00:00:00.000Z";

describe("resolveThreadListV2SnoozeMenuSelection", () => {
  it("recomputes the environment's presets instead of using old timestamps", () => {
    const presets = [{ kind: "after", minutes: 360 }] as const;
    const displayedPresets = resolveSnoozePresets(new Date(2026, 4, 8, 10), { presets });
    const selectedAt = new Date(2026, 4, 8, 10, 30);
    const selection = resolveThreadListV2SnoozeMenuSelection({
      event: "snooze:after:360",
      displayedPresets,
      now: selectedAt,
      presets,
    });

    expect(selection._tag).toBe("selected");
    if (selection._tag === "selected") {
      expect(selection.preset.snoozedUntil).toBe(
        new Date(selectedAt.getTime() + 6 * 60 * 60 * 1_000).toISOString(),
      );
    }
  });
});

describe("resolveThreadListV2SnoozePresets", () => {
  it("reads preset times from the list minute, not the clock at first render", () => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers({ now: new Date(2026, 4, 8, 10) });
    const laterMinute = new Date(2026, 4, 8, 19, 15).toISOString();

    const presets = resolveThreadListV2SnoozePresets({
      secondary: "snooze",
      now: laterMinute,
      presets: undefined,
    });

    expect(presets.find((preset) => preset.id === "after:60")?.snoozedUntil).toBe(
      new Date(2026, 4, 8, 20, 15).toISOString(),
    );
    // The evening preset is gone by 19:15; a reading from 10:00 would still offer it.
    expect(presets.map((preset) => preset.id)).not.toContain("at:today:18:00");
  });
});

describe("resolveThreadListV2SnoozePresetsByEnvironment", () => {
  it("shares default presets and keeps custom settings and wake times per environment", () => {
    const otherDefault = EnvironmentId.make("environment-2");
    const custom = EnvironmentId.make("environment-3");
    const settings = new Map([
      [environmentId, undefined],
      [otherDefault, undefined],
      [custom, [{ kind: "after", minutes: 360 }] as const],
    ]);

    const presets = resolveThreadListV2SnoozePresetsByEnvironment(settings, NOW, m, "en");
    expect(presets.get(environmentId)).toBe(presets.get(otherDefault));
    expect(presets.get(custom)?.map(({ id }) => id)).toEqual(["after:360", "indefinite"]);
    expect(presets.get(custom)?.[0]?.snoozedUntil).toBe("2026-06-02T06:00:00.000Z");
  });
});

describe("layoutThreadListV2RowMenuActions", () => {
  const actions = (...ids: string[]): MenuAction[] => ids.map((id) => ({ id, title: id }));
  const leafIds = (items: readonly MenuAction[]): string[] =>
    items.flatMap((item) => (item.subactions ? leafIds(item.subactions) : [item.id!]));

  it("keeps every action once while shortening the menus on both platforms", () => {
    const full = {
      direct: actions("new-thread-on-branch", "copy-thread", "copy-thread-id", "settle", "snooze"),
      reorder: actions("arrange", "move-up", "move-down"),
      pin: actions("unpin"),
      secondary: actions("rename", "regenerate-title", "turn-into-project", "archive", "delete"),
    };
    const android = layoutThreadListV2RowMenuActions({ ...full, platform: "android" });
    const ios = layoutThreadListV2RowMenuActions({ ...full, platform: "ios" });

    expect(android.map((action) => action.id)).toEqual([
      "copy-thread",
      "settle",
      "snooze",
      "unpin",
      "rename",
      "more",
      "delete",
    ]);
    expect(
      android.find((action) => action.id === "more")?.subactions?.map((action) => action.id),
    ).toEqual([
      "new-thread-on-branch",
      "copy-thread-id",
      "arrange-menu",
      "regenerate-title",
      "turn-into-project",
      "archive",
    ]);
    expect(ios.map((action) => action.id)).toEqual([
      "new-thread-on-branch",
      "copy-thread",
      "copy-thread-id",
      "settle",
      "snooze",
      "unpin",
      "more",
    ]);
    expect(ios.at(-1)?.subactions?.map((action) => action.id)).toEqual([
      "arrange-menu",
      "rename",
      "regenerate-title",
      "turn-into-project",
      "archive",
      "delete",
    ]);
    const originalIds = leafIds([
      ...full.direct,
      ...full.reorder,
      ...full.pin,
      ...full.secondary,
    ]).toSorted();
    expect(leafIds(ios).toSorted()).toEqual(originalIds);
    expect(leafIds(android).toSorted()).toEqual(originalIds);

    // Slim rows only offer "Arrange threads…", which needs no submenu of its own.
    const slim = layoutThreadListV2RowMenuActions({
      ...full,
      reorder: actions("arrange"),
      platform: "ios",
    });
    expect(slim.at(-1)?.subactions?.[0]?.id).toBe("arrange");
  });
});

describe("resolveThreadListV2Status", () => {
  it.each(["preparing", "queued", "starting", "running", "waiting"] as const)(
    "qualifies a cached %s runtime while reconnecting",
    (status) => {
      const thread = presentThreadShell(
        environmentId,
        makeRawThreadShell({
          status,
          activeRunId: RunId.make("run-disconnected"),
          latestRunId: RunId.make("run-disconnected"),
        }),
      );
      expect(resolveThreadListV2Status({ ...thread, connectionPhase: "reconnecting" })).toBe(
        "reconnecting",
      );
    },
  );

  it.each(["failed", "completed", "cancelled", "interrupted"] as const)(
    "preserves a cached %s outcome while disconnected",
    (status) => {
      const thread = presentThreadShell(
        environmentId,
        makeRawThreadShell({
          status,
          latestRunId: RunId.make("run-ended"),
          latestRunCompletedAt: DateTime.makeUnsafe(NOW),
          lastVisitedAt: DateTime.makeUnsafe("2026-06-01T23:59:00.000Z"),
        }),
      );
      const disconnected = { ...thread, connectionPhase: "reconnecting" as const };
      expect(resolveThreadListV2Status(disconnected)).toBe(
        status === "failed" ? "failed" : "ready",
      );
      expect(threadHasUnseenCompletion(disconnected)).toBe(threadHasUnseenCompletion(thread));
    },
  );

  it.each([
    ["connecting", "connecting"],
    ["reconnecting", "reconnecting"],
    ["offline", "offline"],
    ["error", "offline"],
    ["unsupported", "offline"],
    ["available", "offline"],
    ["connected", "working"],
    [undefined, "working"],
  ] as const)(
    "presents cached running work with connection phase %s",
    (connectionPhase, expected) => {
      const thread = makeThread({
        id: ThreadId.make("disconnected"),
        title: "Disconnected",
        runtime: {
          status: "running",
          activeRunId: RunId.make("run-disconnected"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerName: "Codex",
          lastError: null,
          updatedAt: NOW,
        },
        connectionPhase,
      });
      expect(resolveThreadListV2Status(thread)).toBe(expected);
      expect(resolveThreadListV2Status({ ...thread, hasPendingApprovals: true })).toBe("approval");
      expect(resolveThreadListV2Status({ ...thread, hasPendingUserInput: true })).toBe("input");
    },
  );

  it("presents decoded thread waits as Waiting while preserving requests and older servers", () => {
    const raw = makeRawThreadShell({
      status: "running",
      activeRunId: RunId.make("run-wait"),
      latestRunId: RunId.make("run-wait"),
    });
    const present = (shell: unknown) => presentThreadShell(environmentId, decodeThreadShell(shell));

    expect(resolveThreadListV2Status(present(raw))).toBe("working");
    const blocked = present({ ...raw, blockedOnThreadWait: true });
    expect(
      resolveThreadListV2Status({
        ...blocked,
        hasPendingApprovals: true,
        hasPendingUserInput: true,
      }),
    ).toBe("approval");
    expect(resolveThreadListV2Status({ ...blocked, hasPendingUserInput: true })).toBe("input");
    expect(resolveThreadListV2Status(blocked)).toBe("waiting");
    expect(resolveThreadListV2Status(present({ ...raw, blockedOnThreadWait: false }))).toBe(
      "working",
    );
  });

  it("settles a failure the user opened to ready in the row, keeping the raw status", () => {
    const failed = presentThreadShell(
      environmentId,
      makeRawThreadShell({
        status: "failed",
        latestRunId: RunId.make("run-failed"),
        latestRunCompletedAt: DateTime.makeUnsafe("2026-06-01T23:59:00.000Z"),
        lastVisitedAt: DateTime.makeUnsafe(NOW),
      }),
    );

    expect(resolveThreadListV2Status(failed)).toBe("failed");
    expect(resolveThreadListV2RowStatus(failed)).toBe("ready");
    expect(resolveThreadListV2RowStatus({ ...failed, lastVisitedAt: null })).toBe("failed");
  });

  it("shows a waiting guest message as Request, after the agent's own requests", () => {
    const thread = presentThreadShell(
      environmentId,
      decodeThreadShell(makeRawThreadShell({ status: "running" })),
    );
    const guest = { ...thread, pendingGuestMessageCount: 1 };

    expect(resolveThreadListV2Status(guest)).toBe("request");
    expect(resolveThreadListV2Status({ ...guest, hasPendingUserInput: true })).toBe("input");
    expect(resolveThreadListV2Status({ ...guest, hasPendingApprovals: true })).toBe("approval");
  });

  it.each([
    { roster: "dev server", task: { kind: "command" }, status: "ready" },
    { roster: "dev server watchdog", task: { kind: "monitor" }, status: "ready" },
    { roster: "awaited command", task: { kind: "command", awaited: true }, status: "waiting" },
  ] as const)(
    "presents an unseen completion with a $roster roster as $status",
    ({ task, status }) => {
      const thread = presentThreadShell(
        environmentId,
        makeRawThreadShell({
          latestRunId: RunId.make("run-background-completion"),
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe(NOW),
          lastVisitedAt: DateTime.makeUnsafe("2026-06-01T23:59:00.000Z"),
          pendingBackgroundTasks: [{ taskId: "background-work", ...task }],
        }),
      );

      expect(resolveThreadListV2Status(thread)).toBe(status);
      expect(threadHasUnseenCompletion(thread)).toBe(true);
    },
  );

  it.each(["interrupted", "cancelled"] as const)(
    "does not present a %s run as an unseen completion",
    (status) => {
      const thread = presentThreadShell(
        environmentId,
        makeRawThreadShell({
          latestRunId: RunId.make("run-stopped"),
          status,
          latestRunCompletedAt: DateTime.makeUnsafe(NOW),
          lastVisitedAt: DateTime.makeUnsafe("2026-06-01T23:59:00.000Z"),
        }),
      );

      expect(threadHasUnseenCompletion(thread)).toBe(false);
    },
  );
});

describe("threadListV2ShowMoreAccessibilityLabel", () => {
  it.each([
    [1, "Show 1 more settled thread"],
    [2, "Show 2 more settled threads"],
    [26, "Show 25 more settled threads"],
  ])("announces the next page for %i hidden settled threads", (hiddenCount, expected) => {
    expect(threadListV2ShowMoreAccessibilityLabel(hiddenCount)).toBe(expected);
  });
});

describe("threadListV2RowAccessibilityLabel", () => {
  const row = {
    title: "Fix login",
    variant: "card",
    woke: false,
    statusLabel: undefined,
    timeLabel: "5m",
    snoozeWakeLabel: undefined,
    providerNameLabel: "Codex",
    hasQueuedMessages: false,
    regeneratingTitle: false,
  } as const;

  it("speaks the status or time the row shows beside its title", () => {
    expect(threadListV2RowAccessibilityLabel({ ...row, statusLabel: "Approval" })).toBe(
      "Fix login, Approval, Codex",
    );
    expect(threadListV2RowAccessibilityLabel(row)).toBe("Fix login, 5m, Codex");
    expect(threadListV2RowAccessibilityLabel({ ...row, woke: true, statusLabel: "Done" })).toBe(
      "Fix login, Woke, Codex",
    );
    expect(
      threadListV2RowAccessibilityLabel({
        ...row,
        variant: "slim",
        statusLabel: "Failed",
        snoozeWakeLabel: "in 2h",
      }),
    ).toBe("Fix login, in 2h, Codex");
  });
});

describe("resolveThreadListV2SwipeActions", () => {
  it("offers snooze for a presented input request and moves it onto the snoozed shelf", () => {
    const raw = makeRawThreadShell({
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("question"),
        kind: "user_input",
        createdAt: DateTime.makeUnsafe(NOW),
      },
    });
    const thread = presentThreadShell(environmentId, raw);
    expect(thread.pendingUserInputAt).toBe(NOW);
    expect(
      resolveThreadListV2SwipeActions({
        variant: "card",
        settlementSupported: true,
        snoozeSupported: true,
        snoozable: canSnooze(thread, { now: NOW }),
      }).secondary,
    ).toBe("snooze");

    const layout = buildThreadListV2Items({
      threads: [{ ...thread, snoozedAt: NOW, snoozedUntil: "2026-06-03T00:00:00.000Z" }],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
      snoozeEnvironmentIds: new Set([environmentId]),
    });
    expect(layout.snoozedCount).toBe(1);
  });
});

describe("search lists ranked matches", () => {
  const matchKey = (id: string) =>
    threadSearchMatchKey({ environmentId, threadId: ThreadId.make(id) });

  it("lists matches by rank across shelves, then threads listed for their messages", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("notes"), title: "Deploy notes" }),
        makeThread({ id: ThreadId.make("mentioned"), title: "Weekly notes" }),
        makeThread({ id: ThreadId.make("exact"), title: "Deploy", settledOverride: "settled" }),
      ],
      environmentId: null,
      searchQuery: "deploy",
      matchedThreadKeys: new Set([matchKey("mentioned"), matchKey("notes")]),
      settledShelfExpanded: false,
      now: NOW,
    });
    // The exact title leads even from a collapsed Settled shelf, and keeps its look.
    expect(layout.items.map((item) => [item.thread.id, item.variant])).toEqual([
      ["exact", "slim"],
      ["notes", "card"],
      ["mentioned", "card"],
    ]);
    expect([...layout.contentOnlyThreadKeys]).toEqual([matchKey("mentioned")]);
  });
});

describe("getThreadListV2OrderedSection", () => {
  it("uses each saved order and excludes settled, snoozed, and archived rows", () => {
    const threads = [
      makeThread({ id: ThreadId.make("active-later"), title: "Later", activeOrderKey: "t" }),
      makeThread({ id: ThreadId.make("active-first"), title: "First", activeOrderKey: "f" }),
      makeThread({ id: ThreadId.make("active-new"), title: "New" }),
      makeThread({
        id: ThreadId.make("pinned-later"),
        title: "Pinned later",
        pinnedAt: NOW,
        pinOrderKey: "t",
        activeOrderKey: "f",
      }),
      makeThread({
        id: ThreadId.make("pinned-first"),
        title: "Pinned first",
        pinnedAt: NOW,
        pinOrderKey: "f",
        activeOrderKey: "t",
      }),
      makeThread({ id: ThreadId.make("settled"), title: "Settled", settledOverride: "settled" }),
      makeThread({ id: ThreadId.make("archived"), title: "Archived", archivedAt: NOW }),
      makeThread({
        id: ThreadId.make("snoozed"),
        title: "Snoozed",
        snoozedUntil: "2026-06-03T10:00:00.000Z",
        snoozedAt: NOW,
      }),
      makeThread({
        id: ThreadId.make("pinned-snoozed"),
        title: "Pinned snoozed",
        pinnedAt: NOW,
        snoozedUntil: "2026-06-03T10:00:00.000Z",
        snoozedAt: NOW,
      }),
    ];
    expect(
      getThreadListV2OrderedSection({ threads, section: "active", now: NOW }).map(
        (thread) => thread.id,
      ),
    ).toEqual(["active-new", "active-first", "active-later"]);
    expect(
      getThreadListV2OrderedSection({ threads, section: "pinned", now: NOW }).map(
        (thread) => thread.id,
      ),
    ).toEqual(["pinned-first", "pinned-later"]);
  });
});

describe("buildThreadListV2Items", () => {
  it("hides snoozed threads and counts them — visibility parity with web", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "Active" }),
        makeThread({
          id: ThreadId.make("snoozed"),
          title: "Snoozed",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("woken"),
          title: "Woken",
          snoozedUntil: "2026-06-01T18:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual(["active", "woken"]);
    expect(layout.snoozedCount).toBe(1);
  });

  it("moves a settled pinned thread into the settled shelf — parity with web (#7969)", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "Active" }),
        makeThread({
          id: ThreadId.make("pinned-settled"),
          title: "Pinned while settled",
          pinnedAt: "2026-06-01T12:00:00.000Z",
          settledOverride: "settled",
          settledAt: "2026-06-01T12:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual(["active", "pinned-settled"]);
    expect(layout.items.map((item) => item.pinned)).toEqual([false, false]);
    expect(layout.settledCount).toBe(1);
  });

  it("snooze hides a pinned thread and wake restores it to the pinned block", () => {
    const snoozedInput = {
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "Active" }),
        makeThread({
          id: ThreadId.make("pinned-snoozed"),
          title: "Pinned and snoozed",
          pinnedAt: "2026-06-01T12:00:00.000Z",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T11:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
    };

    const whileSnoozed = buildThreadListV2Items({ ...snoozedInput, now: NOW });
    expect(whileSnoozed.items.map((item) => item.thread.id)).toEqual(["active"]);
    expect(whileSnoozed.snoozedCount).toBe(1);

    const afterWake = buildThreadListV2Items({ ...snoozedInput, now: "2026-06-03T10:00:00.000Z" });
    expect(afterWake.items.map((item) => item.thread.id)).toEqual(["pinned-snoozed", "active"]);
    expect(afterWake.items[0]?.pinned).toBe(true);
    expect(afterWake.snoozedCount).toBe(0);
  });

  it("builds snoozed rows between active and settled when the shelf is expanded", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "Active" }),
        makeThread({
          id: ThreadId.make("settled"),
          title: "Settled",
          settledOverride: "settled",
          settledAt: NOW,
        }),
        makeThread({
          id: ThreadId.make("later"),
          title: "Wakes later",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("sooner"),
          title: "Wakes sooner",
          snoozedUntil: "2026-06-02T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual([
      "active",
      "sooner",
      "later",
      "settled",
    ]);
    expect(layout.items.map((item) => item.snoozed)).toEqual([false, true, true, false]);
    expect(layout.snoozedShelfHeaderIndex).toBe(1);
    expect(layout.snoozedCount).toBe(2);
  });

  it("keeps the selected thread on a collapsed shelf", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({
          id: ThreadId.make("open"),
          title: "Open",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("other"),
          title: "Other",
          snoozedUntil: "2026-06-03T10:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      selectedThreadKey: `${environmentId}:open`,
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual(["open"]);
    expect(layout.items[0]?.snoozed).toBe(true);
    expect(layout.snoozedCount).toBe(2);
  });

  it("keeps snoozed threads visible on environments without the snooze capability", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({
          id: ThreadId.make("snoozed"),
          title: "Snoozed",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
      ],
      environmentId: null,
      searchQuery: "",
      snoozeEnvironmentIds: new Set(),
      now: NOW,
    });

    expect(layout.items.map((item) => item.thread.id)).toEqual(["snoozed"]);
    expect(layout.snoozedCount).toBe(0);
  });

  it("partitions settled threads into a slim shelf", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "Active" }),
        makeThread({
          id: ThreadId.make("settled"),
          title: "Settled",
          settledOverride: "settled",
          settledAt: NOW,
        }),
        makeThread({
          id: ThreadId.make("settled-2"),
          title: "Settled 2",
          settledOverride: "settled",
          settledAt: NOW,
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant])).toEqual([
      ["active", "card"],
      ["settled", "slim"],
      ["settled-2", "slim"],
    ]);
    expect(layout.items.map((item) => item.isLast)).toEqual([false, false, true]);
    expect(layout.settledCount).toBe(2);
    expect(layout.settledShelfHeaderIndex).toBe(1);
  });

  it("keeps settled threads in the tail and filters by search query", () => {
    const { items } = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("match"), title: "Fix login bug" }),
        makeThread({ id: ThreadId.make("miss"), title: "Greeting" }),
        makeThread({
          id: ThreadId.make("settled"),
          title: "Fix login again",
          settledOverride: "settled",
          settledAt: NOW,
        }),
      ],
      environmentId: null,
      searchQuery: "login",
      now: NOW,
    });

    expect(items.map((item) => [item.thread.id, item.variant])).toEqual([
      ["match", "card"],
      ["settled", "slim"],
    ]);
  });

  it("forgives a typo even when a hidden thread matches the query exactly", () => {
    const { items } = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("visible"), title: "Restore drag handles" }),
        makeThread({ id: ThreadId.make("archived"), title: "Drga notes", archivedAt: NOW }),
      ],
      environmentId: null,
      searchQuery: "drga",
      now: NOW,
    });

    expect(items.map((item) => item.thread.id)).toEqual(["visible"]);
  });

  it("scopes the flat list to every environment member of a logical project", () => {
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const projectId = ProjectId.make("project-1");
    const { items } = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("local"), projectId, title: "Local" }),
        makeThread({
          environmentId: remoteEnvironmentId,
          id: ThreadId.make("remote"),
          projectId,
          title: "Remote",
        }),
      ],
      environmentId: null,
      projectRefs: [
        { environmentId, projectId },
        { environmentId: remoteEnvironmentId, projectId },
      ],
      searchQuery: "",
      now: NOW,
    });

    expect(items.map((item) => item.thread.id)).toEqual(["local", "remote"]);
  });
});

describe("buildThreadListV2Items settled paging", () => {
  it("caps the settled tail at settledLimit and reports the hidden count", () => {
    const threads = [
      makeThread({ id: ThreadId.make("active"), title: "Active" }),
      ...Array.from({ length: 4 }, (_, index) =>
        makeThread({
          id: ThreadId.make(`settled-${index}`),
          title: `Settled ${index}`,
          settledOverride: "settled",
          settledAt: `2026-06-01T0${index}:10:00.000Z`,
          latestUserMessageAt: `2026-06-01T0${index}:00:00.000Z`,
          latestRun: {
            runId: RunId.make(`run-${index}`),
            status: "completed",
            requestedAt: `2026-06-01T0${index}:00:00.000Z`,
            startedAt: `2026-06-01T0${index}:00:00.000Z`,
            completedAt: `2026-06-01T0${index}:10:00.000Z`,
            assistantMessageId: null,
          },
        }),
      ),
    ];

    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      settledLimit: 2,
      now: NOW,
    });

    expect(layout.hiddenSettledCount).toBe(2);
    expect(layout.items.filter((item) => item.variant === "slim")).toHaveLength(2);
    expect(layout.items.map((item) => item.thread.id)).toEqual([
      "active",
      "settled-3",
      "settled-2",
    ]);
  });

  it("lists only loaded settled rows and counts the threads the shell left out", () => {
    const settled = (index: number) =>
      makeThread({
        id: ThreadId.make(`settled-${index}`),
        title: `Settled ${index}`,
        settledOverride: "settled",
        settledAt: `2026-06-0${index}T00:00:00.000Z`,
      });
    const threads = [settled(1), settled(2), settled(3)];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      settledLimit: 10,
      now: NOW,
      // settled-1 came back mid-session, below the loaded range; the route keeps it visible.
      isListedSettled: (thread) => thread.id !== "settled-1",
      unloadedSettledCount: 40,
      selectedThreadKey: `${threads[0]!.environmentId}:settled-1`,
    });
    expect(layout.items.map((item) => item.thread.id)).toEqual([
      "settled-3",
      "settled-2",
      "settled-1",
    ]);
    expect(layout.settledCount).toBe(43);
    expect(layout.hiddenSettledCount).toBe(40);

    // A scope whose settled threads are all older still shows its Settled header.
    const unloadedOnly = buildThreadListV2Items({
      threads: [],
      environmentId: null,
      searchQuery: "",
      settledLimit: 10,
      now: NOW,
      unloadedSettledCount: 5,
    });
    expect(unloadedOnly.settledCount).toBe(5);
    expect(unloadedOnly.settledShelfHeaderIndex).toBe(0);
  });
});

describe("buildThreadListV2Items settled sort reuse", () => {
  const otherEnvironmentId = EnvironmentId.make("environment-2");

  function makeSettled(
    id: string,
    settledAt: string,
    overrides: Partial<EnvironmentThreadShell> = {},
  ): EnvironmentThreadShell {
    return makeThread({
      id: ThreadId.make(id),
      title: id,
      settledOverride: "settled",
      settledAt,
      ...overrides,
    });
  }

  function settledOrder(
    threads: ReadonlyArray<EnvironmentThreadShell>,
    scope: EnvironmentId | null = null,
  ) {
    return buildThreadListV2Items({
      threads,
      environmentId: scope,
      searchQuery: "",
      now: NOW,
    })
      .items.filter((item) => item.variant === "slim")
      .map((item) => `${item.thread.environmentId}:${item.thread.id}`);
  }

  const older = makeSettled("older", "2026-06-01T01:00:00.000Z");
  const newer = makeSettled("newer", "2026-06-01T03:00:00.000Z");
  const middle = makeSettled("middle", "2026-06-01T02:00:00.000Z");

  it("re-sorts when a settled row is replaced, added, or removed", () => {
    expect(settledOrder([older, newer])).toEqual([
      `${environmentId}:newer`,
      `${environmentId}:older`,
    ]);
    const resettledOlder = makeSettled("older", "2026-06-01T04:00:00.000Z");
    expect(settledOrder([resettledOlder, newer])).toEqual([
      `${environmentId}:older`,
      `${environmentId}:newer`,
    ]);
    expect(settledOrder([resettledOlder, newer, middle])).toEqual([
      `${environmentId}:older`,
      `${environmentId}:newer`,
      `${environmentId}:middle`,
    ]);
    expect(settledOrder([newer, middle])).toEqual([
      `${environmentId}:newer`,
      `${environmentId}:middle`,
    ]);
  });

  it("recomputes when builds alternate between environments", () => {
    const remoteOlder = makeSettled("remote-older", "2026-06-01T01:30:00.000Z", {
      environmentId: otherEnvironmentId,
    });
    const remoteNewer = makeSettled("remote-newer", "2026-06-01T05:00:00.000Z", {
      environmentId: otherEnvironmentId,
    });
    const threads = [older, newer, remoteOlder, remoteNewer];

    for (let round = 0; round < 2; round += 1) {
      expect(settledOrder(threads, environmentId)).toEqual([
        `${environmentId}:newer`,
        `${environmentId}:older`,
      ]);
      expect(settledOrder(threads, otherEnvironmentId)).toEqual([
        `${otherEnvironmentId}:remote-newer`,
        `${otherEnvironmentId}:remote-older`,
      ]);
    }
  });
});

function makePendingTask(id: string): PendingNewTask {
  const creation = {
    projectId: ProjectId.make("project-1"),
    workspaceMode: "worktree" as const,
    branch: null,
    worktreePath: null,
  };
  return {
    kind: "pending",
    key: `pending-task:${id}`,
    environmentId,
    projectId: creation.projectId,
    projectTitle: undefined,
    projectCwd: undefined,
    branch: null,
    title: id,
    createdAt: NOW,
    message: {
      environmentId,
      threadId: ThreadId.make(`thread-${id}`),
      messageId: MessageId.make(id),
      commandId: CommandId.make(`command-${id}`),
      text: id,
      attachments: [],
      createdAt: NOW,
      creation,
    },
    creation,
  };
}

describe("buildThreadListV2ListItems", () => {
  const layout = buildThreadListV2Items({
    threads: [
      makeThread({ id: ThreadId.make("active"), title: "active" }),
      makeThread({
        id: ThreadId.make("settled"),
        title: "settled",
        settledOverride: "settled",
        settledAt: NOW,
      }),
    ],
    environmentId: null,
    searchQuery: "",
    now: NOW,
  });

  it("leads the list with unsent drafts and queued tasks, preserving section dividers", () => {
    const items = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [
        {
          kind: "draft",
          key: "draft-task:new-task:unsent",
          environmentId,
          projectId: ProjectId.make("project-1"),
          projectTitle: undefined,
          projectCwd: undefined,
          title: "unsent",
          createdAt: NOW,
          draftKey: "new-task:unsent",
          draft: {
            text: "unsent",
            attachments: [],
            project: { environmentId, projectId: ProjectId.make("project-1"), createdAt: NOW },
          },
        },
        makePendingTask("queued-1"),
        makePendingTask("queued-2"),
      ],
      settledCount: layout.settledCount,
      settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
    });

    expect(
      items.map((item) =>
        item.type === "v2-pending"
          ? item.pendingTask.title
          : item.type === "v2-thread"
            ? item.item.thread.id
            : item.type === "v2-snoozed-shelf"
              ? "snoozed-shelf"
              : "settled-shelf",
      ),
    ).toEqual(["unsent", "queued-1", "queued-2", "active", "settled-shelf", "settled"]);
    expect(threadJumpTarget(items, "thread.jump.1")).toMatchObject({
      pendingTask: { draftKey: "new-task:unsent" },
    });
    expect(
      items.flatMap((item) => (item.type === "v2-pending" ? [item.showPendingDivider] : [])),
    ).toEqual([true, false, false]);
    expect(
      items.map((item) =>
        item.type === "v2-thread" || item.type === "v2-pending" ? item.showTrailingDivider : null,
      ),
    ).toEqual([true, true, true, false, null, false]);
  });

  it("places queued tasks above active rows and a collapsed snoozed shelf", () => {
    const snoozedLayout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "active" }),
        makeThread({
          id: ThreadId.make("snoozed"),
          title: "snoozed",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("settled"),
          title: "settled",
          settledOverride: "settled",
          settledAt: NOW,
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });
    const items = buildThreadListV2ListItems({
      items: snoozedLayout.items,
      pendingTasks: [makePendingTask("queued")],
      snoozedCount: snoozedLayout.snoozedCount,
      snoozedShelfExpanded: false,
      snoozedShelfHeaderIndex: snoozedLayout.snoozedShelfHeaderIndex,
      settledCount: snoozedLayout.settledCount,
      settledShelfHeaderIndex: snoozedLayout.settledShelfHeaderIndex,
    });

    expect(items.map((item) => item.type)).toEqual([
      "v2-pending",
      "v2-thread",
      "v2-snoozed-shelf",
      "v2-settled-shelf",
      "v2-thread",
    ]);
    expect(threadJumpTarget(items, "thread.jump.1")).toMatchObject({
      type: "v2-pending",
      pendingTask: { key: "pending-task:queued" },
    });
    expect(threadJumpTarget(items, "thread.jump.2")).toMatchObject({
      item: { thread: { id: "active" } },
    });
    expect(threadJumpTarget(items, "thread.jump.3")).toMatchObject({
      item: { thread: { id: "settled" } },
    });
    expect(threadJumpTarget(items, "thread.jump.4")).toBeNull();
  });
});

describe("pending mobile thread moves", () => {
  function fixture(section: "active" | "pinned" = "active") {
    const rows = ["a", "b", "c"].map((id, index) =>
      makeThread({
        id: ThreadId.make(id),
        title: id === "a" ? "hidden" : "match",
        createdAt: `2026-06-01T0${3 - index}:00:00.000Z`,
        pinnedAt: section === "pinned" ? `2026-06-01T0${3 - index}:00:00.000Z` : null,
      }),
    );
    const ordered = getThreadListV2OrderedSection({ threads: rows, section, now: NOW });
    const orderedIds = ordered.map((row) => `${row.environmentId}:${row.id}`);
    const movedId = orderedIds[2]!;
    const assignments = planPinnedReorder({
      orderedIds: orderedIds.toSpliced(2, 1).toSpliced(1, 0, movedId),
      keysById: new Map(orderedIds.map((id) => [id, null])),
      movedId,
    })!;
    const pending = createPendingThreadOrder({
      section,
      ordered,
      movedId,
      direction: "up",
      assignments,
    });
    const update = (current: EnvironmentThreadShell[], assignment: (typeof assignments)[number]) =>
      current.map((row) =>
        `${row.environmentId}:${row.id}` === assignment.id
          ? {
              ...row,
              [section === "pinned" ? "pinOrderKey" : "activeOrderKey"]: assignment.orderKey,
            }
          : row,
      );
    return { rows, assignments, pending, update };
  }

  function layout(
    rows: EnvironmentThreadShell[],
    pendingOrder: PendingThreadOrder | null,
    searchQuery = "",
  ) {
    return buildThreadListV2Items({
      threads: rows,
      pendingOrder,
      environmentId: null,
      searchQuery,
      now: NOW,
    }).items.map((item) => item.thread.id);
  }

  it.each(["active", "pinned"] as const)(
    "holds %s order through every intermediate key upsert",
    (section) => {
      const { rows, assignments, pending, update } = fixture(section);
      let current = rows;
      let hold: PendingThreadOrder | null = pending;
      const desired = pending.orderedIds.map((id) => id.split(":")[1]);
      expect(layout(current, hold)).toEqual(desired);
      for (const assignment of assignments) {
        current = update(current, assignment);
        hold = reconcilePendingThreadOrder(
          hold!,
          getThreadListV2OrderedSection({ threads: current, section, now: NOW }),
        );
        expect(hold).not.toBeNull();
        expect(layout(current, hold)).toEqual(desired);
      }
      expect(reconcilePendingThreadOrder({ ...hold!, commandsComplete: true }, current)).toBeNull();
      expect(layout(current, null)).toEqual(desired);
    },
  );

  it("keeps the action guard pending when receipts precede canonical shells", () => {
    const { rows, assignments, pending, update } = fixture();
    let hold: PendingThreadOrder | null = { ...pending, commandsComplete: true };
    let current = rows;
    expect(reconcilePendingThreadOrder(hold, current)).toBe(hold);
    for (const [index, assignment] of assignments.entries()) {
      current = update(current, assignment);
      hold = reconcilePendingThreadOrder(hold!, current);
      expect(hold === null).toBe(index === assignments.length - 1);
      expect(layout(current, hold)).toEqual(["a", "c", "b"]);
    }
  });

  it("releases for real section membership and foreign key changes", () => {
    const { rows, pending } = fixture();
    expect(reconcilePendingThreadOrder(pending, rows.slice(1))).toBeNull();
    const newRow = makeThread({ id: ThreadId.make("new"), title: "new" });
    expect(reconcilePendingThreadOrder(pending, [...rows, newRow])).toBeNull();
    expect(
      reconcilePendingThreadOrder(
        pending,
        rows.map((row, index) => (index === 0 ? { ...row, activeOrderKey: "zz" } : row)),
      ),
    ).toBeNull();
    const settled = rows.map((row, index) =>
      index === 0 ? { ...row, settledOverride: "settled" as const } : row,
    );
    expect(layout(settled, pending)).toEqual(layout(settled, null));
  });

  it("does not hide a concurrent return to a previously confirmed key", () => {
    const { rows, assignments, pending, update } = fixture();
    const confirmed = reconcilePendingThreadOrder(pending, update(rows, assignments[0]!))!;
    expect(reconcilePendingThreadOrder(confirmed, rows)).toBeNull();
  });

  it("preserves the hold for activity but releases for a reopened sort anchor", () => {
    const { rows, pending } = fixture();
    expect(
      reconcilePendingThreadOrder(
        pending,
        rows.map((row) => ({ ...row, updatedAt: NOW })),
      ),
    ).toBe(pending);
    expect(
      reconcilePendingThreadOrder(
        pending,
        rows.map((row, index) => (index === 0 ? { ...row, unsettledAt: NOW } : row)),
      ),
    ).toBeNull();
  });
});

describe("mobile move availability", () => {
  const oldEnvironment = EnvironmentId.make("older-server");
  function rows(section: "active" | "pinned", keys: readonly (string | null)[]) {
    return keys.map((key, index) =>
      makeThread({
        id: ThreadId.make(`move-${index}`),
        title: `Move ${index}`,
        environmentId: index === 1 ? oldEnvironment : environmentId,
        activeOrderKey: section === "active" ? key : null,
        pinOrderKey: section === "pinned" ? key : null,
        pinnedAt: section === "pinned" ? NOW : null,
      }),
    );
  }

  it.each(["active", "pinned"] as const)(
    "keeps unsupported keyed %s neighbors as usable anchors",
    (section) => {
      const ordered = rows(section, ["bb", "dd", "ff"]);
      const plan = createThreadMovePlanner({
        ordered,
        section,
        reorderableEnvironmentIds: new Set([environmentId]),
      });
      const assignments = plan(`${environmentId}:move-0`, "down");
      expect(assignments).toHaveLength(1);
      expect(assignments![0]!.id).toBe(`${environmentId}:move-0`);
      expect(assignments![0]!.orderKey > "dd").toBe(true);
      expect(assignments![0]!.orderKey < "ff").toBe(true);
      expect(plan(`${oldEnvironment}:move-1`, "up")).toBeNull();
      expect(plan(`${environmentId}:move-0`, "up")).toBeNull();
    },
  );

  it.each(["active", "pinned"] as const)(
    "disables %s moves requiring unsupported keyless materialization",
    (section) => {
      const ordered = rows(section, [null, null, null]);
      const plan = createThreadMovePlanner({
        ordered,
        section,
        reorderableEnvironmentIds: new Set([environmentId]),
      });
      expect(plan(`${environmentId}:move-0`, "down")).toBeNull();
      expect(plan(`${environmentId}:move-2`, "up")).toBeNull();
      const supported = createThreadMovePlanner({
        ordered,
        section,
        reorderableEnvironmentIds: new Set([environmentId, oldEnvironment]),
      });
      expect(supported(`${environmentId}:move-0`, "down")).toHaveLength(3);
    },
  );

  it.each(["active", "pinned"] as const)(
    "reserves snoozed %s keys when moving visible rows",
    (section) => {
      const ordered = rows(section, ["bb", "dd", "ff"]);
      const input = { ordered, section, reorderableEnvironmentIds: new Set([environmentId]) };
      const collision = createThreadMovePlanner(input)(`${environmentId}:move-0`, "down")![0]!
        .orderKey;
      const hidden = {
        ...ordered[0]!,
        id: ThreadId.make("snoozed"),
        snoozedAt: NOW,
        snoozedUntil: "2099-01-01T00:00:00.000Z",
        pinOrderKey: section === "pinned" ? collision : null,
        activeOrderKey: section === "active" ? collision : null,
      };
      const assignments = createThreadMovePlanner({ ...input, allThreads: [...ordered, hidden] })(
        `${environmentId}:move-0`,
        "down",
      );
      expect(assignments).toHaveLength(1);
      expect(assignments![0]!.orderKey).not.toBe(collision);
      expect(assignments![0]!.orderKey > "dd" && assignments![0]!.orderKey < "ff").toBe(true);
    },
  );
});

describe("thread drag destinations", () => {
  it("moves across multiple rows while keeping hidden anchors in place", () => {
    expect(
      threadOrderAfterMove(["a", "hidden", "b", "c"], "c", {
        targetId: "a",
        placement: "before",
      }),
    ).toEqual(["c", "a", "hidden", "b"]);
    expect(
      threadOrderAfterMove(["a", "hidden", "b", "c"], "a", {
        targetId: "b",
        placement: "after",
      }),
    ).toEqual(["hidden", "b", "a", "c"]);
  });

  it.each(["active", "pinned"] as const)(
    "persists a dropped %s row and holds its order until confirmed",
    (section) => {
      const ordered = ["a", "b", "c", "d"].map((id) =>
        makeThread({
          id: ThreadId.make(id),
          title: id,
          pinnedAt: section === "pinned" ? NOW : null,
        }),
      );
      const ids = ordered.map((row) => `${row.environmentId}:${row.id}`);
      const direction = { targetId: ids[0]!, placement: "before" as const };
      const assignments = createThreadMovePlanner({
        ordered,
        section,
        reorderableEnvironmentIds: new Set([environmentId]),
      })(ids[3]!, direction)!;
      const pending = createPendingThreadOrder({
        section,
        ordered,
        movedId: ids[3]!,
        direction,
        assignments,
      });
      expect(pending.orderedIds).toEqual([ids[3], ids[0], ids[1], ids[2]]);
      const field = section === "pinned" ? "pinOrderKey" : "activeOrderKey";
      const confirmed = ordered.map((row) => ({
        ...row,
        [field]:
          assignments.find((a) => a.id === `${row.environmentId}:${row.id}`)?.orderKey ??
          row[field],
      }));
      expect(
        getThreadListV2OrderedSection({ threads: confirmed, section, now: NOW }).map(
          (row) => `${row.environmentId}:${row.id}`,
        ),
      ).toEqual(pending.orderedIds);
      expect(
        reconcilePendingThreadOrder({ ...pending, commandsComplete: true }, confirmed),
      ).toBeNull();
    },
  );

  it("moves past an old server's keyless row by writing only the moved row", () => {
    const old = EnvironmentId.make("old-server");
    const ordered = [environmentId, old, environmentId].map((env, index) =>
      makeThread({
        id: ThreadId.make(String(index)),
        title: String(index),
        environmentId: env,
      }),
    );
    expect(
      createThreadMovePlanner({
        ordered,
        section: "active",
        reorderableEnvironmentIds: new Set([environmentId]),
      })(`${environmentId}:2`, { targetId: `${environmentId}:0`, placement: "before" }),
    ).toEqual([{ id: `${environmentId}:2`, orderKey: expect.any(String) }]);
  });
});

it("moves past an old server one step or in a long drop", () => {
  const old = EnvironmentId.make("old-server");
  const ordered = [
    makeThread({ id: ThreadId.make("a"), title: "a" }),
    makeThread({ id: ThreadId.make("b"), title: "b", environmentId: old }),
    makeThread({ id: ThreadId.make("c"), title: "c", activeOrderKey: "h" }),
    makeThread({ id: ThreadId.make("d"), title: "d", activeOrderKey: "p" }),
  ];
  const planner = createThreadMovePlanner({
    ordered,
    section: "active",
    reorderableEnvironmentIds: new Set([environmentId]),
  });
  const movedId = `${environmentId}:a`;
  expect(planner(movedId, "up")).toBeNull();
  expect(planner(movedId, "down")?.map(({ id }) => id)).toEqual([movedId]);
  const assignments = planner(movedId, { targetId: `${environmentId}:d`, placement: "after" });
  expect(assignments).toHaveLength(1);
  expect(assignments![0]!.id).toBe(movedId);
  expect(assignments![0]!.orderKey > "p").toBe(true);
});

describe("cross-section thread drops", () => {
  it.each(["pinned", "active"] as const)("inserts into an empty %s section", (section) => {
    const thread = makeThread({ id: ThreadId.make("source"), title: "source" });
    const id = `${thread.environmentId}:${thread.id}`;
    const destination = { section, targetId: null, placement: "before" as const };
    expect(threadOrderAfterMove([], id, destination)).toEqual([id]);
    const plan = createThreadMovePlanner({
      ordered: [],
      allThreads: [thread],
      section,
      reorderableEnvironmentIds: new Set([environmentId]),
    })(id, destination);
    expect(plan).toHaveLength(1);
    expect(plan![0]!.id).toBe(id);
  });
  it("places an incoming row between existing anchors without rewriting them", () => {
    const a = makeThread({ id: ThreadId.make("a"), title: "a", pinOrderKey: "h" });
    const b = makeThread({ id: ThreadId.make("b"), title: "b", pinOrderKey: "z" });
    const source = makeThread({ id: ThreadId.make("source"), title: "source" });
    const id = `${environmentId}:source`;
    const destination = {
      section: "pinned" as const,
      targetId: `${environmentId}:b`,
      placement: "before" as const,
    };
    const plan = createThreadMovePlanner({
      ordered: [a, b],
      allThreads: [a, b, source],
      section: "pinned",
      reorderableEnvironmentIds: new Set([environmentId]),
    })(id, destination);
    expect(plan).toHaveLength(1);
    expect(plan![0]!.orderKey > "h" && plan![0]!.orderKey < "z").toBe(true);
    expect(
      threadOrderAfterMove([`${environmentId}:a`, `${environmentId}:b`], id, destination),
    ).toEqual([`${environmentId}:a`, id, `${environmentId}:b`]);
  });
  it("rejects removed targets and unsupported incoming sources", () => {
    expect(
      threadOrderAfterMove(["a"], "source", {
        section: "active",
        targetId: "gone",
        placement: "before",
      }),
    ).toBeNull();
    const source = makeThread({ id: ThreadId.make("source"), title: "source" });
    expect(
      createThreadMovePlanner({
        ordered: [],
        allThreads: [source],
        section: "active",
        reorderableEnvironmentIds: new Set(),
      })(`${environmentId}:source`, { section: "active", targetId: null, placement: "before" }),
    ).toBeNull();
  });
  it("clears pinning, settlement and snooze when returning a parked thread to Active", () => {
    const thread = makeThread({
      id: ThreadId.make("parked"),
      title: "parked",
      pinnedAt: NOW,
      settledOverride: "settled",
      snoozedAt: NOW,
      snoozedUntil: "2099-01-01T00:00:00.000Z",
    });
    expect(threadDropLifecycle(thread, "active", NOW)).toEqual({
      pin: false,
      unpin: true,
      unsettle: true,
      unsnooze: true,
    });
    expect(threadDropLifecycle(thread, "pinned", NOW)).toEqual({
      pin: true,
      unpin: false,
      unsettle: false,
      unsnooze: false,
    });
  });
});

it("excludes subagents from navigation, search and ordering while retaining user forks", () => {
  const root = makeThread({ id: ThreadId.make("root"), title: "Root" });
  const child = makeThread({
    id: ThreadId.make("child"),
    title: "Child",
    lineage: { parentThreadId: root.id, rootThreadId: root.id, relationshipToParent: "subagent" },
  });
  const fork = makeThread({
    id: ThreadId.make("fork"),
    title: "Fork",
    lineage: { parentThreadId: root.id, rootThreadId: root.id, relationshipToParent: "fork" },
  });
  const threads = [root, child, fork];
  expect(
    buildThreadListV2Items({ threads, environmentId: null, searchQuery: "", now: NOW }).items.map(
      (item) => item.thread.id,
    ),
  ).toEqual([fork.id, root.id]);
  expect(
    buildThreadListV2Items({ threads, environmentId: null, searchQuery: "Child", now: NOW }).items,
  ).toEqual([]);
  expect(
    getThreadListV2OrderedSection({ threads, section: "active", now: NOW }).map(
      (thread) => thread.id,
    ),
  ).toEqual([fork.id, root.id]);
});

const BASE_MS = Date.parse(NOW);
const isoAt = (ms: number) => new Date(ms).toISOString();
const MINUTE_MS = 60_000;

function buildTickList(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  clockMs: number,
  pendingTasks: ReadonlyArray<PendingNewTask>,
  options?: {
    readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
    readonly queuedThreadKeys?: ReadonlySet<string>;
    readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
    readonly shelfPreferencesLoading?: boolean;
  },
): ThreadListV2ListItem[] {
  const now = isoAt(clockMs);
  const layout = buildThreadListV2Items({
    threads,
    environmentId: null,
    searchQuery: "",
    now,
    snoozedShelfExpanded: true,
  });
  return buildThreadListV2ListItems({
    items: layout.items,
    pendingTasks,
    snoozedCount: layout.snoozedCount,
    snoozedShelfExpanded: true,
    snoozedShelfHeaderIndex: layout.snoozedShelfHeaderIndex,
    settledCount: layout.settledCount,
    settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
    snoozeLabelNow: now,
    ...(options?.snoozeEnvironmentIds
      ? { snoozeEnvironmentIds: options.snoozeEnvironmentIds }
      : {}),
    ...(options?.queuedThreadKeys ? { queuedThreadKeys: options.queuedThreadKeys } : {}),
    ...(options?.moveAvailability ? { moveAvailability: options.moveAvailability } : {}),
    ...(options?.shelfPreferencesLoading !== undefined
      ? { shelfPreferencesLoading: options.shelfPreferencesLoading }
      : {}),
  });
}

function itemsByThreadKey(items: ReadonlyArray<ThreadListV2ListItem>) {
  const byKey = new Map<string, ThreadListV2ListItem>();
  for (const item of items) byKey.set(item.key, item);
  return byKey;
}

describe("threadListV2ListItemsAreEqual", () => {
  const thread = makeThread({
    id: ThreadId.make("eq"),
    title: "eq",
    latestUserMessageAt: isoAt(BASE_MS - 5 * MINUTE_MS),
  });
  const layout = buildThreadListV2Items({
    threads: [thread],
    environmentId: null,
    searchQuery: "",
    now: NOW,
  });
  const queued = makePendingTask("eq-queued");
  const build = () =>
    buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [queued],
      snoozeLabelNow: NOW,
    });

  it("treats rebuilt wrappers over identical rows as equal", () => {
    const first = build();
    const second = build();
    expect(first.length).toBe(second.length);
    for (let index = 0; index < first.length; index += 1) {
      expect(first[index]).not.toBe(second[index]);
      expect(threadListV2ListItemsAreEqual(first[index]!, second[index]!)).toBe(true);
    }
  });

  it("notices a changed wake countdown label", () => {
    const snoozedLayout = buildThreadListV2Items({
      threads: [
        makeThread({
          id: ThreadId.make("wake"),
          title: "wake",
          snoozedAt: NOW,
          snoozedUntil: isoAt(BASE_MS + 61 * MINUTE_MS),
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
    });
    const earlier = buildThreadListV2ListItems({
      items: snoozedLayout.items,
      pendingTasks: [],
      snoozedShelfExpanded: true,
      snoozeLabelNow: NOW,
    });
    const later = buildThreadListV2ListItems({
      items: snoozedLayout.items,
      pendingTasks: [],
      snoozedShelfExpanded: true,
      snoozeLabelNow: isoAt(BASE_MS + MINUTE_MS),
    });
    const rows = (items: ThreadListV2ListItem[]) => {
      const row = items.find((item) => item.key === `v2-thread:${environmentId}:wake`);
      expect(row?.type).toBe("v2-thread");
      if (row?.type !== "v2-thread") throw new Error("missing snoozed row");
      return row;
    };
    expect(rows(earlier).snoozeWakeLabelText).toBe("2h");
    expect(rows(later).snoozeWakeLabelText).toBe("1h");
    expect(threadListV2ListItemsAreEqual(rows(earlier), rows(later))).toBe(false);
  });

  it("notices a trailing-divider flip caused by a neighbour change", () => {
    const threadA = makeThread({ id: ThreadId.make("flip-a"), title: "flip a" });
    const threadB = makeThread({ id: ThreadId.make("flip-b"), title: "flip b" });
    const bare = buildThreadListV2ListItems({
      items: buildThreadListV2Items({
        threads: [threadA, threadB],
        environmentId: null,
        searchQuery: "",
        now: NOW,
      }).items,
      pendingTasks: [],
      snoozeLabelNow: NOW,
    });
    const settledB = makeThread({
      id: ThreadId.make("flip-b"),
      title: "flip b",
      settledOverride: "settled",
      settledAt: NOW,
    });
    const withSettled = buildThreadListV2ListItems({
      items: buildThreadListV2Items({
        threads: [threadA, settledB],
        environmentId: null,
        searchQuery: "",
        now: NOW,
      }).items,
      pendingTasks: [],
      settledCount: 1,
      settledShelfHeaderIndex: 1,
      snoozeLabelNow: NOW,
    });
    const firstA = bare[0]!;
    const secondA = withSettled[0]!;
    expect(firstA.type === "v2-thread" && firstA.showTrailingDivider).toBe(true);
    expect(secondA.type === "v2-thread" && secondA.showTrailingDivider).toBe(false);
    expect(threadListV2ListItemsAreEqual(firstA, secondA)).toBe(false);
  });
});

describe("thread list Woke marker", () => {
  const wokeAt = isoAt(BASE_MS - MINUTE_MS);
  const thread = makeThread({
    id: ThreadId.make("woke"),
    title: "Woke",
    latestUserMessageAt: isoAt(BASE_MS - 90 * MINUTE_MS),
    snoozedAt: isoAt(BASE_MS - 60 * MINUTE_MS),
    snoozedUntil: wokeAt,
    lastVisitedAt: null,
  });

  it("keeps a timer wake through a plain visit until acknowledgement reaches its timestamp", () => {
    expect(resolveThreadListV2WokeAt(thread, { now: NOW })).toBe(wokeAt);
    expect(
      resolveThreadListV2WokeAt(
        { ...thread, lastVisitedAt: isoAt(BASE_MS - 30 * MINUTE_MS) },
        { now: NOW },
      ),
    ).toBe(wokeAt);
    expect(
      resolveThreadListV2WokeAt({ ...thread, lastVisitedAt: wokeAt }, { now: NOW }),
    ).toBeNull();
    expect(resolveThreadListV2WokeAt({ ...thread, lastVisitedAt: "invalid" }, { now: NOW })).toBe(
      wokeAt,
    );
  });

  it("stays hidden while snoozed, after settling, and on servers without visited tracking", () => {
    expect(resolveThreadListV2WokeAt(thread, { now: isoAt(BASE_MS - 2 * MINUTE_MS) })).toBeNull();
    expect(
      resolveThreadListV2WokeAt({ ...thread, settledOverride: "settled" }, { now: NOW }),
    ).toBeNull();
    expect(
      resolveThreadListV2WokeAt({ ...thread, lastVisitedAt: undefined }, { now: NOW }),
    ).toBeNull();
    expect(resolveThreadListV2WokeAt({ ...thread, snoozedUntil: null }, { now: NOW })).toBeNull();
  });

  it("keeps an early failure wake acknowledged after the scheduled time passes", () => {
    const completedAt = isoAt(BASE_MS - 2 * MINUTE_MS);
    const failed = makeThread({
      ...thread,
      snoozedUntil: isoAt(BASE_MS + MINUTE_MS),
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: "Run failed",
        updatedAt: completedAt,
      },
      latestRun: {
        runId: RunId.make("woke-run"),
        status: "failed",
        requestedAt: isoAt(BASE_MS - 3 * MINUTE_MS),
        startedAt: isoAt(BASE_MS - 3 * MINUTE_MS),
        completedAt,
        assistantMessageId: null,
      },
    });
    expect(resolveThreadListV2WokeAt(failed, { now: NOW })).toBe(completedAt);
    expect(
      resolveThreadListV2WokeAt(
        { ...failed, lastVisitedAt: completedAt },
        { now: isoAt(BASE_MS + 2 * MINUTE_MS) },
      ),
    ).toBeNull();
  });

  it("updates a recycled row at the wake boundary even without a new shell or minute tick", () => {
    const waking = { ...thread, snoozedUntil: isoAt(BASE_MS + 30_000) };
    const layout = (now: string) =>
      buildThreadListV2Items({
        threads: [waking],
        environmentId: null,
        searchQuery: "",
        now,
        snoozeEnvironmentIds: new Set<EnvironmentId>(),
      });
    const list = (now: string) =>
      buildThreadListV2ListItems({
        items: layout(now).items,
        pendingTasks: [],
        snoozeLabelNow: isoAt(BASE_MS),
      });
    const before = list(NOW)[0]!;
    const after = list(isoAt(BASE_MS + 37_500))[0]!;
    expect(before.type === "v2-thread" && before.item.wokeAt).toBeNull();
    expect(after.type === "v2-thread" && after.item.wokeAt).toBe(waking.snoozedUntil);
    expect(after.type === "v2-thread" && after.timeLabel).toBe("");
    expect(threadListV2ListItemsAreEqual(before, after)).toBe(false);
  });
});

describe("buildThreadListV2ListItems row-state stamps", () => {
  const readyThread = makeThread({
    id: ThreadId.make("stamp-ready"),
    title: "stamp ready",
    latestUserMessageAt: isoAt(BASE_MS - 5 * MINUTE_MS),
  });
  const settledThread = makeThread({
    id: ThreadId.make("stamp-settled"),
    title: "stamp settled",
    settledOverride: "settled",
    settledAt: isoAt(BASE_MS - 3 * 24 * 60 * MINUTE_MS),
  });
  const allEnvironments = new Set<EnvironmentId>([environmentId]);

  it("ages a read row from its latest reply", () => {
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    vi.useFakeTimers({ now: BASE_MS });
    const label = (latestUserMessageAt: string, completedAt: string) => {
      const thread = makeThread({
        id: ThreadId.make("stamp-read"),
        title: "stamp read",
        latestUserMessageAt,
        lastVisitedAt: isoAt(BASE_MS),
        latestRun: {
          runId: RunId.make("stamp-read-run"),
          status: "completed",
          requestedAt: latestUserMessageAt,
          startedAt: latestUserMessageAt,
          completedAt,
          assistantMessageId: null,
        },
      });
      const row = buildTickList([thread], BASE_MS, [])[0]!;
      return row.type === "v2-thread" ? row.timeLabel : null;
    };
    expect(label(isoAt(BASE_MS - 40 * MINUTE_MS), isoAt(BASE_MS - 2 * MINUTE_MS))).toBe("2m");
  });

  it("stamps queued outbox messages onto the matching row and notices removal", () => {
    const queued = buildTickList([readyThread, settledThread], BASE_MS, [], {
      queuedThreadKeys: new Set([`${environmentId}:stamp-ready`]),
      snoozeEnvironmentIds: allEnvironments,
    });
    const plain = buildTickList([readyThread, settledThread], BASE_MS, [], {
      queuedThreadKeys: new Set<string>(),
      snoozeEnvironmentIds: allEnvironments,
    });
    const byKey = (items: ThreadListV2ListItem[]) => itemsByThreadKey(items);
    const readyQueued = byKey(queued).get(`v2-thread:${environmentId}:stamp-ready`)!;
    const readyPlain = byKey(plain).get(`v2-thread:${environmentId}:stamp-ready`)!;
    const settledQueued = byKey(queued).get(`v2-thread:${environmentId}:stamp-settled`)!;
    const settledPlain = byKey(plain).get(`v2-thread:${environmentId}:stamp-settled`)!;
    expect(readyQueued.type === "v2-thread" && readyQueued.hasQueuedMessages).toBe(true);
    expect(readyPlain.type === "v2-thread" && readyPlain.hasQueuedMessages).toBe(false);
    expect(threadListV2ListItemsAreEqual(readyQueued, readyPlain)).toBe(false);
    expect(threadListV2ListItemsAreEqual(settledQueued, settledPlain)).toBe(true);
  });

  it("notices move-availability changes on card rows without a shell update", () => {
    const permissive = new Map([
      [`${environmentId}:stamp-ready`, { canMoveUp: true, canMoveDown: true }],
      [`${environmentId}:stamp-settled`, { canMoveUp: true, canMoveDown: true }],
    ]);
    const blocked = new Map([
      [`${environmentId}:stamp-settled`, { canMoveUp: true, canMoveDown: true }],
    ]);
    const open = buildTickList([readyThread, settledThread], BASE_MS, [], {
      moveAvailability: permissive,
      snoozeEnvironmentIds: allEnvironments,
    });
    const closed = buildTickList([readyThread, settledThread], BASE_MS, [], {
      moveAvailability: blocked,
      snoozeEnvironmentIds: allEnvironments,
    });
    const readyOpen = itemsByThreadKey(open).get(`v2-thread:${environmentId}:stamp-ready`)!;
    const readyClosed = itemsByThreadKey(closed).get(`v2-thread:${environmentId}:stamp-ready`)!;
    expect(readyOpen.type === "v2-thread" && readyOpen.canMoveUp).toBe(true);
    expect(readyClosed.type === "v2-thread" && readyClosed.canMoveUp).toBe(false);
    expect(threadListV2ListItemsAreEqual(readyOpen, readyClosed)).toBe(false);
    const settledOpen = itemsByThreadKey(open).get(`v2-thread:${environmentId}:stamp-settled`)!;
    const settledClosed = itemsByThreadKey(closed).get(`v2-thread:${environmentId}:stamp-settled`)!;
    expect(settledOpen.type === "v2-thread" && settledOpen.canMoveUp).toBe(false);
    expect(threadListV2ListItemsAreEqual(settledOpen, settledClosed)).toBe(true);
  });
});

describe("Working section beta", () => {
  const running = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: NOW,
  };
  const finishedAt = (id: string, completedAt: string) =>
    makeThread({
      id: ThreadId.make(id),
      title: id,
      createdAt: "2026-06-01T00:00:00.000Z",
      latestRun: {
        runId: RunId.make(`run-${id}`),
        status: "completed",
        requestedAt: "2026-06-01T00:00:00.000Z",
        startedAt: "2026-06-01T00:00:00.000Z",
        completedAt,
        assistantMessageId: null,
      },
    });
  const threads = [
    finishedAt("finished-early", "2026-06-01T01:00:00.000Z"),
    finishedAt("finished-late", "2026-06-01T03:00:00.000Z"),
    makeThread({ id: ThreadId.make("working"), title: "working", runtime: running }),
    makeThread({
      id: ThreadId.make("asks-approval"),
      title: "asks-approval",
      createdAt: "2026-06-01T02:00:00.000Z",
      runtime: running,
      hasPendingApprovals: true,
    }),
    makeThread({
      id: ThreadId.make("pinned-working"),
      title: "pinned-working",
      runtime: running,
      pinnedAt: "2026-06-01T00:00:00.000Z",
    }),
  ];
  const build = (input: Partial<Parameters<typeof buildThreadListV2Items>[0]> = {}) =>
    buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      ...input,
    });
  const ids = (layout: ReturnType<typeof buildThreadListV2Items>) =>
    layout.items.map((item) => item.thread.id);

  it("counts pinned work while folding Working independently of Pinned", () => {
    expect(build().workingVisibleCount).toBe(2);
    const layout = build({ workingShelfExpanded: false });
    expect(ids(layout)).toEqual([
      "asks-approval",
      "pinned-working",
      "finished-late",
      "finished-early",
    ]);
    expect(layout.attentionCount).toBe(1);
    expect(layout.attentionVisibleCount).toBe(1);
    expect(layout.attentionShelfHeaderIndex).toBe(0);
    expect(layout.workingCount).toBe(2);
    expect(layout.workingVisibleCount).toBe(0);
    expect(layout.workingShelfHeaderIndex).toBe(1);

    const off = build({ workingShelfEnabled: false });
    expect(ids(off)).toContain("working");
    expect(off.attentionCount).toBe(0);
    expect(off.workingCount).toBe(0);
    expect(off.workingVisibleCount).toBe(0);
  });

  it("preserves pins, Attention, and Working membership across connection loss and recovery", () => {
    const before = build({ workingShelfExpanded: true });
    for (const connectionPhase of ["reconnecting", "offline", "connected"] as const) {
      const layout = build({
        workingShelfExpanded: true,
        threads: threads.map((thread) => ({ ...thread, connectionPhase })),
      });
      expect(ids(layout)).toEqual(ids(before));
      expect(layout.attentionCount).toBe(before.attentionCount);
      expect(layout.workingCount).toBe(before.workingCount);
      expect(layout.items[0]?.thread.id).toBe("asks-approval");
      expect(ids(layout).slice(1, 4)).toEqual(["pinned-working", "working", "pinned-working"]);
      expect(layout.items[1]).toMatchObject({ pinned: true, workingCopy: true });
      expect(layout.items[3]?.thread.runtime?.status).toBe("running");
    }
  });

  it("keeps an inactive row in Working during the shared grace and returns it on expiry", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const tracker = createInboxReturnTracker();
    const working = makeThread({ id: ThreadId.make("grace"), title: "grace", runtime: running });
    const inactive = { ...working, runtime: null };
    const render = () =>
      build({
        threads: [inactive],
        workingShelfExpanded: true,
        isWorking: tracker.isWorking,
        inboxReturnAt: tracker.returnedAt,
      });
    try {
      tracker.observe([working]);
      tracker.observe([inactive]);
      expect(render().workingCount).toBe(1);
      expect(render().items[0]?.thread.runtime).toBeNull();
      vi.advanceTimersByTime(2_000);
      expect(render().workingCount).toBe(0);
      expect(ids(render())).toEqual(["grace"]);
      expect(tracker.returnedAt(inactive)).toBe(Date.parse(NOW) + 2_000);
    } finally {
      tracker.observe(null);
      vi.useRealTimers();
    }
  });

  it("orders the inbox by the latest return this device observed and promotes unseen returns to Attention", () => {
    const readEarly = {
      ...finishedAt("finished-early", "2026-06-01T01:00:00.000Z"),
      lastVisitedAt: "2026-06-01T04:00:00.000Z",
    };
    const readLate = {
      ...finishedAt("finished-late", "2026-06-01T03:00:00.000Z"),
      lastVisitedAt: "2026-06-01T04:00:00.000Z",
    };
    const layout = build({
      threads: [readEarly, readLate],
      inboxReturnAt: (thread) =>
        thread.id === "finished-early" ? Date.parse("2026-06-01T04:00:00.000Z") : undefined,
    });
    expect(ids(layout)).toEqual(["finished-early", "finished-late"]);

    const unreadReturned = build({
      workingShelfExpanded: false,
      inboxReturnAt: (thread) =>
        thread.id === "finished-early" ? Date.parse("2026-06-01T04:00:00.000Z") : undefined,
    });
    expect(ids(unreadReturned)).toEqual([
      "asks-approval",
      "finished-early",
      "pinned-working",
      "finished-late",
    ]);
    expect(unreadReturned.attentionCount).toBe(2);
  });

  it("emits attention shelf above working, pinned, and recent, and returns read items to their home section", () => {
    const unreadDone = {
      ...finishedAt("unread-done", "2026-06-01T03:00:00.000Z"),
      lastVisitedAt: "2026-06-01T01:00:00.000Z",
    };
    const pinnedApproval = makeThread({
      id: ThreadId.make("pinned-approval"),
      title: "pinned-approval",
      pinnedAt: "2026-06-01T00:00:00.000Z",
      hasPendingApprovals: true,
    });
    const active = makeThread({
      id: ThreadId.make("active"),
      title: "active",
      createdAt: "2026-06-01T00:00:00.000Z",
    });
    const layout = buildThreadListV2Items({
      threads: [
        active,
        makeThread({ id: ThreadId.make("pinned"), title: "pinned", pinnedAt: NOW }),
        makeThread({ id: ThreadId.make("working"), title: "working", runtime: running }),
        unreadDone,
        pinnedApproval,
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      workingShelfExpanded: true,
      attentionShelfExpanded: true,
    });
    const tokens = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [],
      attentionCount: layout.attentionCount,
      attentionVisibleCount: layout.attentionVisibleCount,
      attentionShelfExpanded: true,
      attentionShelfHeaderIndex: layout.attentionShelfHeaderIndex,
      workingCount: layout.workingCount,
      workingVisibleCount: layout.workingVisibleCount,
      workingShelfExpanded: true,
      workingShelfHeaderIndex: layout.workingShelfHeaderIndex,
      pinnedHeaderIndex: layout.pinnedHeaderIndex,
      activeHeaderIndex: layout.activeHeaderIndex,
    }).map((item) => (item.type === "v2-thread" ? item.item.thread.id : item.type));

    expect(tokens).toEqual([
      "v2-attention-shelf",
      "pinned-approval",
      "unread-done",
      "v2-working-shelf",
      "working",
      "v2-pinned-divider",
      "pinned",
      "v2-active-divider",
      "active",
    ]);

    const afterRead = buildThreadListV2Items({
      threads: [
        active,
        makeThread({ id: ThreadId.make("pinned"), title: "pinned", pinnedAt: NOW }),
        { ...unreadDone, lastVisitedAt: "2026-06-01T03:00:00.000Z" },
        { ...pinnedApproval, hasPendingApprovals: false },
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      workingShelfExpanded: true,
      attentionShelfExpanded: true,
    });
    expect(afterRead.attentionCount).toBe(0);
    expect(ids(afterRead)).toEqual(["pinned", "pinned-approval", "unread-done", "active"]);
  });

  it("places the shelf at the top after queued tasks and before active, snoozed, and settled threads", () => {
    const layout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "active" }),
        makeThread({ id: ThreadId.make("working"), title: "working", runtime: running }),
        makeThread({
          id: ThreadId.make("snoozed"),
          title: "snoozed",
          runtime: running,
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: "2026-06-01T12:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("settled"),
          title: "settled",
          settledOverride: "settled",
          settledAt: NOW,
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      workingShelfExpanded: true,
      snoozedShelfExpanded: true,
    });
    const items = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [makePendingTask("queued")],
      workingCount: layout.workingCount,
      workingVisibleCount: layout.workingVisibleCount,
      workingShelfExpanded: true,
      workingShelfHeaderIndex: layout.workingShelfHeaderIndex,
      snoozedCount: layout.snoozedCount,
      snoozedShelfExpanded: true,
      snoozedShelfHeaderIndex: layout.snoozedShelfHeaderIndex,
      settledCount: layout.settledCount,
      settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
    });
    expect(
      items.map((item) =>
        item.type === "v2-thread"
          ? item.item.thread.id
          : item.type === "v2-pending"
            ? item.pendingTask.title
            : item.type,
      ),
    ).toEqual([
      "queued",
      "v2-working-shelf",
      "working",
      "v2-active-divider",
      "active",
      "v2-snoozed-shelf",
      "snoozed",
      "v2-settled-shelf",
      "settled",
    ]);

    const collapsed = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "active" }),
        makeThread({ id: ThreadId.make("working"), title: "working", runtime: running }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      workingShelfExpanded: false,
    });
    const collapsedItems = buildThreadListV2ListItems({
      items: collapsed.items,
      pendingTasks: [],
      workingCount: collapsed.workingCount,
      workingVisibleCount: collapsed.workingVisibleCount,
      workingShelfExpanded: false,
      workingShelfHeaderIndex: collapsed.workingShelfHeaderIndex,
    });
    expect(
      collapsedItems.map((item) => (item.type === "v2-thread" ? item.item.thread.id : item.type)),
    ).toEqual(["v2-working-shelf", "v2-active-divider", "active"]);
  });

  it("emits distinct working, pinned, and recent section dividers across combinations", () => {
    const allThree = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "active" }),
        makeThread({ id: ThreadId.make("pinned"), title: "pinned", pinnedAt: NOW }),
        makeThread({ id: ThreadId.make("working"), title: "working", runtime: running }),
        makeThread({
          id: ThreadId.make("snoozed"),
          title: "snoozed",
          snoozedUntil: "2026-06-03T09:00:00.000Z",
          snoozedAt: NOW,
        }),
        makeThread({
          id: ThreadId.make("settled"),
          title: "settled",
          settledOverride: "settled",
          settledAt: NOW,
        }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      workingShelfExpanded: true,
      snoozedShelfExpanded: true,
    });
    const toTokens = (layout: ReturnType<typeof buildThreadListV2Items>, expanded = true) =>
      buildThreadListV2ListItems({
        items: layout.items,
        pendingTasks: [],
        workingCount: layout.workingCount,
        workingVisibleCount: layout.workingVisibleCount,
        workingShelfExpanded: expanded,
        workingShelfHeaderIndex: layout.workingShelfHeaderIndex,
        pinnedHeaderIndex: layout.pinnedHeaderIndex,
        activeHeaderIndex: layout.activeHeaderIndex,
        snoozedCount: layout.snoozedCount,
        snoozedShelfExpanded: true,
        snoozedShelfHeaderIndex: layout.snoozedShelfHeaderIndex,
        settledCount: layout.settledCount,
        settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
      }).map((item) => (item.type === "v2-thread" ? item.item.thread.id : item.type));

    expect(toTokens(allThree)).toEqual([
      "v2-working-shelf",
      "working",
      "v2-pinned-divider",
      "pinned",
      "v2-active-divider",
      "active",
      "v2-snoozed-shelf",
      "snoozed",
      "v2-settled-shelf",
      "settled",
    ]);

    const collapsedWorking = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "active" }),
        makeThread({ id: ThreadId.make("pinned"), title: "pinned", pinnedAt: NOW }),
        makeThread({ id: ThreadId.make("working"), title: "working", runtime: running }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      workingShelfExpanded: false,
    });
    expect(toTokens(collapsedWorking, false)).toEqual([
      "v2-working-shelf",
      "v2-pinned-divider",
      "pinned",
      "v2-active-divider",
      "active",
    ]);

    const pinnedAndRecentOnly = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "active" }),
        makeThread({ id: ThreadId.make("pinned"), title: "pinned", pinnedAt: NOW }),
      ],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      workingShelfExpanded: true,
    });
    expect(toTokens(pinnedAndRecentOnly)).toEqual([
      "v2-pinned-divider",
      "pinned",
      "v2-active-divider",
      "active",
    ]);

    const recentOnly = buildThreadListV2Items({
      threads: [makeThread({ id: ThreadId.make("active"), title: "active" })],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      workingShelfExpanded: true,
    });
    expect(toTokens(recentOnly)).toEqual(["v2-active-divider", "active"]);

    const searchLayout = buildThreadListV2Items({
      threads: [
        makeThread({ id: ThreadId.make("active"), title: "alpha active" }),
        makeThread({ id: ThreadId.make("pinned"), title: "alpha pinned", pinnedAt: NOW }),
      ],
      environmentId: null,
      searchQuery: "alpha",
      now: NOW,
      workingShelfEnabled: true,
      workingShelfExpanded: true,
    });
    expect(toTokens(searchLayout)).toEqual(["active", "pinned"]);
  });
});

describe("queued messages keep a settled thread active", () => {
  const threads = [
    makeThread({ id: ThreadId.make("active"), title: "Active" }),
    makeThread({ id: ThreadId.make("settled"), title: "Settled", settledOverride: "settled" }),
    makeThread({
      id: ThreadId.make("settled-queued"),
      title: "Settled with outbox",
      settledOverride: "settled",
    }),
  ];
  const queuedThreadKeys = new Set([`${environmentId}:settled-queued`]);

  it("lists the thread in the active block instead of the settled shelf", () => {
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      queuedThreadKeys,
    });
    expect(layout.items.map((item) => [item.thread.id, item.variant] as const)).toEqual([
      ["active", "card"],
      ["settled-queued", "card"],
      ["settled", "slim"],
    ]);
    expect(layout.settledCount).toBe(1);
  });
});

describe("Owner shelf", () => {
  const running = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: NOW,
  };
  const owner = (id: string, title: string, input: Partial<EnvironmentThreadShell> = {}) =>
    makeThread({ id: ThreadId.make(id), title, createdAt: "2026-06-01T00:00:00.000Z", ...input });
  const threads = [
    owner("owner-idle", "【负责人】周报汇总", { latestUserMessageAt: "2026-06-01T10:00:00.000Z" }),
    owner("owner-approval", "  【负责人·盯群】企微群值守", { hasPendingApprovals: true }),
    owner("owner-overdue", "【负责人】发版跟进", {
      snoozedAt: "2026-06-01T09:00:00.000Z",
      snoozedUntil: "2026-06-01T11:00:00.000Z",
    }),
    owner("owner-snoozed", "【负责人·AI】评审团", {
      latestUserMessageAt: "2026-06-01T08:00:00.000Z",
      snoozedAt: "2026-06-01T09:00:00.000Z",
      snoozedUntil: "2026-06-03T09:00:00.000Z",
    }),
    owner("owner-working", "【负责人-新类型】迁移", {
      runtime: running,
      latestRun: {
        runId: RunId.make("run-working"),
        status: "running",
        requestedAt: "2026-06-01T07:00:00.000Z",
        startedAt: "2026-06-01T07:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
    }),
    owner("owner-pinned", "【负责人：财务】月结", { pinnedAt: "2026-06-01T00:00:00.000Z" }),
    owner("owner-settled", "【负责人】已收口", { settledOverride: "settled" }),
    owner("not-owner", "和负责人确认排期"),
    owner("plain-working", "plain-working", { runtime: running }),
    owner("plain-approval", "plain-approval", { hasPendingApprovals: true }),
  ];
  const build = (input: Partial<Parameters<typeof buildThreadListV2Items>[0]> = {}) =>
    buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      workingShelfExpanded: true,
      ...input,
    });
  const tokens = (layout: ReturnType<typeof buildThreadListV2Items>, ownerExpanded = true) =>
    buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [],
      attentionCount: layout.attentionCount,
      attentionVisibleCount: layout.attentionVisibleCount,
      attentionShelfHeaderIndex: layout.attentionShelfHeaderIndex,
      ownerCount: layout.ownerCount,
      ownerVisibleCount: layout.ownerVisibleCount,
      ownerShelfExpanded: ownerExpanded,
      ownerShelfHeaderIndex: layout.ownerShelfHeaderIndex,
      ownerAwaitingCount: layout.ownerAwaitingCount,
      workingCount: layout.workingCount,
      workingVisibleCount: layout.workingVisibleCount,
      workingShelfExpanded: true,
      workingShelfHeaderIndex: layout.workingShelfHeaderIndex,
      pinnedCount: layout.pinnedCount,
      pinnedHeaderIndex: layout.pinnedHeaderIndex,
      activeHeaderIndex: layout.activeHeaderIndex,
      snoozedCount: layout.snoozedCount,
      snoozedShelfHeaderIndex: layout.snoozedShelfHeaderIndex,
      settledCount: layout.settledCount,
      settledShelfExpanded: true,
      settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
      snoozeLabelNow: NOW,
    });

  it("shows Working before owners and includes the running owner in both shelves", () => {
    const layout = build();
    const list = tokens(layout).map((item) =>
      item.type === "v2-thread" ? item.item.thread.id : item.type,
    );
    expect(list).toEqual([
      "v2-attention-shelf",
      "plain-approval",
      "v2-working-shelf",
      "owner-working",
      "plain-working",
      "v2-owner-shelf",
      "owner-approval",
      "owner-overdue",
      "owner-working",
      "owner-idle",
      "owner-snoozed",
      "owner-pinned",
      "v2-active-divider",
      "not-owner",
      "v2-settled-shelf",
      "owner-settled",
    ]);
    expect(layout.ownerCount).toBe(6);
    expect(layout.ownerAwaitingCount).toBe(1);
    expect(layout.snoozedCount).toBe(0);
  });

  it("keeps independent row keys and one jump per thread across shelves and environments", () => {
    const local = owner("same-id", "【负责人·AI】Review", { pinnedAt: NOW, runtime: running });
    const remote = { ...local, title: "Review pin", environmentId: EnvironmentId.make("other") };
    const input = { threads: [local, remote], unifiedInboxEnabled: true };
    const layout = build(input);
    expect(layout).toMatchObject({ ownerCount: 1, pinnedCount: 1, workingCount: 2 });
    const rows = tokens(layout);
    expect(rows.filter((row) => row.type === "v2-thread")).toHaveLength(4);
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
    expect(threadJumpTarget(rows, "thread.jump.1")).toMatchObject({ item: { thread: local } });
    expect(threadJumpTarget(rows, "thread.jump.2")).toMatchObject({ item: { thread: remote } });
    expect(threadJumpTarget(rows, "thread.jump.3")).toBeNull();
    expect(build({ ...input, searchQuery: "Review" }).items).toHaveLength(2);
    const folded = {
      ...input,
      ownerShelfExpanded: false,
      pinnedShelfExpanded: false,
    };
    const collapsed = build(folded);
    expect(collapsed.items).toHaveLength(2);
    expect(collapsed.items.every((row) => row.workingCopy && row.pinned)).toBe(true);
    expect(collapsed.items.find((row) => row.thread === local)?.owner).toBe(true);
    const allFolded = build({ ...folded, workingShelfExpanded: false });
    expect(
      buildThreadListV2ListItems({
        ...allFolded,
        pinnedShelfExpanded: false,
        ownerShelfExpanded: false,
        workingShelfExpanded: false,
        pendingTasks: [],
      }).map((item) => item.type),
    ).toEqual(["v2-working-shelf", "v2-pinned-divider", "v2-owner-shelf"]);
  });

  it("removes only the working copies on completion and gives waiting and snoozing priority", () => {
    const pinned = owner("pin", "Pinned", { pinnedAt: NOW, runtime: running });
    const lead = owner("lead", "【负责人】Review", { runtime: running });
    const layoutFor = (threads: EnvironmentThreadShell[]) =>
      build({ threads, unifiedInboxEnabled: true });
    expect(layoutFor([pinned, lead]).workingCount).toBe(2);
    const done = layoutFor([
      { ...pinned, runtime: null },
      { ...lead, runtime: null },
    ]);
    expect(done).toMatchObject({ workingCount: 0, pinnedCount: 1, ownerCount: 1 });
    expect(done.items.map((item) => item.thread.id)).toEqual(["pin", "lead"]);
    const waiting = layoutFor([
      { ...pinned, hasPendingApprovals: true },
      { ...lead, hasPendingUserInput: true },
    ]);
    expect(waiting.inbox?.waitingCount).toBe(2);
    expect(waiting.items).toEqual([]);
    const sleeping = layoutFor([
      { ...lead, snoozedAt: NOW, snoozedUntil: "2026-06-03T10:00:00.000Z" },
    ]);
    expect(sleeping).toMatchObject({ ownerCount: 1, workingCount: 0 });
  });

  it("emits the header summary and resolved owner row text", () => {
    const items = tokens(build());
    const header = items.find((item) => item.type === "v2-owner-shelf");
    expect(header).toEqual({
      type: "v2-owner-shelf",
      key: "v2-owner-shelf",
      count: 6,
      awaitingCount: 1,
      expanded: true,
      disabled: false,
    });
    const ownerRow = (id: string) => {
      const item = items.find(
        (candidate) => candidate.type === "v2-thread" && candidate.item.thread.id === id,
      );
      return item?.type === "v2-thread" ? item.owner : undefined;
    };
    expect(ownerRow("owner-approval")).toMatchObject({
      name: "企微群值守",
      kind: "盯群",
      receiptLabel: null,
      receiptOverdue: false,
    });
    expect(ownerRow("owner-working")?.kind).toBe("新类型");
    expect(ownerRow("owner-pinned")?.kind).toBe("财务");
    expect(ownerRow("owner-idle")).toMatchObject({ name: "周报汇总", kind: null });
    expect(ownerRow("owner-overdue")).toMatchObject({
      receiptLabel: "Check-in overdue",
      receiptOverdue: true,
    });
    expect(ownerRow("owner-snoozed")?.receiptLabel).toMatch(/^Next check-in /);
    expect(ownerRow("owner-snoozed")?.receiptOverdue).toBe(false);
    expect(ownerRow("not-owner")).toBeNull();
    expect(ownerRow("owner-settled")).toBeNull();
  });

  it("collapses to the selected owner and keeps the header count", () => {
    const layout = build({
      ownerShelfExpanded: false,
      selectedThreadKey: `${environmentId}:owner-idle`,
    });
    expect(layout.ownerCount).toBe(6);
    expect(layout.ownerVisibleCount).toBe(1);
    const list = tokens(layout, false).map((item) =>
      item.type === "v2-thread" ? item.item.thread.id : item.type,
    );
    expect(list.slice(5, 7)).toEqual(["v2-owner-shelf", "owner-idle"]);
    expect(list).not.toContain("owner-approval");
  });

  it("drops the shelf when no owner remains, and recompares rows by owner text", () => {
    const layout = build({ threads: threads.filter((thread) => !thread.title.includes("【")) });
    expect(layout.ownerCount).toBe(0);
    expect(layout.ownerShelfHeaderIndex).toBeNull();
    expect(tokens(layout).some((item) => item.type === "v2-owner-shelf")).toBe(false);

    const items = tokens(build());
    const row = items.find(
      (item) => item.type === "v2-thread" && item.item.thread.id === "owner-overdue",
    )!;
    expect(row.type === "v2-thread" && threadListV2ListItemsAreEqual(row, { ...row })).toBe(true);
    if (row.type === "v2-thread" && row.owner) {
      expect(
        threadListV2ListItemsAreEqual(row, {
          ...row,
          owner: { ...row.owner, receiptOverdue: false },
        }),
      ).toBe(false);
    }
  });
});

describe("Owner shelf follow-ups", () => {
  const running = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: NOW,
  };
  const owner = (id: string, title: string, input: Partial<EnvironmentThreadShell> = {}) =>
    makeThread({ id: ThreadId.make(id), title, createdAt: "2026-06-01T00:00:00.000Z", ...input });
  const ids = (layout: ReturnType<typeof buildThreadListV2Items>) =>
    layout.items.map((item) => item.thread.id);

  it("marks a snoozed owner as snoozed so its swipe and menu offer Wake", () => {
    const snoozed = owner("owner-snoozed", "【负责人】评审团", {
      snoozedAt: "2026-06-01T09:00:00.000Z",
      snoozedUntil: "2026-06-03T09:00:00.000Z",
    });
    const layout = buildThreadListV2Items({
      threads: [snoozed],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });
    const item = layout.items[0]!;
    expect(item.owner).toBe(true);
    expect(item.snoozed).toBe(true);
    expect(layout.ownerCount).toBe(1);
    expect(layout.snoozedCount).toBe(0);
    expect(
      resolveThreadListV2SwipeActions({
        variant: item.variant,
        settlementSupported: true,
        snoozeSupported: true,
        snoozable: true,
        snoozed: item.snoozed,
      }).primary,
    ).toBe("unsnooze");
  });

  it("sorts and labels a missed check-in on the same clock, and wakes at the moment it is missed", () => {
    const overdue = owner("owner-overdue", "【负责人】发版", {
      snoozedAt: "2026-06-02T08:00:00.000Z",
      snoozedUntil: "2026-06-02T10:00:00.000Z",
    });
    const working = owner("owner-working", "【负责人】迁移", {
      runtime: running,
      latestRun: {
        runId: RunId.make("run-working"),
        status: "running",
        requestedAt: "2026-06-02T09:00:00.000Z",
        startedAt: "2026-06-02T09:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
    });
    const threads = [working, overdue];
    // The list clock jumps to the moment the check-in turns overdue, not the wake before it.
    expect(nextSnoozeWakeAfter(threads, Date.parse("2026-06-02T10:00:00.000Z"))).toBe(
      Date.parse("2026-06-02T10:02:00.000Z"),
    );
    const layoutNow = threadListV2LayoutTime({
      threads,
      now: "2026-06-02T12:00:00.000Z",
      searchQuery: "",
    });
    expect(layoutNow).toBe("2026-06-02T10:02:00.000Z");
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: layoutNow,
      workingShelfEnabled: true,
      workingShelfExpanded: false,
    });
    expect(ids(layout)).toEqual(["owner-overdue", "owner-working"]);
    const rows = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [],
      ownerCount: layout.ownerCount,
      ownerVisibleCount: layout.ownerVisibleCount,
      ownerShelfHeaderIndex: layout.ownerShelfHeaderIndex,
      snoozeLabelNow: "2026-06-02T12:00:00.000Z",
    });
    const overdueRow = rows.find(
      (item) => item.type === "v2-thread" && item.item.thread.id === "owner-overdue",
    );
    expect(overdueRow?.type === "v2-thread" && overdueRow.owner?.receiptOverdue).toBe(true);
    // Inside the grace the passed wake is neither next nor missed.
    const graceLayout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: "2026-06-02T10:01:00.000Z",
      workingShelfEnabled: true,
    });
    const inGrace = buildThreadListV2ListItems({
      items: graceLayout.items,
      pendingTasks: [],
      snoozeLabelNow: "2026-06-02T10:01:00.000Z",
    }).find((item) => item.type === "v2-thread" && item.item.thread.id === "owner-overdue");
    expect(inGrace?.type === "v2-thread" && inGrace.owner?.receiptLabel).toBeNull();
  });

  it("leaves hidden owners out of pinned reordering while keeping their stored keys", () => {
    const pinned = (id: string, title: string, key: string) =>
      owner(id, title, { pinnedAt: NOW, pinOrderKey: key });
    const a = pinned("a", "A", "a0");
    const hiddenOwner = pinned("owner", "【负责人】隐藏", "a1");
    const b = pinned("b", "B", "a2");
    const threads = [a, hiddenOwner, b];
    const ordered = getThreadListV2OrderedSection({ threads, section: "pinned", now: NOW });
    expect(ordered.map((thread) => thread.id)).toEqual(["a", "b"]);
    const assignments = createThreadMovePlanner({
      ordered,
      allThreads: threads,
      section: "pinned",
      reorderableEnvironmentIds: new Set([environmentId]),
    })(`${environmentId}:b`, "up");
    expect(assignments).not.toBeNull();
    const keyOf = (id: string, stored: string) =>
      assignments!.find((assignment) => assignment.id === `${environmentId}:${id}`)?.orderKey ??
      stored;
    // On screen B now sits above A; the hidden owner is not rewritten and no row takes its key.
    expect(keyOf("b", "a2") < keyOf("a", "a0")).toBe(true);
    expect(assignments!.some((assignment) => assignment.id === `${environmentId}:owner`)).toBe(
      false,
    );
    expect(assignments!.some((assignment) => assignment.orderKey === "a1")).toBe(false);
  });

  it("treats a settled owner with a queued message as reopened, on the Owners shelf only", () => {
    const settled = owner("owner-settled", "【负责人】已收口", {
      settledOverride: "settled",
      settledAt: "2026-06-01T07:00:00.000Z",
      pinnedAt: null,
    });
    const queuedThreadKeys = new Set([`${environmentId}:owner-settled`]);
    const layout = buildThreadListV2Items({
      threads: [settled],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      queuedThreadKeys,
    });
    // Sending un-settles it, so it lists where an open owner lists, not briefly in Recent.
    expect(layout.ownerCount).toBe(1);
    expect(layout.items[0]?.owner).toBe(true);
    expect(layout.activeHeaderIndex).toBeNull();
    expect(
      getThreadListV2OrderedSection({
        threads: [settled],
        section: "active",
        now: NOW,
        queuedThreadKeys,
      }),
    ).toEqual([]);
    // Without a queued message it stays settled.
    const quiet = buildThreadListV2Items({
      threads: [settled],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });
    expect(quiet.ownerCount).toBe(0);
    expect(quiet.settledCount).toBe(1);
  });

  it("counts only approvals and questions as waiting, names prefix-only owners, and shows idle", () => {
    const unreadDone = owner("owner-done", "【负责人】已完成", {
      lastVisitedAt: "2026-06-01T08:00:00.000Z",
      latestRun: {
        runId: RunId.make("run-done"),
        status: "completed",
        requestedAt: "2026-06-01T09:00:00.000Z",
        startedAt: "2026-06-01T09:00:00.000Z",
        completedAt: "2026-06-01T09:30:00.000Z",
        assistantMessageId: null,
      },
    });
    const untitled = owner("owner-untitled", "【负责人·财务】");
    const asking = owner("owner-asking", "【负责人】审批", { hasPendingApprovals: true });
    const layout = buildThreadListV2Items({
      threads: [unreadDone, untitled, asking],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });
    expect(layout.ownerAwaitingCount).toBe(1);
    expect(ids(layout)[0]).toBe("owner-asking");
    const row = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [],
      snoozeLabelNow: NOW,
    }).find((item) => item.type === "v2-thread" && item.item.thread.id === "owner-untitled");
    expect(row?.type === "v2-thread" && row.owner).toMatchObject({
      name: "Untitled",
      kind: "财务",
    });

    expect(
      threadListV2ShowsIdleOwnerStatus({
        owner: true,
        status: "ready",
        unread: false,
        woke: false,
      }),
    ).toBe(true);
    expect(
      threadListV2ShowsIdleOwnerStatus({ owner: true, status: "ready", unread: true, woke: false }),
    ).toBe(false);
    expect(
      threadListV2ShowsIdleOwnerStatus({
        owner: true,
        status: "approval",
        unread: false,
        woke: false,
      }),
    ).toBe(false);
    expect(
      threadListV2ShowsIdleOwnerStatus({
        owner: false,
        status: "ready",
        unread: false,
        woke: false,
      }),
    ).toBe(false);
  });
});

describe("Owner shelf second review", () => {
  const owner = (id: string, title: string, input: Partial<EnvironmentThreadShell> = {}) =>
    makeThread({ id: ThreadId.make(id), title, createdAt: "2026-06-01T00:00:00.000Z", ...input });
  const later = {
    snoozedAt: "2026-06-01T09:00:00.000Z",
    snoozedUntil: "2026-06-03T09:00:00.000Z",
  };

  it("keeps snoozed, pinned, and owner state on search results, so a swipe still wakes", () => {
    const pinnedSnoozedOwner = owner("owner", "【负责人】评审团", { ...later, pinnedAt: NOW });
    const pinnedAsking = owner("asking", "asking", { pinnedAt: NOW, hasPendingApprovals: true });
    const input = {
      threads: [pinnedSnoozedOwner, pinnedAsking],
      environmentId: null,
      now: NOW,
      workingShelfEnabled: true,
    };
    const listed = buildThreadListV2Items({ ...input, searchQuery: "" });
    const searched = buildThreadListV2Items({ ...input, searchQuery: "评审团" });
    const listedOwner = listed.items.find((item) => item.thread.id === "owner")!;
    const searchedOwner = searched.items.find((item) => item.thread.id === "owner")!;
    for (const key of ["variant", "snoozed", "pinned", "owner"] as const) {
      expect(searchedOwner[key], key).toBe(listedOwner[key]);
    }
    expect(searchedOwner.snoozed).toBe(true);
    expect(searchedOwner.pinned).toBe(true);
    expect(
      resolveThreadListV2SwipeActions({
        variant: searchedOwner.variant,
        settlementSupported: true,
        snoozeSupported: true,
        snoozable: true,
        snoozed: searchedOwner.snoozed,
      }).primary,
    ).toBe("unsnooze");
    const searchedAsking = buildThreadListV2Items({ ...input, searchQuery: "asking" }).items.find(
      (item) => item.thread.id === "asking",
    )!;
    const listedAsking = listed.items.find((item) => item.thread.id === "asking")!;
    expect(searchedAsking.pinned).toBe(listedAsking.pinned);
    expect(searchedAsking.pinned).toBe(true);
  });

  it("numbers a snoozed owner like any listed row, as an open Snoozed shelf does", () => {
    const snoozedOwner = owner("owner", "【负责人】评审团", later);
    const plain = owner("plain", "plain");
    const snoozedPlain = owner("snoozed-plain", "snoozed-plain", later);
    const layout = buildThreadListV2Items({
      threads: [snoozedOwner, plain, snoozedPlain],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
    });
    const items = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [],
      ownerCount: layout.ownerCount,
      ownerVisibleCount: layout.ownerVisibleCount,
      ownerShelfHeaderIndex: layout.ownerShelfHeaderIndex,
      snoozedCount: layout.snoozedCount,
      snoozedShelfExpanded: true,
      snoozedShelfHeaderIndex: layout.snoozedShelfHeaderIndex,
    });
    expect(threadJumpTarget(items, "thread.jump.1")).toMatchObject({
      item: { thread: { id: "owner" } },
    });
    expect(threadJumpTarget(items, "thread.jump.2")).toMatchObject({
      item: { thread: { id: "plain" } },
    });
    expect(threadJumpTarget(items, "thread.jump.3")).toMatchObject({
      item: { thread: { id: "snoozed-plain" } },
    });
  });

  it("keeps owners out of every move path: list moves, pending refresh, and the arrange sheet", () => {
    const pinned = (id: string, key: string, extra: Partial<EnvironmentThreadShell> = {}) =>
      owner(id, id, { pinnedAt: NOW, pinOrderKey: key, ...extra });
    const threads = [
      pinned("a", "a0"),
      pinned("owner", "a1", { title: "【负责人】评审团" }),
      pinned("asking", "a2", { hasPendingApprovals: true }),
      pinned("b", "a3"),
      owner("snoozed-owner", "【负责人】小睡", later),
    ];
    const ordered = getThreadListV2OrderedSection({ threads, section: "pinned", now: NOW });
    const movedId = `${environmentId}:b`;
    const assignments = createThreadMovePlanner({
      ordered,
      allThreads: threads,
      section: "pinned",
      reorderableEnvironmentIds: new Set([environmentId]),
    })(movedId, "up");
    expect(assignments).not.toBeNull();
    const pending = createPendingThreadOrder({
      section: "pinned",
      ordered,
      movedId,
      direction: "up",
      assignments: assignments!,
    });
    // The pending-order refresh rebuilds the same candidates, so the move is not cancelled.
    expect(
      reconcilePendingThreadOrder(
        pending,
        getThreadListV2OrderedSection({ threads, section: "pinned", now: NOW }),
      ),
    ).not.toBeNull();
    const sheet = resolveThreadArrangementSections({ threads, now: NOW });
    const sheetIds = [...sheet.pinned, ...sheet.active, ...sheet.snoozed, ...sheet.settled].map(
      (thread) => thread.id,
    );
    expect(sheetIds).not.toContain("owner");
    expect(sheetIds).not.toContain("snoozed-owner");
    expect(sheet.pinned.map((thread) => thread.id)).toEqual(ordered.map((thread) => thread.id));
  });

  it("shows both the owner line and the message excerpt when a search matches an owner's messages", () => {
    expect(threadListV2BelowTitle({ owner: true, searchMatch: true })).toEqual({
      ownerLine: true,
      searchExcerpt: true,
    });
    expect(threadListV2BelowTitle({ owner: true, searchMatch: false })).toEqual({
      ownerLine: true,
      searchExcerpt: false,
    });
    expect(threadListV2BelowTitle({ owner: false, searchMatch: true })).toEqual({
      ownerLine: false,
      searchExcerpt: true,
    });
  });

  it("labels the check-in from the same working read the shelf sorted by", () => {
    // The run just ended; the inbox tracker still holds it working for a moment.
    const justStopped = owner("owner", "【负责人】迁移", {
      snoozedAt: "2026-06-01T08:00:00.000Z",
      snoozedUntil: "2026-06-01T10:00:00.000Z",
      latestRun: {
        runId: RunId.make("run-ended"),
        status: "completed",
        requestedAt: "2026-06-01T07:00:00.000Z",
        startedAt: "2026-06-01T07:00:00.000Z",
        completedAt: "2026-06-01T07:30:00.000Z",
        assistantMessageId: null,
      },
    });
    const layout = buildThreadListV2Items({
      threads: [justStopped],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: () => true,
    });
    const row = buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [],
      snoozeLabelNow: NOW,
    }).find((item) => item.type === "v2-thread");
    expect(row?.type === "v2-thread" && row.owner?.receiptOverdue).toBe(false);
  });
});

describe("Pinned and Recent shelves fold", () => {
  const pinnedAt = (minute: number) => `2026-06-01T12:0${minute}:00.000Z`;
  const threads = [
    makeThread({ id: ThreadId.make("pinned-a"), title: "pinned a", pinnedAt: pinnedAt(1) }),
    makeThread({ id: ThreadId.make("pinned-b"), title: "pinned b", pinnedAt: pinnedAt(2) }),
    makeThread({ id: ThreadId.make("recent-a"), title: "recent a" }),
    makeThread({ id: ThreadId.make("recent-b"), title: "recent b" }),
  ];
  const build = (overrides: Partial<Parameters<typeof buildThreadListV2Items>[0]> = {}) =>
    buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      ...overrides,
    });
  const list = (
    layout: ReturnType<typeof buildThreadListV2Items>,
    expanded: { pinned?: boolean; recent?: boolean } = {},
  ) =>
    buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [],
      pinnedCount: layout.pinnedCount,
      pinnedShelfExpanded: expanded.pinned ?? true,
      pinnedHeaderIndex: layout.pinnedHeaderIndex,
      activeCount: layout.activeCount,
      recentShelfExpanded: expanded.recent ?? true,
      activeHeaderIndex: layout.activeHeaderIndex,
    });
  const tokens = (items: ReturnType<typeof list>) =>
    items.map((item) => (item.type === "v2-thread" ? item.item.thread.id : item.type));

  it("keeps each header with its full count while its rows fold away", () => {
    const expanded = list(build());
    expect(tokens(expanded)).toEqual([
      "v2-pinned-divider",
      "pinned-a",
      "pinned-b",
      "v2-active-divider",
      "recent-a",
      "recent-b",
    ]);
    expect(expanded[0]).toMatchObject({ count: 2, expanded: true, disabled: false });

    const folded = build({ pinnedShelfExpanded: false, recentShelfExpanded: false });
    expect(folded.pinnedCount).toBe(2);
    expect(folded.activeCount).toBe(2);
    const items = list(folded, { pinned: false, recent: false });
    expect(tokens(items)).toEqual(["v2-pinned-divider", "v2-active-divider"]);
    expect(items[0]).toMatchObject({ type: "v2-pinned-divider", count: 2, expanded: false });
    expect(items[1]).toMatchObject({ type: "v2-active-divider", count: 2, expanded: false });
    // Folding changes the header, so a recycled cell re-renders it.
    expect(threadListV2ListItemsAreEqual(expanded[0]!, items[0]!)).toBe(false);
  });

  it("keeps the open thread under its folded shelf", () => {
    const layout = build({
      pinnedShelfExpanded: false,
      recentShelfExpanded: false,
      selectedThreadKey: `${environmentId}:pinned-a`,
    });
    expect(tokens(list(layout, { pinned: false, recent: false }))).toEqual([
      "v2-pinned-divider",
      "pinned-a",
      "v2-active-divider",
    ]);
    const recentOpen = build({
      recentShelfExpanded: false,
      selectedThreadKey: `${environmentId}:recent-b`,
    });
    expect(tokens(list(recentOpen, { recent: false }))).toEqual([
      "v2-pinned-divider",
      "pinned-a",
      "pinned-b",
      "v2-active-divider",
      "recent-b",
    ]);
  });

  it("still finds folded rows by search, and moves plan against every pinned row", () => {
    const search = build({
      pinnedShelfExpanded: false,
      recentShelfExpanded: false,
      searchQuery: "pinned a",
    });
    expect(search.items.map((item) => item.thread.id)).toContain("pinned-a");

    // Folding only hides rows: the section order moves plan against still spans both pins.
    expect(
      getThreadListV2OrderedSection({ threads, section: "pinned", now: NOW }).map(
        (thread) => thread.id,
      ),
    ).toEqual(["pinned-a", "pinned-b"]);
  });
});

describe("Unified inbox", () => {
  const running = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: NOW,
  };
  const june1 = (time: string) => `2026-06-01T${time}:00.000Z`;
  const ranUntil = (completedAt: string, status: "completed" | "failed" = "completed") => ({
    runId: RunId.make(`run-${completedAt}`),
    status,
    requestedAt: june1("00:00"),
    startedAt: june1("00:00"),
    completedAt,
    assistantMessageId: null,
  });
  /** A thread on a server that tracks the user's chain; it has read everything unless told otherwise. */
  const thread = (id: string, input: Partial<EnvironmentThreadShell> = {}) =>
    makeThread({
      id: ThreadId.make(id),
      title: id,
      createdAt: june1("00:00"),
      lastVisitedAt: june1("23:59"),
      userChainCompletedAt: null,
      latestRunInUserChain: false,
      ...input,
    });
  /** The user asked, the answer landed at `completedAt`, and the last visit was before it. */
  const answeredAt = (completedAt: string): Partial<EnvironmentThreadShell> => ({
    latestRun: ranUntil(completedAt),
    userChainCompletedAt: completedAt,
    latestRunInUserChain: true,
    lastVisitedAt: june1("01:00"),
  });
  const threads = [
    thread("asks-approval", { hasPendingApprovals: true, pendingRequestAt: june1("23:00") }),
    thread("pinned-question", {
      pinnedAt: june1("00:00"),
      hasPendingUserInput: true,
      pendingRequestAt: june1("22:00"),
    }),
    thread("owner-approval", {
      title: "【负责人·盯群】企微群值守",
      hasPendingApprovals: true,
      pendingRequestAt: june1("23:30"),
    }),
    thread("answered", answeredAt(june1("20:00"))),
    thread("pinned-answered", { pinnedAt: june1("00:00"), ...answeredAt(june1("21:00")) }),
    thread("owner-answered", { title: "【负责人】周报汇总", ...answeredAt(june1("19:00")) }),
    thread("failed", {
      latestRun: ranUntil(june1("18:00"), "failed"),
      latestRunInUserChain: true,
      lastVisitedAt: june1("17:00"),
    }),
    thread("owner-overdue", {
      title: "【负责人】发版跟进",
      snoozedAt: june1("09:00"),
      snoozedUntil: june1("11:00"),
    }),
    // A scheduled run finished unread: nobody asked, so it only carries the unread dot.
    thread("scheduled-done", {
      latestRun: ranUntil(june1("22:00")),
      lastVisitedAt: june1("21:00"),
    }),
    thread("working", { runtime: running }),
    thread("read", { latestRun: ranUntil(june1("10:00")) }),
    thread("snoozed-answered", {
      snoozedUntil: "2026-06-03T00:00:00.000Z",
      ...answeredAt(june1("20:00")),
    }),
    thread("settled-answered", { settledOverride: "settled", ...answeredAt(june1("20:00")) }),
  ];
  const request = (id: string, input: Partial<DecisionRequest> = {}): DecisionRequest => ({
    id: DecisionRequestId.make(id),
    threadId: ThreadId.make("owner-answered"),
    raisedByThreadId: ThreadId.make("owner-answered"),
    title: `decide ${id}`,
    reason: "only you can",
    category: "other",
    recommendation: "wait",
    options: ["now", "later"],
    externalRef: null,
    deadlineAt: null,
    createdAt: june1("22:30"),
    ...input,
  });
  const card = (inboxId: number, expiresAt: string): CenterApprovalCard => ({
    cardId: `ac-${inboxId}`,
    inboxId,
    title: `card ${inboxId}`,
    summary: "ship it",
    options: [
      { key: "a", label: "Agree" },
      { key: "b", label: "Later" },
    ],
    expiresAt,
    createdAt: june1("23:00"),
  });
  const inbox = (input: Partial<ThreadListV2InboxSource> = {}): ThreadListV2InboxSource => ({
    environmentId,
    decisionRequests: [
      request("call"),
      request("money", { category: "money", createdAt: june1("23:50") }),
      request("joined", { externalRef: "center:inbox:3868", recommendation: "agree" }),
    ],
    approvalCards: [card(3900, "2026-06-02T02:00:00.000Z"), card(3868, "2026-06-02T00:12:30.000Z")],
    approvalSync: { configured: true, syncedAt: june1("23:59"), failing: false },
    ...input,
  });
  const build = (input: Partial<Parameters<typeof buildThreadListV2Items>[0]> = {}) =>
    buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      workingShelfExpanded: true,
      unifiedInboxEnabled: true,
      inboxes: [inbox()],
      ...input,
    });
  const list = (
    layout: ReturnType<typeof buildThreadListV2Items>,
    input: Partial<Parameters<typeof buildThreadListV2ListItems>[0]> = {},
  ) =>
    buildThreadListV2ListItems({
      items: layout.items,
      pendingTasks: [],
      inbox: layout.inbox,
      attentionCount: layout.attentionCount,
      attentionVisibleCount: layout.attentionVisibleCount,
      attentionShelfHeaderIndex: layout.attentionShelfHeaderIndex,
      ownerCount: layout.ownerCount,
      ownerVisibleCount: layout.ownerVisibleCount,
      ownerShelfHeaderIndex: layout.ownerShelfHeaderIndex,
      ownerAwaitingCount: layout.ownerAwaitingCount,
      workingCount: layout.workingCount,
      workingVisibleCount: layout.workingVisibleCount,
      workingShelfExpanded: true,
      workingShelfHeaderIndex: layout.workingShelfHeaderIndex,
      pinnedCount: layout.pinnedCount,
      pinnedHeaderIndex: layout.pinnedHeaderIndex,
      activeCount: layout.activeCount,
      activeHeaderIndex: layout.activeHeaderIndex,
      snoozedCount: layout.snoozedCount,
      snoozedShelfHeaderIndex: layout.snoozedShelfHeaderIndex,
      settledCount: layout.settledCount,
      settledShelfExpanded: true,
      settledShelfHeaderIndex: layout.settledShelfHeaderIndex,
      snoozeLabelNow: NOW,
      ...input,
    });
  const tokens = (items: ReadonlyArray<ThreadListV2ListItem>) =>
    items.map((item) =>
      item.type === "v2-thread"
        ? item.item.thread.id
        : item.type === "v2-decision-request"
          ? `request:${item.request.id}`
          : item.type === "v2-approval-card"
            ? `card:${item.card.inboxId}`
            : item.type === "v2-inbox-reference"
              ? `${item.kind}:${item.thread.id}`
              : item.key,
    );

  it("leads with what waits on the user, lifting owners and pinned threads, then groups Problems and Answered in a single row", () => {
    const layout = build();
    expect(
      tokens(list(layout, { answeredShelfExpanded: true, problemsShelfExpanded: true })),
    ).toEqual([
      "v2-waiting-shelf",
      // Approval cards by the nearest deadline; the request with card 3868's center id joins it.
      "card:3868",
      "card:3900",
      "request:money",
      // Then the longest wait first, threads and ordinary requests alike.
      "pinned-question",
      "request:call",
      "asks-approval",
      "owner-approval",
      "v2-inbox-fold",
      "problems:failed",
      "problems:owner-overdue",
      "answered:pinned-answered",
      "answered:answered",
      "v2-working-shelf",
      "working",
      "v2-pinned-divider",
      "pinned-answered",
      "v2-owner-shelf",
      "owner-overdue",
      "owner-answered",
      "v2-active-divider",
      "scheduled-done",
      "answered",
      "failed",
      "read",
      "v2-snoozed-shelf",
      "v2-settled-shelf",
      "settled-answered",
    ]);
    expect(layout.inbox?.waitingCount).toBe(7);
    // The lifted owner leaves its shelf's count and keeps its owner look under Waiting on you.
    expect(layout.ownerCount).toBe(2);
    expect(layout.ownerAwaitingCount).toBe(0);
    expect(layout.pinnedCount).toBe(1);
    expect(layout.attentionCount).toBe(0);
    const waitingOwner = layout.inbox?.waiting.find(
      (entry) => entry.kind === "thread" && entry.item.thread.id === "owner-approval",
    );
    expect(waitingOwner).toMatchObject({ item: { owner: true, pinned: false } });

    const row = list(layout).find((item) => item.type === "v2-inbox-fold");
    expect(row?.folds).toMatchObject([
      { kind: "problems", count: 2, summary: "failed · Failed", expanded: false },
      { kind: "answered", count: 2, summary: null, expanded: false },
    ]);
    const answersOnly = list(layout, { answeredShelfExpanded: true });
    expect(
      answersOnly.filter((item) => item.type === "v2-inbox-reference").map((item) => item.kind),
    ).toEqual(["answered", "answered"]);
    const expanded = answersOnly.find((item) => item.type === "v2-inbox-fold");
    expect(threadListV2ListItemsAreEqual(row!, expanded!)).toBe(false);
  });

  it("marks answers where the thread stays, dots results nobody asked for, and classifies nothing parked", () => {
    const layout = build();
    const flags = Object.fromEntries(
      layout.items.map((item) => [
        item.thread.id,
        { answered: item.answered === true, unread: item.unread === true },
      ]),
    );
    expect(flags).toMatchObject({
      answered: { answered: true, unread: false },
      "pinned-answered": { answered: true, unread: false },
      "owner-answered": { answered: false, unread: false },
      "scheduled-done": { answered: false, unread: true },
      failed: { answered: false, unread: false },
      "owner-overdue": { answered: false, unread: false },
      read: { answered: false, unread: false },
      // Settled and snoozed threads stay where they were, unmarked.
      "settled-answered": { answered: false, unread: false },
    });
    expect(layout.snoozedCount).toBe(1);
    expect(layout.inbox?.problems).toEqual([
      { thread: threads.find((entry) => entry.id === "failed"), missedCheckInAt: null },
      {
        thread: threads.find((entry) => entry.id === "owner-overdue"),
        missedCheckInAt: june1("11:00"),
      },
    ]);
    expect(
      list(layout, { problemsShelfExpanded: true })
        .filter((item) => item.type === "v2-inbox-reference")
        .map((item) => item.detail),
    ).toEqual([
      "Failed",
      `Check-in at ${formatMessageTimestamp(june1("11:00"), Date.parse(NOW))} passed with no word`,
    ]);

    // An owner whose next check-in is still ahead is snoozed, so its unread answer is not listed.
    const ownerWithCheckInAhead = thread("owner-ahead", {
      title: "【负责人】下次回执",
      snoozedUntil: "2026-06-03T00:00:00.000Z",
      ...answeredAt(june1("20:00")),
    });
    const parked = build({ threads: [ownerWithCheckInAhead], inboxes: [] });
    expect(parked.inbox).toMatchObject({ waitingCount: 0, answered: [], problems: [] });
    expect(parked.items).toMatchObject([{ owner: true, snoozed: true }]);
    expect(parked.items[0]?.answered).toBeUndefined();
  });

  it("marks the owner answered only after the last merged decision goes away", () => {
    const waiting = inbox({
      decisionRequests: [request("joined", { externalRef: "center:inbox:3868" })],
    });
    const owner = (source: ThreadListV2InboxSource) =>
      build({ inboxes: [source] }).items.find((item) => item.thread.id === "owner-answered");
    expect(owner(waiting)?.answered).toBeUndefined();
    expect(owner(inbox({ decisionRequests: [] }))?.answered).toBe(true);
  });

  it("is today's list while the setting or the Working shelf is off", () => {
    const today = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      workingShelfExpanded: true,
    });
    const off = build({ unifiedInboxEnabled: false });
    expect(off).toEqual(today);
    expect(off.inbox).toBeNull();
    expect(tokens(list(off)).slice(0, 6)).toEqual([
      "v2-attention-shelf",
      "asks-approval",
      "pinned-question",
      // Needs attention also holds the failed run and every unread completion.
      "failed",
      "scheduled-done",
      "pinned-answered",
    ]);

    // Needs attention needs the Working shelf, and so does the inbox that replaces it.
    const noWorkingShelf = build({ workingShelfEnabled: false });
    expect(noWorkingShelf).toEqual(
      buildThreadListV2Items({
        threads,
        environmentId: null,
        searchQuery: "",
        now: NOW,
        workingShelfExpanded: true,
      }),
    );
    expect(noWorkingShelf.inbox).toBeNull();
  });

  it("folds Waiting on you to the open thread and hides it when nothing waits", () => {
    const folded = build({
      waitingShelfExpanded: false,
      selectedThreadKey: `${environmentId}:asks-approval`,
    });
    expect(tokens(list(folded, { waitingShelfExpanded: false })).slice(0, 3)).toEqual([
      "v2-waiting-shelf",
      "asks-approval",
      "v2-inbox-fold",
    ]);
    expect(list(folded, { waitingShelfExpanded: false })[0]).toMatchObject({
      count: 7,
      expanded: false,
    });

    const quiet = build({
      threads: [thread("read"), thread("answered", answeredAt(june1("20:00")))],
      inboxes: [],
    });
    expect(tokens(list(quiet))).toEqual(["v2-inbox-fold", "v2-active-divider", "answered", "read"]);

    expect(list(build({ threads: [], inboxes: [] }))).toEqual([]);
  });

  it("drops the inbox sections while searching, and results keep their marks and owner look", () => {
    const search = build({ searchQuery: "企微群值守" });
    expect(search.inbox).toBeNull();
    expect(search.items.map((item) => item.thread.id)).toEqual(["owner-approval"]);
    expect(search.items[0]).toMatchObject({ owner: true });
    expect(tokens(list(search))).toEqual(["owner-approval"]);

    expect(build({ searchQuery: "pinned-answered" }).items[0]).toMatchObject({ answered: true });
  });

  it("scopes requests and cards to the environment and requests to the project filter", () => {
    const elsewhere = EnvironmentId.make("environment-2");
    const projectId = ProjectId.make("project-other");
    const scoped = [
      // Both have waited less long than the requests below.
      thread("in-project", {
        projectId,
        hasPendingApprovals: true,
        pendingRequestAt: june1("23:00"),
      }),
      thread("other-project", { hasPendingApprovals: true, pendingRequestAt: june1("23:00") }),
    ];
    const inboxes = [
      inbox({
        decisionRequests: [
          request("in-project", { threadId: ThreadId.make("in-project") }),
          request("other-project", { threadId: ThreadId.make("other-project") }),
        ],
        approvalCards: [card(1, "2026-06-02T01:00:00.000Z")],
      }),
      inbox({
        environmentId: elsewhere,
        decisionRequests: [request("elsewhere")],
        approvalCards: [],
      }),
    ];
    const waiting = (input: Partial<Parameters<typeof buildThreadListV2Items>[0]>) =>
      build({ threads: scoped, inboxes, ...input }).inbox?.waiting.map((entry) =>
        entry.kind === "thread" ? entry.item.thread.id : entry.key,
      );
    expect(waiting({})).toHaveLength(6);
    expect(waiting({ environmentId })).not.toContain(`decision-request:${elsewhere}:elsewhere`);
    // A card belongs to no project, so a project filter keeps it and narrows the rest.
    expect(waiting({ projectRefs: [{ environmentId, projectId }] })).toEqual([
      `approval-card:${environmentId}:ac-1`,
      `decision-request:${environmentId}:in-project`,
      "in-project",
    ]);
  });

  it("offers the center's approval page only while a card carries one and is not past due", () => {
    const withLink = (inboxId: number, expiresAt: string, approveUrl?: string) => ({
      ...card(inboxId, expiresAt),
      ...(approveUrl === undefined ? {} : { approveUrl }),
    });
    const layout = build({
      inboxes: [
        inbox({
          decisionRequests: [],
          approvalCards: [
            withLink(1, "2026-06-02T00:30:00.000Z", "https://approve.shiyanjia.com/a/ac-1?v=x"),
            withLink(2, "2026-06-02T00:30:00.000Z"),
            withLink(3, "2026-06-02T00:30:00.000Z", "http://approve.shiyanjia.com/a/ac-3"),
            // Past due on the list's clock, though the last read still listed it.
            withLink(4, "2026-06-01T23:59:00.000Z", "https://approve.shiyanjia.com/a/ac-4"),
          ],
        }),
      ],
    });
    const links = Object.fromEntries(
      list(layout).flatMap((item) =>
        item.type === "v2-approval-card" ? [[item.card.inboxId, item.approveUrl]] : [],
      ),
    );
    expect(links).toEqual({
      1: "https://approve.shiyanjia.com/a/ac-1?v=x",
      2: null,
      3: null,
      4: null,
    });
  });

  it("keeps a failed initial sync visible even with an empty collapsed shelf", () => {
    const layout = build({
      threads: [],
      inboxes: [
        inbox({
          decisionRequests: [],
          approvalCards: [],
          approvalSync: { configured: true, failing: true, syncedAt: null },
        }),
      ],
    });
    const items = list(layout, { waitingShelfExpanded: false });
    expect(items).toContainEqual(
      expect.objectContaining({ type: "v2-center-sync", label: "Center unavailable" }),
    );
    expect(items[0]?.type).toBe("v2-center-sync");
  });

  it("resolves card text on the list's clock and reports a center that stopped answering", () => {
    const layout = build({
      inboxes: [
        inbox({ approvalSync: { configured: true, syncedAt: june1("23:40"), failing: true } }),
        // Unconfigured centers say nothing; the oldest failing read dates the cards.
        inbox({
          environmentId: EnvironmentId.make("environment-2"),
          decisionRequests: [],
          approvalCards: [],
          approvalSync: { configured: false, syncedAt: null, failing: false },
        }),
      ],
    });
    const items = list(layout);
    expect(items.find((item) => item.type === "v2-approval-card")).toMatchObject({
      tagLabel: "Approval card · 12 min left",
      // The owner thread that raised the same decision is named without its prefix.
      sourceLabels: ["DingTalk card", "Center ticket", "周报汇总"],
      recommendation: "agree",
      threadId: "owner-answered",
    });
    expect(
      items.filter((item) => item.type === "v2-decision-request").map((item) => item.tagLabel),
    ).toEqual(["Red line · Money out", "Waiting for your call"]);
    expect(items.find((item) => item.type === "v2-decision-request")).toMatchObject({
      tier: "red",
      waitedLabel: "Waited 10m",
    });
    expect(items.find((item) => item.type === "v2-center-sync")).toMatchObject({
      label: `Center synced at ${formatMessageTimestamp(june1("23:40"), Date.parse(NOW))}`,
    });
    // A thread this client has not loaded still gets a source chip.
    const unknownSource = list(
      build({
        inboxes: [
          inbox({
            decisionRequests: [
              request("joined", {
                externalRef: "center:inbox:3868",
                threadId: ThreadId.make("not-loaded"),
              }),
            ],
          }),
        ],
      }),
    ).find((item) => item.type === "v2-approval-card" && item.card.inboxId === 3868);
    expect(unknownSource).toMatchObject({
      sourceLabels: ["DingTalk card", "Center ticket", "Owner thread"],
    });

    const nowMs = Date.parse(NOW);
    const leftIn = (ms: number) =>
      approvalCardTimeLeftLabel(new Date(nowMs + ms).toISOString(), nowMs);
    expect([0, 30_000, 59 * 60_000, 60 * 60_000, 25 * 3_600_000].map(leftIn)).toEqual([
      "Expired",
      "1 min left",
      "59 min left",
      "1 h left",
      "1 d left",
    ]);
  });

  it("keeps a card across a snapshot that changes nothing it shows, and redraws one that does", () => {
    const before = list(build());
    // Every snapshot decodes new request and card objects.
    const rebuilt = list(
      build({
        inboxes: [
          inbox({
            decisionRequests: inbox().decisionRequests.map((entry) => ({ ...entry })),
            approvalCards: inbox().approvalCards.map((entry) => ({ ...entry })),
          }),
        ],
      }),
    );
    expect(rebuilt.map((item) => item.key)).toEqual(before.map((item) => item.key));
    expect(
      rebuilt.every((item, index) => threadListV2ListItemsAreEqual(before[index]!, item)),
    ).toBe(true);

    const changed = (inboxes: ReadonlyArray<ThreadListV2InboxSource>, clock = NOW) => {
      const next = list(build({ inboxes }), { snoozeLabelNow: clock });
      return next.flatMap((item, index) =>
        threadListV2ListItemsAreEqual(before[index]!, item) ? [] : [item.key],
      );
    };
    expect(
      changed([
        inbox({
          decisionRequests: inbox().decisionRequests.map((entry) =>
            entry.id === "call" ? { ...entry, recommendation: "go" } : entry,
          ),
        }),
      ]),
    ).toEqual([`v2-decision-request:${environmentId}:call`]);
    // A minute later only the inbox rows that show a clock change redraw. (Thread rows follow
    // the list's clock for their snooze presets, as before.)
    expect(
      changed([inbox()], "2026-06-02T00:01:00.000Z").filter((key) => !key.startsWith("v2-thread:")),
    ).toEqual([
      `v2-approval-card:${environmentId}:ac-3868`,
      // Two hours left becomes one at 1 h 59 min.
      `v2-approval-card:${environmentId}:ac-3900`,
      `v2-decision-request:${environmentId}:money`,
    ]);

    const [unmarked] = list(build({ threads: [thread("answered")], inboxes: [] })).filter(
      (item) => item.type === "v2-thread",
    );
    const [marked] = list(
      build({ threads: [thread("answered", answeredAt(june1("20:00")))], inboxes: [] }),
    ).filter((item) => item.type === "v2-thread");
    expect(threadListV2ListItemsAreEqual(unmarked!, { ...unmarked!, item: marked!.item })).toBe(
      false,
    );
  });
});
