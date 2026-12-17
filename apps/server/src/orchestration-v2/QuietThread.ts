import {
  type CommandId,
  isCompactionCommandMessage,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Notification,
  type OrchestrationV2ServerCommand,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";

const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      threadIds: Schema.Array(ThreadId),
      receivers: Schema.optional(Schema.Array(ThreadId)),
    }),
  ),
);

export const load = Effect.fn("QuietThread.load")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  if (!home) return new Set<ThreadId>();
  const file = path.join(home, ".local", "state", "aheng", "quiet-threads.json");
  return yield* fs.readFileString(file).pipe(
    Effect.flatMap(decode),
    Effect.map(({ threadIds, receivers }) => {
      const protectedIds = new Set(threadIds);
      for (const id of receivers ?? []) protectedIds.delete(id);
      return protectedIds;
    }),
    Effect.catch((error) =>
      error._tag === "PlatformError" && error.reason._tag === "NotFound"
        ? Effect.succeed(new Set<ThreadId>())
        : Effect.logError("Quiet threads disabled: cannot read configuration", {
            file,
            reason: error._tag,
          }).pipe(Effect.as(new Set<ThreadId>())),
    ),
  );
});

// Scope authority to one command. A nested dispatch or a worker inheriting the fiber cannot reuse it.
type Input =
  | { readonly kind: "client" | "automation"; readonly commandId: CommandId }
  | { readonly kind: "delivery"; readonly messageId: MessageId };
export const Input = Context.Reference<Input | undefined>("t3/orchestration-v2/QuietThreadInput", {
  defaultValue: () => undefined,
});

const interactiveSubjects = new Set([
  "desktop-bootstrap",
  "one-time-token",
  "administrative-bootstrap",
  "cloud-connect",
]);

export const interactive = (session: Pick<AuthenticatedSession, "subject">) =>
  interactiveSubjects.has(session.subject);

export const fromClient = (session: Pick<AuthenticatedSession, "subject">, commandId: CommandId) =>
  Effect.provideService(Input, { kind: interactive(session) ? "client" : "automation", commandId });

export const fromRun = (messageId: MessageId) =>
  Effect.provideService(Input, { kind: "delivery", messageId });

export const fromStoredMessage = (message: OrchestrationV2ConversationMessage) =>
  Effect.provideService(
    Input,
    storedInput(message) ? { kind: "delivery", messageId: message.id } : undefined,
  );

export const mixedToolResultPrefix = "claude-tool-results:";

export function isToolResult(notification: OrchestrationV2Notification | undefined, id: MessageId) {
  const kind = notification?.source.kind;
  return (
    kind === "subagent" ||
    kind === "command" ||
    (kind === "background_task" && id.startsWith(mixedToolResultPrefix))
  );
}

// Both clients send this command before the user's prompt after a long idle period.
function permitsIdleCompaction(
  message:
    | OrchestrationV2ConversationMessage
    | Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>,
) {
  return (
    message.idleCompaction === undefined ||
    (message.idleCompaction === "onReturn" &&
      message.createdBy === "user" &&
      (message.creationSource === "web" || message.creationSource === "mobile") &&
      isCompactionCommandMessage({ role: "user", ...message }))
  );
}

export function storedInput(message: OrchestrationV2ConversationMessage) {
  return (
    message.delegatedCompletion !== undefined ||
    message.notification?.source.kind === "delegated_task" ||
    (message.createdBy === "agent" &&
      (message.creationSource === "provider" || message.creationSource === "server") &&
      isToolResult(message.notification, message.id)) ||
    (message.createdBy === "user" &&
      (message.creationSource === "web" ||
        message.creationSource === "mobile" ||
        // runtime-request.respond writes an owner's asynchronous answer on the server.
        (message.creationSource === "server" &&
          message.role === "user" &&
          message.id.startsWith("async-answer:") &&
          message.notification === undefined)) &&
      message.senderThreadId === undefined &&
      message.linkedSender === undefined &&
      message.scheduledTaskId === undefined &&
      message.context?.guest === undefined &&
      permitsIdleCompaction(message))
  );
}

export function refuses(command: OrchestrationV2ServerCommand, input: Input | undefined) {
  const interactive = input?.kind === "client" && input.commandId === command.commandId;
  switch (command.type) {
    case "message.dispatch":
      if (input?.kind === "delivery" && input.messageId === command.messageId) return false;
      return (
        !interactive ||
        command.guestMessageId !== undefined ||
        command.context?.guest !== undefined ||
        command.senderThreadId !== undefined ||
        command.linkedSender !== undefined ||
        command.scheduledTaskId !== undefined ||
        command.notification !== undefined ||
        command.delegatedCompletion !== undefined ||
        !permitsIdleCompaction(command)
      );
    case "thread.guest-message.submit":
      return true;
    case "thread.metadata.update":
      return command.continuation !== undefined && !interactive;
    case "thread.create":
      return command.initialMessage !== undefined && !interactive;
    case "thread.merge_back":
    case "queued-run.edit":
    case "queued-message.promote-to-steer":
    case "queued-run.start":
    case "queue.resume":
    case "runtime-request.respond":
      return !interactive;
    default:
      return false;
  }
}
