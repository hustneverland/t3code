import type { CenterApprovalCard, CenterApprovalSync } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

/** How often the center is asked, and how long one answer may take before it counts as failed. */
const POLL_INTERVAL = "15 seconds";
const READ_TIMEOUT = "3 seconds";
// One response holds every pending card; the center caps a page at 100.
const PAGE_LIMIT = 100;

export interface CenterApprovalCardsState {
  readonly cards: ReadonlyArray<CenterApprovalCard>;
  readonly sync: CenterApprovalSync;
}

const UNCONFIGURED: CenterApprovalCardsState = {
  cards: [],
  sync: { configured: false, syncedAt: null, failing: false },
};

// The center answers with database rows; only these fields are shown.
const CenterCardRow = Schema.Struct({
  card_id: Schema.String,
  inbox_id: Schema.Int,
  title: Schema.String,
  summary: Schema.String,
  options_json: Schema.Array(Schema.Struct({ key: Schema.String, label: Schema.String })),
  status: Schema.String,
  expires_at: Schema.String,
  created_at: Schema.String,
});
const CenterCardsResponse = Schema.Struct({ items: Schema.Array(CenterCardRow) });
const decodeCardsResponse = HttpClientResponse.schemaBodyJson(CenterCardsResponse);

function isoOrNull(value: string): string | null {
  return Option.match(DateTime.make(value), {
    onNone: () => null,
    onSome: (parsed) => DateTime.formatIso(DateTime.toUtc(parsed)),
  });
}

/** Pending cards that have not expired, oldest deadline first. Rows with unreadable times drop. */
function presentCenterCards(
  rows: ReadonlyArray<typeof CenterCardRow.Type>,
  now: string,
): ReadonlyArray<CenterApprovalCard> {
  return rows
    .flatMap((row) => {
      const expiresAt = isoOrNull(row.expires_at);
      const createdAt = isoOrNull(row.created_at);
      if (row.status !== "pending" || expiresAt === null || createdAt === null) return [];
      if (expiresAt <= now) return [];
      return [
        {
          cardId: row.card_id,
          inboxId: row.inbox_id,
          title: row.title,
          summary: row.summary,
          options: row.options_json.map(({ key, label }) => ({ key, label })),
          expiresAt,
          createdAt,
        } satisfies CenterApprovalCard,
      ];
    })
    .toSorted(
      (left, right) =>
        left.expiresAt.localeCompare(right.expiresAt) || left.cardId.localeCompare(right.cardId),
    );
}

export class CenterApprovalCards extends Context.Service<
  CenterApprovalCards,
  {
    readonly current: Effect.Effect<CenterApprovalCardsState>;
    /** Asks the center once now; the loop calls it, and tests call it instead of waiting. */
    readonly refresh: Effect.Effect<void>;
    readonly streamChanges: Stream.Stream<CenterApprovalCardsState>;
  }
>()("t3/unifiedInbox/CenterApprovalCards") {}

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Read here, not inside `refresh`: a reference read there resolves in the caller's context,
  // so a caller without this layer's values would fall back to the real process and home.
  const env = yield* HostProcess.Environment;
  const secretsDirectory = path.join(yield* HostProcess.HomeDirectory, ".secrets");
  const stateRef = yield* Ref.make(UNCONFIGURED);
  const changes = yield* PubSub.sliding<CenterApprovalCardsState>(1);

  const readSecretFile = (name: string) =>
    fileSystem
      .readFileString(path.join(secretsDirectory, name))
      .pipe(Effect.orElseSucceed(() => ""));

  // The same sources, in the same order, as the duty center's own command-line client: the
  // environment first, then the files under ~/.secrets. Read on every poll, so a rotated token
  // or a moved center is picked up without a restart. The token never leaves this function
  // except in the request's Authorization header.
  const readCenter = Effect.gen(function* () {
    let url = env.DUTY_CENTER_URL?.trim() ?? "";
    if (url === "") {
      const descriptor = yield* readSecretFile("libuhui-duty-center.txt");
      const host =
        /Domain:\s+(\S+)/.exec(descriptor)?.[1] ?? /PublicIP:\s+(\S+)/.exec(descriptor)?.[1];
      if (host !== undefined) url = `https://${host}:8443`;
    }
    let token = (env.DUTY_CENTER_TOKEN || env.DUTY_TOKEN_OPS || "").trim();
    if (token === "") token = (yield* readSecretFile("duty-center-api-token.txt")).trim();
    if (url === "" || token === "" || !URL.canParse(url)) return null;
    return { url: new URL("/v1/approval-cards", url), token };
  });

  const publish = Effect.fnUntraced(function* (next: CenterApprovalCardsState) {
    const changed = yield* Ref.modify(stateRef, (previous) =>
      Equal.equals(previous, next) ? [false, previous] : [true, next],
    );
    if (changed) yield* PubSub.publish(changes, next);
  });

  const refreshLock = yield* Semaphore.make(1);
  const refresh = Effect.gen(function* () {
    const center = yield* readCenter;
    if (center === null) return yield* publish(UNCONFIGURED);
    const now = DateTime.formatIso(yield* DateTime.now);
    // GET only. Deciding a card is DingTalk's job; this server holds no credential that may.
    const result = yield* http
      .execute(
        HttpClientRequest.get(center.url).pipe(
          HttpClientRequest.setUrlParams({ status: "pending", limit: String(PAGE_LIMIT) }),
          HttpClientRequest.setHeader("Accept", "application/json"),
          HttpClientRequest.setHeader("Authorization", `Bearer ${center.token}`),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(decodeCardsResponse),
        // A redirect would carry the token to another host.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout(READ_TIMEOUT),
        Effect.result,
      );
    const previous = yield* Ref.get(stateRef);
    if (result._tag === "Failure") {
      // The cause can hold the request, and with it the token: log only that it failed.
      yield* Effect.logDebug("center approval cards read failed", {
        reason: result.failure._tag,
      });
      // The cards last read stay, marked with when they were read.
      return yield* publish({
        cards: previous.cards,
        sync: { configured: true, syncedAt: previous.sync.syncedAt, failing: true },
      });
    }
    yield* publish({
      cards: presentCenterCards(result.success.items, now),
      sync: { configured: true, syncedAt: now, failing: false },
    });
  }).pipe(refreshLock.withPermits(1), Effect.withSpan("CenterApprovalCards.refresh"));

  yield* Effect.forever(
    refresh.pipe(Effect.ignoreCause({ log: true }), Effect.andThen(Effect.sleep(POLL_INTERVAL))),
  ).pipe(Effect.forkScoped);

  return CenterApprovalCards.of({
    current: Ref.get(stateRef),
    refresh,
    streamChanges: Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const snapshot = yield* Ref.get(stateRef);
        return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription)).pipe(
          Stream.changes,
        );
      }),
    ),
  });
});

export const layer = Layer.effect(CenterApprovalCards, make);
