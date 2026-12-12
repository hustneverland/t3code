import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { backfillUserChainRuns } from "../persistence/XingyeUserChainRuns.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerTest = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const providerInstanceId = modelSelection.instanceId;

const threadId = ThreadId.make("thread:user-chain");
const START = DateTime.makeUnsafe("2026-12-11T05:00:00.000Z");
const at = (seconds: number) => DateTime.add(START, { seconds });

const createThread = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.apply({
    id: EventId.make("event:user-chain:thread"),
    type: "thread.created",
    threadId,
    occurredAt: START,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:user-chain"),
      title: "User chain",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: START,
      updatedAt: START,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
});

interface RunScript {
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly completedAt: DateTime.Utc;
  readonly prompt: {
    readonly createdBy: "user" | "agent";
    readonly creationSource: "web" | "mcp" | "server";
    readonly delegatedCompletionOf?: RunId;
    readonly scheduledTaskId?: ScheduledTaskId;
  };
  readonly status?: "completed" | "failed" | "cancelled" | "interrupted";
}

const runIdOf = (ordinal: number) => RunId.make(`run:user-chain:${ordinal}`);

/** A run the way the orchestrator commits it: the run row, then its prompt, then its end. */
const playRun = Effect.fnUntraced(function* (script: RunScript) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const runId = runIdOf(script.ordinal);
  const messageId = MessageId.make(`message:user-chain:${script.ordinal}`);
  const rootNodeId = NodeId.make(`node:user-chain:${script.ordinal}`);
  const run = {
    id: runId,
    threadId,
    ordinal: script.ordinal,
    providerInstanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: null,
    requestedAt: script.startedAt,
    startedAt: script.startedAt,
    checkpointId: null,
    contextHandoffId: null,
  };
  const base = { threadId, runId, nodeId: rootNodeId, driver, providerInstanceId };
  yield* store.apply({
    ...base,
    id: EventId.make(`event:user-chain:${script.ordinal}:created`),
    type: "run.created",
    occurredAt: script.startedAt,
    payload: { ...run, status: "running", completedAt: null },
  });
  yield* store.apply({
    ...base,
    id: EventId.make(`event:user-chain:${script.ordinal}:prompt`),
    type: "message.updated",
    occurredAt: script.startedAt,
    payload: {
      createdBy: script.prompt.createdBy,
      creationSource: script.prompt.creationSource,
      ...(script.prompt.scheduledTaskId === undefined
        ? {}
        : { scheduledTaskId: script.prompt.scheduledTaskId }),
      id: messageId,
      threadId,
      runId,
      nodeId: rootNodeId,
      role: "user",
      text: "Prompt",
      attachments: [],
      streaming: false,
      createdAt: script.startedAt,
      updatedAt: script.startedAt,
      ...(script.prompt.delegatedCompletionOf === undefined
        ? {}
        : {
            delegatedCompletion: {
              parentRunId: script.prompt.delegatedCompletionOf,
              generation: 1,
              taskIds: [],
            },
          }),
    },
  });
  yield* store.apply({
    ...base,
    id: EventId.make(`event:user-chain:${script.ordinal}:ended`),
    type: "run.updated",
    occurredAt: script.completedAt,
    payload: { ...run, status: script.status ?? "completed", completedAt: script.completedAt },
  });
  return run;
});

const readShell = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const single = yield* store.getThreadShell(threadId);
  const listed = (yield* store.getShellSnapshot()).threads.find((row) => row.id === threadId);
  // The list and the single read share one query; both must carry the same facts.
  assert.deepStrictEqual(listed?.userChainCompletedAt, single?.userChainCompletedAt);
  assert.strictEqual(listed?.latestRunInUserChain, single?.latestRunInUserChain);
  assert.deepStrictEqual(listed?.userChainFailedAt, single?.userChainFailedAt);
  return {
    userChainCompletedAt: single?.userChainCompletedAt ?? null,
    latestRunInUserChain: single?.latestRunInUserChain,
  };
});

