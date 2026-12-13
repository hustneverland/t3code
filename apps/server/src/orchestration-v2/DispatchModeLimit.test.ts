import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  GuestMessageId,
  type OrchestrationV2ServerCommand,
  RunId,
  ScheduledTaskId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as QuietThread from "./QuietThread.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata commands"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "dispatch-mode-limit" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const supervised = { runtimeMode: "approval-required", interactionMode: "default" } as const;

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:dispatch-mode-limit"),
      title: "Before",
      modelSelection: { instanceId, model: "gpt-5" },
      ...supervised,
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

it.layer(layerTest)("DispatchModeLimit", (it) => {
  it.effect("refuses a limited command on a thread its user raised, and records nothing", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:limit-raised");
      yield* createThread(threadId);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise"),
        threadId,
        runtimeMode: "full-access",
      });
      const rename = {
        type: "thread.metadata.update",
        commandId: CommandId.make("rename"),
        threadId,
        title: "After",
      } as const;
      const refused = yield* orchestrator
        .dispatch(rename)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.equal(refused._tag, "OrchestratorThreadAboveModeLimitError");
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "Before");

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator
        .dispatch(rename)
        .pipe(Effect.provideService(DispatchModeLimit, supervised));
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "After");
    }),
  );

  it.effect("refuses to fork a source thread its user raised", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sourceThreadId = ThreadId.make("thread:limit-fork-source");
      const targetThreadId = ThreadId.make("thread:limit-fork-target");
      yield* createThread(sourceThreadId);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise-source"),
        threadId: sourceThreadId,
        runtimeMode: "full-access",
      });
      const fork = {
        type: "thread.fork",
        commandId: CommandId.make("fork"),
        sourceThreadId,
        targetThreadId,
        sourcePoint: { type: "latest_stable" },
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const refused = yield* orchestrator
        .dispatch(fork)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.ok(refused._tag === "OrchestratorThreadAboveModeLimitError");
      assert.equal(refused.threadId, sourceThreadId);
      assert.isNull(yield* projections.getThreadShell(targetThreadId));

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower-source"),
        threadId: sourceThreadId,
        runtimeMode: "approval-required",
      });
      const retried = yield* orchestrator
        .dispatch(fork)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.equal(retried._tag, "OrchestratorDispatchError");
    }),
  );
});

const layerPolicyDatabase = SqlitePersistence.layerMemory;
const layerWithCeiling = Layer.mergeAll(
  layerPolicyDatabase,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerPolicyDatabase),
  ),
  ProviderReplayHarness.layerWithRegistry(
    { name: "runtime-mode-ceiling" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerPolicyDatabase,
      runEffectWorker: false,
      managedPolicy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { maxRuntimeMode: "auto-accept-edits" },
      },
    },
  ),
);

const sendMessage = (threadId: ThreadId, id: string) => ({
  type: "message.dispatch" as const,
  commandId: CommandId.make(`send:${id}`),
  threadId,
  messageId: MessageId.make(`message:${id}`),
  text: id,
  attachments: [],
  dispatchMode: { type: "start_immediately" as const },
  createdBy: "user" as const,
  creationSource: "web" as const,
});

