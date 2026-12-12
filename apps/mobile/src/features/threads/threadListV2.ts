import { msg, plural, part as gtPart, type Msg } from "gt-react-native";
import {
  canSnooze,
  effectiveSnoozed,
  hasQueuedTurnStart,
  pickSnoozePreset,
  QUEUED_TURN_START_GRACE_MS,
  resolveSnoozePresets,
  snoozeWakeLabel,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  hasUnseenRunFailure,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadConnectionStatus,
  resolveThreadProviderStack,
} from "@t3tools/client-runtime/state/models";
import {
  threadSearchMatchKey,
  threadSearchSubject,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@t3tools/shared/paletteSearch";
import {
  answersWithoutOpenDecisions,
  createInboxReturnTracker,
  hasUnseenThreadCompletion,
  isThreadNeedsAttention,
  isThreadWorking,
  sortAttentionThreads,
  sortInboxThreadsByReturn,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  isOwnerThread,
  ownerReceiptDueAt,
  parseOwnerTitle,
  resolveOwnerReceipt,
  sortOwnerThreads,
  summarizeOwnerThreads,
  type OwnerReceipt,
} from "@t3tools/client-runtime/state/owner-threads";
import {
  sortActiveThreadsByOrderKey,
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  buildWaitingItems,
  centerSyncStatus,
  inboxFailureAt,
  resolveInboxThreadState,
  resolveOwnerInboxThreadState,
  workingShelfThreads,
  type WaitingInboxSource,
} from "@t3tools/client-runtime/state/unified-inbox";
import {
  isListedThreadLineage,
  type CenterApprovalCard,
  type CenterApprovalSync,
  type DecisionRequest,
  type DecisionRequestCategory,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import type { MenuAction } from "@react-native-menu/menu";

import type { ThreadListProvider } from "../../state/thread-list-environments";
import type { ThreadMoveAvailability } from "./threadOrder";

import { relativeTime } from "../../lib/time";
import { formatMessageTimestamp } from "./messageTimestamp";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { m, type MessageResolver } from "../../i18n/messages";

import {
  applyPendingThreadOrder,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
} from "./threadOrder";

export const threadListInboxReturns = createInboxReturnTracker();

export function resolveThreadListV2ProviderStack(
  thread: Pick<EnvironmentThreadShell, "providerInstanceHistory" | "modelSelection" | "runtime">,
  providers: ReadonlyArray<ThreadListProvider> | undefined,
): ReadonlyArray<ThreadListProvider> {
  if (providers === undefined) return [];
  const stack = resolveThreadProviderStack(thread).flatMap((instanceId) => {
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    return provider === undefined ? [] : [provider];
  });
  const currentInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  return stack.at(-1)?.instanceId === currentInstanceId ? stack : [];
}

export type ThreadListV2Status =
  | "connecting"
  | "reconnecting"
  | "offline"
  | "approval"
  | "input"
  | "request"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";
export type ThreadListV2SwipeAction = "archive" | "settle" | "unsettle" | "snooze" | "unsnooze";

/**
 * Presets for a row's snooze menu, read at the list's minute instead of the
 * clock: the compiler keys a row's memo on its inputs, so a clock read inside
 * it would keep the times from the row's first render.
 */
export function resolveThreadListV2SnoozePresets(
  input: {
    readonly secondary: "snooze" | null;
    readonly now: string;
    readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<SnoozePreset> {
  return input.secondary === "snooze"
    ? resolveSnoozePresets(new Date(input.now), presetOptions(input.presets), resolve)
    : [];
}

export function resolveThreadListV2SnoozePresetsByEnvironment(
  presetsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePresetSetting> | undefined>,
  now: string,
  resolve: MessageResolver,
  // Keep the memo keyed to the catalog even if its resolver retains its identity.
  _locale: string,
): ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePreset>> {
  const bySettings = new Map<
    ReadonlyArray<SnoozePresetSetting> | undefined,
    ReadonlyArray<SnoozePreset>
  >();
  const date = new Date(now);
  return new Map(
    Array.from(presetsByEnvironment, ([environmentId, settings]) => {
      let presets = bySettings.get(settings);
      if (!presets) {
        presets = resolveSnoozePresets(date, presetOptions(settings), resolve);
        bySettings.set(settings, presets);
      }
      return [environmentId, presets];
    }),
  );
}

function presetOptions(presets: ReadonlyArray<SnoozePresetSetting> | undefined) {
  return presets ? { presets } : {};
}

export function resolveThreadListV2SnoozeMenuSelection(input: {
  readonly event: string;
  readonly displayedPresets: ReadonlyArray<SnoozePreset>;
  readonly now: Date;
  readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
}):
  | { readonly _tag: "selected"; readonly preset: SnoozePreset }
  | { readonly _tag: "expired" }
  | { readonly _tag: "not-snooze" } {
  if (!input.event.startsWith("snooze:")) return { _tag: "not-snooze" };
  const preset = pickSnoozePreset({
    shown: input.displayedPresets,
    id: input.event.slice("snooze:".length),
    now: input.now,
    ...presetOptions(input.presets),
    resolve: m,
  });
  return preset ? { _tag: "selected", preset } : { _tag: "expired" };
}

export function resolveThreadListV2SwipeActions(input: {
  readonly variant: "card" | "slim";
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozable: boolean;
  readonly snoozed?: boolean;
}): {
  readonly primary: Exclude<ThreadListV2SwipeAction, "snooze">;
  readonly secondary: "snooze" | null;
} {
  if (input.snoozed === true) {
    return { primary: "unsnooze", secondary: null };
  }
  const primary = input.settlementSupported
    ? input.variant === "slim"
      ? "unsettle"
      : "settle"
    : "archive";
  return {
    primary,
    secondary: input.snoozeSupported && input.snoozable ? "snooze" : null,
  };
}

const ANDROID_MORE_ACTIONS = new Set(["new-thread-on-branch", "copy-thread-id", "share-guest"]);

export function layoutThreadListV2RowMenuActions(
  input: {
    readonly platform: "ios" | "android";
    readonly direct: readonly MenuAction[];
    readonly reorder: readonly MenuAction[];
    readonly pin: readonly MenuAction[];
    readonly secondary: readonly MenuAction[];
  },
  resolve: MessageResolver = m,
): MenuAction[] {
  const arrange: readonly MenuAction[] =
    input.reorder.length > 1
      ? [
          {
            id: "arrange-menu",
            title: resolve(msg({ context: "submenu for reordering threads" })`Arrange`),
            image: "arrow.up.arrow.down",
            subactions: [...input.reorder],
          },
        ]
      : input.reorder;
  const android = input.platform === "android";
  const direct = android
    ? input.direct.filter((action) => !ANDROID_MORE_ACTIONS.has(action.id ?? ""))
    : input.direct;
  const rename = android ? input.secondary.filter((action) => action.id === "rename") : [];
  const remove = android ? input.secondary.filter((action) => action.id === "delete") : [];
  const more = [
    ...(android ? input.direct.filter((action) => ANDROID_MORE_ACTIONS.has(action.id ?? "")) : []),
    ...arrange,
    ...(android
      ? input.secondary.filter((action) => action.id !== "rename" && action.id !== "delete")
      : input.secondary),
  ];
  return [
    ...direct,
    ...input.pin,
    ...rename,
    ...(more.length > 0
      ? [
          {
            id: "more",
            title: resolve(msg({ context: "menu that holds more thread actions" })`More`),
            image: "ellipsis.circle",
            subactions: more,
          },
        ]
      : []),
    ...remove,
  ];
}

export function resolveThreadListV2SnoozeGateExpiryMs(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "latestRun"
    | "latestUserMessageAt"
    | "runtime"
  >,
  options: { readonly now: string },
): number | null {
  if (thread.hasPendingApprovals) return null;
  if (thread.pendingSubagentRequest != null) return null;
  if (!hasQueuedTurnStart(thread, options)) return null;
  const messageAtMs = Date.parse(thread.latestUserMessageAt ?? "");
  if (Number.isNaN(messageAtMs)) return null;
  return messageAtMs + QUEUED_TURN_START_GRACE_MS;
}

type ThreadListClockInput = {
  readonly snoozedUntil?: string | null;
  readonly title?: string;
};

/** Moments the list changes on its own: snooze wakes, and the moment an owner's check-in is missed. */
function threadListDeadlines(thread: ThreadListClockInput): number[] {
  if (thread.snoozedUntil == null) return [];
  const wakeAtMs = Date.parse(thread.snoozedUntil);
  if (!Number.isFinite(wakeAtMs)) return [];
  const dueAt =
    thread.title !== undefined && parseOwnerTitle(thread.title) !== null
      ? ownerReceiptDueAt(thread)
      : null;
  return dueAt === null ? [wakeAtMs] : [wakeAtMs, Date.parse(dueAt)];
}

/** The earliest list deadline strictly after `nowMs`, in epoch ms. */
export function nextSnoozeWakeAfter(
  threads: ReadonlyArray<ThreadListClockInput>,
  nowMs: number,
): number | null {
  let next: number | null = null;
  for (const thread of threads) {
    for (const deadline of threadListDeadlines(thread)) {
      if (deadline > nowMs && (next === null || deadline < next)) next = deadline;
    }
  }
  return next;
}

// Outside search, the clock only changes list membership/order at snooze deadlines.
export function threadListV2LayoutTime(input: {
  readonly threads: ReadonlyArray<ThreadListClockInput>;
  readonly now: string;
  readonly searchQuery: string;
}) {
  if (input.searchQuery !== "") return input.now;
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(nowMs)) return input.now;
  let previousWakeAt: number | undefined;
  let nextWakeAt: number | undefined;
  for (const thread of input.threads) {
    for (const wakeAt of threadListDeadlines(thread)) {
      if (wakeAt <= nowMs) previousWakeAt = Math.max(previousWakeAt ?? wakeAt, wakeAt);
      else nextWakeAt = Math.min(nextWakeAt ?? wakeAt, wakeAt);
    }
  }
  return new Date(previousWakeAt ?? (nextWakeAt === undefined ? 0 : nextWakeAt - 1)).toISOString();
}

export const THREAD_LIST_V2_SETTLED_INITIAL_COUNT = 10;
export const THREAD_LIST_V2_SETTLED_PAGE_COUNT = 25;

export function threadHasUnseenCompletion(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "lastVisitedAt">,
): boolean {
  const completedAt = thread.latestRun?.completedAt;
  if (!completedAt) return false;
  const status = thread.latestRun?.status;
  if (status === "interrupted" || status === "cancelled") return false;
  const completedAtMs = Date.parse(completedAt);
  if (Number.isNaN(completedAtMs)) return false;
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

export function resolveThreadListV2WokeAt(
  thread: EnvironmentThreadShell,
  options: { readonly now: string },
): string | null {
  // Older servers cannot persist an acknowledgement.
  if (thread.lastVisitedAt === undefined || thread.settledOverride === "settled") return null;
  const wokeAt = threadWokeAt(thread, options);
  const wokeAtMs = Date.parse(wokeAt ?? "");
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt ?? "");
  return !Number.isNaN(wokeAtMs) && (Number.isNaN(lastVisitedAtMs) || lastVisitedAtMs < wokeAtMs)
    ? wokeAt
    : null;
}

export function resolveThreadListV2Status(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "runtime"
    | "blockedOnThreadWait"
    | "connectionPhase"
    | "pendingBackgroundTasks"
    | "remoteWorking"
  >,
): ThreadListV2Status {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  const connectionStatus = resolveThreadConnectionStatus(thread);
  if (connectionStatus !== null) return connectionStatus;
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (
    thread.runtime !== null &&
    ["preparing", "queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.remoteWorking) return "working";
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

export function threadListV2ShowMoreAccessibilityLabel(
  hiddenCount: number,
  resolve: MessageResolver = m,
): string {
  return resolve(
    msg`${plural(
      { count: Math.min(hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT) },
      {
        one: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT) }} more settled thread`,
        other: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT) }} more settled threads`,
      },
    )}`,
  );
}

export function threadListV2RowAccessibilityLabel(
  input: {
    readonly title: string;
    readonly variant: "card" | "slim";
    readonly woke: boolean;
    readonly statusLabel: string | undefined;
    readonly timeLabel: string;
    readonly snoozeWakeLabel: string | undefined;
    readonly providerNameLabel: string | null;
    readonly hasQueuedMessages: boolean;
    readonly regeneratingTitle: boolean;
  },
  resolve: MessageResolver = m,
): string {
  // Mirrors the row's meta line: a card shows Woke, else its status, else the time.
  const meta =
    input.variant === "slim"
      ? (input.snoozeWakeLabel ?? input.timeLabel)
      : input.woke
        ? resolve(msg({ context: "thread came back from snooze" })`Woke`)
        : (input.statusLabel ?? input.timeLabel);
  return [
    input.title,
    meta,
    input.providerNameLabel,
    input.hasQueuedMessages ? resolve(msg("messages queued to send")) : null,
    input.regeneratingTitle ? resolve(msg("regenerating title")) : null,
  ]
    .filter((part) => part !== null)
    .join(", ");
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListV2RowStatus(
  thread: Parameters<typeof resolveThreadListV2Status>[0] &
    Pick<EnvironmentThreadShell, "latestRun" | "lastVisitedAt">,
): ThreadListV2Status {
  const status = resolveThreadListV2Status(thread);
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

function parseTimestampMs(isoDate: string): number {
  const parsed = Date.parse(isoDate);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function sortThreadsForListV2<
  T extends {
    readonly id: string;
    readonly createdAt: string;
    readonly unsettledAt?: string | null | undefined;
    readonly activeOrderKey?: string | null | undefined;
    readonly environmentId?: string | undefined;
  },
>(threads: readonly T[]): T[] {
  return sortActiveThreadsByOrderKey(threads);
}

/** Sending a queued message un-settles a thread, so a settled owner with one lists as open. */
function isThreadListV2Owner(
  thread: EnvironmentThreadShell,
  queuedThreadKeys: ReadonlySet<string> | undefined,
): boolean {
  const queued = queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) === true;
  return isOwnerThread({
    title: thread.title,
    archivedAt: thread.archivedAt,
    settledOverride: queued ? null : thread.settledOverride,
  });
}

/**
 * The arrange sheet's sections: the list's pinned and active rows, then everything else parked.
 * Owners sort themselves on their own shelf, so they have nothing to arrange here.
 */
export function resolveThreadArrangementSections(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly now: string;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly environmentIds?: ReadonlySet<EnvironmentId>;
  /** Set when the Working shelf orders active threads by return. */
  readonly inboxReturnAt?: ((thread: EnvironmentThreadShell) => number | undefined) | undefined;
}) {
  const { threads, now } = input;
  const shared = {
    threads,
    now,
    ...(input.queuedThreadKeys ? { queuedThreadKeys: input.queuedThreadKeys } : {}),
    ...(input.pendingOrder !== undefined ? { pendingOrder: input.pendingOrder } : {}),
    ...(input.environmentIds
      ? {
          settlementEnvironmentIds: input.environmentIds,
          snoozeEnvironmentIds: input.environmentIds,
        }
      : {}),
  };
  const pinned = getThreadListV2OrderedSection({ ...shared, section: "pinned" });
  const active = getThreadListV2OrderedSection({ ...shared, section: "active" });
  const keyOf = (thread: EnvironmentThreadShell) => `${thread.environmentId}:${thread.id}`;
  const visible = new Set([...pinned, ...active].map(keyOf));
  const parked = threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      !visible.has(keyOf(thread)) &&
      !isThreadListV2Owner(thread, input.queuedThreadKeys),
  );
  return {
    pinned,
    active: input.inboxReturnAt ? sortInboxThreadsByReturn(active, input.inboxReturnAt) : active,
    snoozed: parked.filter((thread) => effectiveSnoozed(thread, { now })),
    settled: sortSettledThreads(parked.filter((thread) => !effectiveSnoozed(thread, { now }))),
  };
}

export function getThreadListV2OrderedSection(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly section: "pinned" | "active";
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly now: string;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
}): EnvironmentThreadShell[] {
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const threads = input.threads.filter((thread) => {
    if (thread.archivedAt !== null || !isListedThreadLineage(thread.lineage)) return false;
    if (
      (input.settlementEnvironmentIds?.has(thread.environmentId) ?? true) &&
      thread.settledOverride === "settled" &&
      queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) !== true
    ) {
      return false;
    }
    if (
      (input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true) &&
      effectiveSnoozed(thread, { now: input.now })
    ) {
      return false;
    }
    // Owners list on their own shelf, so pinned and active moves step over them.
    if (isThreadListV2Owner(thread, queuedThreadKeys)) return false;
    return (thread.pinnedAt != null) === (input.section === "pinned");
  });
  const ordered =
    input.section === "pinned"
      ? sortPinnedThreadsByOrderKey(threads)
      : sortActiveThreadsByOrderKey(threads);
  const pending =
    input.pendingOrder?.section === input.section
      ? reconcilePendingThreadOrder(input.pendingOrder, ordered)
      : null;
  return applyPendingThreadOrder(ordered, input.section, pending);
}

export interface ThreadListV2Item {
  readonly thread: EnvironmentThreadShell;
  readonly variant: "card" | "slim";
  readonly snoozed: boolean;
  readonly pinned: boolean;
  readonly wokeAt: string | null;
  readonly isLast: boolean;
  /** A second occurrence in Working, with a separate recycler key and no manual ordering. */
  readonly workingCopy?: boolean;
  /** On the owner shelf: the row drops the `【负责人…】` prefix and shows check-ins. */
  readonly owner?: boolean;
  /** The check-in the owner shelf sorted by, so the row's label matches its place. */
  readonly ownerReceipt?: OwnerReceipt | null;
  /** The user's own question has an answer they have not opened; the row is marked where it lists. */
  readonly answered?: boolean;
  /**
   * A result nobody asked for, such as a scheduled run's, that the user has not opened. The row
   * carries the unread dot in its own section, also where the server holds no visit to compare.
   */
  readonly unread?: boolean;
}

/** One environment's decision requests and center approval cards, as its live inbox reports them. */
export interface ThreadListV2InboxSource extends WaitingInboxSource {
  readonly approvalSync: CenterApprovalSync;
}

/** Where an approval card came from; a thread source carries the title its chip shows. */
export type ThreadListV2WaitingSource =
  | { readonly kind: "dingtalk" }
  | { readonly kind: "center" }
  | { readonly kind: "thread"; readonly title: string | null };

/** One "Waiting on you" entry, in the order shown. A thread entry carries the row it renders. */
export type ThreadListV2WaitingEntry =
  | { readonly kind: "thread"; readonly key: string; readonly item: ThreadListV2Item }
  | {
      readonly kind: "decision-request";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly tier: "red" | "blue";
      readonly request: DecisionRequest;
    }
  | {
      readonly kind: "approval-card";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly card: CenterApprovalCard;
      /** The first decision request an agent raised for the same center ticket. */
      readonly request: DecisionRequest | null;
      readonly sources: ReadonlyArray<ThreadListV2WaitingSource>;
    };

/** A thread listed under Answered or Problems. It also stays in its own section. */
export interface ThreadListV2InboxReference {
  readonly thread: EnvironmentThreadShell;
  /** Set when the problem is an owner's missed check-in rather than a failed run. */
  readonly missedCheckInAt: string | null;
}

export interface ThreadListV2Inbox {
  /** Every entry waiting on the user, folded or not. */
  readonly waitingCount: number;
  /** The entries listed: all of them, or only the open thread while the section is folded. */
  readonly waiting: ReadonlyArray<ThreadListV2WaitingEntry>;
  readonly answered: ReadonlyArray<ThreadListV2InboxReference>;
  readonly problems: ReadonlyArray<ThreadListV2InboxReference>;
  /** When the duty center last answered, while its latest read is failing. */
  readonly centerSyncedAt: string | null;
  readonly centerUnavailable: boolean;
}

export interface ThreadListV2Layout {
  readonly items: ThreadListV2Item[];
  /** The unified inbox's sections; null while it is off or a search flattens the list. */
  readonly inbox: ThreadListV2Inbox | null;
  readonly hiddenSettledCount: number;
  /** The settled rows the shelf may list, before its visible limit. */
  readonly listedSettledThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly attentionCount: number;
  readonly attentionVisibleCount: number;
  readonly attentionShelfHeaderIndex: number | null;
  readonly ownerCount: number;
  readonly ownerVisibleCount: number;
  readonly ownerShelfHeaderIndex: number | null;
  readonly ownerAwaitingCount: number;
  readonly workingCount: number;
  readonly workingVisibleCount: number;
  readonly workingShelfHeaderIndex: number | null;
  readonly pinnedCount: number;
  readonly pinnedHeaderIndex: number | null;
  readonly activeCount: number;
  readonly activeHeaderIndex: number | null;
  readonly snoozedCount: number;
  readonly snoozedShelfHeaderIndex: number | null;
  readonly settledCount: number;
  readonly settledShelfHeaderIndex: number | null;
  /** Arm a timeout here to repartition at snooze expiry rather than the next minute tick. */
  readonly nextSnoozeWakeAt: string | null;
  /** Threads listed only because their messages match the search. */
  readonly contentOnlyThreadKeys: ReadonlySet<string>;
}

/** Resolved text for an owner row, so a minute tick that changes nothing keeps the row. */
export interface ThreadListV2OwnerRow {
  readonly name: string;
  readonly kind: string | null;
  readonly activityLabel: string;
  readonly receiptLabel: string | null;
  readonly receiptOverdue: boolean;
}

export interface ThreadListV2ThreadListItem {
  readonly type: "v2-thread";
  readonly key: string;
  readonly item: ThreadListV2Item;
  readonly snoozeWakeLabelText: string | undefined;
  readonly timeLabel: string;
  readonly owner: ThreadListV2OwnerRow | null;
  readonly snoozePresetMinute: string | undefined;
  readonly showTrailingDivider: boolean;
  /** Include queued state in item equality; outbox writes do not update thread shells. */
  readonly hasQueuedMessages: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

export interface ThreadListV2PendingListItem {
  readonly type: "v2-pending";
  readonly key: string;
  readonly pendingTask: PendingNewTask;
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider: boolean;
}

export interface ThreadListV2AttentionShelfListItem {
  readonly type: "v2-attention-shelf";
  readonly key: "v2-attention-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListV2OwnerShelfListItem {
  readonly type: "v2-owner-shelf";
  readonly key: "v2-owner-shelf";
  readonly count: number;
  readonly awaitingCount: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListV2WorkingShelfListItem {
  readonly type: "v2-working-shelf";
  readonly key: "v2-working-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

/** The Pinned shelf header; it folds like the other shelves. */
export interface ThreadListV2PinnedDividerListItem {
  readonly type: "v2-pinned-divider";
  readonly key: "v2-pinned-divider";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

/** The Recent shelf header; it folds like the other shelves. */
export interface ThreadListV2ActiveDividerListItem {
  readonly type: "v2-active-divider";
  readonly key: "v2-active-divider";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListV2SnoozedShelfListItem {
  readonly type: "v2-snoozed-shelf";
  readonly key: "v2-snoozed-shelf";
  readonly count: number;
  readonly expanded: boolean;
  /** Include disabled state in item equality; recycled cells ignore render-closure updates. */
  readonly disabled: boolean;
}

export interface ThreadListV2SettledShelfListItem {
  readonly type: "v2-settled-shelf";
  readonly key: "v2-settled-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

/** The "Waiting on you" header; it always shows its count. */
export interface ThreadListV2WaitingShelfListItem {
  readonly type: "v2-waiting-shelf";
  readonly key: "v2-waiting-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

/** The whole "Waiting on you" section while nothing waits. */
export interface ThreadListV2WaitingEmptyListItem {
  readonly type: "v2-waiting-empty";
  readonly key: "v2-waiting-empty";
}

/** A decision an agent asks for without stopping; its labels are resolved so a tick that changes none keeps the card. */
export interface ThreadListV2DecisionRequestListItem {
  readonly type: "v2-decision-request";
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly request: DecisionRequest;
  readonly tier: "red" | "blue";
  readonly tagLabel: string;
  readonly waitedLabel: string;
}

/** A duty center approval card. Read-only: it is decided in DingTalk. */
export interface ThreadListV2ApprovalCardListItem {
  readonly type: "v2-approval-card";
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly card: CenterApprovalCard;
  readonly tagLabel: string;
  readonly sourceLabels: ReadonlyArray<string>;
  readonly recommendation: string | null;
  /** The thread that raised the same decision, when one did. */
  readonly threadId: ThreadId | null;
}

export interface ThreadListV2CenterSyncListItem {
  readonly type: "v2-center-sync";
  readonly key: "v2-center-sync";
  readonly label: string;
}

/** The one-line "Answered N" or "Problems N" row; it folds the reference rows under it. */
export interface ThreadListV2InboxFoldListItem {
  readonly type: "v2-inbox-fold";
  readonly key: "v2-inbox-fold:answered" | "v2-inbox-fold:problems";
  readonly kind: "answered" | "problems";
  readonly count: number;
  /** What the first problem is, shown beside the count. */
  readonly summary: string | null;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

/** A compact pointer to a thread that stays listed in its own section. */
export interface ThreadListV2InboxReferenceListItem {
  readonly type: "v2-inbox-reference";
  readonly key: string;
  readonly kind: "answered" | "problems";
  readonly thread: EnvironmentThreadShell;
  readonly detail: string;
}

export type ThreadListV2InboxListItem =
  | ThreadListV2WaitingShelfListItem
  | ThreadListV2WaitingEmptyListItem
  | ThreadListV2DecisionRequestListItem
  | ThreadListV2ApprovalCardListItem
  | ThreadListV2CenterSyncListItem
  | ThreadListV2InboxFoldListItem
  | ThreadListV2InboxReferenceListItem;

export type ThreadListV2ListItem =
  | ThreadListV2ThreadListItem
  | ThreadListV2PendingListItem
  | ThreadListV2InboxListItem
  | ThreadListV2AttentionShelfListItem
  | ThreadListV2OwnerShelfListItem
  | ThreadListV2WorkingShelfListItem
  | ThreadListV2PinnedDividerListItem
  | ThreadListV2ActiveDividerListItem
  | ThreadListV2SnoozedShelfListItem
  | ThreadListV2SettledShelfListItem;

export function isThreadListV2InboxListItem(value: {
  readonly type: string;
}): value is ThreadListV2InboxListItem {
  return (
    value.type === "v2-waiting-shelf" ||
    value.type === "v2-waiting-empty" ||
    value.type === "v2-decision-request" ||
    value.type === "v2-approval-card" ||
    value.type === "v2-center-sync" ||
    value.type === "v2-inbox-fold" ||
    value.type === "v2-inbox-reference"
  );
}

export function isThreadListV2ListItem(value: {
  readonly type: string;
}): value is ThreadListV2ListItem {
  return (
    value.type === "v2-thread" ||
    value.type === "v2-pending" ||
    isThreadListV2InboxListItem(value) ||
    value.type === "v2-attention-shelf" ||
    value.type === "v2-owner-shelf" ||
    value.type === "v2-working-shelf" ||
    value.type === "v2-pinned-divider" ||
    value.type === "v2-active-divider" ||
    value.type === "v2-snoozed-shelf" ||
    value.type === "v2-settled-shelf"
  );
}

/** Compare rebuilt items by content so minute ticks and partition runs do not re-render every mounted row. */
export function threadListV2ListItemsAreEqual(
  previous: ThreadListV2ListItem,
  item: ThreadListV2ListItem,
): boolean {
  switch (item.type) {
    case "v2-thread":
      return (
        previous.type === "v2-thread" &&
        previous.key === item.key &&
        previous.item.thread === item.item.thread &&
        previous.item.variant === item.item.variant &&
        previous.item.snoozed === item.item.snoozed &&
        previous.item.pinned === item.item.pinned &&
        previous.item.wokeAt === item.item.wokeAt &&
        previous.item.owner === item.item.owner &&
        previous.item.ownerReceipt?.at === item.item.ownerReceipt?.at &&
        previous.item.ownerReceipt?.overdue === item.item.ownerReceipt?.overdue &&
        previous.item.answered === item.item.answered &&
        previous.item.unread === item.item.unread &&
        previous.snoozeWakeLabelText === item.snoozeWakeLabelText &&
        previous.timeLabel === item.timeLabel &&
        ownerRowsAreEqual(previous.owner, item.owner) &&
        previous.snoozePresetMinute === item.snoozePresetMinute &&
        previous.showTrailingDivider === item.showTrailingDivider &&
        previous.hasQueuedMessages === item.hasQueuedMessages &&
        previous.canMoveUp === item.canMoveUp &&
        previous.canMoveDown === item.canMoveDown
      );
    case "v2-pending":
      return (
        previous.type === "v2-pending" &&
        previous.key === item.key &&
        previous.pendingTask === item.pendingTask &&
        previous.showPendingDivider === item.showPendingDivider &&
        previous.showTrailingDivider === item.showTrailingDivider
      );
    case "v2-waiting-shelf":
      return (
        previous.type === "v2-waiting-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-waiting-empty":
      return previous.type === "v2-waiting-empty";
    // A snapshot rebuilds every request and card, so these compare what the card shows.
    case "v2-decision-request":
      return (
        previous.type === "v2-decision-request" &&
        previous.key === item.key &&
        previous.tier === item.tier &&
        previous.tagLabel === item.tagLabel &&
        previous.waitedLabel === item.waitedLabel &&
        previous.request.threadId === item.request.threadId &&
        previous.request.title === item.request.title &&
        previous.request.recommendation === item.request.recommendation &&
        previous.request.reason === item.request.reason &&
        stringListsAreEqual(previous.request.options, item.request.options)
      );
    case "v2-approval-card":
      return (
        previous.type === "v2-approval-card" &&
        previous.key === item.key &&
        previous.tagLabel === item.tagLabel &&
        previous.recommendation === item.recommendation &&
        previous.threadId === item.threadId &&
        previous.card.inboxId === item.card.inboxId &&
        previous.card.title === item.card.title &&
        previous.card.summary === item.card.summary &&
        stringListsAreEqual(previous.sourceLabels, item.sourceLabels) &&
        stringListsAreEqual(
          previous.card.options.map((option) => option.label),
          item.card.options.map((option) => option.label),
        )
      );
    case "v2-center-sync":
      return previous.type === "v2-center-sync" && previous.label === item.label;
    case "v2-inbox-fold":
      return (
        previous.type === "v2-inbox-fold" &&
        previous.kind === item.kind &&
        previous.count === item.count &&
        previous.summary === item.summary &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-inbox-reference":
      return (
        previous.type === "v2-inbox-reference" &&
        previous.key === item.key &&
        previous.thread.title === item.thread.title &&
        previous.detail === item.detail
      );
    case "v2-attention-shelf":
      return (
        previous.type === "v2-attention-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-owner-shelf":
      return (
        previous.type === "v2-owner-shelf" &&
        previous.count === item.count &&
        previous.awaitingCount === item.awaitingCount &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-working-shelf":
      return (
        previous.type === "v2-working-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-pinned-divider":
      return (
        previous.type === "v2-pinned-divider" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-active-divider":
      return (
        previous.type === "v2-active-divider" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-snoozed-shelf":
      return (
        previous.type === "v2-snoozed-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-settled-shelf":
      return (
        previous.type === "v2-settled-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
  }
}

function stringListsAreEqual(
  previous: ReadonlyArray<string>,
  next: ReadonlyArray<string>,
): boolean {
  return previous.length === next.length && previous.every((value, index) => value === next[index]);
}

function ownerRowsAreEqual(
  previous: ThreadListV2OwnerRow | null,
  next: ThreadListV2OwnerRow | null,
): boolean {
  if (previous === null || next === null) return previous === next;
  return (
    previous.name === next.name &&
    previous.kind === next.kind &&
    previous.activityLabel === next.activityLabel &&
    previous.receiptLabel === next.receiptLabel &&
    previous.receiptOverdue === next.receiptOverdue
  );
}

/** What a card shows under its title; an owner found by its messages shows both lines. */
export function threadListV2BelowTitle(input: {
  readonly owner: boolean;
  readonly searchMatch: boolean;
}): { readonly ownerLine: boolean; readonly searchExcerpt: boolean } {
  return { ownerLine: input.owner, searchExcerpt: input.searchMatch };
}

/** An owner row shows Idle when nothing else claims its status slot. */
export function threadListV2ShowsIdleOwnerStatus(input: {
  readonly owner: boolean;
  readonly status: ThreadListV2Status;
  readonly unread: boolean;
  readonly woke: boolean;
}): boolean {
  return input.owner && input.status === "ready" && !input.unread && !input.woke;
}

/**
 * `receipt` is the check-in the layout sorted the shelf by, on its clock and working read, so a
 * missed check-in reads red exactly when it moves up; `now` dates the relative labels.
 */
export function resolveThreadListV2OwnerRow(
  thread: EnvironmentThreadShell,
  now: string,
  resolve: MessageResolver,
  receipt: OwnerReceipt | null,
): ThreadListV2OwnerRow | null {
  const title = parseOwnerTitle(thread.title);
  if (title === null) return null;
  const nowMs = Date.parse(now);
  return {
    name:
      title.name.length > 0
        ? title.name
        : resolve(msg({ context: "an owner thread whose title is only its prefix" })`Untitled`),
    kind: title.kind,
    activityLabel: relativeTime(
      resolveThreadActivityTimestamp(thread) ?? thread.createdAt,
      nowMs,
      resolve,
    ),
    receiptLabel:
      receipt === null
        ? null
        : receipt.overdue
          ? resolve(msg("Check-in overdue"))
          : resolve(msg`Next check-in ${{ time: formatMessageTimestamp(receipt.at, nowMs) }}`),
    receiptOverdue: receipt?.overdue === true,
  };
}

function resolveThreadListV2ItemTimeLabel(
  item: ThreadListV2Item,
  showSnoozeWakeLabel: boolean,
  resolve: MessageResolver,
): string {
  const { thread, variant, snoozed } = item;
  if (showSnoozeWakeLabel) return "";
  if (
    variant === "card" &&
    (resolveThreadListV2RowStatus(thread) !== "ready" ||
      item.wokeAt !== null ||
      threadHasUnseenCompletion(thread))
  )
    return "";
  const settledTimestamp =
    variant === "slim" && !snoozed ? resolveSettledThreadTimestamp(thread) : null;
  return relativeTime(
    settledTimestamp ?? resolveThreadActivityTimestamp(thread) ?? thread.createdAt,
    undefined,
    resolve,
  );
}

const RED_LINE_CATEGORY_LABELS: Record<Exclude<DecisionRequestCategory, "other">, string | Msg> = {
  money: msg("Money out"),
  external_send: msg("Sending to customers or outside"),
  irreversible_delete: msg("Irreversible deletion"),
  security_relax: msg("Loosening security or permissions"),
  global_rule: msg("Changing global rules or shared skills"),
  owner_statement: msg("Your own statement"),
};

function decisionRequestTagLabel(
  category: DecisionRequestCategory,
  resolve: MessageResolver,
): string {
  if (category === "other") return resolve(msg("Waiting for your call"));
  return resolve(msg`Red line · ${{ category: resolve(RED_LINE_CATEGORY_LABELS[category]) }}`);
}

/** How long an approval card has left, to the minute: the list's clock ticks once a minute. */
export function approvalCardTimeLeftLabel(
  expiresAt: string,
  nowMs: number,
  resolve: MessageResolver = m,
): string {
  const leftMs = Date.parse(expiresAt) - nowMs;
  if (!(leftMs > 0)) {
    return resolve(msg({ context: "an approval card's deadline has passed" })`Expired`);
  }
  const minutes = Math.floor(leftMs / 60_000);
  if (minutes < 60) return resolve(msg`${{ count: String(Math.max(1, minutes)) }} min left`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return resolve(msg`${{ count: String(hours) }} h left`);
  return resolve(msg`${{ count: String(Math.floor(hours / 24)) }} d left`);
}

function inboxReferenceDetail(
  reference: ThreadListV2InboxReference,
  kind: "answered" | "problems",
  nowMs: number,
  resolve: MessageResolver,
): string {
  const { thread } = reference;
  if (kind === "answered") {
    return relativeTime(
      thread.userChainCompletedAt ?? thread.latestRun?.completedAt ?? thread.updatedAt,
      nowMs,
      resolve,
    );
  }
  if (reference.missedCheckInAt !== null) {
    return resolve(
      msg`Check-in at ${{ time: formatMessageTimestamp(reference.missedCheckInAt, nowMs) }} passed with no word`,
    );
  }
  return resolveThreadListV2Status(thread) === "limited"
    ? resolve(msg({ context: "thread status, usage limit reached" })`Limited`)
    : resolve(msg({ context: "thread status" })`Failed`);
}

export function buildThreadListV2ListItems(input: {
  readonly items: ReadonlyArray<ThreadListV2Item>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly inbox?: ThreadListV2Inbox | null;
  readonly waitingShelfExpanded?: boolean;
  readonly answeredShelfExpanded?: boolean;
  readonly problemsShelfExpanded?: boolean;
  readonly attentionCount?: number;
  readonly attentionVisibleCount?: number;
  readonly attentionShelfExpanded?: boolean;
  readonly attentionShelfHeaderIndex?: number | null;
  readonly ownerCount?: number;
  readonly ownerVisibleCount?: number;
  readonly ownerShelfExpanded?: boolean;
  readonly ownerShelfHeaderIndex?: number | null;
  readonly ownerAwaitingCount?: number;
  readonly workingCount?: number;
  readonly workingVisibleCount?: number;
  readonly workingShelfExpanded?: boolean;
  readonly workingShelfHeaderIndex?: number | null;
  readonly pinnedCount?: number;
  readonly pinnedShelfExpanded?: boolean;
  readonly pinnedHeaderIndex?: number | null;
  readonly activeCount?: number;
  readonly recentShelfExpanded?: boolean;
  readonly activeHeaderIndex?: number | null;
  readonly snoozedCount?: number;
  readonly snoozedShelfExpanded?: boolean;
  readonly snoozedShelfHeaderIndex?: number | null;
  readonly settledCount?: number;
  readonly settledShelfExpanded?: boolean;
  readonly settledShelfHeaderIndex?: number | null;
  readonly snoozeLabelNow?: string;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  readonly shelfPreferencesLoading?: boolean;
  readonly resolve?: MessageResolver;
}): ThreadListV2ListItem[] {
  const resolve = input.resolve ?? m;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const toThreadRow = (item: ThreadListV2Item): ThreadListV2ThreadListItem => {
    const snoozeWakeLabelText =
      item.snoozed && item.thread.snoozedUntil != null && input.snoozeLabelNow !== undefined
        ? snoozeWakeLabel(item.thread.snoozedUntil, { now: input.snoozeLabelNow }, resolve)
        : undefined;
    // Put the clock on items so recycler equality limits ticks to rows displaying snooze preset times.
    const snoozePresetMinute =
      !item.snoozed &&
      input.snoozeLabelNow !== undefined &&
      (input.snoozeEnvironmentIds?.has(item.thread.environmentId) ?? true) &&
      canSnooze(item.thread, { now: input.snoozeLabelNow })
        ? input.snoozeLabelNow
        : undefined;
    const move =
      item.variant === "card" && !item.workingCopy
        ? input.moveAvailability?.get(`${item.thread.environmentId}:${item.thread.id}`)
        : undefined;
    return {
      type: "v2-thread",
      key: `${item.workingCopy ? "v2-working-copy" : "v2-thread"}:${item.thread.environmentId}:${item.thread.id}`,
      item,
      snoozeWakeLabelText,
      timeLabel: resolveThreadListV2ItemTimeLabel(item, snoozeWakeLabelText !== undefined, resolve),
      owner:
        item.owner === true
          ? resolveThreadListV2OwnerRow(
              item.thread,
              input.snoozeLabelNow ?? new Date().toISOString(),
              resolve,
              item.ownerReceipt ?? null,
            )
          : null,
      snoozePresetMinute,
      showTrailingDivider: false,
      hasQueuedMessages:
        queuedThreadKeys?.has(`${item.thread.environmentId}:${item.thread.id}`) === true,
      canMoveUp: move?.canMoveUp === true,
      canMoveDown: move?.canMoveDown === true,
    };
  };
  const threadItems = input.items.map((item): ThreadListV2ListItem => toThreadRow(item));
  const pendingItems = input.pendingTasks.map((pendingTask, index): ThreadListV2ListItem => ({
    type: "v2-pending",
    key: `v2-${pendingTask.key}`,
    pendingTask,
    showPendingDivider: index === 0,
    showTrailingDivider: false,
  }));
  const attentionCount = input.attentionCount ?? 0;
  const attentionVisibleCount = input.attentionVisibleCount ?? 0;
  const attentionShelfHeaderIndex = input.attentionShelfHeaderIndex ?? null;
  const workingCount = input.workingCount ?? 0;
  const workingVisibleCount = input.workingVisibleCount ?? 0;
  const workingShelfHeaderIndex = input.workingShelfHeaderIndex ?? null;
  const snoozedCount = input.snoozedCount ?? 0;
  const snoozedShelfHeaderIndex = input.snoozedShelfHeaderIndex ?? null;
  const settledCount = input.settledCount ?? 0;
  const settledShelfHeaderIndex = input.settledShelfHeaderIndex ?? null;
  const snoozedEnd = settledShelfHeaderIndex ?? threadItems.length;
  const activeEnd = snoozedShelfHeaderIndex ?? snoozedEnd;
  const result: ThreadListV2ListItem[] = [...pendingItems];
  const shelfDisabled = input.shelfPreferencesLoading === true;
  const inbox = input.inbox ?? null;
  const inboxItems: ThreadListV2ListItem[] = [];
  if (inbox !== null) {
    const labelNowMs =
      input.snoozeLabelNow === undefined ? Date.now() : Date.parse(input.snoozeLabelNow);
    if (inbox.waitingCount > 0) {
      inboxItems.push({
        type: "v2-waiting-shelf",
        key: "v2-waiting-shelf",
        count: inbox.waitingCount,
        expanded: input.waitingShelfExpanded !== false,
        disabled: shelfDisabled,
      });
    }
    for (const entry of inbox.waiting) {
      if (entry.kind === "thread") {
        inboxItems.push(toThreadRow(entry.item));
      } else if (entry.kind === "decision-request") {
        inboxItems.push({
          type: "v2-decision-request",
          key: `v2-${entry.key}`,
          environmentId: entry.environmentId,
          request: entry.request,
          tier: entry.tier,
          tagLabel: decisionRequestTagLabel(entry.request.category, resolve),
          waitedLabel: resolve(
            msg`Waited ${{ duration: relativeTime(entry.request.createdAt, labelNowMs, resolve) }}`,
          ),
        });
      } else {
        inboxItems.push({
          type: "v2-approval-card",
          key: `v2-${entry.key}`,
          environmentId: entry.environmentId,
          card: entry.card,
          tagLabel: resolve(
            msg`Approval card · ${{ timeLeft: approvalCardTimeLeftLabel(entry.card.expiresAt, labelNowMs, resolve) }}`,
          ),
          sourceLabels: entry.sources.map((source) =>
            source.kind === "dingtalk"
              ? resolve(msg("DingTalk card"))
              : source.kind === "center"
                ? resolve(msg("Center ticket"))
                : (source.title ?? resolve(msg("Owner thread"))),
          ),
          recommendation: entry.request?.recommendation ?? null,
          threadId: entry.request?.threadId ?? null,
        });
      }
    }
    if (
      (inbox.centerUnavailable || inbox.centerSyncedAt !== null) &&
      (input.waitingShelfExpanded !== false || inbox.waitingCount === 0)
    ) {
      inboxItems.push({
        type: "v2-center-sync",
        key: "v2-center-sync",
        label:
          inbox.centerSyncedAt === null
            ? resolve(msg`Center unavailable`)
            : resolve(
                msg`Center synced at ${{ time: formatMessageTimestamp(inbox.centerSyncedAt, labelNowMs) }}`,
              ),
      });
    }
    for (const kind of ["answered", "problems"] as const) {
      const references = inbox[kind];
      if (references.length === 0) continue;
      const expanded =
        (kind === "answered" ? input.answeredShelfExpanded : input.problemsShelfExpanded) === true;
      const details = references.map((reference) =>
        inboxReferenceDetail(reference, kind, labelNowMs, resolve),
      );
      inboxItems.push({
        type: "v2-inbox-fold",
        key: `v2-inbox-fold:${kind}`,
        kind,
        count: references.length,
        summary:
          kind === "problems"
            ? `${parseOwnerTitle(references[0]!.thread.title)?.name || references[0]!.thread.title} · ${details[0]}`
            : null,
        expanded,
        disabled: shelfDisabled,
      });
      if (!expanded) continue;
      references.forEach(({ thread }, index) => {
        inboxItems.push({
          type: "v2-inbox-reference",
          key: `v2-inbox-reference:${kind}:${thread.environmentId}:${thread.id}`,
          kind,
          thread,
          detail: details[index] ?? "",
        });
      });
    }
  }
  const hasAttentionShelf = attentionShelfHeaderIndex !== null && attentionCount > 0;
  const attentionStart = attentionShelfHeaderIndex ?? 0;
  const attentionEnd = hasAttentionShelf
    ? Math.min(activeEnd, attentionStart + attentionVisibleCount)
    : 0;
  if (hasAttentionShelf) {
    if (attentionStart > 0) {
      result.push(...threadItems.slice(0, attentionStart));
    }
    result.push({
      type: "v2-attention-shelf",
      key: "v2-attention-shelf",
      count: attentionCount,
      expanded: input.attentionShelfExpanded !== false,
      disabled: shelfDisabled,
    });
    result.push(...threadItems.slice(attentionStart, attentionEnd));
  }
  const afterAttention = hasAttentionShelf ? attentionEnd : 0;
  const ownerCount = input.ownerCount ?? 0;
  const ownerShelfHeaderIndex = input.ownerShelfHeaderIndex ?? null;
  const hasOwnerShelf = ownerShelfHeaderIndex !== null && ownerCount > 0;
  const ownerStart = ownerShelfHeaderIndex ?? afterAttention;
  const ownerEnd = hasOwnerShelf
    ? Math.min(activeEnd, ownerStart + (input.ownerVisibleCount ?? 0))
    : afterAttention;
  if (hasOwnerShelf) {
    if (ownerStart > afterAttention) {
      result.push(...threadItems.slice(afterAttention, ownerStart));
    }
    result.push({
      type: "v2-owner-shelf",
      key: "v2-owner-shelf",
      count: ownerCount,
      awaitingCount: input.ownerAwaitingCount ?? 0,
      expanded: input.ownerShelfExpanded !== false,
      disabled: shelfDisabled,
    });
    result.push(...threadItems.slice(ownerStart, ownerEnd));
  }
  const afterOwners = hasOwnerShelf ? ownerEnd : afterAttention;
  const hasWorkingShelf = workingShelfHeaderIndex !== null && workingCount > 0;
  const workingStart = workingShelfHeaderIndex ?? afterOwners;
  const workingEnd = hasWorkingShelf
    ? Math.min(activeEnd, workingStart + workingVisibleCount)
    : afterOwners;
  if (hasWorkingShelf) {
    if (workingStart > afterOwners) {
      result.push(...threadItems.slice(afterOwners, workingStart));
    }
    result.push({
      type: "v2-working-shelf",
      key: "v2-working-shelf",
      count: workingCount,
      expanded: input.workingShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...threadItems.slice(workingStart, workingEnd));
  }
  const nonWorkingStart = hasWorkingShelf ? workingEnd : afterOwners;
  const hasExplicitSectionDividers =
    input.pinnedHeaderIndex !== undefined || input.activeHeaderIndex !== undefined;
  if (hasExplicitSectionDividers) {
    const pinnedStart = input.pinnedHeaderIndex ?? null;
    const activeStart = input.activeHeaderIndex ?? null;
    if (pinnedStart !== null) {
      if (pinnedStart > nonWorkingStart) {
        result.push(...threadItems.slice(nonWorkingStart, pinnedStart));
      }
      const pinnedEnd = activeStart ?? activeEnd;
      // A collapsed shelf keeps its header with no rows (or only the open thread).
      const pinnedCount = input.pinnedCount ?? pinnedEnd - pinnedStart;
      if (pinnedCount > 0) {
        result.push({
          type: "v2-pinned-divider",
          key: "v2-pinned-divider",
          count: pinnedCount,
          expanded: input.pinnedShelfExpanded !== false,
          disabled: shelfDisabled,
        });
        result.push(...threadItems.slice(pinnedStart, pinnedEnd));
      }
    }
    const activeCount = activeStart === null ? 0 : (input.activeCount ?? activeEnd - activeStart);
    if (activeStart !== null && activeCount > 0) {
      if (pinnedStart === null && activeStart > nonWorkingStart) {
        result.push(...threadItems.slice(nonWorkingStart, activeStart));
      }
      result.push({
        type: "v2-active-divider",
        key: "v2-active-divider",
        count: activeCount,
        expanded: input.recentShelfExpanded !== false,
        disabled: shelfDisabled,
      });
      result.push(...threadItems.slice(activeStart, activeEnd));
    }
    if (pinnedStart === null && activeStart === null && activeEnd > nonWorkingStart) {
      result.push(...threadItems.slice(nonWorkingStart, activeEnd));
    }
  } else if (hasAttentionShelf || hasOwnerShelf || hasWorkingShelf) {
    if (activeEnd > nonWorkingStart) {
      result.push({
        type: "v2-active-divider",
        key: "v2-active-divider",
        count: activeEnd - nonWorkingStart,
        expanded: input.recentShelfExpanded !== false,
        disabled: shelfDisabled,
      });
      result.push(...threadItems.slice(nonWorkingStart, activeEnd));
    }
  } else {
    result.push(...threadItems.slice(0, activeEnd));
  }
  if (snoozedShelfHeaderIndex !== null && snoozedCount > 0) {
    result.push({
      type: "v2-snoozed-shelf",
      key: "v2-snoozed-shelf",
      count: snoozedCount,
      expanded: input.snoozedShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...threadItems.slice(snoozedShelfHeaderIndex, snoozedEnd));
  }
  if (settledShelfHeaderIndex !== null && settledCount > 0) {
    result.push({
      type: "v2-settled-shelf",
      key: "v2-settled-shelf",
      count: settledCount,
      expanded: input.settledShelfExpanded !== false,
      disabled: shelfDisabled,
    });
    result.push(...threadItems.slice(settledShelfHeaderIndex));
  }
  if (inbox !== null && (inboxItems.length > 0 || result.length > 0)) {
    // With nothing waiting the section is one line, and only beside other rows: an empty list
    // keeps its own empty state.
    result.splice(
      pendingItems.length,
      0,
      ...(inbox.waitingCount === 0 && !inbox.centerUnavailable && inbox.centerSyncedAt === null
        ? [{ type: "v2-waiting-empty", key: "v2-waiting-empty" } as const]
        : []),
      ...inboxItems,
    );
  }
  return result.map((entry, index) => {
    if (entry.type !== "v2-thread" && entry.type !== "v2-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "v2-thread" || (next?.type === "v2-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

// Immutable shells and field-only sorting make element-identical inputs produce identical output.
let lastSettledInput: ReadonlyArray<EnvironmentThreadShell> = [];
let lastSettledOutput: ReadonlyArray<EnvironmentThreadShell> = [];

function sortSettledThreadsReusingLast(
  settled: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  if (settled.length === lastSettledInput.length) {
    let same = true;
    for (let index = 0; index < settled.length; index += 1) {
      if (settled[index] !== lastSettledInput[index]) {
        same = false;
        break;
      }
    }
    if (same) return lastSettledOutput;
  }
  lastSettledInput = settled;
  lastSettledOutput = sortSettledThreads(settled);
  return lastSettledOutput;
}

function inboxReferenceTimestamp(reference: ThreadListV2InboxReference): number {
  const { thread } = reference;
  return parseTimestampMs(
    reference.missedCheckInAt ??
      thread.userChainCompletedAt ??
      inboxFailureAt(thread) ??
      thread.updatedAt,
  );
}

/** Newest first, so the answer or failure that just landed leads its list. */
function sortInboxReferences(
  references: ReadonlyArray<ThreadListV2InboxReference>,
): ThreadListV2InboxReference[] {
  return [...references].sort(
    (left, right) =>
      inboxReferenceTimestamp(right) - inboxReferenceTimestamp(left) ||
      left.thread.id.localeCompare(right.thread.id) ||
      left.thread.environmentId.localeCompare(right.thread.environmentId),
  );
}

function buildThreadListV2Inbox(input: {
  readonly awaiting: ReadonlyArray<EnvironmentThreadShell>;
  readonly answered: ReadonlyArray<EnvironmentThreadShell>;
  readonly problems: ReadonlyArray<ThreadListV2InboxReference>;
  readonly inboxes: ReadonlyArray<ThreadListV2InboxSource>;
  /** Every thread, to title the threads an approval card came from. */
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  /** The threads a project filter lists, or null when no project is picked. */
  readonly listedThreadKeys: ReadonlySet<string> | null;
  readonly expanded: boolean;
  readonly selectedThreadKey: string | null;
  readonly toItem: (thread: EnvironmentThreadShell) => ThreadListV2Item;
}): ThreadListV2Inbox {
  const titleByThreadKey = new Map(
    input.threads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread.title]),
  );
  const sourceTitle = (environmentId: EnvironmentId, threadId: ThreadId) => {
    const title = titleByThreadKey.get(`${environmentId}:${threadId}`);
    if (title === undefined) return null;
    const name = (parseOwnerTitle(title)?.name ?? title).trim();
    return name.length > 0 ? name : null;
  };
  const entries = buildWaitingItems({
    threads: input.awaiting,
    inboxes: input.inboxes,
    isRequestListed: (environmentId, request) =>
      input.listedThreadKeys?.has(`${environmentId}:${request.threadId}`) ?? true,
  }).flatMap((item): ReadonlyArray<ThreadListV2WaitingEntry> => {
    if (item.kind === "thread") {
      return [{ kind: "thread", key: item.key, item: input.toItem(item.thread) }];
    }
    if (item.kind === "decision-request") {
      return [
        {
          kind: "decision-request",
          key: item.key,
          environmentId: item.environmentId,
          tier: item.tier,
          request: item.request,
        },
      ];
    }
    return [
      {
        kind: "approval-card",
        key: item.key,
        environmentId: item.environmentId,
        card: item.card,
        request: item.requests[0] ?? null,
        sources: item.sources.map((source): ThreadListV2WaitingSource =>
          source.kind === "thread"
            ? { kind: "thread", title: sourceTitle(source.environmentId, source.threadId) }
            : { kind: source.kind },
        ),
      },
    ];
  });
  return {
    waitingCount: entries.length,
    waiting: input.expanded
      ? entries
      : entries.filter(
          (entry) =>
            entry.kind === "thread" &&
            `${entry.item.thread.environmentId}:${entry.item.thread.id}` ===
              input.selectedThreadKey,
        ),
    answered: sortInboxReferences(
      input.answered.map((thread) => ({ thread, missedCheckInAt: null })),
    ),
    problems: sortInboxReferences(input.problems),
    ...centerSyncStatus(input.inboxes.map(({ approvalSync }) => approvalSync)),
  };
}

export function buildThreadListV2Items(input: {
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly searchQuery: string;
  readonly matchedThreadKeys?: ReadonlySet<string>;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly settledLimit?: number;
  readonly now: string;
  readonly workingShelfEnabled?: boolean;
  /**
   * Replaces Needs attention with Waiting on you, and leaves unread results in their own
   * sections. It needs the Working shelf, as Needs attention does.
   */
  readonly unifiedInboxEnabled?: boolean;
  /** The live inbox of each environment that serves one. */
  readonly inboxes?: ReadonlyArray<ThreadListV2InboxSource>;
  readonly waitingShelfExpanded?: boolean;
  readonly workingShelfExpanded?: boolean;
  readonly attentionShelfExpanded?: boolean;
  readonly ownerShelfExpanded?: boolean;
  readonly pinnedShelfExpanded?: boolean;
  readonly recentShelfExpanded?: boolean;
  readonly isWorking?: (thread: EnvironmentThreadShell) => boolean;
  readonly inboxReturnAt?: (thread: EnvironmentThreadShell) => number | undefined;
  readonly snoozedShelfExpanded?: boolean;
  readonly settledShelfExpanded?: boolean;
  readonly selectedThreadKey?: string | null;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  /** Whether the shelf may list a settled row yet; older settled rows load in pages. */
  readonly isListedSettled?: (thread: EnvironmentThreadShell) => boolean;
  /** Settled threads in scope that are not local (older settled threads not loaded). */
  readonly unloadedSettledCount?: number;
}): ThreadListV2Layout {
  const now = input.now;
  const pending =
    input.pendingOrder == null
      ? null
      : reconcilePendingThreadOrder(
          input.pendingOrder,
          getThreadListV2OrderedSection({
            ...input,
            section: input.pendingOrder.section,
            pendingOrder: null,
          }),
        );
  const query = foldSearchQuery(input.searchQuery);
  const nowMs = Date.parse(now);
  const projectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;

  const workingShelfEnabled = input.workingShelfEnabled === true;
  const unifiedInbox = workingShelfEnabled && input.unifiedInboxEnabled === true;
  const attention: EnvironmentThreadShell[] = [];
  // Threads that stop until the user acts: lifted out of their sections into Waiting on you.
  const awaiting: EnvironmentThreadShell[] = [];
  const awaitingOwners: EnvironmentThreadShell[] = [];
  const unreadAnswers: EnvironmentThreadShell[] = [];
  const problems: ThreadListV2InboxReference[] = [];
  // Unread results that ask nothing of the user: they stay home and only carry the unread dot.
  const unread = new Set<EnvironmentThreadShell>();
  const owners: EnvironmentThreadShell[] = [];
  const snoozedOwners = new Set<EnvironmentThreadShell>();
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  const snoozed: EnvironmentThreadShell[] = [];
  let nextSnoozeWakeAt: string | null = null;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const listedThreads = input.threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      isListedThreadLineage(thread.lineage) &&
      (input.environmentId === null || thread.environmentId === input.environmentId) &&
      (projectKeys === null || projectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
  );
  // The same matches as the command palette, typo fallback included. Only
  // listed threads are ranked: a hidden exact match must not turn typos off.
  const rankedMatches =
    query.length > 0
      ? rankSearchItems(listedThreads, (thread, options) =>
          scoreThreadSearch(query, threadSearchSubject(thread, null), nowMs, {
            ...options,
            picks: false,
          }),
        ).map(({ item }) => item)
      : null;
  const matchingThreads = rankedMatches === null ? null : new Set(rankedMatches);
  // Threads listed only because their messages match; only their rows show
  // the message and open at it.
  const contentOnlyThreadKeys = new Set<string>();
  for (const thread of listedThreads) {
    if (matchingThreads !== null && !matchingThreads.has(thread)) {
      const key = threadSearchMatchKey({
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      if (input.matchedThreadKeys?.has(key) !== true) continue;
      contentOnlyThreadKeys.add(key);
    }
    const supportsSettlement = input.settlementEnvironmentIds?.has(thread.environmentId) ?? true;
    const supportsSnooze = input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true;
    const hasQueuedMessages =
      queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) === true;
    const settledNow =
      supportsSettlement && thread.settledOverride === "settled" && !hasQueuedMessages;
    const inboxOptions = {
      isWorking: input.isWorking,
      observedReturnAt: input.inboxReturnAt?.(thread),
    };
    // The thread's own fields decide ownership, with a queued message counting as reopened.
    if (isThreadListV2Owner(thread, queuedThreadKeys)) {
      const snoozedOwner = supportsSnooze && effectiveSnoozed(thread, { now });
      // A snoozed thread asks nothing until it wakes, so it is not classified.
      const ownerState =
        unifiedInbox && !snoozedOwner
          ? resolveOwnerInboxThreadState(thread, { ...inboxOptions, now })
          : null;
      if (ownerState === "awaiting") {
        awaiting.push(thread);
        awaitingOwners.push(thread);
        continue;
      }
      if (ownerState === "answered") unreadAnswers.push(thread);
      if (
        unifiedInbox &&
        !snoozedOwner &&
        ownerState === null &&
        hasUnseenThreadCompletion(thread, inboxOptions)
      ) {
        unread.add(thread);
      }
      if (ownerState === "problem") {
        // A failed run outranks the check-in: the owner's row already reads Failed.
        const missedCheckIn =
          resolveInboxThreadState(thread, inboxOptions) === "problem"
            ? null
            : resolveOwnerReceipt(thread, { now, isWorking: input.isWorking });
        problems.push({ thread, missedCheckInAt: missedCheckIn?.at ?? null });
      }
      owners.push(thread);
      // Menus and swipes offer Wake while the check-in is ahead, in the list and in search.
      if (snoozedOwner) snoozedOwners.add(thread);
      continue;
    }
    if (supportsSnooze && effectiveSnoozed(thread, { now })) {
      snoozed.push(thread);
      if (
        thread.snoozedUntil != null &&
        (nextSnoozeWakeAt === null ||
          parseTimestampMs(thread.snoozedUntil) < parseTimestampMs(nextSnoozeWakeAt))
      ) {
        nextSnoozeWakeAt = thread.snoozedUntil;
      }
      continue;
    }
    const isWorkingFn = input.isWorking ?? isThreadWorking;
    const inboxState =
      unifiedInbox && !settledNow ? resolveInboxThreadState(thread, inboxOptions) : null;
    if (inboxState === "answered") unreadAnswers.push(thread);
    if (inboxState === "problem") problems.push({ thread, missedCheckInAt: null });
    if (
      unifiedInbox &&
      !settledNow &&
      inboxState === null &&
      hasUnseenThreadCompletion(thread, inboxOptions)
    ) {
      unread.add(thread);
    }
    if (settledNow) {
      settled.push(thread);
    } else if (inboxState === "awaiting") {
      awaiting.push(thread);
    } else if (
      !unifiedInbox &&
      workingShelfEnabled &&
      !isWorkingFn(thread) &&
      isThreadNeedsAttention(thread, {
        now,
        observedReturnAt: input.inboxReturnAt?.(thread),
      })
    ) {
      attention.push(thread);
    } else if (thread.pinnedAt != null) {
      pinned.push(thread);
    } else if (workingShelfEnabled && isWorkingFn(thread)) {
      working.push(thread);
    } else {
      active.push(thread);
    }
  }

  const ownerOptions = { now, isWorking: input.isWorking };
  // The shelf sorts by these check-ins, and rows show the same ones. An owner keeps its look
  // while it lists under Waiting on you.
  const ownerReceipts = new Map(
    [...owners, ...awaitingOwners].map(
      (thread) => [thread, resolveOwnerReceipt(thread, ownerOptions)] as const,
    ),
  );
  const ownerItemFields = (thread: EnvironmentThreadShell) =>
    ownerReceipts.has(thread)
      ? { owner: true as const, ownerReceipt: ownerReceipts.get(thread) ?? null }
      : {};
  const answered = answersWithoutOpenDecisions(unreadAnswers, input.inboxes ?? []);
  const answeredThreads = new Set(answered);
  const inboxItemFields = (thread: EnvironmentThreadShell) =>
    answeredThreads.has(thread)
      ? { answered: true as const }
      : unread.has(thread)
        ? { unread: true as const }
        : {};

  if (rankedMatches !== null) {
    // Searching lists every match by rank across shelves, as the palette and
    // the web sidebar do, then threads listed for their messages in the
    // server's order. Each row keeps its shelf's look.
    const slim = new Set([...snoozed, ...settled]);
    const snoozedThreads = new Set([...snoozed, ...snoozedOwners]);
    const threadByKey = new Map(
      listedThreads.map((thread) => [
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
        thread,
      ]),
    );
    const contentOnly = [...(input.matchedThreadKeys ?? [])].flatMap((key) => {
      const thread = contentOnlyThreadKeys.has(key) ? threadByKey.get(key) : undefined;
      return thread ? [thread] : [];
    });
    const results = [...rankedMatches, ...contentOnly];
    return {
      items: results.map((thread, index) => ({
        thread,
        variant: slim.has(thread) ? "slim" : "card",
        snoozed: snoozedThreads.has(thread),
        // Cards show their pin wherever they list; the slim shelves never hold pinned rows.
        pinned: !slim.has(thread) && thread.pinnedAt != null,
        wokeAt: slim.has(thread) ? null : resolveThreadListV2WokeAt(thread, { now }),
        isLast: index === results.length - 1,
        ...ownerItemFields(thread),
        ...inboxItemFields(thread),
      })),
      inbox: null,
      hiddenSettledCount: 0,
      listedSettledThreads: [],
      attentionCount: 0,
      attentionVisibleCount: 0,
      attentionShelfHeaderIndex: null,
      ownerCount: 0,
      ownerVisibleCount: 0,
      ownerShelfHeaderIndex: null,
      ownerAwaitingCount: 0,
      workingCount: 0,
      workingVisibleCount: 0,
      workingShelfHeaderIndex: null,
      pinnedCount: 0,
      pinnedHeaderIndex: null,
      activeCount: 0,
      activeHeaderIndex: null,
      snoozedCount: 0,
      snoozedShelfHeaderIndex: null,
      settledCount: 0,
      settledShelfHeaderIndex: null,
      nextSnoozeWakeAt,
      contentOnlyThreadKeys,
    };
  }

  const orderedAttention = sortAttentionThreads(attention, {
    now,
    observedReturnAt: input.inboxReturnAt,
  });
  const orderedOwners = sortOwnerThreads(owners, ownerOptions);
  const ownerSummary = summarizeOwnerThreads(owners, ownerOptions);
  const orderedActive = workingShelfEnabled
    ? sortInboxThreadsByReturn(active, input.inboxReturnAt)
    : applyPendingThreadOrder(sortThreadsForListV2(active), "active", pending);
  const orderedWorking = workingShelfEnabled
    ? workingShelfThreads({
        working,
        owners,
        pinned,
        isSnoozedOwner: (thread) => snoozedOwners.has(thread),
        isWorking: input.isWorking ?? isThreadWorking,
      })
    : working;
  const orderedSnoozed = [...snoozed].sort(
    (left, right) =>
      parseTimestampMs(left.snoozedUntil ?? "") - parseTimestampMs(right.snoozedUntil ?? ""),
  );
  const selectedThreadKey = input.selectedThreadKey ?? null;
  const visibleAttention =
    input.attentionShelfExpanded !== false
      ? orderedAttention
      : orderedAttention.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );
  const visibleOwners =
    input.ownerShelfExpanded !== false
      ? orderedOwners
      : orderedOwners.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );
  const visibleWorking =
    input.workingShelfExpanded === true
      ? orderedWorking
      : orderedWorking.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );
  const visibleSnoozed =
    input.snoozedShelfExpanded === true
      ? orderedSnoozed
      : orderedSnoozed.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );
  const orderedSettled = sortSettledThreadsReusingLast(settled);
  const listedSettled =
    input.isListedSettled === undefined
      ? orderedSettled
      : orderedSettled.filter(input.isListedSettled);
  const settledTotal = orderedSettled.length + (input.unloadedSettledCount ?? 0);
  const settledLimit = input.settledLimit ?? Number.POSITIVE_INFINITY;
  const limitedSettled =
    listedSettled.length > settledLimit ? listedSettled.slice(0, settledLimit) : listedSettled;
  const selectedSettled =
    selectedThreadKey === null ||
    limitedSettled.some((thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey)
      ? undefined
      : orderedSettled.find(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );
  const pagedSettled =
    selectedSettled === undefined ? limitedSettled : [...limitedSettled, selectedSettled];
  const visibleSettled =
    input.settledShelfExpanded !== false
      ? pagedSettled
      : pagedSettled.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );

  const items: ThreadListV2Item[] = [];
  const attentionShelfHeaderIndex = orderedAttention.length > 0 ? items.length : null;
  for (const thread of visibleAttention) {
    items.push({
      thread,
      variant: "card",
      snoozed: false,
      pinned: thread.pinnedAt != null,
      wokeAt: resolveThreadListV2WokeAt(thread, { now }),
      isLast: false,
    });
  }
  const ownerShelfHeaderIndex = orderedOwners.length > 0 ? items.length : null;
  for (const thread of visibleOwners) {
    items.push({
      thread,
      variant: "card",
      snoozed: snoozedOwners.has(thread),
      pinned: thread.pinnedAt != null,
      wokeAt: resolveThreadListV2WokeAt(thread, { now }),
      isLast: false,
      ...ownerItemFields(thread),
      ...inboxItemFields(thread),
    });
  }
  const workingShelfHeaderIndex = orderedWorking.length > 0 ? items.length : null;
  for (const thread of visibleWorking) {
    items.push({
      thread,
      variant: "card",
      snoozed: false,
      pinned: thread.pinnedAt != null,
      workingCopy: thread.pinnedAt != null || ownerReceipts.has(thread),
      ...ownerItemFields(thread),
      wokeAt: resolveThreadListV2WokeAt(thread, { now }),
      isLast: false,
    });
  }
  const orderedPinned = applyPendingThreadOrder(
    sortPinnedThreadsByOrderKey(pinned),
    "pinned",
    pending,
  );
  const isSelected = (thread: EnvironmentThreadShell) =>
    `${thread.environmentId}:${thread.id}` === selectedThreadKey;
  // Collapsed, Pinned and Recent list only the open thread; their order still spans every row.
  const visiblePinned =
    input.pinnedShelfExpanded !== false ? orderedPinned : orderedPinned.filter(isSelected);
  const visibleActive =
    input.recentShelfExpanded !== false ? orderedActive : orderedActive.filter(isSelected);
  const pinnedHeaderIndex = orderedPinned.length > 0 ? items.length : null;
  for (const thread of visiblePinned) {
    items.push({
      thread,
      variant: "card",
      snoozed: false,
      pinned: true,
      wokeAt: resolveThreadListV2WokeAt(thread, { now }),
      isLast: false,
      ...inboxItemFields(thread),
    });
  }
  const activeHeaderIndex = orderedActive.length > 0 ? items.length : null;
  for (const thread of visibleActive) {
    items.push({
      thread,
      variant: "card",
      snoozed: false,
      pinned: false,
      wokeAt: resolveThreadListV2WokeAt(thread, { now }),
      isLast: false,
      ...inboxItemFields(thread),
    });
  }
  const snoozedShelfHeaderIndex = orderedSnoozed.length > 0 ? items.length : null;
  for (const thread of visibleSnoozed) {
    items.push({
      thread,
      variant: "slim",
      snoozed: true,
      pinned: false,
      wokeAt: null,
      isLast: false,
    });
  }
  const settledShelfHeaderIndex = settledTotal > 0 ? items.length : null;
  for (const thread of visibleSettled) {
    items.push({
      thread,
      variant: "slim",
      snoozed: false,
      pinned: false,
      wokeAt: null,
      isLast: false,
    });
  }
  const last = items.at(-1);
  if (last) {
    items[items.length - 1] = { ...last, isLast: true };
  }
  return {
    items,
    inbox: unifiedInbox
      ? buildThreadListV2Inbox({
          awaiting,
          answered,
          problems,
          inboxes: (input.inboxes ?? []).filter(
            (inbox) => input.environmentId === null || inbox.environmentId === input.environmentId,
          ),
          threads: input.threads,
          // A project filter narrows decision requests to its threads, as it narrows the list.
          listedThreadKeys:
            projectKeys === null
              ? null
              : new Set(listedThreads.map((thread) => `${thread.environmentId}:${thread.id}`)),
          expanded: input.waitingShelfExpanded !== false,
          selectedThreadKey,
          toItem: (thread) => ({
            thread,
            variant: "card",
            snoozed: false,
            pinned: thread.pinnedAt != null,
            wokeAt: resolveThreadListV2WokeAt(thread, { now }),
            isLast: false,
            ...ownerItemFields(thread),
          }),
        })
      : null,
    hiddenSettledCount: Math.max(0, settledTotal - pagedSettled.length),
    listedSettledThreads: listedSettled,
    attentionCount: orderedAttention.length,
    attentionVisibleCount: visibleAttention.length,
    attentionShelfHeaderIndex,
    ownerCount: orderedOwners.length,
    ownerVisibleCount: visibleOwners.length,
    ownerShelfHeaderIndex,
    ownerAwaitingCount: ownerSummary.awaiting,
    workingCount: orderedWorking.length,
    workingVisibleCount: visibleWorking.length,
    workingShelfHeaderIndex,
    pinnedCount: orderedPinned.length,
    pinnedHeaderIndex,
    activeCount: orderedActive.length,
    activeHeaderIndex,
    snoozedCount: orderedSnoozed.length,
    snoozedShelfHeaderIndex,
    settledCount: settledTotal,
    settledShelfHeaderIndex,
    nextSnoozeWakeAt,
    contentOnlyThreadKeys,
  };
}
