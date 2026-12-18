import {
  centerInboxId,
  centerInboxRef,
  isRedLineDecisionCategory,
  type CenterApprovalCard,
  type CenterApprovalDecideResult,
  type CenterApprovalSync,
  type DecisionRequest,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { resolveOwnerReceipt, type OwnerThreadInput } from "./ownerThreads.ts";
import {
  hasUnseenThreadCompletion,
  isThreadWorking,
  sortWorkingThreadsBySend,
  type ThreadAttentionInput,
} from "./threadInbox.ts";
import { hasUnseenRunFailure } from "./threadSettled.ts";
import { toSortableTimestamp } from "./threadSort.ts";

/**
 * The unified inbox sorts what a thread asks of the user into three places. "Waiting on you"
 * holds only what stops until the user acts. "Answered" and "Problems" are one-line entries
 * under it; their threads stay in their own sections and are only marked there.
 */
export type InboxThreadState = "awaiting" | "problem" | "answered";

export type InboxThreadInput = ThreadAttentionInput &
  Partial<
    Pick<
      EnvironmentThreadShell,
      "userChainCompletedAt" | "latestRunInUserChain" | "latestUserAuthoredMessageAt"
    >
  >;

export interface InboxThreadOptions<T> {
  /** The caller's working read, such as an inbox tracker that holds a short exit grace. */
  readonly isWorking?: ((thread: T) => boolean) | undefined;
  /** When this client saw the thread stop, for servers that do not track visits. */
  readonly observedReturnAt?: number | undefined;
}

/** The thread stops until the user approves, answers, or confirms a plan. */
export function isThreadAwaitingUser(thread: ThreadAttentionInput): boolean {
  return (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null ||
    (thread.pendingGuestMessageCount ?? 0) > 0 ||
    (thread.interactionMode === "plan" && thread.hasActionableProposedPlan)
  );
}

/** Add owner and pinned rows only after their home shelves and waiting requests are resolved. */
export function workingShelfThreads(input: {
  readonly working: readonly EnvironmentThreadShell[];
  readonly owners: readonly EnvironmentThreadShell[];
  readonly pinned: readonly EnvironmentThreadShell[];
  readonly isSnoozedOwner: (thread: EnvironmentThreadShell) => boolean;
  readonly isWorking: (thread: EnvironmentThreadShell) => boolean;
}): EnvironmentThreadShell[] {
  const key = (thread: EnvironmentThreadShell) =>
    threadKey({ environmentId: thread.environmentId, threadId: thread.id });
  const byKey = new Map(input.working.map((thread) => [key(thread), thread]));
  for (const thread of [...input.owners, ...input.pinned]) {
    if (input.isSnoozedOwner(thread) || isThreadAwaitingUser(thread) || !input.isWorking(thread)) {
      continue;
    }
    byKey.set(key(thread), thread);
  }
  return sortWorkingThreadsBySend([...byKey.values()]);
}

/** A later automatic turn must not move an earlier user failure to the top. */
export function inboxFailureAt(thread: InboxThreadInput): string | null {
  const failedAt = thread.source?.userChainFailedAt;
  if (failedAt != null) return DateTime.formatIso(failedAt);
  if (thread.latestRun == null && thread.runtime?.status === "failed") {
    return thread.runtime.updatedAt ?? null;
  }
  return thread.latestRun?.completedAt ?? null;
}

export function hasUnseenUserRunFailure(thread: InboxThreadInput): boolean {
  const failedAt = thread.source?.userChainFailedAt;
  // The first launch can fail before a run exists. Require evidence of a human message.
  if (thread.latestRun == null && thread.runtime?.status === "failed" && failedAt == null) {
    const authored = toSortableTimestamp(thread.latestUserAuthoredMessageAt ?? undefined);
    const failure = toSortableTimestamp(thread.runtime.updatedAt);
    const visit = toSortableTimestamp(thread.lastVisitedAt ?? undefined);
    return (
      authored !== null &&
      failure !== null &&
      authored <= failure &&
      (visit === null || visit < failure)
    );
  }
  if (failedAt === undefined) {
    return thread.latestRunInUserChain !== false && hasUnseenRunFailure(thread);
  }
  if (failedAt === null) return false;
  const visitedAt = toSortableTimestamp(thread.lastVisitedAt ?? undefined);
  return visitedAt === null || visitedAt < DateTime.toEpochMillis(failedAt);
}

/**
 * The user's own question has an answer they have not opened. The visit is compared with when
 * the user's chain of runs last completed, not with the user's last message: a client reports
 * a visit right after the user sends, so that comparison misses real answers.
 */
export function hasUnseenAnswer<T extends InboxThreadInput>(
  thread: T,
  options?: InboxThreadOptions<T>,
): boolean {
  // A server that does not track the chain cannot tell an answer from an agent's run, so
  // every unread completion counts.
  if (thread.userChainCompletedAt === undefined) {
    return hasUnseenThreadCompletion(thread, { observedReturnAt: options?.observedReturnAt });
  }
  const completedAt = toSortableTimestamp(thread.userChainCompletedAt ?? undefined);
  if (completedAt === null) return false;
  if (!thread.lastVisitedAt) return true;
  const visitedAt = toSortableTimestamp(thread.lastVisitedAt);
  return visitedAt === null || visitedAt < completedAt;
}

/**
 * Where a thread stands for the user, or null when it asks nothing. A thread still at work is
 * not answered yet: delegated or background work may bring the real answer in a closing run.
 */
export function resolveInboxThreadState<T extends InboxThreadInput>(
  thread: T,
  options?: InboxThreadOptions<T>,
): InboxThreadState | null {
  if (isThreadAwaitingUser(thread)) return "awaiting";
  if ((options?.isWorking ?? isThreadWorking)(thread)) return null;
  if (hasUnseenUserRunFailure(thread)) return "problem";
  // In a mixed view old hosts can report unread work, but cannot attribute it to the user.
  if (thread.userChainCompletedAt !== undefined && hasUnseenAnswer(thread, options))
    return "answered";
  return null;
}

/** An owner thread whose agreed check-in passed with nothing since counts as a problem too. */
export function resolveOwnerInboxThreadState<T extends InboxThreadInput & OwnerThreadInput>(
  thread: T,
  options: InboxThreadOptions<T> & { readonly now: string },
): InboxThreadState | null {
  const state = resolveInboxThreadState(thread, options);
  if (state === "awaiting" || state === "problem") return state;
  if (resolveOwnerReceipt(thread, options)?.overdue === true) return "problem";
  return state;
}

export type WaitingThreadInput = ThreadAttentionInput &
  Pick<EnvironmentThreadShell, "id" | "environmentId" | "updatedAt"> &
  Partial<Pick<EnvironmentThreadShell, "pendingRequestAt">>;

/** Since when the thread has waited on the user: its request, else the run that left a plan. */
function threadWaitingSince(thread: WaitingThreadInput): number | null {
  return (
    toSortableTimestamp(thread.pendingRequestAt ?? undefined) ??
    toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ??
    toSortableTimestamp(thread.updatedAt)
  );
}

/** Where one "Waiting on you" entry came from, in the order shown. */
export type WaitingItemSource =
  | { readonly kind: "dingtalk" }
  | { readonly kind: "center"; readonly inboxId: number }
  | {
      readonly kind: "thread";
      readonly environmentId: EnvironmentId;
      readonly threadId: DecisionRequest["threadId"];
    };

type EnvironmentId = EnvironmentThreadShell["environmentId"];

export type WaitingItem<T> =
  | {
      readonly kind: "approval-card";
      readonly key: string;
      readonly tier: "red";
      readonly environmentId: EnvironmentId;
      readonly card: CenterApprovalCard;
      /** Decision requests that carry this card's center id; they show as part of the card. */
      readonly requests: ReadonlyArray<DecisionRequest>;
      readonly sources: ReadonlyArray<WaitingItemSource>;
      /** A host that lists this exact version and can pick its options; absent when none can. */
      readonly deciderEnvironmentId?: EnvironmentId;
    }
  | {
      readonly kind: "decision-request";
      readonly key: string;
      readonly tier: "red" | "blue";
      readonly environmentId: EnvironmentId;
      readonly request: DecisionRequest;
    }
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly tier: "blue";
      readonly environmentId: EnvironmentId;
      readonly thread: T;
    };

