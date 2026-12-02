import { describe, expect, it } from "vite-plus/test";

import { buildThreadActionMenuItems, type ThreadActionMenuState } from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it("names the thread, keeps frequent actions in reach and tucks the rest under More", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      heading: { title: "Fix the sidebar", detail: "Mac mini" },
    });
    expect(items[0]).toEqual({
      id: "thread-label",
      label: "Fix the sidebar",
      detail: "Mac mini",
      header: true,
    });
    expect(
      items.map((item) => `${item.separatorBefore ? "| " : ""}${item.id}: ${item.label}`),
    ).toEqual([
      "thread-label: Fix the sidebar",
      "| pin: Pin",
      "settle: Settle",
      "snooze: Snooze",
      "| rename: Rename",
      "copy: Copy",
      "more: More",
      "| delete: Delete",
    ]);
    expect(
      items
        .find((item) => item.id === "more")
        ?.children?.map((item) => `${item.id}: ${item.label}`),
    ).toEqual([
      "regenerate-title: Regenerate title",
      "mark-unread: Mark unread",
      "auto-settle: Auto-settle behavior",
      "project-settings: Project settings",
      "archive: Archive",
    ]);
    expect(items.every((item) => item.header || item.icon)).toBe(true);
  });

  it("keeps the full labels where no heading names the thread", () => {
    expect(buildThreadActionMenuItems(baseState).map((item) => item.label)).toEqual(
      expect.arrayContaining(["Pin thread", "Settle thread", "Rename thread", "Archive thread"]),
    );
  });

  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });

  it.each([
    ["while the thread is running", { isRunning: true }],
    ["before any run has completed", { hasCompletedRun: false }],
  ])("omits mark unread %s", (_, overrides) => {
    const items = buildThreadActionMenuItems({ ...baseState, ...overrides });
    expect(items.map((item) => item.id)).not.toContain("mark-unread");
  });

  it("disables only rename where no inline title editor exists", () => {
    const items = buildThreadActionMenuItems({ ...baseState, canRename: false });
    expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(["rename"]);
  });
});
