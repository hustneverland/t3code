// @effect-diagnostics-next-line nodeBuiltinImport:off -- The mock center listens on a real loopback socket.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type DecisionRequestId,
  ThreadId,
  type UnifiedInboxSnapshot,
  centerInboxId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import {
  FetchHttpClient,
  HttpClient,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CenterApprovalCards from "./CenterApprovalCards.ts";
import * as CenterDecisionSync from "./CenterDecisionSync.ts";
import * as DecisionRequests from "./DecisionRequests.ts";
import { streamSnapshots } from "./UnifiedInbox.ts";

const TOKEN = "test-token-not-a-secret";
const OWNER = ThreadId.make("thread-owner");
const START = Date.parse("2026-12-12T03:00:00.000Z");

/** A mock duty center: one pending page, and per inbox item the answer to a history read. */
interface MockCenter {
  pending: ReadonlyArray<unknown> | "down";
  readonly history: Map<number, ReadonlyArray<unknown> | "down" | { readonly raw: unknown }>;
  /** Only the method, the URL and whether the header carried the test token are kept. */
  readonly requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly sentTestToken: boolean;
  }>;
}

const mockCenter = (): MockCenter => ({ pending: [], history: new Map(), requests: [] });

const answer = (center: MockCenter, request: HttpClientRequest.HttpClientRequest): Response => {
  const params = new Map(request.urlParams.params.map(([key, value]) => [key, value]));
  if (params.get("status") === "pending") {
    return center.pending === "down"
      ? new Response("down", { status: 503 })
      : Response.json({ ok: true, items: center.pending });
  }
  const history = center.history.get(Number(params.get("inbox_id")));
  if (history === undefined) return Response.json({ ok: true, items: [] });
  if (history === "down") return new Response("down", { status: 503 });
  if ("raw" in history) return Response.json(history.raw);
  return Response.json({ ok: true, items: history });
};

const historyReads = (center: MockCenter) =>
  center.requests.filter((request) => request.url.includes("status=all"));

const layerCenter = (center: MockCenter) =>
  CenterApprovalCards.layer.pipe(
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          center.requests.push({
            method: request.method,
            url: `${request.url}?${request.urlParams.params
              .map(([key, value]) => `${String(key)}=${String(value)}`)
              .join("&")}`,
            sentTestToken: request.headers.authorization === `Bearer ${TOKEN}`,
          });
          return Effect.sync(() => HttpClientResponse.fromWeb(request, answer(center, request)));
        }),
      ),
    ),
    Layer.provide(
      Layer.succeed(HostProcess.Environment, {
        DUTY_CENTER_URL: "https://center.example.test:8443",
        DUTY_CENTER_TOKEN: TOKEN,
      }),
    ),
    Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/nonexistent-home")),
    Layer.provide(NodeServices.layer),
  );

const layerWith = <E, R>(
  centerLayer: Layer.Layer<CenterApprovalCards.CenterApprovalCards>,
  sqlite: Layer.Layer<SqlClient.SqlClient, E, R>,
) =>
  CenterDecisionSync.layer.pipe(
    Layer.provideMerge(
      Layer.merge(
        DecisionRequests.layer.pipe(
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.never }),
          ),
          Layer.provide(NodeCrypto.layerSecureRandom),
        ),
        centerLayer,
      ),
    ),
    Layer.provideMerge(sqlite),
  );

const layerFor = (center: MockCenter) =>
  layerWith(layerCenter(center), SqlitePersistence.layerMemory);

/** A mock center on a loopback socket, read through the real fetch client. */
const listenOnLoopback = (
  handle: (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => void,
) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const server = NodeHttp.createServer(handle);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return server;
    }),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  ).pipe(
    Effect.map((server) => `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`),
  );

const layerSocketCenter = (url: string) =>
  CenterApprovalCards.layer.pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(
      Layer.succeed(HostProcess.Environment, { DUTY_CENTER_URL: url, DUTY_CENTER_TOKEN: TOKEN }),
    ),
    Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/nonexistent-home")),
    Layer.provide(NodeServices.layer),
  );

