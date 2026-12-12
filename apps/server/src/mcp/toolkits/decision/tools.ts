import {
  OrchestratorMcpFailure,
  OrchestratorMcpRequestDecisionInput,
  OrchestratorMcpRequestDecisionResult,
  OrchestratorMcpWithdrawDecisionRequestInput,
  OrchestratorMcpWithdrawDecisionRequestResult,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as DecisionRequests from "../../../unifiedInbox/DecisionRequests.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    DecisionRequests.DecisionRequests,
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};

// Neither tool is hidden from outside clients: `t3 thread request-decision` reaches them with
// the thread's id, since a command line has no thread of its own.
export const DecisionToolkit = Toolkit.make(
  Tool.make("request_decision", {
    ...shared,
    description:
      "Ask the user to decide what only they may: money out, sending to customers or outside, irreversible deletion, loosening security or permissions, global rules, their own word, or a choice you cannot settle. Shows a card in their Waiting on you list. Does not block: keep doing what does not depend on it. They answer in this thread. Not for what you can decide or look up.",
    parameters: OrchestratorMcpRequestDecisionInput,
    success: OrchestratorMcpRequestDecisionResult,
  })
    .annotate(Tool.Title, "Ask the user for a decision")
    .annotate(Tool.Destructive, false),
  Tool.make("withdraw_decision_request", {
    ...shared,
    description:
      "Withdraw a `request_decision` request that no longer needs the user, by `requestId`.",
    parameters: OrchestratorMcpWithdrawDecisionRequestInput,
    success: OrchestratorMcpWithdrawDecisionRequestResult,
  })
    .annotate(Tool.Title, "Withdraw a decision request")
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true),
);
