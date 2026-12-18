// @effect-diagnostics-next-line nodeBuiltinImport:off -- Recomputes the alert id the service derives.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId, type CenterApprovalCard, EnvironmentId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import { CenterApprovalCards } from "./CenterApprovalCards.ts";
import { DecisionRequests } from "./DecisionRequests.ts";
import * as Notifications from "./PersonalNotifications.ts";

const card = (cardId: string, title: string): CenterApprovalCard => ({
  cardId,
  inboxId: 7,
  title,
  summary: "",
  options: [],
  expiresAt: "2099-01-01T00:00:00.000Z",
  createdAt: "2026-12-18T00:00:00.000Z",
});

const layerTest = (
  stateDir: string,
  center: {
    readonly cards: ReadonlyArray<CenterApprovalCard>;
    readonly refreshes?: Ref.Ref<number>;
  } = {
    cards: [],
  },
) =>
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
          current: Effect.gen(function* () {
            const read = center.refreshes === undefined ? 1 : yield* Ref.get(center.refreshes);
            return read === 0
              ? { cards: [], sync: { configured: false, failing: false, syncedAt: null } }
              : {
                  cards: center.cards,
                  sync: {
                    configured: center.cards.length > 0,
                    failing: false,
                    syncedAt: center.cards.length > 0 ? "2026-12-18T00:00:00.000Z" : null,
                  },
                };
          }),
          refresh:
            center.refreshes === undefined
              ? Effect.void
              : Ref.update(center.refreshes, (n) => n + 1),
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

it.effect("each pending center card is one approval alert that opens the inbox", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const directory = path.join(stateDir, "userdata", "personal-notifications");
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    const local = { id: "a".repeat(64), threadId: "thread", kind: "decision", title: "Review" };
    yield* fs.writeFileString(
      path.join(directory, "snapshot.json"),
      JSON.stringify({ updatedAt: yield* Clock.currentTimeMillis, events: [local] }),
    );
    // Not read yet after a restart: the stream reads the center once before its first snapshot.
    const refreshes = yield* Ref.make(0);
    const long = `${"长".repeat(94)}😀尾`;
    const notifications = yield* Notifications.PersonalNotifications.pipe(
      Effect.provide(
        layerTest(stateDir, {
          cards: [card("card-1", "测试库加列\n#4875"), card("card-2", long)],
          refreshes,
        }),
      ),
    );
    const owner = AuthSessionId.make("owner");
    const stream = yield* notifications.open(owner);
    assert.strictEqual(yield* Ref.get(refreshes), 1);
    assert.isNotNull(stream);
    if (!stream) return;
    const snapshot = yield* stream.pipe(Stream.take(1), Stream.runHead);
    assert.isTrue(snapshot._tag === "Some");
    if (snapshot._tag !== "Some") return;
    const events = snapshot.value.events;
    const id = NodeCrypto.createHash("sha256").update("center-card:card-1").digest("hex");
    assert.deepStrictEqual(events[0], {
      id,
      threadId: "center-approvals",
      kind: "approval",
      title: "中心审批：测试库加列 #4875",
    });
    // 5 + 94 units fit; the emoji's surrogate pair would end at unit 101, so it is dropped whole.
    assert.strictEqual(events[1]?.title, "中心审批：" + "长".repeat(94));
    assert.deepStrictEqual(events[2], local);
    // Read already: a second stream does not ask again.
    yield* notifications.open(owner);
    assert.strictEqual(yield* Ref.get(refreshes), 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