const insertThread = Effect.fnUntraced(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    )
    VALUES (
      ${threadId}, 'project-1', 'Thread', 'codex', 'full-access', 'default',
      '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z',
      ${JSON.stringify({ lineage: { relationshipToParent: null, rootThreadId: threadId } })}
    )
  `;
});

const ask = (title: string, externalRef?: string) =>
  Effect.gen(function* () {
    const requests = yield* DecisionRequests.DecisionRequests;
    const request = yield* requests.create({
      threadId: OWNER,
      title,
      reason: "Needs the owner.",
      category: "other",
      recommendation: "Option A.",
      options: ["Option A", "Option B"],
      externalRef,
    });
    return request.id;
  });

const openIds = Effect.gen(function* () {
  const requests = yield* DecisionRequests.DecisionRequests;
  return (yield* requests.listOpen).map((request) => request.id);
});

const storedResolution = Effect.fnUntraced(function* (id: DecisionRequestId) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly resolution: string | null;
    readonly resolved_by_message_id: string | null;
  }>`SELECT resolution, resolved_by_message_id FROM xingye_decision_requests WHERE id = ${id}`;
  return row;
});

/** One pending read, then one sync of what it left open. */
const syncRound = Effect.gen(function* () {
  const cards = yield* CenterApprovalCards.CenterApprovalCards;
  const sync = yield* CenterDecisionSync.CenterDecisionSync;
  yield* cards.refresh;
  yield* sync.syncOnce(yield* cards.current);
});

const version = (overrides: Record<string, unknown> = {}) => ({
  card_id: "ac-9261-a",
  inbox_id: 9261,
  spec_hash: "ignored",
  title: "Archive the linked raise",
  summary: "Option A.",
  options_json: [{ key: "A", label: "Option A" }],
  status: "decided",
  decision_key: "A",
  decision_label: "Option A",
  decision_note: "",
  decided_by: "dingtalk:owner",
  decided_at: "2026-12-12T03:40:00.123456+00:00",
  expires_at: "2026-12-12T04:10:00+00:00",
  created_at: "2026-12-12T02:55:00+00:00",
  updated_at: "2026-12-12T03:40:00.123456+00:00",
  delivery_status: "updated",
  ...overrides,
});

const pendingCard = (overrides: Record<string, unknown> = {}) =>
  version({
    status: "pending",
    decided_at: null,
    decision_key: "",
    decision_label: "",
    updated_at: "2026-12-12T03:00:00+00:00",
    expires_at: "2026-12-12T09:00:00+00:00",
    ...overrides,
  });

const withSync = <A, E>(
  center: MockCenter,
  body: Effect.Effect<
    A,
    E,
    | CenterDecisionSync.CenterDecisionSync
    | DecisionRequests.DecisionRequests
    | CenterApprovalCards.CenterApprovalCards
    | SqlClient.SqlClient
    | Scope.Scope
  >,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    return yield* Effect.gen(function* () {
      yield* insertThread(OWNER);
      return yield* body;
    }).pipe(Effect.scoped, Effect.provide(layerFor(center)));
  });

describe("centerVerdict", () => {
  const read = (versions: ReadonlyArray<Partial<CenterApprovalCards.CenterApprovalVersion>>) =>
    CenterDecisionSync.centerVerdict(9261, {
      _tag: "Read",
      limit: 100,
      versions: versions.map((overrides) => ({
        cardId: "ac-9261-a",
        inboxId: 9261,
        status: "decided",
        decisionNote: "",
        createdAt: "2026-12-12T02:55:00.000Z",
        updatedAt: "2026-12-12T03:40:00.500Z",
        decidedAt: "2026-12-12T03:40:00.123Z",
        ...overrides,
      })),
    });

  it("ends an item only when its latest version says so", () => {
    assert.deepStrictEqual(read([{}]), {
      _tag: "Settled",
      cardId: "ac-9261-a",
      status: "decided",
      settledAt: "2026-12-12T03:40:00.123Z",
    });
    assert.strictEqual(read([{ status: "expired" }])._tag, "Settled");
    assert.deepStrictEqual(read([{ status: "cancelled", decisionNote: "tg_replied" }]), {
      _tag: "Settled",
      cardId: "ac-9261-a",
      status: "cancelled",
      settledAt: "2026-12-12T03:40:00.500Z",
    });
    assert.strictEqual(
      read([{ status: "cancelled", decisionNote: "claimed_for_manual_handling" }])._tag,
      "Settled",
    );
  });

  it("keeps an item open on anything less than an explicit end", () => {
    const keep = (
      versions: ReadonlyArray<Partial<CenterApprovalCards.CenterApprovalVersion>>,
      limit = 100,
    ) =>
      CenterDecisionSync.centerVerdict(9261, {
        _tag: "Read",
        limit,
        versions: versions.map((overrides) => ({
          cardId: "ac-9261-a",
          inboxId: 9261,
          status: "decided",
          decisionNote: "",
          createdAt: "2026-12-12T02:55:00.000Z",
          updatedAt: "2026-12-12T03:40:00.500Z",
          decidedAt: "2026-12-12T03:40:00.123Z",
          ...overrides,
        })),
      });
    assert.deepStrictEqual(keep([]), { _tag: "Unknown", reason: "no_versions" });
    // An older decided version and a newer one still waiting.
    assert.deepStrictEqual(
      keep([{}, { cardId: "ac-9261-b", status: "pending", createdAt: "2026-12-12T03:50:00.000Z" }]),
      { _tag: "Pending" },
    );
    // Replaced in place: a newer draft may wait where this read cannot see it.
    for (const decisionNote of [
      "inbox_updated_in_place",
      "inbox_no_longer_awaiting_card",
      "superseded_by_new_spec",
      "",
    ]) {
      assert.deepStrictEqual(keep([{ status: "cancelled", decisionNote }]), {
        _tag: "Unknown",
        reason: "cancelled_without_final_end",
      });
    }
    // The latest by creation decides, not the order the center listed them in.
    assert.strictEqual(
      keep([
        {
          cardId: "ac-9261-b",
          status: "cancelled",
          decisionNote: "inbox_updated_in_place",
          createdAt: "2026-12-12T03:50:00.000Z",
        },
        {},
      ])._tag,
      "Unknown",
    );
    assert.deepStrictEqual(keep([{}, { inboxId: 9262 }]), {
      _tag: "Unknown",
      reason: "other_items",
    });
    assert.deepStrictEqual(keep([{}, {}], 2), { _tag: "Unknown", reason: "page_full" });
    assert.deepStrictEqual(keep([{ status: "archived" }]), {
      _tag: "Unknown",
      reason: "unknown_status",
    });
    assert.deepStrictEqual(keep([{ createdAt: null }]), {
      _tag: "Unknown",
      reason: "unreadable_time",
    });
    assert.deepStrictEqual(keep([{ decidedAt: null }]), {
      _tag: "Unknown",
      reason: "unreadable_time",
    });
  });

  it("links only a well-formed center reference", () => {
    assert.strictEqual(centerInboxId("center:inbox:9261"), 9261);
    for (const reference of [
      null,
      "",
      "center:inbox:0",
      "center:inbox:09261",
      "center:inbox:-1",
      "center:inbox:9261 ",
      " center:inbox:9261",
      "center:inbox:9261x",
      "center:card:9261",
      "center:inbox:99999999999999999999",
    ]) {
      assert.isNull(centerInboxId(reference), String(reference));
    }
  });
});

describe("CenterDecisionSync", () => {
  it.effect("withdraws a linked request once the center records the decision", () => {
    const center = mockCenter();
    center.pending = [pendingCard(), pendingCard({ card_id: "ac-9262-a", inbox_id: 9262 })];
    return withSync(
      center,
      Effect.gen(function* () {
        const linked = yield* ask("Archive the linked raise", "center:inbox:9261");
        const unlinked = yield* ask("Unrelated");
        const otherItem = yield* ask("Other item", "center:inbox:9262");

        // While the card waits, nobody reads its history.
        yield* syncRound;
        assert.lengthOf(historyReads(center), 0);
        assert.sameMembers(yield* openIds, [linked, unlinked, otherItem]);

        // Decided in DingTalk: the pending page drops it and its history says so. The other
        // item drops off the page too, but its history still holds a waiting version.
        center.pending = [];
        center.history.set(9261, [version()]);
        center.history.set(9262, [pendingCard({ card_id: "ac-9262-a", inbox_id: 9262 })]);
        yield* syncRound;
        assert.sameMembers(yield* openIds, [unlinked, otherItem]);
        assert.deepStrictEqual(yield* storedResolution(linked), {
          resolution: "withdrawn",
          resolved_by_message_id: null,
        });
        // Read-only, scoped to the item, and only ever with the token in the header.
        for (const request of center.requests) {
          assert.strictEqual(request.method, "GET");
          assert.isTrue(request.sentTestToken);
        }
        assert.sameMembers(
          historyReads(center).map((request) => request.url),
          [
            "https://center.example.test:8443/v1/approval-cards?status=all&inbox_id=9261&limit=100",
            "https://center.example.test:8443/v1/approval-cards?status=all&inbox_id=9262&limit=100",
          ],
        );
      }),
    );
  });

  it.effect("withdraws on expiry and on a cancellation that ended the item", () => {
    const center = mockCenter();
    center.history.set(9261, [
      version({
        status: "expired",
        decision_key: "EXPIRED",
        decision_note: "expired_fail_closed",
        decided_by: "system:ttl",
      }),
    ]);
    center.history.set(9262, [
      version({
        card_id: "ac-9262-a",
        inbox_id: 9262,
        status: "cancelled",
        decision_note: "tg_replied",
        decided_at: null,
      }),
    ]);
    return withSync(
      center,
      Effect.gen(function* () {
        yield* ask("Expired", "center:inbox:9261");
        yield* ask("Answered on Telegram", "center:inbox:9262");
        yield* syncRound;
        assert.deepStrictEqual(yield* openIds, []);
      }),
    );
  });

  it.effect("keeps a request when the center says nothing final about its item", () => {
    const center = mockCenter();
    // No versions at all, a newer version still waiting, a revision in place, a read that
    // fails, a center that ignores the filter, an answer that is not ok, and a full page.
    center.history.set(9201, []);
    center.history.set(9202, [
      version({ card_id: "ac-9202-a", inbox_id: 9202 }),
      pendingCard({
        card_id: "ac-9202-b",
        inbox_id: 9202,
        created_at: "2026-12-12T03:41:00+00:00",
      }),
    ]);
    center.history.set(9203, [
      version({
        card_id: "ac-9203-a",
        inbox_id: 9203,
        status: "cancelled",
        decision_note: "inbox_updated_in_place",
      }),
    ]);
    center.history.set(9204, [version({ card_id: "ac-9204-a", inbox_id: 9204 }), version()]);
    center.history.set(9205, { raw: { ok: false, items: [version({ inbox_id: 9205 })] } });
    return withSync(
      center,
      Effect.gen(function* () {
        const kept = [
          yield* ask("No versions", "center:inbox:9201"),
          yield* ask("Newer version waits", "center:inbox:9202"),
          yield* ask("Revised in place", "center:inbox:9203"),
          yield* ask("Filter ignored", "center:inbox:9204"),
          yield* ask("Not ok", "center:inbox:9205"),
        ];
        yield* syncRound;
        assert.lengthOf(historyReads(center), 5);
        assert.sameMembers(yield* openIds, kept);

        center.history.clear();
        center.history.set(
          9201,
          Array.from({ length: 100 }, () => version({ inbox_id: 9201 })),
        );
        yield* TestClock.adjust("5 minutes");
        yield* syncRound;
        assert.sameMembers(yield* openIds, kept);
      }),
    );
  });

  it.effect("keeps a request raised after the center ended its item", () => {
    const center = mockCenter();
    center.history.set(9261, [version({ decided_at: "2026-12-12T02:59:00+00:00" })]);
    return withSync(
      center,
      Effect.gen(function* () {
        // The clock reads 03:00: this request came after the 02:59 decision, maybe about a
        // newer version the center has not carded yet.
        const later = yield* ask("Asked again", "center:inbox:9261");
        yield* syncRound;
        assert.deepStrictEqual(yield* openIds, [later]);
      }),
    );
  });

  it.effect(
    "stops reading histories when the center fails, and when its pending page fails",
    () => {
      const center = mockCenter();
      center.history.set(9201, "down");
      center.history.set(9202, [version({ card_id: "ac-9202-a", inbox_id: 9202 })]);
      return withSync(
        center,
        Effect.gen(function* () {
          const first = yield* ask("First", "center:inbox:9201");
          const second = yield* ask("Second", "center:inbox:9202");
          yield* syncRound;
          // The failing read ends the round; the item after it waits for the next one.
          assert.lengthOf(historyReads(center), 1);
          assert.sameMembers(yield* openIds, [first, second]);

          center.pending = "down";
          yield* syncRound;
          assert.lengthOf(historyReads(center), 1);

          center.pending = [];
          yield* syncRound;
          assert.deepStrictEqual(yield* openIds, [first]);
        }),
      );
    },
  );

  it.effect("looks up a few items per read, and an unsettled one again only later", () => {
    const center = mockCenter();
    return withSync(
      center,
      Effect.gen(function* () {
        for (let inboxId = 9301; inboxId <= 9307; inboxId += 1) {
          yield* ask(`Item ${inboxId}`, `center:inbox:${inboxId}`);
        }
        yield* syncRound;
        assert.lengthOf(historyReads(center), 5);
        yield* TestClock.adjust("15 seconds");
        yield* syncRound;
        assert.lengthOf(historyReads(center), 7);
        // Nothing final anywhere: no one is asked again for five minutes.
        yield* TestClock.adjust("15 seconds");
        yield* syncRound;
        assert.lengthOf(historyReads(center), 7);
        yield* TestClock.adjust("5 minutes");
        yield* syncRound;
        assert.lengthOf(historyReads(center), 12);
      }),
    );
  });

  it.effect("looks at once when an item that was waiting leaves the pending page", () => {
    const center = mockCenter();
    return withSync(
      center,
      Effect.gen(function* () {
        yield* ask("Raised before its card", "center:inbox:9261");
        // The request came before the center carded it: nothing to say yet.
        yield* syncRound;
        assert.lengthOf(historyReads(center), 1);
        center.pending = [pendingCard()];
        yield* TestClock.adjust("15 seconds");
        yield* syncRound;
        assert.lengthOf(historyReads(center), 1);

        center.pending = [];
        center.history.set(9261, [version()]);
        yield* TestClock.adjust("15 seconds");
        yield* syncRound;
        assert.deepStrictEqual(yield* openIds, []);
      }),
    );
  });

  it.effect("follows the server's own pending reads and updates the inbox stream", () => {
    const center = mockCenter();
    center.pending = [pendingCard()];
    return withSync(
      center,
      Effect.gen(function* () {
        const requests = yield* DecisionRequests.DecisionRequests;
        const cards = yield* CenterApprovalCards.CenterApprovalCards;
        const sync = yield* CenterDecisionSync.CenterDecisionSync;
        yield* ask("Archive the linked raise", "center:inbox:9261");
        yield* cards.refresh;

        const snapshots = yield* Queue.unbounded<UnifiedInboxSnapshot>();
        yield* streamSnapshots(requests, cards).pipe(
          Stream.runForEach((snapshot) => Queue.offer(snapshots, snapshot)),
          Effect.forkScoped,
        );
        const merged = yield* Queue.take(snapshots);
        assert.lengthOf(merged.decisionRequests, 1);
        assert.lengthOf(merged.approvalCards, 1);

        yield* sync.start();
        center.pending = [];
        center.history.set(9261, [version()]);
        // The poll loop's next read, fifteen seconds on.
        yield* TestClock.adjust("15 seconds");
        let snapshot = yield* Queue.take(snapshots);
        while (snapshot.decisionRequests.length > 0) snapshot = yield* Queue.take(snapshots);
        assert.deepStrictEqual(snapshot.approvalCards, []);
        assert.isFalse(snapshot.approvalSync.failing);
      }),
    );
  });

  it.effect("withdraws after a restart what the center ended while no server ran", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const sqlite = SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite"));

      const before = mockCenter();
      before.pending = [pendingCard()];
      const linked = yield* Effect.gen(function* () {
        yield* insertThread(OWNER);
        const id = yield* ask("Archive the linked raise", "center:inbox:9261");
        yield* syncRound;
        return id;
      }).pipe(Effect.provide(layerWith(layerCenter(before), sqlite)));
      assert.lengthOf(historyReads(before), 0);

      // Decided while the server was down; the new server knows nothing but the database.
      const after = mockCenter();
      after.history.set(9261, [version()]);
      yield* TestClock.adjust("10 minutes");
      yield* Effect.gen(function* () {
        assert.deepStrictEqual(yield* openIds, [linked]);
        yield* syncRound;
        assert.deepStrictEqual(yield* openIds, []);
        assert.strictEqual((yield* storedResolution(linked))?.resolution, "withdrawn");
      }).pipe(Effect.provide(layerWith(layerCenter(after), sqlite)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reads a loopback mock center with the real client and refuses its redirects", () =>
    Effect.gen(function* () {
      const seen: Array<{ method: string; url: string; sentTestToken: boolean }> = [];
      const elsewhere: Array<string> = [];
      const elsewhereUrl = yield* listenOnLoopback((request, response) => {
        elsewhere.push(request.url ?? "");
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, items: [] }));
      });
      // Decided a minute from now, so a request raised now came before it.
      const decidedAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 }));
      const url = yield* listenOnLoopback((request, response) => {
        seen.push({
          method: request.method ?? "",
          url: request.url ?? "",
          sentTestToken: request.headers.authorization === `Bearer ${TOKEN}`,
        });
        const query = new URL(request.url ?? "/", "http://center").searchParams;
        if (query.get("status") === "all" && query.get("inbox_id") === "9262") {
          response.writeHead(302, { location: `${elsewhereUrl}/v1/approval-cards` });
          response.end();
          return;
        }
        const items =
          query.get("status") === "all" && query.get("inbox_id") === "9261"
            ? [version({ decided_at: decidedAt, updated_at: decidedAt })]
            : [];
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, items }));
      });

      yield* Effect.gen(function* () {
        yield* insertThread(OWNER);
        yield* ask("Decided in DingTalk", "center:inbox:9261");
        const redirected = yield* ask("Center redirects", "center:inbox:9262");
        yield* syncRound;
        assert.deepStrictEqual(yield* openIds, [redirected]);
      }).pipe(Effect.provide(layerWith(layerSocketCenter(url), SqlitePersistence.layerMemory)));

      assert.deepStrictEqual(elsewhere, []);
      assert.isAbove(seen.length, 0);
      for (const request of seen) {
        assert.strictEqual(request.method, "GET");
        assert.isTrue(request.sentTestToken);
      }
      assert.includeMembers(
        seen.map((request) => request.url),
        [
          "/v1/approval-cards?status=all&inbox_id=9261&limit=100",
          "/v1/approval-cards?status=all&inbox_id=9262&limit=100",
        ],
      );
    }).pipe(Effect.scoped),
  );
});
