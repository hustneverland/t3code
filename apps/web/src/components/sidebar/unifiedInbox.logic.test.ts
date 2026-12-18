import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DecisionRequestId,
  EnvironmentId,
  RunId,
  ThreadId,
  type CenterApprovalCard,
  type DecisionRequest,
  type DecisionRequestCategory,
  type UnifiedInboxSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture, type ThreadFixtureOverrides } from "../../test-fixtures";
import { resolveSidebarDropTarget, sidebarListItemId, sidebarMarkerId } from "../Sidebar.logic";
import {
  buildSidebarInbox,
  buildSidebarInboxItems,
  formatInboxTimeLeft,
  formatInboxWaited,
  splitSidebarInboxThreads,
} from "./unifiedInbox.logic";

const environmentId = EnvironmentId.make("environment-local");
const at = (minute: number) => `2026-12-11T05:${String(minute).padStart(2, "0")}:00.000Z`;
const NOW = at(40);

const completedRun = (minute: number, status: "completed" | "failed" = "completed") => ({
  runId: RunId.make(`run-${minute}`),
  status,
  requestedAt: at(0),
  startedAt: at(0),
  completedAt: at(minute),
  assistantMessageId: null,
});

/** A stopped thread on a server that tracks the user's chain, read after everything ended. */
function thread(id: string, overrides: ThreadFixtureOverrides = {}) {
  return makeThreadFixture({
    id: ThreadId.make(id),
    environmentId,
    title: id,
    runtime: null,
    latestRun: completedRun(10),
    lastVisitedAt: at(20),
    userChainCompletedAt: null,
    latestRunInUserChain: false,
    ...overrides,
  });
}
type Thread = ReturnType<typeof thread>;
const keyOf = (id: string) => scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make(id)));
const ids = (threads: readonly Thread[]) => threads.map((entry) => entry.id);

function split(
  input: Partial<Record<"owners" | "pinned" | "active" | "working", Thread[]>>,
  skip: (thread: Thread) => boolean = () => false,
) {
  return splitSidebarInboxThreads({
    owners: input.owners ?? [],
    pinned: input.pinned ?? [],
    active: input.active ?? [],
    working: input.working ?? [],
    skip,
    read: (entry) => entry,
    now: NOW,
    isWorking: (entry) => entry.runtime?.status === "running",
    observedReturnAt: () => undefined,
  });
}

function request(
  id: string,
  overrides: Partial<DecisionRequest> & { readonly category?: DecisionRequestCategory } = {},
): DecisionRequest {
  return {
    id: DecisionRequestId.make(id),
    threadId: ThreadId.make("owner"),
    raisedByThreadId: ThreadId.make("owner"),
    title: id,
    reason: "Only the user can say",
    category: "other",
    recommendation: "Wait",
    options: ["Wait", "Send now"],
    externalRef: null,
    deadlineAt: null,
    createdAt: at(30),
    ...overrides,
  };
}

function card(inboxId: number, expiresAt: string): CenterApprovalCard {
  return {
    cardId: `card-${inboxId}`,
    inboxId,
    title: `Card ${inboxId}`,
    summary: "",
    options: [{ key: "a", label: "Approve" }],
    expiresAt,
    createdAt: at(0),
  };
}

function snapshot(overrides: Partial<UnifiedInboxSnapshot> = {}): UnifiedInboxSnapshot {
  return {
    decisionRequests: [],
    approvalCards: [],
    approvalSync: { configured: true, syncedAt: at(39), failing: false },
    ...overrides,
  };
}

const NO_THREADS = { awaiting: [], answered: [], problems: [] };