/** A thread that ran in full access before the policy arrived, as an import or an older build leaves it. */
const raiseBehindPolicy = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    yield* createThread(threadId);
    const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:raise-behind-policy:${threadId}`),
          type: "thread.runtime-mode-updated",
          threadId,
          occurredAt: yield* DateTime.now,
          payload: { ...thread, runtimeMode: "full-access" },
        },
      ],
    });
  });

it.layer(layerWithCeiling)("runtime mode ceiling", (it) => {
  it.effect("refuses the user's own thread and mode changes above the ceiling", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-user");
      const create = {
        type: "thread.create",
        commandId: CommandId.make("create:ceiling-user:full"),
        threadId,
        projectId: ProjectId.make("project:dispatch-mode-limit"),
        title: "Full",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      } as const;
      const refusedCreate = yield* orchestrator.dispatch(create).pipe(Effect.flip);
      assert.ok(refusedCreate._tag === "OrchestratorRuntimeModeAboveCeilingError");
      assert.equal(refusedCreate.refused, "mode");
      assert.equal(refusedCreate.message, "Example Corp limits threads to Auto-accept edits.");
      assert.isNull(yield* projections.getThreadShell(threadId));

      yield* createThread(threadId);
      const raise = yield* orchestrator
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("raise:ceiling-user"),
          threadId,
          runtimeMode: "auto",
        })
        .pipe(Effect.flip);
      assert.equal(raise._tag, "OrchestratorRuntimeModeAboveCeilingError");
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise-to-ceiling:ceiling-user"),
        threadId,
        runtimeMode: "auto-accept-edits",
      });
      assert.equal((yield* projections.getThreadShell(threadId))?.runtimeMode, "auto-accept-edits");
    }),
  );

  it.effect("narrows an MCP caller's limit to the ceiling inside the lock", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-mcp");
      yield* createThread(threadId);
      const fullAccessCaller = { runtimeMode: "full-access", interactionMode: "default" } as const;
      const raise = yield* orchestrator
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("raise:ceiling-mcp"),
          threadId,
          runtimeMode: "full-access",
        })
        .pipe(Effect.provideService(DispatchModeLimit, fullAccessCaller), Effect.flip);
      assert.equal(raise._tag, "OrchestratorRuntimeModeAboveCeilingError");

      const raisedThreadId = ThreadId.make("thread:ceiling-mcp-raised");
      yield* raiseBehindPolicy(raisedThreadId);
      const rename = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("rename:ceiling-mcp"),
          threadId: raisedThreadId,
          title: "After",
        })
        .pipe(Effect.provideService(DispatchModeLimit, fullAccessCaller), Effect.flip);
      assert.equal(rename._tag, "OrchestratorThreadAboveModeLimitError");
      assert.equal((yield* projections.getThreadShell(raisedThreadId))?.title, "Before");
    }),
  );

  it.effect("refuses turns on a thread above the ceiling until its mode is lowered", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-raised");
      yield* raiseBehindPolicy(threadId);

      const refused = yield* orchestrator
        .dispatch(sendMessage(threadId, "first"))
        .pipe(Effect.flip);
      assert.ok(refused._tag === "OrchestratorRuntimeModeAboveCeilingError");
      assert.equal(refused.refused, "turn");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      assert.lengthOf((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs, 0);

      // The user's own housekeeping and the way back down stay open.
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename:ceiling-raised"),
        threadId,
        title: "After",
      });
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower:ceiling-raised"),
        threadId,
        runtimeMode: "approval-required",
      });
      // Refusals record no receipt, so the same command goes through once the mode is lowered.
      yield* orchestrator.dispatch(sendMessage(threadId, "first"));
      assert.lengthOf((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs, 1);
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "After");
    }),
  );

  it.effect("starts a queue that waited above the ceiling once the mode is lowered", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:ceiling-queue");
      yield* createThread(threadId);
      yield* orchestrator.dispatch(sendMessage(threadId, "running"));
      yield* orchestrator.dispatch({
        ...sendMessage(threadId, "waiting"),
        dispatchMode: { type: "queue_after_active" },
      });
      // The policy arrives with the thread above it and its first run ending.
      const { thread, runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      const [running, waiting] = runs;
      const occurredAt = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:ceiling-queue:raise"),
            type: "thread.runtime-mode-updated",
            threadId,
            occurredAt,
            payload: { ...thread, runtimeMode: "full-access" },
          },
          {
            id: EventId.make("event:ceiling-queue:complete"),
            type: "run.updated",
            threadId,
            runId: running!.id,
            providerInstanceId: running!.providerInstanceId,
            occurredAt,
            payload: { ...running!, status: "completed" },
          },
        ],
      });

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower:ceiling-queue"),
        threadId,
        runtimeMode: "approval-required",
      });
      const started = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs.find(
        (run) => run.id === waiting!.id,
      );
      assert.notEqual(started?.status, "queued");
    }),
  );
});

const quietHome = Effect.fnUntraced(function* (
  threadIds: ReadonlyArray<ThreadId>,
  receivers: ReadonlyArray<ThreadId> = [],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped();
  const dir = path.join(home, ".local", "state", "aheng");
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(
    path.join(dir, "quiet-threads.json"),
    JSON.stringify({ threadIds, receivers, schedules: ["schedule:daily"] }),
  );
  return home;
});

it.effect(
  "blocks unsolicited turns on configured threads before committing events or receipts",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:quiet");
      const other = ThreadId.make("thread:ordinary");
      const home = yield* quietHome([threadId, ThreadId.make("thread:second"), other], [other]);
      yield* Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        yield* createThread(threadId);
        yield* createThread(other);
        const message = sendMessage(threadId, "masquerading-as-web");
        const before = yield* engine.getThreadProjection(threadId);
        const mcp = {
          ...message,
          createdBy: "agent" as const,
          creationSource: "mcp" as const,
          senderThreadId: other,
        };
        const commands: OrchestrationV2ServerCommand[] = [
          message,
          mcp,
          { ...mcp, dispatchMode: { type: "steer_active", targetRunId: RunId.make("active") } },
          { ...mcp, dispatchMode: { type: "restart_active", targetRunId: RunId.make("active") } },
          { ...mcp, dispatchMode: { type: "queue_after_active" }, explicitQueue: true },
          {
            ...mcp,
            attachments: [
              {
                type: "image",
                id: ChatAttachmentId.make("file"),
                name: "test.png",
                mimeType: "image/png",
                sizeBytes: 12,
              },
            ],
          },
          { ...message, scheduledTaskId: ScheduledTaskId.make("daily") },
          { ...message, guestMessageId: GuestMessageId.make("guest") },
          {
            type: "thread.metadata.update",
            threadId,
            commandId: message.commandId,
            continuation: { messageId: message.messageId, text: "follow-up" },
          },
          {
            type: "queued-run.edit",
            threadId,
            commandId: message.commandId,
            runId: RunId.make("queued"),
            text: "changed",
          },
        ];
        for (const command of commands) {
          const denied = yield* engine.dispatch(command).pipe(Effect.flip);
          assert.equal(denied._tag, "OrchestratorCommandRejectedError");
          assert.match(userFacingDispatchErrorMessage(denied) ?? "", /not delivered/);
        }
        for (const subject of ["cli", "cli-issued-session", "mcp-client", "unknown"]) {
          const denied = yield* engine
            .dispatch(message)
            .pipe(QuietThread.fromClient({ subject }, message.commandId), Effect.flip);
          assert.equal(denied._tag, "OrchestratorCommandRejectedError");
        }
        assert.deepEqual(yield* engine.getThreadProjection(threadId), before);
        const fromDesktop = QuietThread.fromClient(
          { subject: "desktop-bootstrap" },
          message.commandId,
        );
        const sent = yield* engine.dispatch(message).pipe(fromDesktop);
        assert.isUndefined(sent.replayed);
        assert.isTrue((yield* engine.dispatch(message).pipe(fromDesktop)).replayed);
        const mobile = {
          ...sendMessage(threadId, "decision-reply:request:mobile"),
          creationSource: "mobile" as const,
          dispatchMode: { type: "queue_after_active" as const },
        };
        yield* engine
          .dispatch(mobile)
          .pipe(QuietThread.fromClient({ subject: "one-time-token" }, mobile.commandId));
        const after = yield* engine.getThreadProjection(threadId);
        assert.deepEqual(
          after.messages.map((entry) => entry.text),
          [message.text, mobile.text],
        );
        assert.equal(after.runs.at(-1)?.status, "queued");
        yield* engine.dispatch(sendMessage(other, "other"));
        assert.lengthOf((yield* engine.getThreadProjection(other)).runs, 1);
      }).pipe(Effect.provide(layerTest), Effect.provideService(HostProcess.HomeDirectory, home));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("records checks and ends a pull request watch without waking a quiet thread", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:quiet-watch");
    const home = yield* quietHome([threadId]);
    yield* Effect.gen(function* () {
      const engine = yield* Orchestrator.OrchestratorV2;
      yield* createThread(threadId);
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      yield* engine.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("quiet-watch-start"),
        threadId,
        ...key,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/7", source: "agent" },
      });
      const watchOf = engine
        .getThreadShell(threadId)
        .pipe(Effect.map((thread) => thread?.pullRequests?.[0]?.watch));
      const started = yield* watchOf;
      assert.isDefined(started);
      const recorded = { ...started, headSha: "abc123", failedChecks: ["lint"], wakes: 1 };
      for (const watch of [recorded, null]) {
        const summary = watch === null ? "Closed" : "Checks failed";
        yield* engine.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("quiet-watch:" + summary),
          threadId,
          ...key,
          startedAt: started.startedAt,
          watch,
          wake: {
            messageId: MessageId.make("quiet-watch:" + summary),
            text: summary,
            notification: { source: { kind: "monitor" }, outcome: "updated", summary },
          },
        });
        assert.deepEqual(yield* watchOf, watch ?? undefined);
      }
      const projection = yield* engine.getThreadProjection(threadId);
      assert.deepEqual(projection.messages, []);
      assert.deepEqual(projection.runs, []);
    }).pipe(Effect.provide(layerTest), Effect.provideService(HostProcess.HomeDirectory, home));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps on-return compaction before the owner's follow-up across queue recovery", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:quiet-on-return");
    const home = yield* quietHome([threadId]);
    yield* Effect.gen(function* () {
      const engine = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      yield* createThread(threadId);
      const compact = {
        ...sendMessage(threadId, "compact-web"),
        text: "/compact",
        idleCompaction: "onReturn" as const,
      };
      const desktop = QuietThread.fromClient({ subject: "desktop-bootstrap" }, compact.commandId);
      const invalid: OrchestrationV2ServerCommand[] = [
        { ...compact, idleCompaction: "beforeCacheExpires" },
        { ...compact, text: "unsolicited" },
        { ...compact, createdBy: "agent" },
        { ...compact, creationSource: "server" },
        { ...compact, senderThreadId: ThreadId.make("sender") },
        {
          ...compact,
          attachments: [
            {
              type: "image",
              id: ChatAttachmentId.make("quiet-compact-file"),
              name: "test.png",
              mimeType: "image/png",
              sizeBytes: 4,
            },
          ],
        },
      ];
      for (const command of invalid) {
        const denied = yield* engine.dispatch(command).pipe(desktop, Effect.flip);
        assert.equal(denied._tag, "OrchestratorCommandRejectedError");
      }
      const external = yield* engine.dispatch(compact).pipe(Effect.flip);
      assert.equal(external._tag, "OrchestratorCommandRejectedError");
      yield* engine.dispatch(compact).pipe(desktop);
      for (const id of ["compact-mobile", "body"]) {
        const command = {
          ...sendMessage(threadId, id),
          creationSource: "mobile" as const,
          dispatchMode: { type: "queue_after_active" as const },
          ...(id === "compact-mobile"
            ? { text: "/compact", idleCompaction: "onReturn" as const }
            : {}),
        };
        yield* engine
          .dispatch(command)
          .pipe(QuietThread.fromClient({ subject: "one-time-token" }, command.commandId));
      }
      const before = yield* engine.getThreadProjection(threadId);
      assert.deepEqual(
        before.runs.map((run) => run.status),
        ["starting", "queued", "queued"],
      );
      const mobile = before.messages.find((message) => message.id === "message:compact-mobile")!;
      assert.equal(mobile.idleCompaction, "onReturn");
      assert.isFalse(QuietThread.storedInput({ ...mobile, idleCompaction: "beforeCacheExpires" }));
      assert.isFalse(QuietThread.storedInput({ ...mobile, creationSource: "server" }));
      for (const id of ["compact-web", "compact-mobile"]) {
        const active = (yield* engine.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "starting",
        )!;
        assert.equal(active.userMessageId, MessageId.make(`message:${id}`));
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`quiet-compact-completed:${id}`),
              type: "run.updated",
              threadId,
              runId: active.id,
              occurredAt: now,
              payload: { ...active, status: "completed", completedAt: now },
            },
          ],
        });
        yield* engine.resumeQueuedRuns;
      }
      const after = yield* engine.getThreadProjection(threadId);
      assert.deepEqual(
        after.runs.map((run) => run.status),
        ["completed", "completed", "starting"],
      );
      assert.deepEqual(
        after.runs.map(
          (run) => after.messages.find((message) => message.id === run.userMessageId)?.text,
        ),
        ["/compact", "/compact", "body"],
      );
    }).pipe(Effect.provide(layerTest), Effect.provideService(HostProcess.HomeDirectory, home));
  }).pipe(Effect.provide(NodeServices.layer)),
);
