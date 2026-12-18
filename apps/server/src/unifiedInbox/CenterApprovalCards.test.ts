import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";

import * as CenterApprovalCards from "./CenterApprovalCards.ts";

type Answer = (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<Response>;

interface Harness {
  /**
   * Every request the service made. Only whether the header carried the test token is kept:
   * a failed assertion prints what it compared, and a real token must never reach that output.
   */
  readonly requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly sentTestToken: boolean;
  }>;
  /** One entry per request, offered as it is made, so a test can wait for a read to start. */
  readonly asked: Queue.Queue<void>;
  answer: Answer;
}

const makeHarness = (answer: Answer) =>
  Effect.map(Queue.unbounded<void>(), (asked): Harness => ({ requests: [], asked, answer }));

const TOKEN = "test-token-not-a-secret";

const card = (overrides: Record<string, unknown> = {}) => ({
  card_id: "ac-3868-aaaa",
  inbox_id: 3868,
  spec_hash: "ignored",
  title: "Release needs your approval",
  summary: "Runs the corrected release at noon.",
  options_json: [
    { key: "A", label: "Approve", action: "approve" },
    { key: "B", label: "Reject", action: "reject" },
  ],
  status: "pending",
  expires_at: "2026-12-12T04:11:00.123456+00:00",
  created_at: "2026-12-12T03:41:00+00:00",
  ...overrides,
});

const cards =
  (items: ReadonlyArray<unknown>): Answer =>
  () =>
    Effect.succeed(Response.json({ ok: true, items }));

const makeLayer = (
  harness: Harness,
  host: { readonly env?: NodeJS.ProcessEnv; readonly home?: string } = {},
) =>
  CenterApprovalCards.layer.pipe(
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          harness.requests.push({
            method: request.method,
            url: `${request.url}?${request.urlParams.params
              .map(([key, value]) => `${String(key)}=${String(value)}`)
              .join("&")}`,
            sentTestToken: request.headers.authorization === `Bearer ${TOKEN}`,
          });
          return Queue.offer(harness.asked, undefined).pipe(
            Effect.andThen(harness.answer(request)),
            Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
          );
        }),
      ),
    ),
    Layer.provide(
      Layer.succeed(
        HostProcess.Environment,
        host.env ?? {
          DUTY_CENTER_URL: "https://center.example.test:8443",
          DUTY_CENTER_TOKEN: TOKEN,
        },
      ),
    ),
    Layer.provide(Layer.succeed(HostProcess.HomeDirectory, host.home ?? "/nonexistent-home")),
    Layer.provide(NodeServices.layer),
  );

const withService = <A, E>(
  answer: Answer,
  body: (
    service: CenterApprovalCards.CenterApprovalCards["Service"],
    harness: Harness,
  ) => Effect.Effect<A, E>,
  host?: { readonly env?: NodeJS.ProcessEnv; readonly home?: string },
) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(answer);
    return yield* Effect.gen(function* () {
      const service = yield* CenterApprovalCards.CenterApprovalCards;
      return yield* body(service, harness);
    }).pipe(Effect.provide(makeLayer(harness, host)));
  });

const PENDING_LIST = "https://center.example.test:8443/v1/approval-cards?status=pending&limit=100";

