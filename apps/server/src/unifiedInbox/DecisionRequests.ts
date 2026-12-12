import {
  DECISION_REQUEST_MAX_OPTIONS,
  DECISION_REQUEST_MIN_OPTIONS,
  DecisionRequestCategory,
  DecisionRequestId,
  type DecisionRequest,
  type DecisionRequestResolution,
  type MessageId,
  type OrchestrationV2DomainEvent,
  ThreadId,
  idleCompactionOf,
  parseDecisionCardMessageId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";

/** Open requests one thread may hold; a loop that keeps asking stops here. */
const MAX_OPEN_PER_THREAD = 10;

export class DecisionRequestThreadNotFoundError extends Schema.TaggedError<DecisionRequestThreadNotFoundError>()(
  "DecisionRequestThreadNotFoundError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return `Thread ${this.threadId} does not exist, so it cannot hold a decision request.`;
  }
}

export class DecisionRequestInvalidError extends Schema.TaggedError<DecisionRequestInvalidError>()(
  "DecisionRequestInvalidError",
  { problem: Schema.Literals(["options", "deadline", "too_many_open"]) },
) {
  override get message(): string {
    switch (this.problem) {
      case "options":
        return `Give ${DECISION_REQUEST_MIN_OPTIONS} to ${DECISION_REQUEST_MAX_OPTIONS} different options.`;
      case "deadline":
        return "The deadline is not a date and time.";
      case "too_many_open":
        return `This thread already has ${MAX_OPEN_PER_THREAD} open decision requests. Withdraw one that no longer matters first.`;
    }
  }
}

export class DecisionRequestNotOpenError extends Schema.TaggedError<DecisionRequestNotOpenError>()(
  "DecisionRequestNotOpenError",
  { id: Schema.String },
) {
  override get message(): string {
    return `Decision request ${this.id} is not open in this thread. It was resolved, withdrawn, or belongs to another thread.`;
  }
}