it.layer(layerTest)("user chain shell facts", (it) => {
  it.effect("reports when the user's own chain last completed, across agent-started runs", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.deepStrictEqual(yield* readShell, {
        userChainCompletedAt: null,
        latestRunInUserChain: false,
      });

      // The user asks; the answer hands work to a delegated task.
      yield* playRun({
        ordinal: 1,
        startedAt: at(0),
        completedAt: at(30),
        prompt: { createdBy: "user", creationSource: "web" },
      });
      assert.deepStrictEqual(yield* readShell, {
        userChainCompletedAt: at(30),
        latestRunInUserChain: true,
      });

      // Another thread's agent wakes this one: not the user's chain, so the time stays.
      yield* playRun({
        ordinal: 2,
        startedAt: at(60),
        completedAt: at(90),
        prompt: { createdBy: "agent", creationSource: "mcp" },
      });
      assert.deepStrictEqual(yield* readShell, {
        userChainCompletedAt: at(30),
        latestRunInUserChain: false,
      });

      // The delegated task reports back and the server starts the closing run.
      yield* playRun({
        ordinal: 3,
        startedAt: at(120),
        completedAt: at(150),
        prompt: { createdBy: "agent", creationSource: "server", delegatedCompletionOf: runIdOf(1) },
      });
      assert.deepStrictEqual(yield* readShell, {
        userChainCompletedAt: at(150),
        latestRunInUserChain: true,
      });

      // A failed run of the user's chain is a problem, not an answer.
      yield* playRun({
        ordinal: 4,
        startedAt: at(180),
        completedAt: at(200),
        prompt: { createdBy: "user", creationSource: "web" },
        status: "failed",
      });
      assert.deepStrictEqual(yield* readShell, {
        userChainCompletedAt: null,
        latestRunInUserChain: true,
      });
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* playRun({
        ordinal: 5,
        startedAt: at(210),
        completedAt: at(220),
        prompt: { createdBy: "agent", creationSource: "mcp" },
      });
      assert.deepStrictEqual(yield* readShell, {
        userChainCompletedAt: null,
        latestRunInUserChain: false,
      });
      assert.deepStrictEqual((yield* store.getThreadShell(threadId))?.userChainFailedAt, at(200));
      for (const [ordinal, status] of [
        [6, "cancelled"],
        [7, "completed"],
        [8, "interrupted"],
      ] as const) {
        yield* playRun({
          ordinal,
          status,
          startedAt: at(ordinal * 60),
          completedAt: at(ordinal * 60 + 30),
          prompt: { createdBy: "user", creationSource: "web" },
        });
        assert.deepStrictEqual((yield* store.getThreadShell(threadId))?.userChainFailedAt, null);
        assert.deepStrictEqual(
          (yield* readShell).userChainCompletedAt,
          status === "completed" ? at(450) : null,
        );
      }
    }),
  );
});

