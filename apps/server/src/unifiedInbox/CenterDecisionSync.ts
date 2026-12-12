import { type DecisionRequestId, centerInboxId, centerInboxRef } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as CenterApprovalCards from "./CenterApprovalCards.ts";
import * as DecisionRequests from "./DecisionRequests.ts";

/**
 * Inbox items looked up after one pending read. The rest wait for the next read, so a backlog
 * after a restart costs the center a few indexed reads every fifteen seconds, never a burst.
 */
const MAX_LOOKUPS_PER_SYNC = 5;
/** When to look again at an item that is still pending, or whose read failed. */
const RECHECK_SOON = Duration.toMillis(Duration.minutes(1));
/** When to look again at an item whose history does not say it ended. */
const RECHECK_LATER = Duration.toMillis(Duration.minutes(5));

/**
 * Cancellation notes that end the item itself. Any other cancelled version may have been
 * replaced by a revision the center has not carded yet, which this read cannot see.
 */
const FINAL_CANCEL_NOTES: ReadonlySet<string> = new Set([
  "inbox_resolved",
  "tg_replied",
  "claimed_for_manual_handling",
]);

export type CenterVerdict =
  /** The latest version ended at `settledAt` and nothing newer is pending. */
  | {
      readonly _tag: "Settled";
      readonly cardId: string;
      readonly status: string;
      readonly settledAt: string;
    }
  /** A version is still waiting in the center. */
  | { readonly _tag: "Pending" }
  /** Nothing here says the item ended: no versions, a partial page, or an ambiguous end. */
  | { readonly _tag: "Unknown"; readonly reason: string };

/**
 * What one item's whole history says. Only an explicit end of its latest version counts;
 * an item missing from the pending page proves nothing by itself.
 */
export function centerVerdict(
  inboxId: number,
  history: Extract<CenterApprovalCards.CenterApprovalHistory, { readonly _tag: "Read" }>,
): CenterVerdict {
  const { versions } = history;
  if (versions.length === 0) return { _tag: "Unknown", reason: "no_versions" };
  // A full page may leave out the newest version.
  if (versions.length >= history.limit) return { _tag: "Unknown", reason: "page_full" };
  // A center that ignores the filter answers with everything; none of it can be trusted.
  if (versions.some((version) => version.inboxId !== inboxId)) {
    return { _tag: "Unknown", reason: "other_items" };
  }
  if (versions.some((version) => version.status === "pending")) return { _tag: "Pending" };
  if (versions.some((version) => version.createdAt === null)) {
    return { _tag: "Unknown", reason: "unreadable_time" };
  }
  // The center's own order for the current version: newest creation, then card id.
  const latest = versions.reduce((newest, version) =>
    (version.createdAt ?? "") > (newest.createdAt ?? "") ||
    (version.createdAt === newest.createdAt && version.cardId > newest.cardId)
      ? version
      : newest,
  );
  let settledAt: string | null;
  switch (latest.status) {
    case "decided":
    case "expired":
      // Not the update time: delivering the outcome to DingTalk moves it later.
      settledAt = latest.decidedAt;
      break;
    case "cancelled":
      if (!FINAL_CANCEL_NOTES.has(latest.decisionNote)) {
        return { _tag: "Unknown", reason: "cancelled_without_final_end" };
      }
      // The only time a cancellation has. A later delivery update can move it on, which
      // matters only to a request raised after the item itself was closed.
      settledAt = latest.updatedAt;
      break;
    default:
      return { _tag: "Unknown", reason: "unknown_status" };
  }
  if (settledAt === null) return { _tag: "Unknown", reason: "unreadable_time" };
  return { _tag: "Settled", cardId: latest.cardId, status: latest.status, settledAt };
}

/**
 * Takes down a request linked to a center item once the center says that item ended, in
 * DingTalk or otherwise. It follows the server's one pending-list read, so clients never ask
 * the center themselves, and it only ever reads.
 */
