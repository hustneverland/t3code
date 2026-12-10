import type { EnvironmentThreadShell } from "./models.ts";
import {
  hasUnseenThreadCompletion,
  isThreadWorking,
  resolveThreadAttentionRank,
  type ThreadAttentionInput,
} from "./threadInbox.ts";
import { isIndefiniteSnooze } from "./threadSettled.ts";
import { resolveThreadActivityTimestamp, toSortableTimestamp } from "./threadSort.ts";

/**
 * Owner threads are a naming convention, not data: a title that starts with `【负责人】` or
 * `【负责人·<kind>】`. The kind is free text so new kinds need no code change.
 */
const OWNER_TITLE_PATTERN = /^\s*【负责人\s*(?:】|[·・\-:：]\s*([^】]*?)\s*】)\s*/u;

export interface OwnerTitle {
  /** The title without its leading `【…】` prefix. */
  readonly name: string;
  /** The text between the separator and `】`, or null when the prefix names no kind. */
  readonly kind: string | null;
}

export function parseOwnerTitle(title: string): OwnerTitle | null {
  const match = OWNER_TITLE_PATTERN.exec(title);
  if (match === null) return null;
  const kind = match[1] ?? "";
  const name = title.slice(match[0].length).trim();
  return { name: name.length > 0 ? name : title.trim(), kind: kind.length > 0 ? kind : null };
}

export function isOwnerThread(
  thread: Pick<EnvironmentThreadShell, "title"> &
    Partial<Pick<EnvironmentThreadShell, "archivedAt" | "settledOverride">>,
): boolean {
  if (thread.archivedAt != null || thread.settledOverride === "settled") return false;
  return parseOwnerTitle(thread.title) !== null;
}

/** An owner over this many threads at once is spread too thin. */
export const OWNER_SHELF_SOFT_LIMIT = 3;

/**
 * A scheduled check-in counts as missed only after this grace, so the wake that starts the
 * check-in run has time to land before the row turns red.
 */
export const OWNER_RECEIPT_GRACE_MS = 2 * 60 * 1_000;

type OwnerReceiptInput = Pick<EnvironmentThreadShell, "latestRun"> &
  Partial<Pick<EnvironmentThreadShell, "snoozedUntil" | "latestUserMessageAt">>;

export interface OwnerReceipt {
  readonly at: string;
  readonly overdue: boolean;
}

/**
 * The owner's next check-in is its snooze wake. The server keeps `snoozedUntil` after a timed
 * wake and clears it only when someone acts on the thread, so a past wake with no run or
 * message since means the check-in was missed.
 */
export function resolveOwnerReceipt(
  thread: OwnerReceiptInput,
  options: { readonly now: string },
): OwnerReceipt | null {
  const at = thread.snoozedUntil;
  if (at == null || isIndefiniteSnooze(at)) return null;
  const wakeMs = toSortableTimestamp(at);
  const nowMs = toSortableTimestamp(options.now);
  if (wakeMs === null || nowMs === null) return null;
  if (wakeMs > nowMs) return { at, overdue: false };
  const run = thread.latestRun;
  if (run !== null && run.requestedAt != null && run.completedAt == null) return null;
  const activityAfterWake = [
    thread.latestUserMessageAt,
    run?.requestedAt,
    run?.startedAt,
    run?.completedAt,
  ].some((candidate) => {
    const ms = toSortableTimestamp(candidate ?? undefined);
    return ms !== null && ms >= wakeMs;
  });
  if (activityAfterWake) return null;
  return { at, overdue: nowMs - wakeMs > OWNER_RECEIPT_GRACE_MS };
}

/** Shelf order: waiting on the user, missed check-in, working, then everything else. */
export type OwnerThreadState = "awaiting" | "overdue" | "working" | "idle";

const OWNER_STATE_RANK: Record<OwnerThreadState, number> = {
  awaiting: 0,
  overdue: 1,
  working: 2,
  idle: 3,
};

export type OwnerThreadInput = ThreadAttentionInput &
  OwnerReceiptInput &
  Pick<EnvironmentThreadShell, "id" | "environmentId" | "updatedAt" | "latestUserMessageAt">;

export interface OwnerThreadOptions<T> {
  readonly now: string;
  readonly isWorking?: ((thread: T) => boolean) | undefined;
  readonly observedReturnAt?: ((thread: T) => number | undefined) | undefined;
}

export function resolveOwnerThreadState<T extends OwnerThreadInput>(
  thread: T,
  options: OwnerThreadOptions<T>,
): OwnerThreadState {
  if (
    resolveThreadAttentionRank(thread) === 0 ||
    hasUnseenThreadCompletion(thread, { observedReturnAt: options.observedReturnAt?.(thread) })
  ) {
    return "awaiting";
  }
  if (resolveOwnerReceipt(thread, options)?.overdue === true) return "overdue";
  if ((options.isWorking ?? isThreadWorking)(thread)) return "working";
  return "idle";
}

export function sortOwnerThreads<T extends OwnerThreadInput>(
  threads: readonly T[],
  options: OwnerThreadOptions<T>,
): T[] {
  const ranks = new Map(
    threads.map((thread) => [thread, OWNER_STATE_RANK[resolveOwnerThreadState(thread, options)]]),
  );
  const activity = new Map(
    threads.map((thread) => [
      thread,
      toSortableTimestamp(resolveThreadActivityTimestamp(thread) ?? undefined) ?? 0,
    ]),
  );
  return [...threads].sort(
    (left, right) =>
      ranks.get(left)! - ranks.get(right)! ||
      activity.get(right)! - activity.get(left)! ||
      left.id.localeCompare(right.id) ||
      left.environmentId.localeCompare(right.environmentId),
  );
}

export interface OwnerShelfSummary {
  readonly total: number;
  readonly awaiting: number;
  readonly overLimit: boolean;
}

export function summarizeOwnerThreads<T extends OwnerThreadInput>(
  threads: readonly T[],
  options: OwnerThreadOptions<T>,
): OwnerShelfSummary {
  return {
    total: threads.length,
    awaiting: threads.filter((thread) => resolveOwnerThreadState(thread, options) === "awaiting")
      .length,
    overLimit: threads.length > OWNER_SHELF_SOFT_LIMIT,
  };
}
