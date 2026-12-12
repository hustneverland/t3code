import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  parseOwnerTitle,
  resolveOwnerReceipt,
  type OwnerThreadInput,
} from "@t3tools/client-runtime/state/owner-threads";
import { answersWithoutOpenDecisions } from "@t3tools/client-runtime/state/thread-inbox";
import { toSortableTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  buildWaitingItems,
  hasUnseenUserRunFailure,
  resolveInboxThreadState,
  resolveOwnerInboxThreadState,
  type InboxThreadInput,
  type WaitingItem,
  type WaitingThreadInput,
} from "@t3tools/client-runtime/state/unified-inbox";
import type {
  DecisionRequest,
  DecisionRequestCategory,
  EnvironmentId,
  UnifiedInboxSnapshot,
} from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { formatRelativeTime } from "../../timestampFormat";
import type { SidebarListItem, SidebarListMarker } from "../Sidebar.logic";

export type SidebarInboxThread = InboxThreadInput &
  OwnerThreadInput &
  WaitingThreadInput &
  Pick<EnvironmentThreadShell, "title">;

export interface SidebarInboxProblem<T> {
  readonly thread: T;
  /** The check-in an owner thread missed; null when a run the user started failed. */
  readonly overdueAt: string | null;
}

export interface SidebarInboxThreads<T> {
  /** Threads that stop until the user acts. They leave their home section. */
  readonly awaiting: readonly T[];
  /** Threads with an unread answer. They stay in their home section and are marked there. */
  readonly answered: readonly T[];
  /** Threads with an unread failure or a missed check-in. They stay home too. */
  readonly problems: ReadonlyArray<SidebarInboxProblem<T>>;
}

