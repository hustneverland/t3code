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
  // Checked by `allowedApproveUrl`, not here: a bad link must drop only itself, not the list.
  approve_url: Schema.optional(Schema.Unknown),
});

/** Where the center's approval page may live unless `DUTY_CENTER_APPROVE_HOSTS` says otherwise. */
const DEFAULT_APPROVE_HOSTS: ReadonlySet<string> = new Set(["approve.shiyanjia.com"]);

/**
 * The approval page hosts this server will link to: `DUTY_CENTER_APPROVE_HOSTS`, a comma
 * separated list of host names (with `:port` when not 443), or the default when it is unset.
 * Set to an empty value, it allows none, which turns the button off.
 */
export function approveHostsFrom(value: string | undefined): ReadonlySet<string> {
  if (value === undefined) return DEFAULT_APPROVE_HOSTS;
  return new Set(
    value
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter((host) => host !== ""),
  );
}

/**
 * The center's approval link, if it is one this server may hand to a browser: https, no user
 * name or password, and on an allowed host. Anything else, including a link a tampered center
 * row points at another site, is dropped, so the card shows no button.
 */
export function allowedApproveUrl(raw: unknown, hosts: ReadonlySet<string>): string | null {
  if (typeof raw !== "string" || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  if (!hosts.has(url.host.toLowerCase())) return null;
  return url.href;
}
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
  approveHosts: ReadonlySet<string>,
): ReadonlyArray<CenterApprovalCard> {
  return rows
    .flatMap((row) => {
      const expiresAt = isoOrNull(row.expires_at);
      const createdAt = isoOrNull(row.created_at);
      if (row.status !== "pending" || expiresAt === null || createdAt === null) return [];
      if (expiresAt <= now) return [];
      const approveUrl = allowedApproveUrl(row.approve_url, approveHosts);
      return [
        {
          cardId: row.card_id,
          inboxId: row.inbox_id,
          title: row.title,
          summary: row.summary,
          options: row.options_json.map(({ key, label }) => ({ key, label })),
          expiresAt,
          createdAt,
          ...(approveUrl === null ? {} : { approveUrl }),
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

  // GET only. Deciding a card is DingTalk's or the center's approval page's job; this server
  // holds no credential that may, and only passes the page's address on.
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
        sync: { configured: true, syncedAt: previous.sync.syncedAt, failing: true },
      });
    }
    yield* publish({
      cards: presentCenterCards(
        result.success.items,
        now,
        approveHostsFrom(env.DUTY_CENTER_APPROVE_HOSTS),
      ),
      sync: { configured: true, syncedAt: now, failing: false },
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

  yield* Effect.forever(
    refresh.pipe(Effect.ignoreCause({ log: true }), Effect.andThen(Effect.sleep(POLL_INTERVAL))),
  ).pipe(Effect.forkScoped);

  return CenterApprovalCards.of({
    current: Ref.get(stateRef),
    refresh,
    readHistory,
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
