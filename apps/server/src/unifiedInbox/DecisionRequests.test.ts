import { assert, describe, it } from "@effect/vitest";
import {
  type DecisionRequest,
  DecisionRequestId,
  EventId,
  MessageId,
  ScheduledTaskId,
  type OrchestrationV2DomainEvent,
  ThreadId,
  decisionCardMessageId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DecisionRequests from "./DecisionRequests.ts";

const layerTest = DecisionRequests.layer.pipe(
  Layer.provide(Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never })),
  Layer.provide(NodeCrypto.layerSecureRandom),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const OWNER = ThreadId.make("thread-owner");
const OTHER = ThreadId.make("thread-other");
const SUBAGENT = ThreadId.make("thread-subagent");

const insertThread = Effect.fnUntraced(function* (
  threadId: ThreadId,
  lineage: Record<string, unknown> = { relationshipToParent: null, rootThreadId: threadId },
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    )
    VALUES (
      ${threadId}, 'project-1', 'Thread', 'codex', 'full-access', 'default',
      '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z',
      ${JSON.stringify({ lineage, settledOverride: null })}
    )
  `;
});

const ask = (overrides: Partial<DecisionRequests.DecisionRequestCreateInput> = {}) =>
  Effect.gen(function* () {
    const requests = yield* DecisionRequests.DecisionRequests;
    return yield* requests.create({
      threadId: OWNER,
      title: "Resend the corrected reports to the customer?",
      reason: "Sending to a customer needs the owner.",
      category: "external_send",
      recommendation: "Wait for the code fix, then resend.",
      options: ["Wait, then resend", "Resend now"],
      ...overrides,
    });
  });

const openIds = Effect.gen(function* () {
  const requests = yield* DecisionRequests.DecisionRequests;
  return (yield* requests.listOpen).map((request) => request.id);
});

const storedResolution = Effect.fnUntraced(function* (id: DecisionRequestId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly resolution: string | null;
    readonly resolved_at: string | null;
    readonly resolved_by_message_id: string | null;
  }>`
    SELECT resolution, resolved_at, resolved_by_message_id
    FROM xingye_decision_requests WHERE id = ${id}
  `;
  return rows[0];
});

let eventCount = 0;
const userMessage = (input: {
  readonly threadId?: ThreadId;
  readonly id?: string;
  readonly createdBy?: "user" | "agent";
  readonly createdAt?: DateTime.Utc;
  readonly text?: string;
  readonly idleCompaction?: "onReturn";
  readonly scheduledTaskId?: ScheduledTaskId;
}): Effect.Effect<OrchestrationV2DomainEvent> =>
  Effect.gen(function* () {
    const now = input.createdAt ?? (yield* DateTime.now);
    const threadId = input.threadId ?? OWNER;
    eventCount += 1;
    return {
      id: EventId.make(`event-${eventCount}`),
      type: "message.updated",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: input.createdBy ?? "user",
        creationSource: "web",
        id: MessageId.make(input.id ?? `message-${eventCount}`),
        threadId,
        runId: null,
        nodeId: null,
        role: "user",
        text: input.text ?? "Go ahead.",
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
        ...(input.idleCompaction === undefined ? {} : { idleCompaction: input.idleCompaction }),
        scheduledTaskId: input.scheduledTaskId,
      },
    } satisfies OrchestrationV2DomainEvent;
  });

const handle = (event: Effect.Effect<OrchestrationV2DomainEvent>) =>
  Effect.gen(function* () {
    const requests = yield* DecisionRequests.DecisionRequests;
    yield* requests.handle(yield* event);
  });

const threadEvent = (type: "thread.archived" | "thread.settled" | "thread.deleted") =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    eventCount += 1;
    // Only the event's type and thread decide the resolution.
    return {
      id: EventId.make(`event-${eventCount}`),
      type,
      threadId: OWNER,
      occurredAt: now,
      payload: {},
    } as unknown as OrchestrationV2DomainEvent;
  });

describe("DecisionRequests", () => {
  it.layer(layerTest)("raising and withdrawing", (it) => {
    it.effect("stores a request under the thread that raised it", () =>
      Effect.gen(function* () {
        yield* insertThread(OWNER);
        const request = yield* ask({
          externalRef: " center:inbox:3868 ",
          deadlineAt: "2026-12-12T12:00:00+08:00",
        });
        assert.match(request.id, /^dr-[0-9a-f-]{36}$/);
        assert.deepStrictEqual(
          {
            threadId: request.threadId,
            raisedByThreadId: request.raisedByThreadId,
            category: request.category,
            options: request.options,
            externalRef: request.externalRef,
            deadlineAt: request.deadlineAt,
          },
          {
            threadId: OWNER,
            raisedByThreadId: OWNER,
            category: "external_send",
            options: ["Wait, then resend", "Resend now"],
            externalRef: "center:inbox:3868",
            deadlineAt: "2026-12-12T04:00:00.000Z",
          },
        );
        assert.deepStrictEqual(yield* openIds, [request.id]);
      }),
    );

    it.effect("returns the open request again when the same question is asked twice", () =>
      Effect.gen(function* () {
        const first = yield* ask({ title: "Retried question" });
        const second = yield* ask({ title: "Retried question" });
        assert.strictEqual(second.id, first.id);
        const different = yield* ask({ title: "A separate question" });
        assert.notStrictEqual(different.id, first.id);
      }),
    );

    it.effect("routes nested subagents to the visible fork that dispatched them", () =>
      Effect.gen(function* () {
        const fork = ThreadId.make("thread-fork");
        const child = ThreadId.make("thread-child");
        yield* insertThread(fork, {
          relationshipToParent: "fork",
          parentThreadId: OWNER,
          rootThreadId: OWNER,
        });
        yield* insertThread(child, {
          relationshipToParent: "subagent",
          parentThreadId: fork,
          rootThreadId: OWNER,
        });
        yield* insertThread(SUBAGENT, {
          relationshipToParent: "subagent",
          parentThreadId: child,
          rootThreadId: OWNER,
        });
        const request = yield* ask({ threadId: SUBAGENT, title: "From the subagent" });
        assert.strictEqual(request.threadId, fork);
        assert.strictEqual(request.raisedByThreadId, SUBAGENT);
        yield* handle(userMessage({ threadId: OWNER }));
        assert.isNull((yield* storedResolution(request.id))?.resolution);
        yield* handle(userMessage({ threadId: fork }));
        assert.strictEqual((yield* storedResolution(request.id))?.resolution, "user_message");
      }),
    );

    it.effect("refuses to send a request to a distant root when the parent chain is broken", () =>
      Effect.gen(function* () {
        const orphan = ThreadId.make("orphan");
        const cycle = ThreadId.make("cycle");
        for (const threadId of [orphan, cycle]) {
          yield* insertThread(threadId, {
            relationshipToParent: "subagent",
            parentThreadId: threadId === orphan ? "missing" : cycle,
            rootThreadId: OWNER,
          });
          const error = yield* Effect.flip(ask({ threadId }));
          assert.strictEqual(error._tag, "DecisionRequestThreadNotFoundError");
        }
      }),
    );

    it.effect("rejects a request with one option, a bad deadline, or no thread", () =>
      Effect.gen(function* () {
        const oneOption = yield* Effect.flip(ask({ title: "One", options: ["Only", " Only "] }));
        assert.strictEqual(oneOption._tag, "DecisionRequestInvalidError");
        const badDeadline = yield* Effect.flip(ask({ title: "Late", deadlineAt: "tomorrow-ish" }));
        assert.deepStrictEqual(
          [badDeadline._tag, "problem" in badDeadline ? badDeadline.problem : null],
          ["DecisionRequestInvalidError", "deadline"],
        );
        const noThread = yield* Effect.flip(ask({ threadId: ThreadId.make("thread-missing") }));
        assert.strictEqual(noThread._tag, "DecisionRequestThreadNotFoundError");
      }),
    );

    it.effect("lets only the raising thread or its home thread withdraw", () =>
      Effect.gen(function* () {
        const requests = yield* DecisionRequests.DecisionRequests;
        yield* insertThread(OTHER);
        const request = yield* ask({ title: "To withdraw" });
        const stranger = yield* Effect.flip(requests.withdraw({ id: request.id, threadId: OTHER }));
        assert.strictEqual(stranger._tag, "DecisionRequestNotOpenError");
        yield* requests.withdraw({ id: request.id, threadId: OWNER });
        assert.strictEqual((yield* storedResolution(request.id))?.resolution, "withdrawn");
        assert.notInclude(yield* openIds, request.id);
        const again = yield* Effect.flip(requests.withdraw({ id: request.id, threadId: OWNER }));
        assert.strictEqual(again._tag, "DecisionRequestNotOpenError");
      }),
    );

    it.effect("stops a thread that keeps asking at ten open requests", () =>
      Effect.gen(function* () {
        const requests = yield* DecisionRequests.DecisionRequests;
        yield* insertThread(ThreadId.make("thread-loop"));
        const loop = ThreadId.make("thread-loop");
        for (let index = 0; index < 10; index += 1) {
          yield* ask({ threadId: loop, title: `Question ${index}` });
        }
        const eleventh = yield* Effect.flip(ask({ threadId: loop, title: "Question 10" }));
        assert.deepStrictEqual(
          [eleventh._tag, "problem" in eleventh ? eleventh.problem : null],
          ["DecisionRequestInvalidError", "too_many_open"],
        );
        const open = (yield* requests.listOpen).filter((request) => request.threadId === loop);
        assert.strictEqual(open.length, 10);
      }),
    );
  });

  it.layer(layerTest)("resolving", (it) => {
    it.effect("resolves every open request of the thread when the user writes in it", () =>
      Effect.gen(function* () {
        yield* insertThread(OWNER);
        yield* insertThread(OTHER);
        const first = yield* ask({ title: "First" });
        const second = yield* ask({ title: "Second" });
        const elsewhere = yield* ask({ threadId: OTHER, title: "Elsewhere" });

        // An agent's message, a compaction sent for the user, and a streaming draft ask nothing.
        yield* handle(userMessage({ createdBy: "agent" }));
        yield* handle(userMessage({ scheduledTaskId: ScheduledTaskId.make("daily") }));
        yield* handle(userMessage({ text: "/compact", idleCompaction: "onReturn" }));
        assert.sameMembers(yield* openIds, [first.id, second.id, elsewhere.id]);

        yield* handle(userMessage({ id: "message-user-1" }));
        assert.deepStrictEqual(yield* openIds, [elsewhere.id]);
        const stored = yield* storedResolution(first.id);
        assert.strictEqual(stored?.resolution, "user_message");
        assert.strictEqual(stored?.resolved_by_message_id, "message-user-1");
        assert.isNotNull(stored?.resolved_at);
      }),
    );

    it.effect("leaves a request open for a message the user wrote before it was raised", () =>
      Effect.gen(function* () {
        const before = DateTime.subtract(yield* DateTime.now, { minutes: 5 });
        const request = yield* ask({ title: "Raised after the queued message" });
        yield* handle(userMessage({ createdAt: before }));
        assert.include(yield* openIds, request.id);
        yield* handle(userMessage({}));
        assert.notInclude(yield* openIds, request.id);
      }),
    );

    it.effect("resolves only the request a card's message names", () =>
      Effect.gen(function* () {
        const accepted = yield* ask({ title: "Accept me" });
        const replied = yield* ask({ title: "Reply to me" });
        const untouched = yield* ask({ title: "Still open" });

        yield* handle(userMessage({ id: decisionCardMessageId("accept", accepted.id, "nonce-1") }));
        yield* handle(userMessage({ id: decisionCardMessageId("reply", replied.id, "nonce-2") }));
        // A second tap on a resolved card must not fall through to the other requests.
        yield* handle(userMessage({ id: decisionCardMessageId("accept", accepted.id, "nonce-3") }));
        // A card message for another thread's request resolves nothing here.
        yield* handle(
          userMessage({
            threadId: OTHER,
            id: decisionCardMessageId("accept", untouched.id, "nonce-4"),
          }),
        );

        assert.strictEqual((yield* storedResolution(accepted.id))?.resolution, "accepted");
        assert.strictEqual((yield* storedResolution(replied.id))?.resolution, "replied");
        assert.include(yield* openIds, untouched.id);
      }),
    );

    it.effect.each([
      ["thread.archived", "thread_archived"],
      ["thread.settled", "thread_settled"],
      ["thread.deleted", "thread_deleted"],
    ] as const)("resolves open requests when the thread is %s", ([type, resolution]) =>
      Effect.gen(function* () {
        const request = yield* ask({ title: `Open until ${type}` });
        yield* handle(threadEvent(type));
        assert.strictEqual((yield* storedResolution(request.id))?.resolution, resolution);
        assert.notInclude(yield* openIds, request.id);
      }),
    );
  });

  it.layer(layerTest)("following changes", (it) => {
    it.effect("sends the open list again after each change", () =>
      Effect.gen(function* () {
        const requests = yield* DecisionRequests.DecisionRequests;
        yield* insertThread(OWNER);
        const seen = yield* Queue.unbounded<ReadonlyArray<DecisionRequest["title"]>>();
        const fiber = yield* requests.streamOpen.pipe(
          Stream.runForEach((open) =>
            Queue.offer(
              seen,
              open.map((request) => request.title),
            ),
          ),
          Effect.forkChild,
        );
        assert.deepStrictEqual(yield* Queue.take(seen), []);
        const request = yield* ask({ title: "Watched" });
        assert.deepStrictEqual(yield* Queue.take(seen), ["Watched"]);
        yield* requests.withdraw({ id: request.id, threadId: OWNER });
        assert.deepStrictEqual(yield* Queue.take(seen), []);
        yield* Fiber.interrupt(fiber);
      }),
    );
  });

  it.layer(layerTest)("starting after downtime", (it) => {
    it.effect("resolves what was settled while no server was running", () =>
      Effect.gen(function* () {
        const requests = yield* DecisionRequests.DecisionRequests;
        const sql = yield* SqlClient.SqlClient;
        yield* insertThread(OWNER);
        yield* insertThread(OTHER);
        const answeredThread = ThreadId.make("thread-answered");
        const cardThread = ThreadId.make("thread-card");
        const settledThread = ThreadId.make("thread-settled");
        for (const threadId of [answeredThread, cardThread, settledThread]) {
          yield* insertThread(threadId);
        }
        const open = yield* ask({ title: "Still waiting" });
        const archived = yield* ask({ threadId: OTHER, title: "Archived meanwhile" });
        const answered = yield* ask({ threadId: answeredThread, title: "Answered meanwhile" });
        const carded = yield* ask({ threadId: cardThread, title: "Accepted meanwhile" });
        const settled = yield* ask({ threadId: settledThread, title: "Settled meanwhile" });

        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET archived_at = '2026-12-12T01:00:00.000Z' WHERE thread_id = ${OTHER}
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.settledOverride', 'settled')
          WHERE thread_id = ${settledThread}
        `;
        const later = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 }));
        const insertUserMessage = (
          threadId: ThreadId,
          messageId: string,
          scheduledTaskId?: string,
        ) => sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at,
            payload_json
          )
          VALUES (
            ${messageId}, ${threadId}, NULL, NULL, 'user', 0, ${later}, ${later},
            ${JSON.stringify({ createdBy: "user", scheduledTaskId })}
          )
        `;
        yield* insertUserMessage(OWNER, "scheduled-while-down", "daily");
        yield* insertUserMessage(
          OWNER,
          decisionCardMessageId("accept", open.id, "scheduled"),
          "daily",
        );
        yield* insertUserMessage(answeredThread, "message-while-down");
        yield* insertUserMessage(
          cardThread,
          decisionCardMessageId("accept", carded.id, "nonce-down"),
        );

        const lists = yield* Queue.unbounded<number>();
        yield* requests.streamOpen.pipe(
          Stream.runForEach((list) => Queue.offer(lists, list.length)),
          Effect.forkScoped,
        );
        // Archived threads are already left out of the list; their rows are still unresolved.
        assert.strictEqual(yield* Queue.take(lists), 4);

        yield* requests.start();
        // The read-back resolves everything in one transaction and announces it once.
        assert.strictEqual(yield* Queue.take(lists), 1);

        assert.deepStrictEqual(yield* openIds, [open.id]);
        assert.strictEqual((yield* storedResolution(archived.id))?.resolution, "thread_archived");
        assert.strictEqual((yield* storedResolution(answered.id))?.resolution, "user_message");
        assert.strictEqual((yield* storedResolution(carded.id))?.resolution, "accepted");
        assert.strictEqual((yield* storedResolution(settled.id))?.resolution, "thread_settled");
      }).pipe(Effect.scoped),
    );
  });
});