describe("splitSidebarInboxThreads", () => {
  it("lifts waiting owner and pinned threads out, and leaves answers and problems home", () => {
    const ownerWaiting = thread("owner-waiting", { hasPendingApprovals: true });
    const ownerOverdue = thread("owner-overdue", { snoozedAt: at(0), snoozedUntil: at(25) });
    const ownerIdle = thread("owner-idle");
    const pinnedWaiting = thread("pinned-waiting", { hasPendingUserInput: true });
    const pinnedAnswered = thread("pinned-answered", { userChainCompletedAt: at(30) });
    const failed = thread("failed", {
      latestRun: completedRun(30, "failed"),
      latestRunInUserChain: true,
    });
    // A scheduled run nobody read: it asks nothing, so it is in no list.
    const background = thread("background", { latestRun: completedRun(30) });
    const working = thread("working", {
      userChainCompletedAt: at(30),
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: "codex" as never,
        providerName: "Codex",
        lastError: null,
        updatedAt: at(35),
      },
    });

    const result = split({
      owners: [ownerWaiting, ownerOverdue, ownerIdle],
      pinned: [pinnedWaiting, pinnedAnswered],
      active: [failed, background],
      working: [working],
    });

    expect(ids(result.awaiting)).toEqual(["owner-waiting", "pinned-waiting"]);
    expect(ids(result.owners)).toEqual(["owner-overdue", "owner-idle"]);
    expect(ids(result.pinned)).toEqual(["pinned-answered"]);
    expect(ids(result.active)).toEqual(["failed", "background"]);
    expect(ids(result.working)).toEqual(["working"]);
    expect(ids(result.answered)).toEqual(["pinned-answered"]);
    expect(result.problems.map((problem) => [problem.thread.id, problem.overdueAt])).toEqual([
      ["failed", null],
      ["owner-overdue", at(25)],
    ]);
  });

  it("leaves a skipped thread where it is, unclassified", () => {
    const snoozedOwner = thread("snoozed-owner", { hasPendingApprovals: true });
    const result = split({ owners: [snoozedOwner] }, (entry) => entry === snoozedOwner);
    expect(ids(result.owners)).toEqual(["snoozed-owner"]);
    expect(result.awaiting).toEqual([]);
  });
});