export class CenterDecisionSync extends Context.Service<
  CenterDecisionSync,
  {
    /** Looks up what the given pending read leaves open; the follower below calls it. */
    readonly syncOnce: (state: CenterApprovalCards.CenterApprovalCardsState) => Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/unifiedInbox/CenterDecisionSync") {}

const make = Effect.gen(function* () {
  const decisionRequests = yield* DecisionRequests.DecisionRequests;
  const approvalCards = yield* CenterApprovalCards.CenterApprovalCards;
  // When each item may be looked up again. In memory only: after a restart every linked
  // request is looked at once more, a few per read.
  const nextLookup = new Map<number, number>();

  const syncOnce: CenterDecisionSync["Service"]["syncOnce"] = Effect.fn(
    "CenterDecisionSync.syncOnce",
  )(function* (state) {
    // Only a read that just succeeded starts lookups: a failing center gets no more traffic.
    if (!state.sync.configured || state.sync.failing || state.sync.syncedAt === null) return;
    const open = yield* decisionRequests.listOpen.pipe(
      Effect.catch((error) =>
        Effect.logWarning("center decision sync could not list requests", {
          reason: error._tag,
        }).pipe(Effect.as(null)),
      ),
    );
    if (open === null) return;

    const linked = new Map<number, Array<DecisionRequestId>>();
    for (const request of open) {
      const inboxId = centerInboxId(request.externalRef);
      if (inboxId === null) continue;
      const ids = linked.get(inboxId);
      if (ids === undefined) linked.set(inboxId, [request.id]);
      else ids.push(request.id);
    }
    const pending = new Set(state.cards.map((card) => card.inboxId));
    for (const inboxId of nextLookup.keys()) {
      // Pending again, or no longer asked about: the next time it leaves the page, look at once.
      if (!linked.has(inboxId) || pending.has(inboxId)) nextLookup.delete(inboxId);
    }

    const now = yield* Clock.currentTimeMillis;
    const due = [...linked.keys()]
      .filter((inboxId) => !pending.has(inboxId) && (nextLookup.get(inboxId) ?? 0) <= now)
      .toSorted(
        (left, right) => (nextLookup.get(left) ?? 0) - (nextLookup.get(right) ?? 0) || left - right,
      )
      .slice(0, MAX_LOOKUPS_PER_SYNC);

    for (const inboxId of due) {
      const history = yield* approvalCards.readHistory(inboxId);
      if (history._tag === "Unconfigured") return;
      if (history._tag === "Failed") {
        nextLookup.set(inboxId, now + RECHECK_SOON);
        // The center stopped answering; the rest waits for a read that works.
        return;
      }
      const verdict = centerVerdict(inboxId, history);
      if (verdict._tag !== "Settled") {
        nextLookup.set(inboxId, now + (verdict._tag === "Pending" ? RECHECK_SOON : RECHECK_LATER));
        continue;
      }
      const withdrawn = yield* decisionRequests
        .withdrawSettledElsewhere({
          ids: linked.get(inboxId) ?? [],
          externalRef: centerInboxRef(inboxId),
          settledBefore: verdict.settledAt,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("center decision sync could not withdraw requests", {
              reason: error._tag,
            }).pipe(Effect.as(null)),
          ),
        );
      if (withdrawn === null) {
        nextLookup.set(inboxId, now + RECHECK_SOON);
        continue;
      }
      // What is left was raised after the end, maybe about a newer version: look again later.
      nextLookup.set(inboxId, now + RECHECK_LATER);
      if (withdrawn.length > 0) {
        yield* Effect.logInfo("withdrew decision requests the center already ended", {
          inboxId,
          cardId: verdict.cardId,
          status: verdict.status,
          withdrawn: withdrawn.length,
        });
      }
    }
  });

  const start: CenterDecisionSync["Service"]["start"] = Effect.fn("CenterDecisionSync.start")(
    function* () {
      // Each change of the center state is one read; while a sync runs, only the newest waits.
      yield* forkParked(
        approvalCards.streamChanges.pipe(
          Stream.runForEach((state) => syncOnce(state)),
          Effect.catchCause((cause) =>
            Effect.logWarning("center decision sync stopped", { cause }),
          ),
        ),
      );
    },
  );

  return CenterDecisionSync.of({ syncOnce, start });
});

export const layer = Layer.effect(CenterDecisionSync, make);