function threadKeyOf(thread: Pick<EnvironmentThreadShell, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

/** When the answer a thread is marked for arrived: the user's chain, else the latest run. */
export function resolveInboxAnsweredAt(thread: SidebarInboxThread): string | null {
  return thread.userChainCompletedAt ?? thread.latestRun?.completedAt ?? null;
}

/**
 * Sorts the threads of the home sections into what they ask of the user. A waiting thread is
 * taken out of its section; an answered one and a problem keep their place. Snoozed and
 * settled threads are not passed in, so they are never classified.
 */
export function splitSidebarInboxThreads<T extends SidebarInboxThread>(input: {
  readonly owners: readonly T[];
  readonly pinned: readonly T[];
  readonly active: readonly T[];
  readonly working: readonly T[];
  /** Threads the inbox leaves alone, such as a snoozed owner or a row the user is dropping. */
  readonly skip: (thread: T) => boolean;
  /** The thread as the classifier reads it, such as with this client's visit time. */
  readonly read: (thread: T) => T;
  readonly now: string;
  readonly isWorking: (thread: T) => boolean;
  readonly observedReturnAt: (thread: T) => number | undefined;
}): SidebarInboxThreads<T> & {
  readonly owners: T[];
  readonly pinned: T[];
  readonly active: T[];
  readonly working: T[];
} {
  const awaiting: T[] = [];
  const answered: T[] = [];
  const problems: Array<SidebarInboxProblem<T>> = [];
  const keep = (threads: readonly T[], owner: boolean) =>
    threads.filter((thread) => {
      if (input.skip(thread)) return true;
      const seen = input.read(thread);
      const options = {
        now: input.now,
        isWorking: input.isWorking,
        observedReturnAt: input.observedReturnAt(thread),
      };
      const state = owner
        ? resolveOwnerInboxThreadState(seen, options)
        : resolveInboxThreadState(seen, options);
      if (state === "awaiting") {
        awaiting.push(thread);
        return false;
      }
      if (state === "answered") answered.push(thread);
      if (state === "problem") {
        problems.push({
          thread,
          // A failed run is the problem even when the check-in passed too.
          overdueAt:
            owner && !hasUnseenUserRunFailure(seen)
              ? (resolveOwnerReceipt(seen, options)?.at ?? null)
              : null,
        });
      }
      return true;
    });
  const newestFirst = <Entry>(entries: Entry[], at: (entry: Entry) => string | null) =>
    entries.sort(
      (left, right) =>
        (toSortableTimestamp(at(right) ?? undefined) ?? 0) -
        (toSortableTimestamp(at(left) ?? undefined) ?? 0),
    );
  const homes = {
    owners: keep(input.owners, true),
    pinned: keep(input.pinned, false),
    active: keep(input.active, false),
    working: keep(input.working, false),
  };
  return {
    ...homes,
    awaiting,
    answered: newestFirst(answered, resolveInboxAnsweredAt),
    problems: newestFirst(
      problems,
      (problem) => problem.overdueAt ?? problem.thread.latestRun?.completedAt ?? null,
    ),
  };
}

export interface SidebarInboxSnapshot {
  readonly environmentId: EnvironmentId;
  readonly snapshot: UnifiedInboxSnapshot;
}

export interface SidebarInbox<T> {
  /** "Waiting on you", in the order it is shown. */
  readonly waiting: ReadonlyArray<WaitingItem<T>>;
  readonly waitingThreads: readonly T[];
  readonly answered: readonly T[];
  readonly problems: ReadonlyArray<SidebarInboxProblem<T>>;
  /** When a center that now fails last answered: its cards are that old. */
  readonly centerSyncedAt: string | null;
}

/**
 * The unified inbox for the sidebar's scope. A decision request whose card just sent the
 * user's answer stays hidden while its environment still shows the snapshot it was sent from.
 */
export function buildSidebarInbox<T extends SidebarInboxThread>(input: {
  readonly threads: SidebarInboxThreads<T>;
  readonly snapshots: ReadonlyArray<SidebarInboxSnapshot>;
  readonly sentRequests: ReadonlyMap<string, UnifiedInboxSnapshot | null>;
  /** False for a request whose thread the sidebar's project filter hides. */
  readonly isRequestListed: (environmentId: EnvironmentId, request: DecisionRequest) => boolean;
}): SidebarInbox<T> {
  const snapshotByEnvironment = new Map(
    input.snapshots.map(({ environmentId, snapshot }) => [environmentId, snapshot] as const),
  );
  const inboxes = input.snapshots.map(({ environmentId, snapshot }) => ({
    environmentId,
    decisionRequests: snapshot.decisionRequests,
    approvalCards: snapshot.approvalCards,
  }));
  const waiting = buildWaitingItems({
    threads: input.threads.awaiting,
    inboxes,
  }).filter((item) => {
    if (item.kind !== "decision-request") return true;
    if (!input.isRequestListed(item.environmentId, item.request)) return false;
    return (
      !input.sentRequests.has(item.key) ||
      input.sentRequests.get(item.key) !== snapshotByEnvironment.get(item.environmentId)
    );
  });
  // Several centers can fail at once; the line shows the oldest read, the most cautious one.
  let centerSyncedAt: string | null = null;
  for (const { snapshot } of input.snapshots) {
    const { configured, failing, syncedAt } = snapshot.approvalSync;
    if (!configured || !failing || syncedAt === null) continue;
    if (
      centerSyncedAt === null ||
      (toSortableTimestamp(syncedAt) ?? 0) < (toSortableTimestamp(centerSyncedAt) ?? 0)
    ) {
      centerSyncedAt = syncedAt;
    }
  }
  return {
    waiting,
    waitingThreads: waiting.flatMap((item) => (item.kind === "thread" ? [item.thread] : [])),
    answered: answersWithoutOpenDecisions(input.threads.answered, inboxes),
    problems: input.threads.problems,
    centerSyncedAt,
  };
}

export type SidebarInboxEntry<T> =
  | {
      readonly kind: "approval-card";
      readonly item: Extract<WaitingItem<T>, { readonly kind: "approval-card" }>;
    }
  | {
      readonly kind: "decision-request";
      readonly item: Extract<WaitingItem<T>, { readonly kind: "decision-request" }>;
    }
  | { readonly kind: "center-sync"; readonly syncedAt: string }
  | { readonly kind: "answered-fold"; readonly count: number }
  | { readonly kind: "answered"; readonly thread: T }
  | {
      readonly kind: "problems-fold";
      readonly count: number;
      readonly first: SidebarInboxProblem<T>;
    }
  | ({ readonly kind: "problem" } & SidebarInboxProblem<T>);

const inboxMarker = (id: string): SidebarListMarker => `inbox:${id}`;

/**
 * The top of the thread list: the "Waiting on you" header, its entries, then one line each
 * for answers and problems. Thread entries are ordinary rows of the attention section; every
 * other entry is a marker, so nothing can be dropped on it or between the rows. The header
 * always leads, as the muted empty line when nothing waits.
 */
export function buildSidebarInboxItems<T extends SidebarInboxThread>(input: {
  readonly inbox: SidebarInbox<T>;
  readonly waitingExpanded: boolean;
  readonly answeredExpanded: boolean;
  readonly problemsExpanded: boolean;
  /** The open thread stays listed while its section is collapsed. */
  readonly routeThreadKey: string | null;
}): {
  readonly items: SidebarListItem[];
  readonly entries: ReadonlyMap<SidebarListMarker, SidebarInboxEntry<T>>;
} {
  const { inbox } = input;
  const items: SidebarListItem[] = [{ kind: "marker", marker: "attention-header" }];
  const entries = new Map<SidebarListMarker, SidebarInboxEntry<T>>();
  const add = (id: string, entry: SidebarInboxEntry<T>) => {
    const marker = inboxMarker(id);
    entries.set(marker, entry);
    items.push({ kind: "marker", marker });
  };
  for (const item of inbox.waiting) {
    if (item.kind === "thread") {
      const key = threadKeyOf(item.thread);
      if (input.waitingExpanded || key === input.routeThreadKey) {
        items.push({ kind: "thread", key, section: "attention" });
      }
    } else if (input.waitingExpanded) {
      add(
        item.key,
        item.kind === "approval-card"
          ? { kind: "approval-card", item }
          : { kind: "decision-request", item },
      );
    }
  }
  if (inbox.centerSyncedAt !== null && (input.waitingExpanded || inbox.waiting.length === 0)) {
    add("center-sync", { kind: "center-sync", syncedAt: inbox.centerSyncedAt });
  }
  if (inbox.answered.length > 0) {
    add("answered", { kind: "answered-fold", count: inbox.answered.length });
    if (input.answeredExpanded) {
      for (const thread of inbox.answered) {
        add(`answered:${threadKeyOf(thread)}`, { kind: "answered", thread });
      }
    }
  }
  const [firstProblem] = inbox.problems;
  if (firstProblem !== undefined) {
    add("problems", { kind: "problems-fold", count: inbox.problems.length, first: firstProblem });
    if (input.problemsExpanded) {
      for (const problem of inbox.problems) {
        add(`problem:${threadKeyOf(problem.thread)}`, { kind: "problem", ...problem });
      }
    }
  }
  return { items, entries };
}

const MINUTE_MS = 60_000;

/** How long an approval card has left. A live card never reads zero minutes. */
export function formatInboxTimeLeft(
  expiresAt: string,
  nowMs: number,
  resolve: MessageResolver = m,
): string {
  const expiresAtMs = toSortableTimestamp(expiresAt);
  if (expiresAtMs === null || expiresAtMs <= nowMs) {
    return resolve(msg({ context: "an approval card whose deadline passed" })`Expired`);
  }
  const minutes = Math.max(1, Math.floor((expiresAtMs - nowMs) / MINUTE_MS));
  if (minutes < 60) return resolve(msg`${{ count: minutes }} min left`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return resolve(msg`${{ count: hours }} h left`);
  return resolve(msg`${{ count: Math.floor(hours / 24) }} d left`);
}

/** How long a decision request has waited, in the sidebar's relative time. */
export function formatInboxWaited(
  createdAt: string,
  nowMs: number,
  resolve: MessageResolver = m,
): string {
  const waited = formatRelativeTime(createdAt, nowMs, resolve);
  if (waited === null) return "";
  return waited.suffix === null ? waited.label : resolve(msg`Waited ${{ duration: waited.value }}`);
}

/** Why a decision is the user's alone. `other` has no label: it reads "Waiting for your call". */
export const DECISION_CATEGORY_LABEL: Record<
  Exclude<DecisionRequestCategory, "other">,
  string | Msg
> = {
  money: msg({ context: "a decision only the user may make: spending money" })`Money out`,
  external_send: msg("Sending to customers or outside"),
  irreversible_delete: msg({
    context: "a decision only the user may make: deleting for good",
  })`Irreversible deletion`,
  security_relax: msg("Loosening security or permissions"),
  global_rule: msg("Changing global rules or shared skills"),
  owner_statement: msg({
    context: "a decision only the user may make: speaking for themselves",
  })`Your own statement`,
};

/** The words a failed thread's own row shows, for its line under Problems. */
export function inboxFailureLabel(
  thread: Pick<EnvironmentThreadShell, "runtime">,
  resolve: MessageResolver = m,
): string {
  return thread.runtime?.lastErrorClass === "usage_limit"
    ? resolve(msg({ context: "thread status: usage limited" })`Limited`)
    : resolve(msg({ context: "thread status" })`Failed`);
}

/** The command the DingTalk approval bot answers with a card's details. Chinese in every locale. */
export function dingTalkDetailCommand(inboxId: number): string {
  return `详情 ${inboxId}`;
}

/** A thread's name for a source chip: an owner thread shows without its `【负责人…】` prefix. */
export function inboxSourceThreadName(title: string | undefined): string | null {
  if (title === undefined) return null;
  const name = parseOwnerTitle(title)?.name ?? title;
  return name.trim().length > 0 ? name.trim() : null;
}
