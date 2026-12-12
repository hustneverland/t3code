import { OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as DecisionRequests from "../../../unifiedInbox/DecisionRequests.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readThread } from "../../threadAccess.ts";
import { DecisionToolkit } from "./tools.ts";

// The service's messages are built from its own attributes, so they are safe to return.
const decisionFailure = (
  error:
    | DecisionRequests.DecisionRequestThreadNotFoundError
    | DecisionRequests.DecisionRequestInvalidError
    | DecisionRequests.DecisionRequestNotOpenError
    | DecisionRequests.DecisionRequestStorageError,
) =>
  new OrchestratorMcpFailure({
    code:
      error._tag === "DecisionRequestStorageError"
        ? "orchestration_error"
        : error._tag === "DecisionRequestThreadNotFoundError"
          ? "thread_not_found"
          : "invalid_request",
    message: error.message,
  });

// A command-line client names its thread. An agent cannot speak for or withdraw
// requests from a different thread by supplying that thread's id.
const decisionThread = Effect.fnUntraced(function* (threadId?: ThreadId) {
  const { caller, projection } = yield* readThread(threadId);
  if (caller !== undefined && caller.id !== projection.thread.id) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "An agent can only manage decision requests in its own thread.",
    });
  }
  return projection.thread.id;
});

export const layer = McpToolAccess.toLayer(DecisionToolkit, {
  request_decision: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    ({ threadId, deadline, ...input }) =>
      Effect.gen(function* () {
        const target = yield* decisionThread(threadId);
        const requests = yield* DecisionRequests.DecisionRequests;
        const request = yield* requests
          .create({ ...input, threadId: target, deadlineAt: deadline })
          .pipe(Effect.mapError(decisionFailure));
        return { requestId: request.id, threadId: request.threadId };
      }),
  ),
  withdraw_decision_request: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    ({ threadId, requestId }) =>
      Effect.gen(function* () {
        const target = yield* decisionThread(threadId);
        const requests = yield* DecisionRequests.DecisionRequests;
        yield* requests
          .withdraw({ id: requestId, threadId: target })
          .pipe(Effect.mapError(decisionFailure));
        return { requestId, withdrawn: true as const };
      }),
  ),
});