describe("buildSidebarInbox", () => {
  const waitingThread = thread("waiting", { hasPendingApprovals: true, pendingRequestAt: at(20) });

  it("orders cards, red-line requests, then the rest by the longest wait", () => {
    const inbox = buildSidebarInbox({
      threads: { ...NO_THREADS, awaiting: [waitingThread] },
      snapshots: [
        {
          environmentId,
          snapshot: snapshot({
            decisionRequests: [
              request("newer", { createdAt: at(35) }),
              request("older", { createdAt: at(5) }),
              request("red", { category: "external_send", createdAt: at(38) }),
              request("joined", { externalRef: "center:inbox:7" }),
            ],
            approvalCards: [card(7, at(50)), card(8, at(45))],
          }),
        },
      ],
      sentRequests: new Map(),
      isRequestListed: () => true,
    });

    expect(inbox.waiting.map((item) => item.key)).toEqual([
      `approval-card:${environmentId}:card-8`,
      `approval-card:${environmentId}:card-7`,
      `decision-request:${environmentId}:red`,
      `decision-request:${environmentId}:older`,
      `thread:${environmentId}:waiting`,
      `decision-request:${environmentId}:newer`,
    ]);
    expect(ids(inbox.waitingThreads)).toEqual(["waiting"]);
    expect(inbox.centerSyncedAt).toBeNull();
  });

  it("lets a card be decided here only where the center sync says the host can", () => {
    const deciders = (canDecide: boolean | undefined) =>
      buildSidebarInbox({
        threads: NO_THREADS,
        snapshots: [
          {
            environmentId,
            snapshot: snapshot({
              approvalCards: [card(7, at(50))],
              approvalSync: {
                configured: true,
                syncedAt: at(39),
                failing: false,
                ...(canDecide === undefined ? {} : { canDecide }),
              },
            }),
          },
        ],
        sentRequests: new Map(),
        isRequestListed: () => true,
      }).waiting.map((item) => (item.kind === "approval-card" ? item.deciderEnvironmentId : null));
    expect(deciders(true)).toEqual([environmentId]);
    expect(deciders(false)).toEqual([undefined]);
    // An older server does not send the field at all.
    expect(deciders(undefined)).toEqual([undefined]);
  });

  it("suppresses answers only in the environment of the open decision, even when merged", () => {
    const local = thread("owner");
    const remote = thread("owner", { environmentId: EnvironmentId.make("remote") });
    const answers = (decisionRequests: DecisionRequest[]) =>
      buildSidebarInbox({
        threads: { ...NO_THREADS, answered: [local, remote] },
        snapshots: [
          {
            environmentId,
            snapshot: snapshot({ decisionRequests, approvalCards: [card(7, at(50))] }),
          },
        ],
        sentRequests: new Map(),
        isRequestListed: () => true,
      }).answered;
    expect(answers([request("joined", { externalRef: "center:inbox:7" })])).toEqual([remote]);
    expect(answers([request("another")])).toEqual([remote]);
    expect(answers([])).toEqual([local, remote]);
  });

  it("hides a request the project filter does not list, and one just answered from its card", () => {
    const answered = request("answered");
    const sentFrom = snapshot({ decisionRequests: [answered, request("hidden")] });
    const build = (current: UnifiedInboxSnapshot) =>
      buildSidebarInbox<Thread>({
        threads: NO_THREADS,
        snapshots: [{ environmentId, snapshot: current }],
        sentRequests: new Map([[`decision-request:${environmentId}:answered`, sentFrom]]),
        isRequestListed: (_environmentId, entry) => entry.id !== "hidden",
      }).waiting.map((item) => item.key);

    expect(build(sentFrom)).toEqual([]);
    // The next snapshot decides: a request the server still holds shows again.
    expect(build(snapshot({ decisionRequests: [answered] }))).toEqual([
      `decision-request:${environmentId}:answered`,
    ]);
  });

  it.each([
    ["a failing center that answered before", { syncedAt: at(12), failing: true }, at(12)],
    ["a failing center that never answered", { syncedAt: null, failing: true }, null],
    ["a working center", { syncedAt: at(12), failing: false }, null],
    ["no center", { configured: false, syncedAt: at(12), failing: true }, null],
  ] as const)("reports the last sync only for %s", (_name, approvalSync, expected) => {
    const inbox = buildSidebarInbox<Thread>({
      threads: NO_THREADS,
      snapshots: [
        {
          environmentId,
          snapshot: snapshot({ approvalSync: { configured: true, ...approvalSync } }),
        },
      ],
      sentRequests: new Map(),
      isRequestListed: () => true,
    });
    expect(inbox.centerSyncedAt).toBe(expected);
  });
});