describe("CenterApprovalCards", () => {
  it.effect("reads the pending cards, soonest deadline first, with the token in the header", () =>
    withService(
      cards([
        card({ card_id: "later", inbox_id: 2, expires_at: "2026-12-12T09:00:00+00:00" }),
        card(),
        card({ card_id: "decided", status: "decided" }),
        card({ card_id: "expired", expires_at: "1969-12-31T23:59:00+00:00" }),
        card({ card_id: "no-date", expires_at: "soon" }),
      ]),
      (service, harness) =>
        Effect.gen(function* () {
          yield* service.refresh;
          const state = yield* service.current;
          const shown = {
            title: "Release needs your approval",
            summary: "Runs the corrected release at noon.",
            options: [
              { key: "A", label: "Approve" },
              { key: "B", label: "Reject" },
            ],
            createdAt: "2026-12-12T03:41:00.000Z",
          };
          assert.deepStrictEqual(state.cards, [
            {
              ...shown,
              cardId: "ac-3868-aaaa",
              inboxId: 3868,
              expiresAt: "2026-12-12T04:11:00.123Z",
            },
            { ...shown, cardId: "later", inboxId: 2, expiresAt: "2026-12-12T09:00:00.000Z" },
          ]);
          assert.deepStrictEqual(state.sync, {
            configured: true,
            syncedAt: "1970-01-01T00:00:00.000Z",
            failing: false,
          });
          // Read-only: nothing but a GET of the pending list ever leaves this service.
          assert.isAbove(harness.requests.length, 0);
          for (const request of harness.requests) {
            assert.deepStrictEqual(request, {
              method: "GET",
              url: PENDING_LIST,
              sentTestToken: true,
            });
          }
        }),
    ),
  );

  it.effect("keeps the last cards and their read time when the center stops answering", () =>
    withService(cards([card()]), (service, harness) =>
      Effect.gen(function* () {
        yield* service.refresh;
        const read = yield* service.current;
        assert.strictEqual(read.cards.length, 1);

        harness.answer = () => Effect.succeed(new Response("down", { status: 502 }));
        yield* TestClock.adjust("15 seconds");
        yield* service.refresh;
        assert.deepStrictEqual(yield* service.current, {
          cards: read.cards,
          sync: { configured: true, syncedAt: read.sync.syncedAt, failing: true },
        });

        harness.answer = () => Effect.succeed(Response.json({ ok: true, items: "not a list" }));
        yield* service.refresh;
        assert.deepStrictEqual((yield* service.current).cards, read.cards);

        harness.answer = cards([]);
        yield* service.refresh;
        const recovered = yield* service.current;
        assert.deepStrictEqual(recovered.cards, []);
        assert.isFalse(recovered.sync.failing);
        assert.notStrictEqual(recovered.sync.syncedAt, read.sync.syncedAt);
      }),
    ),
  );

  it.effect("gives up on an answer that takes longer than three seconds", () =>
    withService(cards([card()]), (service, harness) =>
      Effect.gen(function* () {
        // Let the loop's first read finish, so the slow answer below reaches only this read.
        yield* Queue.take(harness.asked);
        yield* service.refresh;
        yield* Queue.take(harness.asked);
        harness.answer = () => Effect.never;
        const refresh = yield* Effect.forkChild(service.refresh);
        // The clock only moves a wait that has started.
        yield* Queue.take(harness.asked);
        yield* TestClock.adjust("2 seconds");
        assert.isFalse((yield* service.current).sync.failing);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(refresh);
        const state = yield* service.current;
        assert.isTrue(state.sync.failing);
        assert.strictEqual(state.cards.length, 1);
      }),
    ),
  );

  it.effect("asks again every fifteen seconds", () =>
    withService(cards([]), (service, harness) =>
      Effect.gen(function* () {
        // The loop asks once when the service starts, then sleeps.
        yield* Queue.take(harness.asked);
        yield* service.refresh;
        const before = harness.requests.length;
        yield* TestClock.adjust("14 seconds");
        assert.strictEqual(harness.requests.length, before);
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("15 seconds");
        assert.strictEqual(harness.requests.length, before + 2);
      }),
    ),
  );

  it.effect("reads one item's whole history with the same GET and token", () =>
    withService(
      cards([
        card({
          status: "decided",
          decision_note: "",
          decided_at: "2026-12-12T03:45:00.123456+00:00",
          updated_at: "2026-12-12T03:45:00.123456+00:00",
        }),
        card({
          card_id: "ac-3868-old",
          status: "cancelled",
          decision_note: "superseded_by_new_spec",
          decided_at: null,
          updated_at: "2026-12-12T03:41:00+00:00",
        }),
      ]),
      (service, harness) =>
        Effect.gen(function* () {
          const before = harness.requests.length;
          const history = yield* service.readHistory(3868);
          assert.deepStrictEqual(history, {
            _tag: "Read",
            limit: 100,
            versions: [
              {
                cardId: "ac-3868-aaaa",
                inboxId: 3868,
                status: "decided",
                decisionNote: "",
                createdAt: "2026-12-12T03:41:00.000Z",
                updatedAt: "2026-12-12T03:45:00.123Z",
                decidedAt: "2026-12-12T03:45:00.123Z",
              },
              {
                cardId: "ac-3868-old",
                inboxId: 3868,
                status: "cancelled",
                decisionNote: "superseded_by_new_spec",
                createdAt: "2026-12-12T03:41:00.000Z",
                updatedAt: "2026-12-12T03:41:00.000Z",
                decidedAt: null,
              },
            ],
          });
          assert.deepStrictEqual(harness.requests.slice(before), [
            {
              method: "GET",
              url: "https://center.example.test:8443/v1/approval-cards?status=all&inbox_id=3868&limit=100",
              sentTestToken: true,
            },
          ]);
        }),
    ),
  );

  it.effect("reports a failed history read, and never its cause", () =>
    withService(cards([]), (service, harness) =>
      Effect.gen(function* () {
        harness.answer = () => Effect.succeed(new Response("down", { status: 503 }));
        assert.deepStrictEqual(yield* service.readHistory(3868), { _tag: "Failed" });
        harness.answer = () => Effect.succeed(Response.json({ ok: false, items: [] }));
        assert.deepStrictEqual(yield* service.readHistory(3868), { _tag: "Failed" });
        harness.answer = () =>
          Effect.succeed(Response.json({ ok: true, items: [{ inbox_id: 1 }] }));
        assert.deepStrictEqual(yield* service.readHistory(3868), { _tag: "Failed" });
        harness.answer = () => Effect.die(new Error("transport broke"));
        assert.deepStrictEqual(yield* service.readHistory(3868), { _tag: "Failed" });
        harness.answer = () => Effect.never;
        const slow = yield* Effect.forkChild(service.readHistory(3868));
        yield* Queue.take(harness.asked);
        yield* TestClock.adjust("3 seconds");
        assert.deepStrictEqual(yield* Fiber.join(slow), { _tag: "Failed" });
      }),
    ),
  );

  it.effect("stays off, and asks nobody, without a center address or a token", () =>
    withService(
      cards([card()]),
      (service, harness) =>
        Effect.gen(function* () {
          yield* service.refresh;
          assert.deepStrictEqual(yield* service.current, {
            cards: [],
            sync: { configured: false, syncedAt: null, failing: false },
          });
          assert.deepStrictEqual(yield* service.readHistory(3868), { _tag: "Unconfigured" });
          assert.deepStrictEqual(harness.requests, []);
        }),
      { env: { DUTY_CENTER_URL: "https://center.example.test:8443" } },
    ),
  );

  describe("decide", () => {
    const APPROVAL = "approval-token-not-a-secret";
    const HASH = "0123456789abcdef".repeat(4);
    const decidingHost = {
      env: {
        DUTY_CENTER_URL: "https://center.example.test:8443",
        DUTY_CENTER_TOKEN: TOKEN,
        DUTY_XINGYE_APPROVAL_TOKEN: APPROVAL,
      },
    };
    const bodyOf = (request: HttpClientRequest.HttpClientRequest): unknown =>
      request.body._tag === "Uint8Array"
        ? JSON.parse(new TextDecoder().decode(request.body.body))
        : null;
    /** Answers reads with `pending` and the decide call with `reply`; records what was posted. */
    const center =
      (
        pending: ReadonlyArray<unknown>,
        reply: () => Response,
        posted: Array<{ url: string; approvalToken: boolean; body: unknown }>,
      ): Answer =>
      (request) =>
        Effect.sync(() => {
          if (request.method !== "POST") return Response.json({ ok: true, items: pending });
          posted.push({
            url: request.url,
            approvalToken: request.headers.authorization === `Bearer ${APPROVAL}`,
            body: bodyOf(request),
          });
          return reply();
        });
    const input = { cardId: "ac-3868-aaaa", inboxId: 3868, decisionKey: "A" };

    it.effect("posts the pick with the approval token, bound to the version's hash", () => {
      const posted: Array<{ url: string; approvalToken: boolean; body: unknown }> = [];
      return withService(
        center(
          [card({ spec_hash: HASH })],
          () => Response.json({ ok: true, status: "decided", card: { decision_label: "Approve" } }),
          posted,
        ),
        (service, harness) =>
          Effect.gen(function* () {
            yield* service.refresh;
            assert.isTrue((yield* service.current).sync.canDecide);
            const before = harness.requests.length;
            assert.deepStrictEqual(yield* service.decide(input), {
              outcome: "decided",
              decisionLabel: "Approve",
            });
            assert.deepStrictEqual(posted, [
              {
                url: "https://center.example.test:8443/v1/approval-cards/ac-3868-aaaa/decide",
                approvalToken: true,
                body: { decision_key: "A", spec_hash: HASH },
              },
            ]);
            // The version is looked up with the center token, and the cards are read again after.
            assert.deepStrictEqual(
              harness.requests.slice(before).map(({ method, url, sentTestToken }) => ({
                method,
                url,
                sentTestToken,
              })),
              [
                {
                  method: "GET",
                  url: "https://center.example.test:8443/v1/approval-cards?status=pending&inbox_id=3868&limit=100",
                  sentTestToken: true,
                },
                {
                  method: "POST",
                  url: "https://center.example.test:8443/v1/approval-cards/ac-3868-aaaa/decide?",
                  sentTestToken: false,
                },
                { method: "GET", url: PENDING_LIST, sentTestToken: true },
              ],
            );
          }),
        decidingHost,
      );
    });

    it.effect("reports a card decided first elsewhere as already handled", () => {
      const posted: Array<{ url: string; approvalToken: boolean; body: unknown }> = [];
      return withService(
        center(
          [card({ spec_hash: HASH })],
          () => Response.json({ ok: false, error: "already_decided", status: "decided" }),
          posted,
        ),
        (service, harness) =>
          Effect.gen(function* () {
            // DingTalk won the race after the lookup.
            assert.deepStrictEqual(yield* service.decide(input), { outcome: "already_handled" });
            assert.strictEqual(posted.length, 1);
            harness.answer = center(
              [card({ spec_hash: HASH, status: "decided" })],
              () => Response.json({ ok: false, error: "expired", status: "expired" }),
              posted,
            );
            // The version the user saw is no longer pending: nothing is posted.
            assert.deepStrictEqual(yield* service.decide(input), { outcome: "already_handled" });
            assert.deepStrictEqual(
              yield* service.decide({ ...input, cardId: "ac-3868-replaced" }),
              { outcome: "already_handled" },
            );
            assert.strictEqual(posted.length, 1);
          }),
        decidingHost,
      );
    });

    it.effect("fails without recording when the center refuses or does not answer", () => {
      const posted: Array<{ url: string; approvalToken: boolean; body: unknown }> = [];
      return withService(
        center(
          [card({ spec_hash: HASH })],
          () => new Response("forbidden", { status: 403 }),
          posted,
        ),
        (service, harness) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* service.decide(input), { outcome: "failed" });
            harness.answer = center(
              [card({ spec_hash: HASH })],
              () => Response.json({ ok: false, error: "spec_hash_mismatch", status: "pending" }),
              posted,
            );
            assert.deepStrictEqual(yield* service.decide(input), { outcome: "failed" });
            harness.answer = () => Effect.succeed(new Response("down", { status: 502 }));
            assert.deepStrictEqual(yield* service.decide(input), { outcome: "failed" });
            harness.answer = () => Effect.die(new Error("transport broke"));
            assert.deepStrictEqual(yield* service.decide(input), { outcome: "failed" });
            assert.strictEqual(posted.length, 2);
          }),
        decidingHost,
      );
    });

    it.effect("offers no picking, and posts nothing, without an approval token", () =>
      withService(cards([card({ spec_hash: HASH })]), (service, harness) =>
        Effect.gen(function* () {
          yield* service.refresh;
          assert.isUndefined((yield* service.current).sync.canDecide);
          assert.deepStrictEqual(yield* service.decide(input), { outcome: "unavailable" });
          assert.isFalse(harness.requests.some((request) => request.method === "POST"));
        }),
      ),
    );

    it.effect("reads the approval token from ~/.secrets", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.makeDirectory(path.join(home, ".secrets"));
        yield* fileSystem.writeFileString(
          path.join(home, ".secrets", "xingye-approval-token.txt"),
          `${APPROVAL}\n`,
        );
        const posted: Array<{ url: string; approvalToken: boolean; body: unknown }> = [];
        yield* withService(
          center([card({ spec_hash: HASH })], () => Response.json({ ok: true }), posted),
          (service) =>
            Effect.gen(function* () {
              yield* service.refresh;
              assert.isTrue((yield* service.current).sync.canDecide);
              assert.deepStrictEqual(yield* service.decide(input), { outcome: "decided" });
              assert.isTrue(posted[0]?.approvalToken);
            }),
          {
            env: { DUTY_CENTER_URL: "https://center.example.test:8443", DUTY_CENTER_TOKEN: TOKEN },
            home,
          },
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  it.effect("reads the center address and token from the files under ~/.secrets", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(path.join(home, ".secrets"));
      yield* fileSystem.writeFileString(
        path.join(home, ".secrets", "libuhui-duty-center.txt"),
        "Name: center\nDomain:   center.files.test\nPublicIP: 203.0.113.9\n",
      );
      yield* fileSystem.writeFileString(
        path.join(home, ".secrets", "duty-center-api-token.txt"),
        `${TOKEN}\n`,
      );
      yield* withService(
        cards([card()]),
        (service, harness) =>
          Effect.gen(function* () {
            yield* service.refresh;
            assert.strictEqual((yield* service.current).cards.length, 1);
            assert.deepStrictEqual(harness.requests.at(-1), {
              method: "GET",
              url: "https://center.files.test:8443/v1/approval-cards?status=pending&limit=100",
              sentTestToken: true,
            });
          }),
        { env: {}, home },
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
