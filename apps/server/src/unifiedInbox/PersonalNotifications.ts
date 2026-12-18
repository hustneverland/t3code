import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isOwnerThread } from "@t3tools/client-runtime/state/owner-threads";
import {
  answersWithoutOpenDecisions,
  isThreadWorking,
} from "@t3tools/client-runtime/state/thread-inbox";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { pendingSubagentRequestsByThread } from "@t3tools/client-runtime/state/pending-subagent-requests";
import {
  buildWaitingItems,
  resolveInboxThreadState,
  resolveOwnerInboxThreadState,
  type WaitingInboxSource,
} from "@t3tools/client-runtime/state/unified-inbox";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest for a stable alert id.
import * as NodeCrypto from "node:crypto";

import {
  type AuthSessionId,
  type CenterApprovalCard,
  type EnvironmentId,
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
  PERSONAL_NOTIFICATION_CENTER_THREAD,
  PersonalNotificationEvents,
  PersonalNotificationSnapshot,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import { CenterApprovalCards } from "./CenterApprovalCards.ts";
import { DecisionRequests } from "./DecisionRequests.ts";

const decodeFeed = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      updatedAt: Schema.Int,
      events: PersonalNotificationEvents,
    }),
  ),
);

const sameSnapshot = Schema.toEquivalence(PersonalNotificationSnapshot);

type PersonalNotificationEvent = PersonalNotificationSnapshot["events"][number];
const MAX_EVENTS = 50;
const MAX_TITLE = 100;

/**
 * One alert per pending center card. The id stays the same while the card is pending, so the
 * phone shows it once; it leaves the feed once the center no longer lists the card, which takes
 * the phone's alert down. Tapping the alert opens the inbox, where the card can be decided.
 */
function centerCardEvents(cards: ReadonlyArray<CenterApprovalCard>): PersonalNotificationEvent[] {
  return cards.map((card) => {
    const title = `中心审批：${card.title}`.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    return {
      id: NodeCrypto.createHash("sha256").update(`center-card:${card.cardId}`).digest("hex"),
      threadId: ThreadId.make(PERSONAL_NOTIFICATION_CENTER_THREAD),
      kind: "approval",
      // At most 100 UTF-16 units, without splitting a surrogate pair.
      title:
        title.length <= MAX_TITLE
          ? title
          : Array.from(title.slice(0, MAX_TITLE + 1))
              .slice(0, -1)
              .join(""),
    };
  });
}

function listedThreads(environmentId: EnvironmentId, rows: readonly OrchestrationV2ThreadShell[]) {
  const requests = pendingSubagentRequestsByThread(rows);
  return rows
    .filter((row) => isListedThreadLineage(row.lineage))
    .map((row) => {
      const request = requests.get(row.id);
      return presentThreadShell(
        environmentId,
        row,
        request === "user_only_input" ? "user_input" : request,
      );
    });
}

function notificationCounts(
  threads: readonly EnvironmentThreadShell[],
  inbox: WaitingInboxSource,
  now: string,
): PersonalNotificationSnapshot["counts"] {
  const awaiting: EnvironmentThreadShell[] = [];
  const answered: EnvironmentThreadShell[] = [];
  let running = 0;
  let problems = 0;
  for (const thread of threads) {
    if (effectiveSnoozed(thread, { now })) continue;
    const state = isOwnerThread(thread)
      ? resolveOwnerInboxThreadState(thread, { now })
      : resolveInboxThreadState(thread);
    if (state === "awaiting") awaiting.push(thread);
    else if (state === "problem") problems++;
    else if (state === "answered") answered.push(thread);
    else if (isThreadWorking(thread)) running++;
  }
  return {
    running,
    waiting: buildWaitingItems({ threads: awaiting, inboxes: [inbox] }).length,
    answered: answersWithoutOpenDecisions(answered, [inbox]).length,
    problems,
  };
}

export class PersonalNotifications extends Context.Service<
  PersonalNotifications,
  {
    readonly open: (
      session: AuthSessionId,
    ) => Effect.Effect<Stream.Stream<PersonalNotificationSnapshot> | null>;
    readonly acknowledge: (
      session: AuthSessionId,
      ids: readonly string[],
    ) => Effect.Effect<boolean>;
  }
