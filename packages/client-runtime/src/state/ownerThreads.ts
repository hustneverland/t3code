import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadWorking, type ThreadAttentionInput } from "./threadInbox.ts";
import { isIndefiniteSnooze } from "./threadSettled.ts";
import { resolveThreadActivityTimestamp, toSortableTimestamp } from "./threadSort.ts";

/**
 * Owner threads are a naming convention, not data: a title that starts with `【负责人】` or
 * `【负责人·<kind>】`. The kind is free text so new kinds need no code change.
 */
const OWNER_TITLE_PATTERN = /^\s*【负责人\s*(?:】|[·・\-:：]\s*([^】]*?)\s*】)\s*/u;

export interface OwnerTitle {
  /** The title without its leading `【…】` prefix; empty when the title is only the prefix. */
  readonly name: string;
  /** The text between the separator and `】`, or null when the prefix names no kind. */
  readonly kind: string | null;
}

export function parseOwnerTitle(title: string): OwnerTitle | null {
  const match = OWNER_TITLE_PATTERN.exec(title);
  if (match === null) return null;
  const kind = match[1] ?? "";
  return { name: title.slice(match[0].length).trim(), kind: kind.length > 0 ? kind : null };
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

export type OwnerThreadInput = ThreadAttentionInput &
  Pick<EnvironmentThreadShell, "id" | "environmentId" | "updatedAt" | "latestUserMessageAt"> &
  Partial<Pick<EnvironmentThreadShell, "snoozedUntil">>;

export interface OwnerThreadOptions<T> {
  readonly now: string;
  /** The caller's working read, such as an inbox tracker that holds a short exit grace. */
  readonly isWorking?: ((thread: T) => boolean) | undefined;
}

export interface OwnerReceipt {
  readonly at: string;
  readonly overdue: boolean;
}

function timedWakeMs(thread: Pick<OwnerThreadInput, "snoozedUntil">): number | null {
  const at = thread.snoozedUntil;
  if (at == null || isIndefiniteSnooze(at)) return null;
  return toSortableTimestamp(at);
}

/** When a check-in that nobody answered turns overdue, so lists can re-render at that moment. */
export function ownerReceiptDueAt(thread: Pick<OwnerThreadInput, "snoozedUntil">): string | null {
  const wakeMs = timedWakeMs(thread);
  // @effect-diagnostics-next-line globalDate:off - Formats a wall-clock deadline for UI clocks.
  return wakeMs === null ? null : new Date(wakeMs + OWNER_RECEIPT_GRACE_MS).toISOString();
}

/**
 * The owner's next check-in is its snooze wake. The server keeps `snoozedUntil` after a timed
 * wake and clears it only when someone acts on the thread, so a past wake with no run, message,
 * or ongoing work since means the check-in was missed. A passed wake inside the grace shows
 * nothing: it is no longer next, and not yet missed.
 */
export function resolveOwnerReceipt<T extends OwnerThreadInput>(
  thread: T,
  options: OwnerThreadOptions<T>,
): OwnerReceipt | null {
  const wakeMs = timedWakeMs(thread);
  const nowMs = toSortableTimestamp(options.now);
  if (wakeMs === null || nowMs === null || thread.snoozedUntil == null) return null;
  if (wakeMs > nowMs) return { at: thread.snoozedUntil, overdue: false };
  if (nowMs - wakeMs < OWNER_RECEIPT_GRACE_MS) return null;
  if ((options.isWorking ?? isThreadWorking)(thread)) return null;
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
  return activityAfterWake ? null : { at: thread.snoozedUntil, overdue: true };
}

/** Shelf order: waiting on the user, missed check-in, working, then everything else. */
export type OwnerThreadState = "awaiting" | "overdue" | "working" | "idle";

const OWNER_STATE_RANK: Record<OwnerThreadState, number> = {
  awaiting: 0,
  overdue: 1,
  working: 2,
  idle: 3,
};

/**
 * Waiting on the user means a decision only the user can give: an approval or an answer, the
 * owner's own or one its delegated subagents rolled up to it. An unread result asks nothing.
 */
export function resolveOwnerThreadState<T extends OwnerThreadInput>(
  thread: T,
  options: OwnerThreadOptions<T>,
): OwnerThreadState {
  if (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null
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