export function supportsUnifiedInbox(
  configs: ReadonlyMap<
    EnvironmentId,
    { readonly environment?: { readonly capabilities?: { readonly unifiedInbox?: boolean } } }
  >,
  selected: EnvironmentId | null,
): boolean {
  if (selected !== null)
    return configs.get(selected)?.environment?.capabilities?.unifiedInbox === true;
  return Array.from(configs.values()).some(
    (config) => config.environment?.capabilities?.unifiedInbox === true,
  );
}

/** Missing configuration is normal. A failed first fetch must not look like an empty inbox. */
export function centerSyncStatus(syncs: readonly CenterApprovalSync[]) {
  let centerSyncedAt: string | null = null;
  for (const { configured, failing, syncedAt } of syncs) {
    if (!configured || !failing) continue;
    if (syncedAt === null) return { centerUnavailable: true, centerSyncedAt: null };
    if (centerSyncedAt === null || Date.parse(syncedAt) < Date.parse(centerSyncedAt)) {
      centerSyncedAt = syncedAt;
    }
  }
  return { centerUnavailable: false, centerSyncedAt };
}

export interface WaitingInboxSource {
  readonly environmentId: EnvironmentId;
  readonly decisionRequests: ReadonlyArray<DecisionRequest>;
  readonly approvalCards: ReadonlyArray<CenterApprovalCard>;
  /** This host holds the owner's approval token (`CenterApprovalSync.canDecide`). */
  readonly canDecide?: boolean;
}

