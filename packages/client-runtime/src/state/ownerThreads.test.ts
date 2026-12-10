import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isOwnerThread,
  OWNER_RECEIPT_GRACE_MS,
  ownerReceiptDueAt,
  parseOwnerTitle,
  resolveOwnerReceipt,
  resolveOwnerThreadState,
  sortOwnerThreads,
  summarizeOwnerThreads,
} from "./ownerThreads.ts";
import { INDEFINITE_SNOOZE_UNTIL } from "./threadSettled.ts";

const environmentId = EnvironmentId.make("environment-1");
const NOW = "2026-06-01T12:00:00.000Z";

function run(input: {
  readonly requestedAt: string;
  readonly completedAt: string | null;
  readonly status?: "running" | "completed" | "failed";
}) {
  return {
    runId: RunId.make(`run:${input.requestedAt}`),
    status: input.status ?? (input.completedAt === null ? "running" : "completed"),
    requestedAt: input.requestedAt,
    startedAt: input.requestedAt,
    completedAt: input.completedAt,
    assistantMessageId: null,
  } as const;
}

function owner(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id: ThreadId.make(id),
    environmentId,
    title: `【负责人】${id}`,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    latestUserMessageAt: null,
    latestRun: null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    runtime: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
    ...overrides,
  } as Parameters<typeof resolveOwnerThreadState>[0] & { readonly title: string };
}

const running = {
  status: "running" as const,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: "Codex",
  lastError: null,
  updatedAt: "2026-06-01T11:00:00.000Z",
};

describe("parseOwnerTitle", () => {
  it("reads an owner prefix with or without a kind", () => {
    expect(parseOwnerTitle("【负责人】星野发版")).toEqual({ name: "星野发版", kind: null });
    expect(parseOwnerTitle("【负责人·盯群】企微群值守")).toEqual({
      name: "企微群值守",
      kind: "盯群",
    });
    expect(parseOwnerTitle("【负责人·AI】评审团")).toEqual({ name: "评审团", kind: "AI" });
  });

  it.each([
    ["【负责人・盯群】群", "盯群"],
    ["【负责人-盯群】群", "盯群"],
    ["【负责人:盯群】群", "盯群"],
    ["【负责人：盯群】群", "盯群"],
    ["【负责人 · 盯群 】群", "盯群"],
  ])("accepts the separator in %s", (title, kind) => {
    expect(parseOwnerTitle(title)).toEqual({ name: "群", kind });
  });

  it("passes any kind text through unchanged, so new kinds need no code", () => {
    expect(parseOwnerTitle("【负责人·财务对账 v2】月结")).toEqual({
      name: "月结",
      kind: "财务对账 v2",
    });
    expect(parseOwnerTitle("【负责人·】空类型")).toEqual({ name: "空类型", kind: null });
  });

  it("ignores leading whitespace and leaves the name empty when only the prefix exists", () => {
    expect(parseOwnerTitle("  \n【负责人】 发版 ")).toEqual({ name: "发版", kind: null });
    // Clients show "Untitled" for an empty name rather than repeating the prefix beside its kind.
    expect(parseOwnerTitle("【负责人·盯群】")).toEqual({ name: "", kind: "盯群" });
    expect(parseOwnerTitle("【负责人】  ")).toEqual({ name: "", kind: null });
  });

  it("rejects titles that only mention 负责人 elsewhere or do not close the prefix", () => {
    expect(parseOwnerTitle("和负责人确认发版")).toBeNull();
    expect(parseOwnerTitle("发版【负责人】")).toBeNull();
    expect(parseOwnerTitle("【负责人员名单】整理")).toBeNull();
    expect(parseOwnerTitle("【负责人 没有闭合")).toBeNull();
    expect(parseOwnerTitle("[负责人] 半角括号")).toBeNull();
  });
});

describe("isOwnerThread", () => {
  it("drops settled and archived owners", () => {
    expect(isOwnerThread({ title: "【负责人】a", archivedAt: null, settledOverride: null })).toBe(
      true,
    );
    expect(isOwnerThread({ title: "【负责人】a", settledOverride: "settled" })).toBe(false);
    expect(isOwnerThread({ title: "【负责人】a", archivedAt: "2026-06-01T00:00:00.000Z" })).toBe(
      false,
    );
    expect(isOwnerThread({ title: "【负责人】a", settledOverride: "active" })).toBe(true);
  });
});

