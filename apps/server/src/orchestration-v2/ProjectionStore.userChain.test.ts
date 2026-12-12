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
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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
  };
  readonly status?: "completed" | "failed";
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
});

const readShell = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const single = yield* store.getThreadShell(threadId);
  const listed = (yield* store.getShellSnapshot()).threads.find((row) => row.id === threadId);
  // The list and the single read share one query; both must carry the same facts.
  assert.deepStrictEqual(listed?.userChainCompletedAt, single?.userChainCompletedAt);
  assert.strictEqual(listed?.latestRunInUserChain, single?.latestRunInUserChain);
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
        userChainCompletedAt: at(150),
        latestRunInUserChain: true,
      });
    }),
  );
});