describe("buildSidebarInboxItems", () => {
  const waitingThread = thread("waiting", { hasPendingApprovals: true, pendingRequestAt: at(20) });
  const answeredThread = thread("answered", { userChainCompletedAt: at(30) });
  const failedThread = thread("failed", { latestRun: completedRun(30, "failed") });
  const inbox = buildSidebarInbox({
    threads: {
      awaiting: [waitingThread],
      answered: [answeredThread],
      problems: [{ thread: failedThread, overdueAt: null }],
    },
    snapshots: [
      {
        environmentId,
        snapshot: snapshot({
          decisionRequests: [request("call", { createdAt: at(5) })],
          approvalCards: [card(8, at(45))],
          approvalSync: { configured: true, syncedAt: at(12), failing: true },
        }),
      },
    ],
    sentRequests: new Map(),
    isRequestListed: () => true,
  });
  const build = (overrides: Partial<Parameters<typeof buildSidebarInboxItems>[0]> = {}) =>
    buildSidebarInboxItems({
      inbox,
      waitingExpanded: true,
      answeredExpanded: false,
      problemsExpanded: false,
      routeThreadKey: null,
      ...overrides,
    });
  const listed = (items: ReturnType<typeof build>["items"]) =>
    items.map((item) => (item.kind === "thread" ? item.key : item.marker));

  it("lists the header, every entry in order, then a single bar for problems and answers", () => {
    const { items, entries } = build();
    expect(listed(items)).toEqual([
      "attention-header",
      `inbox:approval-card:${environmentId}:card-8`,
      `inbox:decision-request:${environmentId}:call`,
      keyOf("waiting"),
      "inbox:center-sync",
      "inbox:results",
    ]);
    expect(items.find((item) => item.kind === "thread")).toMatchObject({ section: "attention" });
    expect(entries.get("inbox:results")).toEqual({ kind: "results" });
  });

  it("opens the fold lines into reference rows", () => {
    expect(
      listed(build({ answeredExpanded: true, problemsExpanded: true }).items).slice(-3),
    ).toEqual([
      "inbox:results",
      `inbox:problem:${keyOf("failed")}`,
      `inbox:answered:${keyOf("answered")}`,
    ]);
  });

  it("keeps only the open thread while collapsed", () => {
    expect(listed(build({ waitingExpanded: false }).items)).toEqual([
      "attention-header",
      "inbox:results",
    ]);
    expect(
      listed(build({ waitingExpanded: false, routeThreadKey: keyOf("waiting") }).items),
    ).toEqual(["attention-header", keyOf("waiting"), "inbox:results"]);
  });

  it("keeps a stale center warning even without a waiting header", () => {
    const empty = buildSidebarInbox<Thread>({
      threads: NO_THREADS,
      snapshots: [],
      sentRequests: new Map(),
      isRequestListed: () => true,
    });
    expect(listed(build({ inbox: empty }).items)).toEqual([]);
    expect(
      listed(build({ inbox: { ...empty, centerSyncedAt: at(12) }, waitingExpanded: false }).items),
    ).toEqual(["inbox:center-sync"]);
  });

  it("accepts no drop on any entry, and still lets a row pin below the section", () => {
    const items = [
      ...build({ answeredExpanded: true }).items,
      { kind: "marker", marker: "pinned-header" },
      { kind: "thread", key: "p1", section: "pinned" },
      { kind: "marker", marker: "pinned-divider" },
      { kind: "marker", marker: "active-placeholder" },
      { kind: "thread", key: "a1", section: "active" },
      { kind: "marker", marker: "settled-header" },
      { kind: "marker", marker: "settled-placeholder" },
    ] as const;
    const pinnedHeaderAt = items.findIndex(
      (item) => item.kind === "marker" && item.marker === "pinned-header",
    );
    for (const item of items.slice(0, pinnedHeaderAt)) {
      expect(resolveSidebarDropTarget(items, "a1", sidebarListItemId(item))).toBeNull();
    }
    expect(resolveSidebarDropTarget(items, "a1", sidebarMarkerId("pinned-header"))).toEqual({
      section: "pinned",
      pinnedOrder: ["a1", "p1"],
      activeOrder: [],
    });
  });
});

describe("inbox time labels", () => {
  const nowMs = Date.parse(NOW);
  const minutes = (count: number) => new Date(nowMs + count * 60_000).toISOString();

  it.each([
    [minutes(-1), "Expired"],
    [minutes(0), "Expired"],
    [new Date(nowMs + 20_000).toISOString(), "1 min left"],
    [minutes(12), "12 min left"],
    [minutes(119), "1 h left"],
    [minutes(26 * 60), "1 d left"],
  ])("time left for a card that expires at %s is %s", (expiresAt, expected) => {
    expect(formatInboxTimeLeft(expiresAt, nowMs)).toBe(expected);
  });

  it.each([
    [minutes(0), "just now"],
    [minutes(-20), "Waited 20m"],
    [minutes(-125), "Waited 2h"],
  ])("a request raised at %s reads %s", (createdAt, expected) => {
    expect(formatInboxWaited(createdAt, nowMs)).toBe(expected);
  });
});