describe("resolveOwnerReceipt", () => {
  it("shows a future wake as the next check-in", () => {
    expect(
      resolveOwnerReceipt(owner("a", { snoozedUntil: "2026-06-01T14:30:00.000Z" }), { now: NOW }),
    ).toEqual({ at: "2026-06-01T14:30:00.000Z", overdue: false });
  });

  it("has no check-in without a timed snooze", () => {
    expect(resolveOwnerReceipt(owner("a"), { now: NOW })).toBeNull();
    expect(
      resolveOwnerReceipt(owner("a", { snoozedUntil: INDEFINITE_SNOOZE_UNTIL }), { now: NOW }),
    ).toBeNull();
  });

  it("flags a past wake with no activity since as overdue, after the grace", () => {
    const wake = "2026-06-01T11:00:00.000Z";
    const missed = owner("a", {
      snoozedUntil: wake,
      latestRun: run({
        requestedAt: "2026-06-01T09:00:00.000Z",
        completedAt: "2026-06-01T09:30:00.000Z",
      }),
    });
    expect(resolveOwnerReceipt(missed, { now: NOW })).toEqual({ at: wake, overdue: true });
    expect(OWNER_RECEIPT_GRACE_MS).toBe(2 * 60 * 1_000);
    // Once the wake passes it is no longer a "next" check-in; inside the grace nothing shows.
    expect(resolveOwnerReceipt(missed, { now: wake })).toBeNull();
    expect(resolveOwnerReceipt(missed, { now: "2026-06-01T11:01:59.000Z" })).toBeNull();
    expect(resolveOwnerReceipt(missed, { now: "2026-06-01T11:02:00.000Z" })).toEqual({
      at: wake,
      overdue: true,
    });
    expect(ownerReceiptDueAt(missed)).toBe("2026-06-01T11:02:00.000Z");
    expect(ownerReceiptDueAt(owner("b"))).toBeNull();
    expect(ownerReceiptDueAt(owner("c", { snoozedUntil: INDEFINITE_SNOOZE_UNTIL }))).toBeNull();
  });

  it("never reports a missed check-in while the thread is still working", () => {
    const wake = "2026-06-01T11:00:00.000Z";
    const earlierRun = run({
      requestedAt: "2026-06-01T09:00:00.000Z",
      completedAt: "2026-06-01T09:30:00.000Z",
    });
    // A task on a linked environment keeps the parent working after its own run ended.
    const remote = owner("a", { snoozedUntil: wake, latestRun: earlierRun, remoteWorking: true });
    expect(resolveOwnerReceipt(remote, { now: NOW })).toBeNull();
    expect(resolveOwnerThreadState(remote, { now: NOW })).toBe("working");
    const tracked = owner("b", { snoozedUntil: wake, latestRun: earlierRun });
    expect(resolveOwnerReceipt(tracked, { now: NOW, isWorking: () => true })).toBeNull();
  });

  it("clears the check-in once a run or message lands after the wake", () => {
    const wake = "2026-06-01T11:00:00.000Z";
    expect(
      resolveOwnerReceipt(
        owner("a", {
          snoozedUntil: wake,
          latestRun: run({ requestedAt: wake, completedAt: "2026-06-01T11:05:00.000Z" }),
        }),
        { now: NOW },
      ),
    ).toBeNull();
    expect(
      resolveOwnerReceipt(
        owner("a", { snoozedUntil: wake, latestUserMessageAt: "2026-06-01T11:10:00.000Z" }),
        { now: NOW },
      ),
    ).toBeNull();
    expect(
      resolveOwnerReceipt(
        owner("a", {
          snoozedUntil: wake,
          latestRun: run({ requestedAt: "2026-06-01T10:00:00.000Z", completedAt: null }),
        }),
        { now: NOW },
      ),
    ).toBeNull();
  });
});

