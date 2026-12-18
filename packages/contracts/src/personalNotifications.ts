import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId } from "./baseSchemas.ts";

export const PERSONAL_NOTIFICATION_STREAM = "/api/personal-notifications/stream";
export const PERSONAL_NOTIFICATION_ACK = "/api/personal-notifications/ack";
/**
 * The thread a duty center approval card's alert names. A card belongs to no thread; the phone
 * opens every alert as a thread link, and the app turns this one into its inbox.
 */
export const PERSONAL_NOTIFICATION_CENTER_THREAD = "center-approvals";

const DeliveryId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const PersonalNotificationAck = Schema.Struct({
  ids: Schema.Array(DeliveryId).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
});

export const PersonalNotificationEvents = Schema.Array(
  Schema.Struct({
    id: DeliveryId,
    threadId: ThreadId,
    kind: Schema.Literals(["decision", "approval", "input", "failed", "answer"]),
    title: Schema.String.check(Schema.isMaxLength(100)),
  }),
).check(Schema.isMaxLength(50));

export const PersonalNotificationSnapshot = Schema.Struct({
  environmentId: EnvironmentId,
  counts: Schema.Struct({
    running: Schema.Int,
    waiting: Schema.Int,
    answered: Schema.Int,
    problems: Schema.Int,
  }),
  events: PersonalNotificationEvents,
});
export type PersonalNotificationSnapshot = typeof PersonalNotificationSnapshot.Type;
