import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import { CenterApprovalCards } from "./CenterApprovalCards.ts";
import { DecisionRequests } from "./DecisionRequests.ts";
import * as Notifications from "./PersonalNotifications.ts";

const layerTest = (stateDir: string) =>
  Notifications.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(stateDir, stateDir),
        Layer.mock(ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("host")),
        }),
        Layer.mock(OrchestrationEventStore)({ latestApplicationSequence: Effect.succeed(1) }),
        Layer.mock(ThreadManagementService)({
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 1,
              threads: [],
              archivedThreads: [],
            }),
        }),
        Layer.mock(DecisionRequests)({ listOpen: Effect.succeed([]) }),
        Layer.mock(CenterApprovalCards)({
          current: Effect.succeed({
            cards: [],
            sync: { configured: false, failing: false, syncedAt: null },
          }),
        }),
      ),
    ),
  );

it.effect("only an active recipient can acknowledge an offered event, with a private receipt", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const directory = path.join(stateDir, "userdata", "personal-notifications");
    const file = path.join(directory, "snapshot.json");
    const id = "a".repeat(64);
    const owner = AuthSessionId.make("owner");
    const other = AuthSessionId.make("other");
    const notifications = yield* Notifications.PersonalNotifications.pipe(
      Effect.provide(layerTest(stateDir)),
    );
    assert.isNull(yield* notifications.open(owner));
    yield* fs.makeDirectory(directory, { mode: 0o700 });
    const updatedAt = yield* Clock.currentTimeMillis;
    yield* fs.writeFileString(
      file,
      JSON.stringify({
        updatedAt,
        events: [{ id, threadId: "thread", kind: "decision", title: "Review" }],
      }),
    );
    const stream = yield* notifications.open(owner);
    assert.isNotNull(stream);
    if (!stream) return;
    assert.isFalse(yield* notifications.acknowledge(owner, [id]));
    yield* stream.pipe(
      Stream.take(1),
      Stream.runForEach((snapshot) =>
        Effect.gen(function* () {
          assert.strictEqual(snapshot.events[0]?.id, id);
          assert.isFalse(yield* notifications.acknowledge(other, [id]));
          assert.isFalse(yield* notifications.acknowledge(owner, ["b".repeat(64)]));
          assert.isTrue(yield* notifications.acknowledge(owner, [id]));
          assert.isTrue(yield* notifications.acknowledge(owner, [id]));
          const receipt = path.join(directory, "acks", id);
          assert.strictEqual(yield* fs.readFileString(receipt), String(updatedAt));
          if ((yield* HostProcess.Platform) !== "win32")
            assert.strictEqual((yield* fs.stat(receipt)).mode & 0o777, 0o600);
        }),
      ),
    );
    assert.isFalse(yield* notifications.acknowledge(owner, [id]));
    yield* TestClock.adjust("36 seconds");
    assert.isNull(yield* notifications.open(owner));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