>()("t3/unifiedInbox/PersonalNotifications") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const directory = path.join(config.stateDir, "personal-notifications");
  const file = path.join(directory, "snapshot.json");
  const ackDir = path.join(directory, "acks");
  const environment = yield* ServerEnvironment;
  const management = yield* ThreadManagementService;
  const eventStore = yield* OrchestrationEventStore;
  const decisions = yield* DecisionRequests;
  const center = yield* CenterApprovalCards;
  const deliveries = new Map<AuthSessionId, Set<ReadonlySet<string>>>();
  let cache: { sequence: number; threads: EnvironmentThreadShell[] } | undefined;

  // The local watcher refreshes every ten seconds, even when nothing changes.
  // Closing a stale feed lets the phone show a disconnect instead of an empty inbox.
  const read = Effect.fn("PersonalNotifications.read")(
    function* () {
      const feed = yield* fs.readFileString(file).pipe(Effect.flatMap(decodeFeed));
      const now = yield* Clock.currentTimeMillis;
      if (Math.abs(now - feed.updatedAt) > 35_000) return null;
      const environmentId = yield* environment.getEnvironmentId;
      const sequence = yield* eventStore.latestApplicationSequence;
      if (cache?.sequence !== sequence) {
        const shell = yield* management.getShellSnapshot({
          location: "active",
          unsettledOnly: true,
        });
        cache = { sequence, threads: listedThreads(environmentId, shell.threads) };
      }
      const approvalCards = (yield* center.current).cards;
      const counts = notificationCounts(
        cache.threads,
        {
          environmentId,
          decisionRequests: yield* decisions.listOpen,
          approvalCards,
        },
        DateTime.formatIso(DateTime.makeUnsafe(now)),
      );
      // The local watcher never names a center card, so the two lists cannot overlap.
      const events = centerCardEvents(approvalCards).concat(feed.events).slice(0, MAX_EVENTS);
      return { environmentId, counts, events };
    },
    Effect.orElseSucceed(() => null),
  );

  const open = Effect.fn("PersonalNotifications.open")(function* (session: AuthSessionId) {
    // Right after a restart the cards are not read yet. A first snapshot without them would
    // make the phone forget it already showed them, and show them again once they are read.
    if ((yield* center.current).sync.syncedAt === null) yield* center.refresh;
    const first = yield* read();
    if (first === null) return null;
    const offered = new Set<string>();
    const updates = Stream.fromEffectSchedule(
      Effect.sleep("3 seconds").pipe(Effect.andThen(read())),
      Schedule.forever,
    );
    return Stream.make(first).pipe(
      Stream.concat(updates),
      Stream.takeWhile((snapshot) => snapshot !== null),
      Stream.changesWith(sameSnapshot),
      Stream.tap((snapshot) =>
        Effect.sync(() => {
          const active = deliveries.get(session) ?? new Set<ReadonlySet<string>>();
          active.add(offered);
          deliveries.set(session, active);
          offered.clear();
          for (const event of snapshot.events) offered.add(event.id);
        }),
      ),
      Stream.ensuring(
        Effect.sync(() => {
          const active = deliveries.get(session);
          active?.delete(offered);
          if (active?.size === 0) deliveries.delete(session);
        }),
      ),
    );
  });

  const acknowledge = Effect.fn("PersonalNotifications.acknowledge")(
    function* (session: AuthSessionId, ids: readonly string[]) {
      const active = Array.from(deliveries.get(session) ?? []);
      if (!ids.every((id) => active.some((offered) => offered.has(id)))) return false;
      yield* fs.makeDirectory(ackDir, { recursive: true, mode: 0o700 });
      const now = yield* Clock.currentTimeMillis;
      for (const id of new Set(ids)) {
        const temp = yield* fs.makeTempFileScoped({ directory: ackDir, prefix: ".pending-" });
        yield* fs.chmod(temp, 0o600);
        yield* fs.writeFileString(temp, String(now));
        yield* fs.rename(temp, path.join(ackDir, id));
      }
      return true;
    },
    Effect.scoped,
    Effect.orElseSucceed(() => false),
  );

  return PersonalNotifications.of({ open, acknowledge });
});

export const layer = Layer.effect(PersonalNotifications, make);