/**
 * Everything waiting on the user, in order: approval cards by the nearest deadline, then the
 * decisions an agent may not make itself, then the rest with the longest wait first. A decision
 * request joins an approval card only by the center id both carry, never by a similar title.
 */
export function buildWaitingItems<T extends WaitingThreadInput>(input: {
  readonly threads: ReadonlyArray<T>;
  readonly inboxes: ReadonlyArray<WaitingInboxSource>;
  readonly isRequestListed?: (environmentId: EnvironmentId, request: DecisionRequest) => boolean;
}): ReadonlyArray<WaitingItem<T>> {
  type Item = WaitingItem<T>;
  const cards: Array<Extract<Item, { kind: "approval-card" }>> = [];
  const redRequests: Array<{ readonly item: Item; readonly since: number }> = [];
  const blue: Array<{ readonly item: Item; readonly since: number }> = [];

  // Linked machines read the same duty center. A stale machine can still carry a previous
  // revision. Keep the newest card per center ticket, but open each source in its own host.
  const byRef = new Map<
    string,
    {
      card: CenterApprovalCard;
      environmentId: EnvironmentId;
      requests: DecisionRequest[];
      threads: Map<string, Extract<WaitingItemSource, { kind: "thread" }>>;
    }
  >();
  for (const inbox of input.inboxes) {
    for (const card of inbox.approvalCards) {
      const ref = centerInboxRef(card.inboxId);
      const previous = byRef.get(ref);
      if (previous === undefined || card.createdAt > previous.card.createdAt) {
        byRef.set(ref, {
          card,
          environmentId: inbox.environmentId,
          requests: [],
          threads: new Map(),
        });
      }
    }
  }
  // A ticket can be referenced by multiple hosts before the center has returned its card.
  // Pick the highest-priority visible request, then the one waiting longest.
  const unpaired = new Map<number, { environmentId: EnvironmentId; request: DecisionRequest }>();
  const addRequest = (environmentId: EnvironmentId, request: DecisionRequest) => {
    const red = isRedLineDecisionCategory(request.category);
    (red ? redRequests : blue).push({
      item: {
        kind: "decision-request",
        key: `decision-request:${environmentId}:${request.id}`,
        tier: red ? "red" : "blue",
        environmentId,
        request,
      },
      since: toSortableTimestamp(request.createdAt) ?? 0,
    });
  };
  for (const inbox of input.inboxes) {
    for (const request of inbox.decisionRequests) {
      const linked = request.externalRef === null ? undefined : byRef.get(request.externalRef);
      if (linked !== undefined) {
        const source = {
          kind: "thread" as const,
          environmentId: inbox.environmentId,
          threadId: request.threadId,
        };
        linked.requests.push(request);
        linked.threads.set(threadKey(source), source);
        continue;
      }
      if (input.isRequestListed?.(inbox.environmentId, request) === false) continue;
      const ticket = centerInboxId(request.externalRef);
      if (ticket === null) {
        addRequest(inbox.environmentId, request);
        continue;
      }
      const previous = unpaired.get(ticket)?.request;
      if (previous) {
        const wasRed = isRedLineDecisionCategory(previous.category);
        const red = isRedLineDecisionCategory(request.category);
        if (
          wasRed !== red ? wasRed : Date.parse(previous.createdAt) <= Date.parse(request.createdAt)
        )
          continue;
      }
      unpaired.set(ticket, { environmentId: inbox.environmentId, request });
    }
  }
  for (const { environmentId, request } of unpaired.values()) addRequest(environmentId, request);
  for (const { card, environmentId, requests, threads } of byRef.values()) {
    const sources = [...threads.values()];
    const decider = input.inboxes.find(
      (inbox) =>
        inbox.canDecide === true &&
        inbox.approvalCards.some((listed) => listed.cardId === card.cardId),
    )?.environmentId;
    cards.push({
      kind: "approval-card",
      key: `approval-card:${environmentId}:${card.cardId}`,
      tier: "red",
      environmentId: sources[0]?.environmentId ?? environmentId,
      card,
      requests,
      sources: [{ kind: "dingtalk" }, { kind: "center", inboxId: card.inboxId }, ...sources],
      ...(decider === undefined ? {} : { deciderEnvironmentId: decider }),
    });
  }
  for (const thread of input.threads) {
    blue.push({
      item: {
        kind: "thread",
        key: `thread:${thread.environmentId}:${thread.id}`,
        tier: "blue",
        environmentId: thread.environmentId,
        thread,
      },
      since: threadWaitingSince(thread) ?? 0,
    });
  }

  const longestWaitFirst = (
    left: { readonly item: Item; readonly since: number },
    right: { readonly item: Item; readonly since: number },
  ) => left.since - right.since || left.item.key.localeCompare(right.item.key);
  return [
    ...[...cards].sort(
      (left, right) =>
        (toSortableTimestamp(left.card.expiresAt) ?? 0) -
          (toSortableTimestamp(right.card.expiresAt) ?? 0) || left.key.localeCompare(right.key),
    ),
    ...[...redRequests].sort(longestWaitFirst).map(({ item }) => item),
    ...[...blue].sort(longestWaitFirst).map(({ item }) => item),
  ];
}

