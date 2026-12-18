import type {
  CenterApprovalCard,
  CenterApprovalDecideInput,
  CenterApprovalDecideResult,
  CenterApprovalSync,
} from "@t3tools/contracts";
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
const DECIDE_TIMEOUT = "10 seconds";
/** The owner's approval token for the center's decide endpoint. Only `decide` sends it. */
const APPROVAL_TOKEN_FILE = "xingye-approval-token.txt";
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

// Every version one inbox item's approval has had, whatever its state. Only what says whether
// and when the latest one ended is kept; titles and choices stay with the pending list.
const CenterVersionRow = Schema.Struct({
  card_id: Schema.String,
  inbox_id: Schema.Int,
  status: Schema.String,
  decision_note: Schema.optional(Schema.NullOr(Schema.String)),
  decided_at: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.String,
  updated_at: Schema.String,
});
const CenterVersionsResponse = Schema.Struct({
  ok: Schema.optional(Schema.Boolean),
  items: Schema.Array(CenterVersionRow),
});
const decodeVersionsResponse = HttpClientResponse.schemaBodyJson(CenterVersionsResponse);

// What `decide` needs of one pending version: the hash its decision is bound to.
const CenterDecideLookupResponse = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ card_id: Schema.String, status: Schema.String, spec_hash: Schema.String }),
  ),
});
const decodeDecideLookup = HttpClientResponse.schemaBodyJson(CenterDecideLookupResponse);
// The center answers a lost race with `ok: false` and the card's state, never with an error.
const CenterDecideResponse = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.NullOr(Schema.String)),
  card: Schema.optional(
    Schema.NullOr(Schema.Struct({ decision_label: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
});
const decodeDecideResponse = HttpClientResponse.schemaBodyJson(CenterDecideResponse);

/** One approval version as the center recorded it. Times are UTC ISO, or null if unreadable. */
export interface CenterApprovalVersion {
  readonly cardId: string;
  readonly inboxId: number;
  /** `pending`, `decided`, `expired` or `cancelled`; anything else is passed on as is. */
  readonly status: string;
  readonly decisionNote: string;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly decidedAt: string | null;
}

export type CenterApprovalHistory =
  | { readonly _tag: "Unconfigured" }
  | { readonly _tag: "Failed" }
  /** `limit` is the page size asked for: a full page may not hold every version. */
  | {
      readonly _tag: "Read";
      readonly versions: ReadonlyArray<CenterApprovalVersion>;
      readonly limit: number;
    };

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
    /**
     * Every approval version of one inbox item, read once with the same address, token and
     * limits as the pending list. Never fails: an error comes back as `Failed`.
     */
    readonly readHistory: (inboxId: number) => Effect.Effect<CenterApprovalHistory>;
    /**
     * Picks one option of a pending card with the owner's approval token, then reads the cards
     * again. Never fails. Whoever picks first, here or in DingTalk, wins; a later pick comes back
     * as `already_handled` and the center records only the first.
     */
    readonly decide: (
      input: CenterApprovalDecideInput,
    ) => Effect.Effect<CenterApprovalDecideResult>;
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

  // Read on every poll too, so adding or removing the file shows or hides the buttons.
  const readApprovalToken = Effect.gen(function* () {
    const fromEnv = env.DUTY_XINGYE_APPROVAL_TOKEN?.trim() ?? "";
    return fromEnv !== "" ? fromEnv : (yield* readSecretFile(APPROVAL_TOKEN_FILE)).trim();
  });

  const publish = Effect.fnUntraced(function* (next: CenterApprovalCardsState) {
    const changed = yield* Ref.modify(stateRef, (previous) =>
      Equal.equals(previous, next) ? [false, previous] : [true, next],
    );
    if (changed) yield* PubSub.publish(changes, next);
  });

  // Reads use the center token. Only `decide` sends the separate approval token.
  const getCards = <A, E>(
    center: { readonly url: URL; readonly token: string },
    params: Record<string, string>,
    decode: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>,
  ) =>
    http
      .execute(
        HttpClientRequest.get(center.url).pipe(
          HttpClientRequest.setUrlParams(params),
          HttpClientRequest.setHeader("Accept", "application/json"),
          HttpClientRequest.setHeader("Authorization", `Bearer ${center.token}`),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(decode),
        // A redirect would carry the token to another host.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout(READ_TIMEOUT),
        Effect.result,
      );

  const refreshLock = yield* Semaphore.make(1);
  const refresh = Effect.gen(function* () {
    const center = yield* readCenter;
    if (center === null) return yield* publish(UNCONFIGURED);
    const decidable = (yield* readApprovalToken) !== "" ? { canDecide: true as const } : {};
    const now = DateTime.formatIso(yield* DateTime.now);
    const result = yield* getCards(
      center,
      { status: "pending", limit: String(PAGE_LIMIT) },
      decodeCardsResponse,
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
        sync: { configured: true, syncedAt: previous.sync.syncedAt, failing: true, ...decidable },
      });
    }
    yield* publish({
      cards: presentCenterCards(result.success.items, now),
      sync: { configured: true, syncedAt: now, failing: false, ...decidable },
    });
  }).pipe(refreshLock.withPermits(1), Effect.withSpan("CenterApprovalCards.refresh"));

  const readHistory = Effect.fn("CenterApprovalCards.readHistory")(
    function* (inboxId: number) {
      const center = yield* readCenter;
      if (center === null) return { _tag: "Unconfigured" } as const;
      const result = yield* getCards(
        center,
        { status: "all", inbox_id: String(inboxId), limit: String(PAGE_LIMIT) },
        decodeVersionsResponse,
      );
      if (result._tag === "Failure" || result.success.ok === false) {
        // As for the pending list: the cause can hold the token.
        yield* Effect.logDebug("center approval history read failed", {
          reason: result._tag === "Failure" ? result.failure._tag : "not_ok",
        });
        return { _tag: "Failed" } as const;
      }
      return {
        _tag: "Read",
        limit: PAGE_LIMIT,
        versions: result.success.items.map((row): CenterApprovalVersion => ({
          cardId: row.card_id,
          inboxId: row.inbox_id,
          status: row.status,
          decisionNote: row.decision_note ?? "",
          createdAt: isoOrNull(row.created_at),
          updatedAt: isoOrNull(row.updated_at),
          decidedAt: row.decided_at == null ? null : isoOrNull(row.decided_at),
        })),
      } as const;
    },
    // A defect can hold the request too: report it as a failed read, without its cause.
    Effect.catchCause(() =>
      Effect.logDebug("center approval history read failed", { reason: "defect" }).pipe(
        Effect.as({ _tag: "Failed" } as const),
      ),
    ),
  );

  const decide = Effect.fn("CenterApprovalCards.decide")(
    function* (input: CenterApprovalDecideInput) {
      const center = yield* readCenter;
      const approvalToken = yield* readApprovalToken;
      if (center === null || approvalToken === "") return { outcome: "unavailable" } as const;
      // The decision binds to the version the user saw: its card id, and the hash the center
      // holds for it. A version that is no longer pending was decided or replaced first.
      const lookup = yield* getCards(
        center,
        { status: "pending", inbox_id: String(input.inboxId), limit: String(PAGE_LIMIT) },
        decodeDecideLookup,
      );
      if (lookup._tag === "Failure") {
        yield* Effect.logDebug("center approval decide lookup failed", {
          reason: lookup.failure._tag,
        });
        return { outcome: "failed" } as const;
      }
      const pending = lookup.success.items.find(
        (row) => row.card_id === input.cardId && row.status === "pending",
      );
      if (pending === undefined) {
        yield* refresh;
        return { outcome: "already_handled" } as const;
      }
      const url = new URL(
        `/v1/approval-cards/${encodeURIComponent(input.cardId)}/decide`,
        center.url,
      );
      const posted = yield* http
        .execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeader("Accept", "application/json"),
            HttpClientRequest.setHeader("Authorization", `Bearer ${approvalToken}`),
            HttpClientRequest.bodyJsonUnsafe({
              decision_key: input.decisionKey,
              spec_hash: pending.spec_hash,
            }),
          ),
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(decodeDecideResponse),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout(DECIDE_TIMEOUT),
          Effect.result,
        );
      // Whatever happened, show the center's state now rather than at the next poll.
      yield* refresh;
      if (posted._tag === "Failure") {
        // As for reads: the cause can hold the request, and with it the token.
        yield* Effect.logDebug("center approval decide failed", { reason: posted.failure._tag });
        return { outcome: "failed" } as const;
      }
      const reply = posted.success;
      if (reply.ok) {
        const label = reply.card?.decision_label ?? "";
        return label === ""
          ? ({ outcome: "decided" } as const)
          : ({ outcome: "decided", decisionLabel: label } as const);
      }
      const error = reply.error ?? "";
      if (error === "expired" || error.startsWith("already_")) {
        return { outcome: "already_handled" } as const;
      }
      yield* Effect.logDebug("center approval decide refused", { reason: error });
      return { outcome: "failed" } as const;
    },
    Effect.catchCause(() =>
      Effect.logDebug("center approval decide failed", { reason: "defect" }).pipe(
        Effect.as({ outcome: "failed" } as const),
      ),
    ),
  );

  yield* Effect.forever(
    refresh.pipe(Effect.ignoreCause({ log: true }), Effect.andThen(Effect.sleep(POLL_INTERVAL))),
  ).pipe(Effect.forkScoped);

  return CenterApprovalCards.of({
    current: Ref.get(stateRef),
    refresh,
    readHistory,
    decide,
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