export class DecisionRequestStorageError extends Schema.TaggedError<DecisionRequestStorageError>()(
  "DecisionRequestStorageError",
  {
    operation: Schema.Literals(["create", "withdraw", "list", "resolve"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} decision requests.`;
  }
}

export interface DecisionRequestCreateInput {
  /** The thread asking. Hidden children ask on their nearest listed ancestor. */
  readonly threadId: ThreadId;
  readonly title: string;
  readonly reason: string;
  readonly category: DecisionRequestCategory;
  readonly recommendation: string;
  readonly options: ReadonlyArray<string>;
  readonly externalRef?: string | undefined;
  readonly deadlineAt?: string | undefined;
}

interface DecisionRequestRow {
  readonly id: string;
  readonly thread_id: string;
  readonly raised_by_thread_id: string;
  readonly title: string;
  readonly reason: string;
  readonly category: string;
  readonly recommendation: string;
  readonly options_json: string;
  readonly external_ref: string | null;
  readonly deadline_at: string | null;
  readonly created_at: string;
}

const OptionsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeOptions = Schema.decodeUnknownOption(OptionsJson);
const encodeOptions = Schema.encodeSync(OptionsJson);
const decodeCategory = Schema.decodeUnknownOption(DecisionRequestCategory);

// A row another build wrote with a category this one does not know still shows, as `other`.
function presentRow(row: DecisionRequestRow): DecisionRequest {
  return {
    id: DecisionRequestId.make(row.id),
    threadId: ThreadId.make(row.thread_id),
    raisedByThreadId: ThreadId.make(row.raised_by_thread_id),
    title: row.title,
    reason: row.reason,
    category: Option.getOrElse(decodeCategory(row.category), () => "other" as const),
    recommendation: row.recommendation,
    options: Option.getOrElse(decodeOptions(row.options_json), () => []),
    externalRef: row.external_ref,
    deadlineAt: row.deadline_at,
    createdAt: row.created_at,
  };
}

export class DecisionRequests extends Context.Service<
  DecisionRequests,
  {
    readonly create: (
      input: DecisionRequestCreateInput,
    ) => Effect.Effect<
      DecisionRequest,
      DecisionRequestThreadNotFoundError | DecisionRequestInvalidError | DecisionRequestStorageError
    >;
    /** Withdraws an open request of the thread that raised it, or of the thread it shows under. */
    readonly withdraw: (input: {
      readonly id: DecisionRequestId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<void, DecisionRequestNotOpenError | DecisionRequestStorageError>;
    /**
     * Withdraws, as an agent would, the listed open requests that carry `externalRef` and were
     * raised before `settledBefore`, the time the center ended that decision. A request raised
     * later may ask about a newer version of the same item, so it stays. Returns the ids withdrawn.
     */
    readonly withdrawSettledElsewhere: (input: {
      readonly ids: ReadonlyArray<DecisionRequestId>;
      readonly externalRef: string;
      readonly settledBefore: string;
    }) => Effect.Effect<ReadonlyArray<DecisionRequestId>, DecisionRequestStorageError>;
    readonly listOpen: Effect.Effect<ReadonlyArray<DecisionRequest>, DecisionRequestStorageError>;
    readonly streamOpen: Stream.Stream<ReadonlyArray<DecisionRequest>, DecisionRequestStorageError>;
    /** Resolves what a committed event settles; the reactor feeds it every domain event. */
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** Resolves what was settled while no server was running, then follows new events. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/unifiedInbox/DecisionRequests") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const engine = yield* Orchestrator.OrchestratorV2;
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const readOpen = sql<DecisionRequestRow>`
    SELECT request.id, request.thread_id, request.raised_by_thread_id, request.title,
      request.reason, request.category, request.recommendation, request.options_json,
      request.external_ref, request.deadline_at, request.created_at
    FROM xingye_decision_requests request
    JOIN orchestration_v2_projection_threads thread ON thread.thread_id = request.thread_id
    WHERE request.resolved_at IS NULL
      AND thread.archived_at IS NULL
      AND thread.deleted_at IS NULL
    ORDER BY request.created_at, request.id
  `.pipe(Effect.map((rows) => rows.map(presentRow)));

  const listOpen = readOpen.pipe(
    Effect.mapError((cause) => new DecisionRequestStorageError({ operation: "list", cause })),
    Effect.withSpan("DecisionRequests.listOpen"),
  );

  const create: DecisionRequests["Service"]["create"] = Effect.fn("DecisionRequests.create")(
    function* (input) {
      const options = [...new Set(input.options.map((option) => option.trim()))].filter(
        (option) => option.length > 0,
      );
      if (
        options.length < DECISION_REQUEST_MIN_OPTIONS ||
        options.length > DECISION_REQUEST_MAX_OPTIONS
      ) {
        return yield* new DecisionRequestInvalidError({ problem: "options" });
      }
      let deadlineAt: string | null = null;
      if (input.deadlineAt !== undefined) {
        const deadline = DateTime.make(input.deadlineAt);
        if (Option.isNone(deadline)) {
          return yield* new DecisionRequestInvalidError({ problem: "deadline" });
        }
        deadlineAt = DateTime.formatIso(DateTime.toUtc(deadline.value));
      }
      const externalRef = input.externalRef?.trim() || null;
      const title = input.title.trim();
      const stored = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            // Stop at a visible fork even if its tree has an older root. UNION also stops
            // a cycle; a hidden child with no reachable listed parent cannot ask elsewhere.
            const [target] = yield* sql<{ readonly thread_id: string }>`
              WITH RECURSIVE active AS NOT MATERIALIZED (
                SELECT thread_id, json_extract(payload_json, '$.lineage.parentThreadId') AS parent_id,
                  (json_extract(payload_json, '$.lineage.relationshipToParent') IS 'subagent'
                    OR json_extract(payload_json, '$.lineage.sideChat') IS 1
                    OR json_extract(payload_json, '$.lineage.workflowStep') IS 1) AS hidden
                FROM orchestration_v2_projection_threads
                WHERE deleted_at IS NULL AND archived_at IS NULL
                  AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
              ), ancestors AS (
                SELECT * FROM active WHERE thread_id = ${input.threadId}
                UNION
                SELECT parent.* FROM ancestors child
                JOIN active parent ON parent.thread_id = child.parent_id
                WHERE child.hidden
              )
              SELECT thread_id FROM ancestors WHERE NOT hidden
            `;
            if (target === undefined) {
              return yield* new DecisionRequestThreadNotFoundError({ threadId: input.threadId });
            }
            const threadId = target.thread_id;
            const open = yield* sql<DecisionRequestRow>`
              SELECT id, thread_id, raised_by_thread_id, title, reason, category, recommendation,
                options_json, external_ref, deadline_at, created_at
              FROM xingye_decision_requests
              WHERE thread_id = ${threadId} AND resolved_at IS NULL
              ORDER BY created_at
            `;
            // A retried call asks the same thing again; it gets the request it already made.
            const same = open.find(
              (row) =>
                row.title === title &&
                row.category === input.category &&
                row.external_ref === externalRef,
            );
            if (same !== undefined) return { row: same, created: false };
            if (open.length >= MAX_OPEN_PER_THREAD) {
              return yield* new DecisionRequestInvalidError({ problem: "too_many_open" });
            }
            const row: DecisionRequestRow = {
              id: `dr-${yield* random.uuidV4()}`,
              thread_id: threadId,
              raised_by_thread_id: input.threadId,
              title,
              reason: input.reason.trim(),
              category: input.category,
              recommendation: input.recommendation.trim(),
              options_json: encodeOptions(options),
              external_ref: externalRef,
              deadline_at: deadlineAt,
              created_at: yield* nowIso,
            };
            yield* sql`
              INSERT INTO xingye_decision_requests (
                id, thread_id, raised_by_thread_id, title, reason, category, recommendation,
                options_json, external_ref, deadline_at, created_at
              )
              VALUES (
                ${row.id}, ${row.thread_id}, ${row.raised_by_thread_id}, ${row.title},
                ${row.reason}, ${row.category}, ${row.recommendation}, ${row.options_json},
                ${row.external_ref}, ${row.deadline_at}, ${row.created_at}
              )
            `;
            return { row, created: true };
          }),
        )
        .pipe(
          Effect.catchTags({
            SqlError: (cause) => new DecisionRequestStorageError({ operation: "create", cause }),
          }),
        );
      if (stored.created) yield* notifyChanged;
      return presentRow(stored.row);
    },
  );

  const withdraw: DecisionRequests["Service"]["withdraw"] = Effect.fn("DecisionRequests.withdraw")(
    function* (input) {
      const resolvedAt = yield* nowIso;
      const withdrawn = yield* sql<{ readonly id: string }>`
        UPDATE xingye_decision_requests
        SET resolved_at = ${resolvedAt}, resolution = 'withdrawn'
        WHERE id = ${input.id}
          AND resolved_at IS NULL
          AND (thread_id = ${input.threadId} OR raised_by_thread_id = ${input.threadId})
        RETURNING id
      `.pipe(
        Effect.mapError(
          (cause) => new DecisionRequestStorageError({ operation: "withdraw", cause }),
        ),
      );
      if (withdrawn.length === 0) return yield* new DecisionRequestNotOpenError({ id: input.id });
      yield* notifyChanged;
    },
  );

  const withdrawSettledElsewhere: DecisionRequests["Service"]["withdrawSettledElsewhere"] =
    Effect.fn("DecisionRequests.withdrawSettledElsewhere")(function* (input) {
      if (input.ids.length === 0) return [];
      const resolvedAt = yield* nowIso;
      const withdrawn = yield* sql<{ readonly id: string }>`
        UPDATE xingye_decision_requests
        SET resolved_at = ${resolvedAt}, resolution = 'withdrawn'
        WHERE id IN ${sql.in(input.ids)}
          AND external_ref = ${input.externalRef}
          AND resolved_at IS NULL
          AND created_at < ${input.settledBefore}
        RETURNING id
      `.pipe(
        Effect.mapError(
          (cause) => new DecisionRequestStorageError({ operation: "withdraw", cause }),
        ),
      );
      if (withdrawn.length > 0) yield* notifyChanged;
      return withdrawn.map((row) => DecisionRequestId.make(row.id));
    });

  const resolveByThread = Effect.fnUntraced(function* (
    threadId: ThreadId,
    resolution: Extract<
      DecisionRequestResolution,
      "thread_archived" | "thread_settled" | "thread_deleted"
    >,
  ) {
    const resolved = yield* sql<{ readonly id: string }>`
      UPDATE xingye_decision_requests
      SET resolved_at = ${yield* nowIso}, resolution = ${resolution}
      WHERE thread_id = ${threadId} AND resolved_at IS NULL
      RETURNING id
    `;
    if (resolved.length > 0) yield* notifyChanged;
  });

  const resolveByUserMessage = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly createdAt: string;
  }) {
    const resolvedAt = yield* nowIso;
    const card = parseDecisionCardMessageId(input.messageId);
    // A card's message answers one request. Anything else the user writes in the thread
    // answers every request raised before it; a message already queued when a request was
    // raised does not, though the server may project it again later.
    const resolved =
      card === null
        ? yield* sql<{ readonly id: string }>`
            UPDATE xingye_decision_requests
            SET resolved_at = ${resolvedAt}, resolution = 'user_message',
              resolved_by_message_id = ${input.messageId}
            WHERE thread_id = ${input.threadId}
              AND resolved_at IS NULL
              AND created_at <= ${input.createdAt}
            RETURNING id
          `
        : yield* sql<{ readonly id: string }>`
            UPDATE xingye_decision_requests
            SET resolved_at = ${resolvedAt},
              resolution = ${card.action === "accept" ? "accepted" : "replied"},
              resolved_by_message_id = ${input.messageId}
            WHERE id = ${card.requestId}
              AND thread_id = ${input.threadId}
              AND resolved_at IS NULL
            RETURNING id
          `;
    if (resolved.length > 0) yield* notifyChanged;
  });

  const handle: DecisionRequests["Service"]["handle"] = (event) => {
    switch (event.type) {
      case "message.updated": {
        const message = event.payload;
        if (
          message.role !== "user" ||
          message.createdBy !== "user" ||
          message.scheduledTaskId !== undefined ||
          message.streaming ||
          idleCompactionOf(message) !== undefined
        ) {
          return Effect.void;
        }
        return resolveByUserMessage({
          threadId: message.threadId,
          messageId: message.id,
          createdAt: DateTime.formatIso(message.createdAt),
        }).pipe(Effect.ignoreCause({ log: true }));
      }
      case "thread.archived":
        return resolveByThread(event.threadId, "thread_archived").pipe(
          Effect.ignoreCause({ log: true }),
        );
      case "thread.settled":
        return resolveByThread(event.threadId, "thread_settled").pipe(
          Effect.ignoreCause({ log: true }),
        );
      case "thread.deleted":
        return resolveByThread(event.threadId, "thread_deleted").pipe(
          Effect.ignoreCause({ log: true }),
        );
      default:
        return Effect.void;
    }
  };

  // The event stream is live only, so what happened while the server was down is read back
  // from the projections once, by the same rules as `handle`.
  const reconcile = Effect.gen(function* () {
    const resolvedAt = yield* nowIso;
    const changed = yield* sql.withTransaction(
      Effect.gen(function* () {
        const byThread = yield* sql<{ readonly id: string }>`
          UPDATE xingye_decision_requests AS request
          SET resolved_at = ${resolvedAt},
            resolution = COALESCE(
              (
                SELECT CASE
                  WHEN thread.deleted_at IS NOT NULL THEN 'thread_deleted'
                  WHEN thread.archived_at IS NOT NULL THEN 'thread_archived'
                  ELSE 'thread_settled'
                END
                FROM orchestration_v2_projection_threads thread
                WHERE thread.thread_id = request.thread_id
              ),
              'thread_deleted'
            )
          WHERE request.resolved_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_threads thread
              WHERE thread.thread_id = request.thread_id
                AND thread.deleted_at IS NULL
                AND thread.archived_at IS NULL
                AND json_extract(thread.payload_json, '$.settledOverride') IS NOT 'settled'
            )
          RETURNING id
        `;
        // Scheduled prompts can carry their creator's user identity. They never answer a card.
        const personalReply = sql`
          message.thread_id = request.thread_id
          AND message.created_at >= request.created_at
          AND message.role = 'user' AND message.streaming = 0
          AND json_extract(message.payload_json, '$.createdBy') = 'user'
          AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
          AND json_extract(message.payload_json, '$.idleCompaction') IS NULL
        `;
        const byCard = yield* sql<{ readonly id: string }>`
          UPDATE xingye_decision_requests AS request
          SET resolved_at = ${resolvedAt},
            resolution = CASE
              WHEN EXISTS (
                SELECT 1 FROM orchestration_v2_projection_messages message
                WHERE ${personalReply}
                  AND message.message_id LIKE 'decision-accept:' || request.id || ':%'
              ) THEN 'accepted'
              ELSE 'replied'
            END
          WHERE request.resolved_at IS NULL
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_messages message
              WHERE ${personalReply}
                AND (
                  message.message_id LIKE 'decision-accept:' || request.id || ':%'
                  OR message.message_id LIKE 'decision-reply:' || request.id || ':%'
                )
            )
          RETURNING id
        `;
        const byMessage = yield* sql<{ readonly id: string }>`
          UPDATE xingye_decision_requests AS request
          SET resolved_at = ${resolvedAt}, resolution = 'user_message'
          WHERE request.resolved_at IS NULL
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_messages message
              WHERE ${personalReply}
                AND message.message_id NOT LIKE 'decision-accept:%'
                AND message.message_id NOT LIKE 'decision-reply:%'
            )
          RETURNING id
        `;
        return byThread.length + byCard.length + byMessage.length;
      }),
    );
    if (changed > 0) yield* notifyChanged;
  }).pipe(Effect.withSpan("DecisionRequests.reconcile"));

  const start: DecisionRequests["Service"]["start"] = Effect.fn("DecisionRequests.start")(
    function* () {
      // Listen first: an event between the read-back and the subscription would be lost,
      // and resolving one twice changes nothing.
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, handle).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("decision request event stream failed", { cause }),
          ),
        ),
      );
      yield* forkParked(reconcile.pipe(Effect.ignoreCause({ log: true })));
    },
  );

  return DecisionRequests.of({
    create,
    withdraw,
    withdrawSettledElsewhere,
    listOpen,
    streamOpen: Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before the first read, so a change in between is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(listOpen),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => listOpen)),
        );
      }),
    ),
    handle,
    start,
  });
});

export const layer = Layer.effect(DecisionRequests, make);