/** The question asked before an option of a center approval card is picked. */
export function centerDecideConfirmTitle(label: string, resolve: M = mFallback): string {
  return resolve(msg`Pick "${{ label }}"?`);
}

/** Said under that question: the pick goes to the duty center at once, and the first pick wins. */
export function centerDecideConfirmMessage(title: string, resolve: M = mFallback): string {
  return resolve(
    msg`"${{ title }}" is decided at once, as if picked in DingTalk. If DingTalk was first, nothing changes.`,
  );
}

/** What the user is told after a pick; `success` is false when nothing was recorded. */
export function centerDecideOutcomeNotice(
  result: CenterApprovalDecideResult,
  pickedLabel: string,
  resolve: M = mFallback,
): { readonly success: boolean; readonly message: string } {
  switch (result.outcome) {
    case "decided":
      return {
        success: true,
        message: resolve(msg`Recorded "${{ label: result.decisionLabel ?? pickedLabel }}".`),
      };
    case "already_handled":
      return {
        success: false,
        message: resolve(msg`This card was already decided, expired or replaced.`),
      };
    case "unavailable":
      return {
        success: false,
        message: resolve(msg`Deciding here is not set up on this host. Use DingTalk.`),
      };
    case "failed":
      return {
        success: false,
        message: resolve(msg`Could not reach the duty center. Nothing was recorded.`),
      };
  }
}
