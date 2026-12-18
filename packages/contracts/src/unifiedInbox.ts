import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Why a decision belongs to the user alone. Every category except `other` is one an agent may
 * not settle by itself, so it sorts ahead of ordinary decisions.
 */
export const DecisionRequestCategory = Schema.Literals([
  "money",
  "external_send",
  "irreversible_delete",
  "security_relax",
  "global_rule",
  "owner_statement",
  "other",
]);
export type DecisionRequestCategory = typeof DecisionRequestCategory.Type;

export function isRedLineDecisionCategory(category: DecisionRequestCategory): boolean {
  return category !== "other";
}

export const DecisionRequestResolution = Schema.Literals([
  "accepted",
  "replied",
  "user_message",
  "withdrawn",
  "thread_archived",
  "thread_settled",
  "thread_deleted",
]);
export type DecisionRequestResolution = typeof DecisionRequestResolution.Type;

export const DecisionRequestId = TrimmedNonEmptyString.pipe(Schema.brand("DecisionRequestId"));
export type DecisionRequestId = typeof DecisionRequestId.Type;

export const DECISION_REQUEST_MIN_OPTIONS = 2;
export const DECISION_REQUEST_MAX_OPTIONS = 3;

/** A decision an agent asks the user to make without stopping its work. Open ones only. */
export const DecisionRequest = Schema.Struct({
  id: DecisionRequestId,
  /** The listed thread the request shows under, following hidden children to their visible parent. */
  threadId: ThreadId,
  raisedByThreadId: ThreadId,
  title: Schema.String,
  reason: Schema.String,
  category: DecisionRequestCategory,
  recommendation: Schema.String,
  options: Schema.Array(Schema.String),
  /** An id in another system, such as `center:inbox:3868`, that the same decision also has. */
  externalRef: Schema.NullOr(Schema.String),
  deadlineAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
});
export type DecisionRequest = typeof DecisionRequest.Type;

const DECISION_ACCEPT_PREFIX = "decision-accept:";
const DECISION_REPLY_PREFIX = "decision-reply:";

/**
 * The id of the message a decision card sends for the user. The server resolves that one request
 * by it, where any other message from the user resolves every open request of the thread.
 */
export function decisionCardMessageId(
  action: "accept" | "reply",
  requestId: DecisionRequestId,
  nonce: string,
): string {
  return `${action === "accept" ? DECISION_ACCEPT_PREFIX : DECISION_REPLY_PREFIX}${requestId}:${nonce}`;
}

export function parseDecisionCardMessageId(
  messageId: string,
): { readonly action: "accept" | "reply"; readonly requestId: DecisionRequestId } | null {
  const action = messageId.startsWith(DECISION_ACCEPT_PREFIX)
    ? ("accept" as const)
    : messageId.startsWith(DECISION_REPLY_PREFIX)
      ? ("reply" as const)
      : null;
  if (action === null) return null;
  const rest = messageId.slice(
    (action === "accept" ? DECISION_ACCEPT_PREFIX : DECISION_REPLY_PREFIX).length,
  );
  const end = rest.lastIndexOf(":");
  const requestId = end <= 0 ? "" : rest.slice(0, end).trim();
  return requestId === "" ? null : { action, requestId: DecisionRequestId.make(requestId) };
}

/** The reference a decision request carries when the duty center tracks the same decision. */
export function centerInboxRef(inboxId: number): string {
  return `center:inbox:${inboxId}`;
}

/** A linked request stays read-only even if the center's pending page no longer lists it. */
export function centerInboxId(externalRef: string | null): number | null {
  const match = /^center:inbox:([1-9]\d*)$/.exec(externalRef ?? "");
  if (match === null) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
}

/**
 * A pending approval card the duty center holds. It is decided in DingTalk, or here when the
 * server holds the owner's approval token (`CenterApprovalSync.canDecide`).
 */
export const CenterApprovalCard = Schema.Struct({
  cardId: Schema.String,
  inboxId: Schema.Int,
  title: Schema.String,
  summary: Schema.String,
  options: Schema.Array(Schema.Struct({ key: Schema.String, label: Schema.String })),
  expiresAt: IsoDateTime,
  createdAt: IsoDateTime,
});
export type CenterApprovalCard = typeof CenterApprovalCard.Type;

export const CenterApprovalSync = Schema.Struct({
  /** False when this server has no center address or token, so it never asks. */
  configured: Schema.Boolean,
  /** When the cards were last read successfully; they are that old. */
  syncedAt: Schema.NullOr(IsoDateTime),
  /** The latest read failed, so the cards are the ones from `syncedAt`. */
  failing: Schema.Boolean,
  /** This server holds the owner's approval token, so a card's options can be picked here. */
  canDecide: Schema.optionalKey(Schema.Boolean),
});
export type CenterApprovalSync = typeof CenterApprovalSync.Type;

/** The user picks one option of a pending card; `cardId` names the exact version they saw. */
export const CenterApprovalDecideInput = Schema.Struct({
  cardId: TrimmedNonEmptyString,
  inboxId: Schema.Int,
  decisionKey: TrimmedNonEmptyString,
});
export type CenterApprovalDecideInput = typeof CenterApprovalDecideInput.Type;

/**
 * - `decided`: this pick was recorded.
 * - `already_handled`: the card was decided, expired or replaced first (in DingTalk, say).
 * - `unavailable`: no center or approval token is configured here.
 * - `failed`: no confirmation came back from the center; the card state after a refresh is what counts.
 */
export const CenterApprovalDecideOutcome = Schema.Literals([
  "decided",
  "already_handled",
  "unavailable",
  "failed",
]);
export type CenterApprovalDecideOutcome = typeof CenterApprovalDecideOutcome.Type;

export const CenterApprovalDecideResult = Schema.Struct({
  outcome: CenterApprovalDecideOutcome,
  /** The option recorded, when `decided`. */
  decisionLabel: Schema.optionalKey(Schema.String),
});
export type CenterApprovalDecideResult = typeof CenterApprovalDecideResult.Type;

export const UnifiedInboxSnapshot = Schema.Struct({
  decisionRequests: Schema.Array(DecisionRequest),
  approvalCards: Schema.Array(CenterApprovalCard),
  approvalSync: CenterApprovalSync,
});
export type UnifiedInboxSnapshot = typeof UnifiedInboxSnapshot.Type;

export const UnifiedInboxSubscribeInput = Schema.Struct({});
export type UnifiedInboxSubscribeInput = typeof UnifiedInboxSubscribeInput.Type;

export class UnifiedInboxError extends Schema.TaggedError<UnifiedInboxError>()(
  "UnifiedInboxError",
  { message: Schema.String },
) {}