it.effect("uses the owner of the usage-limit failure that replaces the queued presentation", () =>
  Effect.gen(function* () {
    yield* createThread;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const failed = yield* playRun({
      ordinal: 1,
      status: "failed",
      startedAt: at(0),
      completedAt: at(30),
      prompt: { createdBy: "user", creationSource: "web" },
    });
    yield* store.apply({
      id: EventId.make("event:limit"),
      type: "turn-item.updated",
      threadId,
      occurredAt: at(30),
      payload: {
        id: TurnItemId.make("limit:error"),
        threadId,
        runId: failed.id,
        nodeId: failed.rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "failed",
        title: "Limit",
        startedAt: at(0),
        completedAt: at(30),
        updatedAt: at(30),
        type: "error",
        failure: {
          class: "usage_limit",
          message: "Plan limit reached.",
          code: "limit",
          retryable: null,
        },
      },
    });
    yield* store.apply({
      id: EventId.make("event:queue"),
      type: "run.created",
      threadId,
      occurredAt: at(31),
      payload: {
        ...failed,
        id: runIdOf(2),
        ordinal: 2,
        userMessageId: MessageId.make("message:queued"),
        rootNodeId: NodeId.make("node:queued"),
        status: "queued",
        startedAt: null,
        completedAt: null,
      },
    });
    assert.strictEqual((yield* store.getThreadShell(threadId))?.latestRunId, failed.id);
    assert.isTrue((yield* readShell).latestRunInUserChain);
    yield* store.apply({
      id: EventId.make("event:cancelled-before-start"),
      type: "run.updated",
      threadId,
      occurredAt: at(32),
      payload: {
        ...failed,
        id: runIdOf(2),
        ordinal: 2,
        userMessageId: MessageId.make("message:queued"),
        rootNodeId: NodeId.make("node:queued"),
        status: "cancelled",
        startedAt: null,
        completedAt: at(32),
        manualContinuationOfRunId: failed.id,
      },
    });
    assert.deepStrictEqual((yield* store.getThreadShell(threadId))?.userChainFailedAt, at(30));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reconciles a mid-run delivery and moved message with a fresh replay on disk", () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const database = SqlitePersistence.layerFromPath(`${directory}/inbox.sqlite`);
    const layer = ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provideMerge(database),
    );
    const read = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql`SELECT * FROM xingye_user_chain_runs ORDER BY run_id`;
      return rows.map((row) => ({ ...row }));
    });
    const before = yield* Effect.gen(function* () {
      yield* createThread;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const user = { createdBy: "user", creationSource: "web" } as const;
      const auto = { createdBy: "agent", creationSource: "server" } as const;
      const first = yield* playRun({
        ordinal: 1,
        startedAt: at(0),
        completedAt: at(10),
        prompt: user,
      });
      const second = yield* playRun({
        ordinal: 2,
        startedAt: at(20),
        completedAt: at(30),
        prompt: { ...user, scheduledTaskId: ScheduledTaskId.make("scheduled") },
      });
      assert.deepStrictEqual(yield* readShell, {
        userChainCompletedAt: at(10),
        latestRunInUserChain: false,
      });
      const projection = yield* store.getThreadProjection(threadId);
      for (const shell of [
        yield* store.getThreadShell(threadId),
        ProjectionStore.threadShellFromProjection(projection),
      ]) {
        assert.deepStrictEqual(shell?.latestUserAuthoredMessageAt, at(0));
      }
      yield* playRun({
        ordinal: 3,
        startedAt: at(40),
        completedAt: at(50),
        prompt: { ...auto, delegatedCompletionOf: second.id },
      });
      const steer = Effect.fnUntraced(function* (id: string, runId: RunId | null, parent?: RunId) {
        yield* store.apply({
          id: EventId.make(`event:${id}:${runId}`),
          type: "message.updated",
          threadId,
          occurredAt: at(25),
          payload: {
            ...(parent ? auto : user),
            id: MessageId.make(id),
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text: "Steer",
            attachments: [],
            streaming: false,
            createdAt: at(25),
            updatedAt: at(25),
            ...(parent
              ? { delegatedCompletion: { parentRunId: parent, generation: 1, taskIds: [] } }
              : {}),
          },
        });
      });
      yield* steer("delivery", second.id, first.id);
      yield* steer("other", second.id, runIdOf(3));
      assert.deepStrictEqual(
        (yield* read).map((row) => row.root_run_id),
        [first.id, first.id, first.id],
      );
      yield* steer("person", second.id);
      assert.deepStrictEqual(
        (yield* read).map((row) => row.root_run_id),
        [first.id, second.id, second.id],
      );
      yield* steer("person", first.id);
      assert.deepStrictEqual(
        (yield* read).map((row) => row.asked_at),
        Array(3).fill(DateTime.formatIso(at(25))),
      );
      yield* steer("person", null);
      assert.deepStrictEqual(
        (yield* read).map((row) => row.asked_at),
        Array(3).fill(DateTime.formatIso(at(0))),
      );
      yield* steer("delivery", null, first.id);
      assert.deepStrictEqual(
        (yield* read).map((row) => row.run_id),
        [first.id],
      );
      yield* steer("restored", second.id, first.id);
      assert.deepStrictEqual((yield* readShell).userChainCompletedAt, at(50));
      return yield* read;
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(yield* read, before);
      assert.strictEqual(yield* backfillUserChainRuns(sql), 3);
      assert.deepStrictEqual(yield* read, before);
      assert.deepStrictEqual((yield* readShell).userChainCompletedAt, at(50));
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