describe("resolveOwnerThreadState", () => {
  it("counts a delegated subagent's approval or question as waiting on the user", () => {
    expect(
      resolveOwnerThreadState(owner("a", { pendingSubagentRequest: "approval" }), { now: NOW }),
    ).toBe("awaiting");
    expect(
      resolveOwnerThreadState(owner("b", { pendingSubagentRequest: "user_input" }), { now: NOW }),
    ).toBe("awaiting");
    expect(
      summarizeOwnerThreads([owner("a", { pendingSubagentRequest: "approval" }), owner("c")], {
        now: NOW,
      }).awaiting,
    ).toBe(1);
  });

  it("counts only approvals and questions as waiting on the user", () => {
    expect(resolveOwnerThreadState(owner("a", { hasPendingApprovals: true }), { now: NOW })).toBe(
      "awaiting",
    );
    expect(resolveOwnerThreadState(owner("a", { hasPendingUserInput: true }), { now: NOW })).toBe(
      "awaiting",
    );
    const done = run({
      requestedAt: "2026-06-01T10:00:00.000Z",
      completedAt: "2026-06-01T11:00:00.000Z",
    });
    // An unread, ordinary completion asks nothing of the user.
    expect(
      resolveOwnerThreadState(
        owner("a", { latestRun: done, lastVisitedAt: "2026-06-01T10:30:00.000Z" }),
        { now: NOW },
      ),
    ).toBe("idle");
    expect(
      resolveOwnerThreadState(
        owner("a", { latestRun: done, lastVisitedAt: "2026-06-01T11:30:00.000Z" }),
        { now: NOW },
      ),
    ).toBe("idle");
  });

  it("reads working from the runtime or the caller's inbox tracker", () => {
    const working = owner("a", {
      runtime: running,
      latestRun: run({ requestedAt: "2026-06-01T11:00:00.000Z", completedAt: null }),
    });
    expect(resolveOwnerThreadState(working, { now: NOW })).toBe("working");
    expect(resolveOwnerThreadState(owner("b"), { now: NOW, isWorking: () => true })).toBe(
      "working",
    );
  });

  it("keeps a snoozed owner idle until its check-in is missed", () => {
    expect(
      resolveOwnerThreadState(owner("a", { snoozedUntil: "2026-06-01T14:00:00.000Z" }), {
        now: NOW,
      }),
    ).toBe("idle");
    expect(
      resolveOwnerThreadState(owner("a", { snoozedUntil: "2026-06-01T11:00:00.000Z" }), {
        now: NOW,
      }),
    ).toBe("overdue");
  });
});

describe("sortOwnerThreads", () => {
  it("orders waiting, overdue, working, then newest activity", () => {
    const idleOld = owner("idle-old", { latestUserMessageAt: "2026-06-01T08:00:00.000Z" });
    const idleNew = owner("idle-new", { latestUserMessageAt: "2026-06-01T10:00:00.000Z" });
    const working = owner("working", {
      runtime: running,
      latestRun: run({ requestedAt: "2026-06-01T07:00:00.000Z", completedAt: null }),
    });
    const overdue = owner("overdue", { snoozedUntil: "2026-06-01T11:00:00.000Z" });
    const awaiting = owner("awaiting", { hasPendingApprovals: true });
    const unreadDone = owner("unread-done", {
      lastVisitedAt: "2026-06-01T08:30:00.000Z",
      latestRun: run({
        requestedAt: "2026-06-01T09:00:00.000Z",
        completedAt: "2026-06-01T09:30:00.000Z",
      }),
    });
    const sorted = sortOwnerThreads([idleOld, working, unreadDone, idleNew, overdue, awaiting], {
      now: NOW,
    });
    expect(sorted.map((thread) => thread.id)).toEqual([
      "awaiting",
      "overdue",
      "working",
      "idle-new",
      "unread-done",
      "idle-old",
    ]);
  });

  it("summarizes the shelf count and how many wait on the user", () => {
    const threads = [
      owner("a", { hasPendingApprovals: true }),
      owner("b", { hasPendingUserInput: true }),
      owner("c", {
        lastVisitedAt: "2026-06-01T08:30:00.000Z",
        latestRun: run({
          requestedAt: "2026-06-01T09:00:00.000Z",
          completedAt: "2026-06-01T09:30:00.000Z",
        }),
      }),
    ];
    expect(summarizeOwnerThreads(threads, { now: NOW })).toEqual({
      total: 3,
      awaiting: 2,
    });
    // No cap on how many owners run at once (2026-12-10): a fourth owner just counts.
    expect(summarizeOwnerThreads([...threads, owner("d")], { now: NOW })).toEqual({
      total: 4,
      awaiting: 2,
    });
  });
});
