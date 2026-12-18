import {
  type CenterApprovalCard,
  type DecisionRequest,
  type DecisionRequestCategory,
  DecisionRequestId,
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { isOwnerThread } from "./ownerThreads.ts";
import {
  buildWaitingItems,
  centerDecideOutcomeNotice,
  hasUnseenAnswer,
  hasUnseenUserRunFailure,
  isThreadAwaitingUser,
  resolveInboxThreadState,
  resolveOwnerInboxThreadState,
} from "./unifiedInbox.ts";

const environmentId = EnvironmentId.make("environment-1");
const at = (minute: number) => `2026-12-11T05:${String(minute).padStart(2, "0")}:00.000Z`;

function run(
  input: {
    readonly completedAt?: string | null;
    readonly status?: "running" | "completed" | "failed";
  } = {},
) {
  const completedAt = input.completedAt === undefined ? at(10) : input.completedAt;
  return {
    runId: RunId.make("run-1"),
    status: input.status ?? (completedAt === null ? "running" : "completed"),
    requestedAt: at(0),
    startedAt: at(0),
    completedAt,
    assistantMessageId: null,
  } as const;
}

const running = {
  status: "running" as const,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: "Codex",
  lastError: null,
  updatedAt: at(0),
};

type Thread = Parameters<typeof resolveOwnerInboxThreadState>[0] & { readonly title: string };

/** A stopped thread whose server tracks the user's chain and has nothing to report. */
function thread(id: string, overrides: Record<string, unknown> = {}): Thread {
  return {
    id: ThreadId.make(id),
    environmentId,
    title: id,
    createdAt: at(0),
    updatedAt: at(0),
    latestUserMessageAt: null,
    latestRun: run(),
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    runtime: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: at(20),
    userChainCompletedAt: null,
    latestRunInUserChain: false,
    ...overrides,
  } as Thread;
}

describe("isThreadAwaitingUser", () => {
  it.each([
    ["a command to approve", { hasPendingApprovals: true }],
    ["a question to answer", { hasPendingUserInput: true }],
    ["a subagent's request", { pendingSubagentRequest: "approval" }],
    ["a plan to confirm", { interactionMode: "plan", hasActionableProposedPlan: true }],
    ["a guest message to release", { pendingGuestMessageCount: 1 }],
  ])("is true for %s", (_name, overrides) => {
    expect(isThreadAwaitingUser(thread("t", overrides))).toBe(true);
  });

  it("is false for a finished run nobody has read, and a plan outside plan mode", () => {
    expect(isThreadAwaitingUser(thread("t", { lastVisitedAt: null }))).toBe(false);
    expect(isThreadAwaitingUser(thread("t", { hasActionableProposedPlan: true }))).toBe(false);
  });
});

describe("hasUnseenAnswer", () => {
  it("compares the visit with when the user's chain completed, not with the user's message", () => {
    // The user asks at :06:45, the client reports a visit a moment later, the answer lands at :07.
    const asked = thread("asked", {
      latestUserAuthoredMessageAt: "2026-12-11T05:06:45.097Z",
      lastVisitedAt: "2026-12-11T05:06:45.150Z",
      userChainCompletedAt: "2026-12-11T05:07:15.789Z",
    });
    expect(hasUnseenAnswer(asked)).toBe(true);
    expect(hasUnseenAnswer({ ...asked, lastVisitedAt: "2026-12-11T05:07:15.789Z" })).toBe(false);
    expect(hasUnseenAnswer({ ...asked, lastVisitedAt: "2026-12-11T05:08:00.000Z" })).toBe(false);
  });

  it("counts an answer on a thread never visited, and none where the chain never completed", () => {
    expect(
      hasUnseenAnswer(thread("t", { userChainCompletedAt: at(10), lastVisitedAt: null })),
    ).toBe(true);
    expect(hasUnseenAnswer(thread("t", { userChainCompletedAt: null, lastVisitedAt: null }))).toBe(
      false,
    );
  });

  it("keeps an unread answer when an agent-started run finished after it", () => {
    // The chain completed at :10; a scheduled run then ran to :30 without being read.
    const unread = thread("t", {
      userChainCompletedAt: at(10),
      lastVisitedAt: at(5),
      latestRun: run({ completedAt: at(30) }),
      latestRunInUserChain: false,
    });
    expect(resolveInboxThreadState(unread)).toBe("answered");
  });

  it("does not let an agent-started run stand in for an answer the user already read", () => {
    const read = thread("t", {
      userChainCompletedAt: at(10),
      lastVisitedAt: at(15),
      latestRun: run({ completedAt: at(30) }),
    });
    expect(resolveInboxThreadState(read)).toBeNull();
  });

  it("falls back to any unread completion on a server that does not track the chain", () => {
    const untracked = thread("t", { lastVisitedAt: at(5) });
    delete (untracked as { userChainCompletedAt?: unknown }).userChainCompletedAt;
    delete (untracked as { latestRunInUserChain?: unknown }).latestRunInUserChain;
    expect(hasUnseenAnswer(untracked)).toBe(true);
    expect(resolveInboxThreadState(untracked)).toBeNull();
    expect(hasUnseenAnswer({ ...untracked, lastVisitedAt: at(20) })).toBe(false);
  });
});

describe("resolveInboxThreadState", () => {
  const answered = { userChainCompletedAt: at(10), lastVisitedAt: at(5) };

  it("holds an answer back while the thread still works on it", () => {
    // The first run handed the question to a subagent; the closing run will carry the answer.
    const delegated = thread("t", { ...answered, runtime: running });
    expect(resolveInboxThreadState(delegated)).toBeNull();
    // The caller's working read, with its exit grace, decides.
    expect(resolveInboxThreadState(thread("t", answered), { isWorking: () => true })).toBeNull();
    expect(resolveInboxThreadState(delegated, { isWorking: () => false })).toBe("answered");
  });

  it("reports the closing run of delegated work as the answer", () => {
    const closed = thread("t", {
      userChainCompletedAt: at(40),
      lastVisitedAt: at(1),
      latestRun: run({ completedAt: at(40) }),
      latestRunInUserChain: true,
    });
    expect(resolveInboxThreadState(closed)).toBe("answered");
  });

  it("puts waiting on the user ahead of an answer and a failure", () => {
    expect(resolveInboxThreadState(thread("t", { ...answered, hasPendingUserInput: true }))).toBe(
      "awaiting",
    );
    expect(
      resolveInboxThreadState(
        thread("t", {
          hasPendingApprovals: true,
          latestRun: run({ status: "failed" }),
          latestRunInUserChain: true,
          lastVisitedAt: null,
        }),
      ),
    ).toBe("awaiting");
  });

  it("reports a failed run the user started, and not one an agent started", () => {
    const failed = { latestRun: run({ status: "failed" }), lastVisitedAt: at(5) };
    expect(resolveInboxThreadState(thread("t", { ...failed, latestRunInUserChain: true }))).toBe(
      "problem",
    );
    expect(
      resolveInboxThreadState(thread("t", { ...failed, latestRunInUserChain: false })),
    ).toBeNull();
    // Seen since it failed.
    expect(
      resolveInboxThreadState(
        thread("t", { ...failed, latestRunInUserChain: true, lastVisitedAt: at(20) }),
      ),
    ).toBeNull();
  });

  it("shows the failure, not the earlier unread answer, when the user's next run failed", () => {
    const state = resolveInboxThreadState(
      thread("t", {
        ...answered,
        latestRun: run({ status: "failed", completedAt: at(30) }),
        latestRunInUserChain: true,
      }),
    );
    expect(state).toBe("problem");
  });

  it("keeps only the unread failure of the user's latest outcome after an automatic turn", () => {
    const failed = thread("t", {
      source: { userChainFailedAt: DateTime.makeUnsafe(at(15)) },
      lastVisitedAt: at(12),
      latestRun: run({ completedAt: at(25) }),
      latestRunInUserChain: false,
    });
    expect(resolveInboxThreadState(failed)).toBe("problem");
    expect(resolveInboxThreadState({ ...failed, lastVisitedAt: at(15) })).toBeNull();
    expect(resolveInboxThreadState({ ...failed, lastVisitedAt: at(20) })).toBeNull();
    expect(resolveInboxThreadState({ ...failed, lastVisitedAt: null })).toBe("problem");
  });

  it("shows an unseen first launch failure only for a human message", () => {
    const first = thread("t", {
      latestRun: null,
      latestUserAuthoredMessageAt: at(10),
      runtime: { ...running, status: "failed", updatedAt: at(15) },
      lastVisitedAt: at(12),
      source: { userChainFailedAt: null },
    });
    expect(resolveInboxThreadState(first)).toBe("problem");
    expect(resolveInboxThreadState({ ...first, lastVisitedAt: at(15) })).toBeNull();
    expect(resolveInboxThreadState({ ...first, latestUserAuthoredMessageAt: null })).toBeNull();
  });

  it("does not revive an old failure from a stale failed runtime after a cancellation", () => {
    const cancelled = thread("t", {
      source: { userChainFailedAt: null },
      latestRun: { ...run(), status: "cancelled" },
      latestRunInUserChain: true,
      runtime: { ...running, status: "failed", updatedAt: at(25) },
      lastVisitedAt: at(20),
    });
    expect(resolveInboxThreadState(cancelled)).toBeNull();
  });

  it("treats a failure as the user's on a server that does not say whose run it was", () => {
    const untracked = thread("t", { latestRun: run({ status: "failed" }), lastVisitedAt: at(5) });
    delete (untracked as { latestRunInUserChain?: unknown }).latestRunInUserChain;
    expect(hasUnseenUserRunFailure(untracked)).toBe(true);
  });

  it("asks nothing of a read, stopped thread", () => {
    expect(resolveInboxThreadState(thread("t"))).toBeNull();
  });
});

describe("resolveOwnerInboxThreadState", () => {
  const now = "2026-12-11T10:00:00.000Z";
  // Past the two-minute grace a check-in gets before it counts as missed.
  const missed = "2026-12-11T09:55:00.000Z";
  const owner = (overrides: Record<string, unknown> = {}) =>
    thread("【负责人·找人】企业决策群", { latestRun: null, ...overrides });

  it("counts a check-in that passed with nothing since as a problem", () => {
    const overdue = owner({ snoozedUntil: missed });
    expect(isOwnerThread(overdue)).toBe(true);
    expect(resolveOwnerInboxThreadState(overdue, { now })).toBe("problem");
    // The same wake on an ordinary read is nothing: only owners agree check-ins.
    expect(resolveInboxThreadState(overdue)).toBeNull();
  });

  it("keeps an owner waiting on the user as waiting, and an on-time one as nothing", () => {
    expect(
      resolveOwnerInboxThreadState(owner({ snoozedUntil: missed, hasPendingUserInput: true }), {
        now,
      }),
    ).toBe("awaiting");
    expect(
      resolveOwnerInboxThreadState(owner({ snoozedUntil: "2026-12-11T11:00:00.000Z" }), { now }),
    ).toBeNull();
  });

  it("marks an owner's own unread answer where it stands", () => {
    expect(
      resolveOwnerInboxThreadState(
        owner({ latestRun: run(), userChainCompletedAt: at(10), lastVisitedAt: at(5) }),
        { now },
      ),
    ).toBe("answered");
  });
});

function request(
  id: string,
  overrides: Partial<Omit<DecisionRequest, "category">> & {
    readonly category?: DecisionRequestCategory;
  } = {},
): DecisionRequest {
  return {
    id: DecisionRequestId.make(id),
    threadId: ThreadId.make("owner-thread"),
    raisedByThreadId: ThreadId.make("owner-thread"),
    title: id,
    reason: "Only the owner can decide.",
    category: "other",
    recommendation: "Do the first one.",
    options: ["First", "Second"],
    externalRef: null,
    deadlineAt: null,
    createdAt: at(30),
    ...overrides,
  };
}

function card(cardId: string, inboxId: number, expiresAt: string): CenterApprovalCard {
  return {
    cardId,
    inboxId,
    title: cardId,
    summary: "Summary",
    options: [{ key: "A", label: "Approve" }],
    expiresAt,
    createdAt: at(0),
  };
}

const keys = (items: ReadonlyArray<{ readonly key: string }>) => items.map((item) => item.key);
const env = `${environmentId}`;

describe("buildWaitingItems", () => {
  it("orders approval cards by deadline, then red-line requests, then the rest by wait", () => {
    const items = buildWaitingItems({
      threads: [
        thread("approval-new", { hasPendingApprovals: true, pendingRequestAt: at(50) }),
        thread("question-old", { hasPendingUserInput: true, pendingRequestAt: at(5) }),
        thread("plan", {
          interactionMode: "plan",
          hasActionableProposedPlan: true,
          latestRun: run({ completedAt: at(40) }),
        }),
      ],
      inboxes: [
        {
          environmentId,
          approvalCards: [card("expires-later", 2, at(59)), card("expires-soon", 1, at(31))],
          decisionRequests: [
            request("ordinary", { createdAt: at(20) }),
            request("delete-new", { category: "irreversible_delete", createdAt: at(45) }),
            request("money-old", { category: "money", createdAt: at(10) }),
          ],
        },
      ],
    });
    expect(keys(items)).toEqual([
      `approval-card:${env}:expires-soon`,
      `approval-card:${env}:expires-later`,
      `decision-request:${env}:money-old`,
      `decision-request:${env}:delete-new`,
      `thread:${env}:question-old`,
      `decision-request:${env}:ordinary`,
      `thread:${env}:plan`,
      `thread:${env}:approval-new`,
    ]);
    expect(items.map((item) => item.tier)).toEqual([
      "red",
      "red",
      "red",
      "red",
      "blue",
      "blue",
      "blue",
      "blue",
    ]);
  });

  it("joins a decision request to the approval card that carries the same center id", () => {
    const items = buildWaitingItems({
      threads: [],
      inboxes: [
        {
          environmentId,
          approvalCards: [card("ac-3868", 3868, at(40))],
          decisionRequests: [
            request("joined", { externalRef: "center:inbox:3868", category: "external_send" }),
            request("same-title-no-ref", { title: "ac-3868" }),
            request("other-ref", { externalRef: "center:inbox:9" }),
          ],
        },
      ],
    });
    expect(keys(items)).toEqual([
      `approval-card:${env}:ac-3868`,
      `decision-request:${env}:other-ref`,
      `decision-request:${env}:same-title-no-ref`,
    ]);
    const merged = items[0];
    expect(merged?.kind === "approval-card" && merged.requests.map((r) => r.id)).toEqual([
      "joined",
    ]);
    expect(merged?.kind === "approval-card" && merged.sources).toEqual([
      { kind: "dingtalk" },
      { kind: "center", inboxId: 3868 },
      { kind: "thread", environmentId, threadId: "owner-thread" },
    ]);
  });

  it("names a card's sources without a thread when no request refers to it", () => {
    const [only] = buildWaitingItems({
      threads: [],
      inboxes: [{ environmentId, approvalCards: [card("alone", 7, at(40))], decisionRequests: [] }],
    });
    expect(only?.kind === "approval-card" && only.sources).toEqual([
      { kind: "dingtalk" },
      { kind: "center", inboxId: 7 },
    ]);
  });

  it("groups visible requests by valid ticket even before the center connects", () => {
    const other = EnvironmentId.make("other");
    const externalRef = "center:inbox:9";
    const inboxes = [
      {
        environmentId,
        approvalCards: [],
        decisionRequests: [request("early", { externalRef, createdAt: at(2) })],
      },
      {
        environmentId: other,
        approvalCards: [],
        decisionRequests: [
          request("red", { externalRef, category: "money", createdAt: at(4) }),
          request("later", { externalRef, category: "money", createdAt: at(5) }),
        ],
      },
    ];
    expect(keys(buildWaitingItems({ threads: [], inboxes }))).toEqual([
      "decision-request:other:red",
    ]);
    expect(
      keys(
        buildWaitingItems({ threads: [], inboxes, isRequestListed: (id) => id === environmentId }),
      ),
    ).toEqual([`decision-request:${env}:early`]);
  });

  it("joins a center ticket across machines and opens the requesting machine's thread", () => {
    const other = EnvironmentId.make("environment-2");
    const items = buildWaitingItems({
      threads: [],
      inboxes: [
        { environmentId, approvalCards: [card("card", 1, at(40))], decisionRequests: [] },
        {
          environmentId: other,
          approvalCards: [],
          decisionRequests: [request("elsewhere", { externalRef: "center:inbox:1" })],
        },
      ],
    });
    expect(keys(items)).toEqual([`approval-card:${env}:card`]);
    expect(items[0]).toMatchObject({ environmentId: other, requests: [{ id: "elsewhere" }] });
  });

  it("keeps one current version of a center card when a linked host still has the old one", () => {
    const newest = { ...card("new", 1, at(40)), createdAt: at(20) };
    const stale = { ...card("old", 1, at(40)), createdAt: at(10) };
    const items = buildWaitingItems({
      threads: [],
      inboxes: [
        { environmentId, approvalCards: [newest], decisionRequests: [] },
        {
          environmentId: EnvironmentId.make("other"),
          approvalCards: [stale],
          decisionRequests: [],
        },
      ],
    });
    expect(keys(items)).toEqual([`approval-card:${env}:new`]);
  });

  it("is empty when nothing waits", () => {
    expect(buildWaitingItems({ threads: [], inboxes: [] })).toEqual([]);
  });

  it("decides a card through a host that holds the token and lists the same version", () => {
    const other = EnvironmentId.make("other");
    const decider = (inboxes: Parameters<typeof buildWaitingItems>[0]["inboxes"]) => {
      const [item] = buildWaitingItems({ threads: [], inboxes });
      return item?.kind === "approval-card" ? item.deciderEnvironmentId : "not a card";
    };
    const current = { ...card("new", 1, at(40)), createdAt: at(20) };
    const stale = { ...card("old", 1, at(40)), createdAt: at(10) };
    // No host holds the token: the card stays DingTalk-only, and the field is absent.
    expect(
      decider([{ environmentId, approvalCards: [current], decisionRequests: [] }]),
    ).toBeUndefined();
    expect(
      decider([
        { environmentId, approvalCards: [current], decisionRequests: [] },
        { environmentId: other, approvalCards: [current], decisionRequests: [], canDecide: true },
      ]),
    ).toBe(other);
    // A host with the token that only lists an older version cannot decide the current one.
    expect(
      decider([
        { environmentId, approvalCards: [current], decisionRequests: [] },
        { environmentId: other, approvalCards: [stale], decisionRequests: [], canDecide: true },
      ]),
    ).toBeUndefined();
  });
});

describe("centerDecideOutcomeNotice", () => {
  it("says what happened, and whether anything was recorded", () => {
    expect(
      centerDecideOutcomeNotice({ outcome: "decided", decisionLabel: "Approve" }, "A"),
    ).toEqual({ success: true, message: 'Recorded "Approve".' });
    expect(centerDecideOutcomeNotice({ outcome: "decided" }, "Reject")).toEqual({
      success: true,
      message: 'Recorded "Reject".',
    });
    for (const outcome of ["already_handled", "unavailable", "failed"] as const) {
      expect(centerDecideOutcomeNotice({ outcome }, "Approve").success).toBe(false);
    }
  });
});
