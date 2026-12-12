import { OrchestratorMcpFailure } from "@t3tools/contracts";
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

export const layer = McpToolAccess.toLayer(DecisionToolkit, {
  request_decision: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    ({ threadId, deadline, ...input }) =>
      Effect.gen(function* () {
        // Resolves the caller's own thread when none is named, and refuses a missing one.
        const { projection } = yield* readThread(threadId);
        const requests = yield* DecisionRequests.DecisionRequests;
        const request = yield* requests
          .create({ ...input, threadId: projection.thread.id, deadlineAt: deadline })
          .pipe(Effect.mapError(decisionFailure));
        return { requestId: request.id, threadId: request.threadId };
      }),
  ),
  withdraw_decision_request: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    ({ threadId, requestId }) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(threadId);
        const requests = yield* DecisionRequests.DecisionRequests;
        yield* requests
          .withdraw({ id: requestId, threadId: projection.thread.id })
          .pipe(Effect.mapError(decisionFailure));
        return { requestId, withdrawn: true as const };
      }),
  ),
});
