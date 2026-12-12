import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  PERSONAL_NOTIFICATION_ACK,
  PERSONAL_NOTIFICATION_STREAM,
  PersonalNotificationAck,
  PersonalNotificationSnapshot,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as Notifications from "./PersonalNotifications.ts";

const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(PersonalNotificationSnapshot));
const decodeAck = Schema.decodeUnknownEffect(PersonalNotificationAck);
const refuse = (status: number) =>
  HttpServerResponse.empty({
    status,
    headers: { "cache-control": "no-store" },
  });

const admit = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) return refuse(403);
  const auth = yield* EnvironmentAuth;
  const verify = auth.authenticateHttpRequest(request).pipe(Effect.option);
  const session = yield* verify;
  if (session._tag === "None") return refuse(401);
  const { method, sessionId, scopes } = session.value;
  if (
    method !== "bearer-access-token" ||
    !scopes.includes(AuthOrchestrationReadScope) ||
    !scopes.includes(AuthOrchestrationOperateScope)
  )
    return refuse(403);
  return {
    sessionId,
    revoked: verify.pipe(
      Effect.repeat({
        schedule: Schedule.spaced("15 seconds"),
        until: (current) => current._tag === "None" || current.value.sessionId !== sessionId,
      }),
    ),
  };
});

const stream = HttpRouter.add(
  "GET",
  PERSONAL_NOTIFICATION_STREAM,
  Effect.gen(function* () {
    const access = yield* admit;
    if (HttpServerResponse.isHttpServerResponse(access)) return access;
    const notifications = yield* Notifications.PersonalNotifications;
    const events = yield* notifications.open(access.sessionId);
    if (events === null) return refuse(503);
    return eventStreamResponse(events.pipe(Stream.interruptWhen(access.revoked)), encodeSnapshot);
  }),
);

const ack = HttpRouter.add(
  "POST",
  PERSONAL_NOTIFICATION_ACK,
  Effect.gen(function* () {
    const access = yield* admit;
    if (HttpServerResponse.isHttpServerResponse(access)) return access;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* request.json.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(8192)),
      Effect.flatMap(decodeAck),
      Effect.option,
    );
    if (body._tag === "None") return refuse(400);
    const notifications = yield* Notifications.PersonalNotifications;
    if (!(yield* notifications.acknowledge(access.sessionId, body.value.ids))) return refuse(409);
    return HttpServerResponse.jsonUnsafe({ ok: true });
  }),
);

export const layer = Layer.merge(stream, ack).pipe(HttpRouter.provideRequest(Notifications.layer));
