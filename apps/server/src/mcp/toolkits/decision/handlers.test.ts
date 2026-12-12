import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  type DecisionRequest,
  DecisionRequestId,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as DecisionRequests from "../../../unifiedInbox/DecisionRequests.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const callerThreadId = ThreadId.make("owner-thread");
const otherThreadId = ThreadId.make("other-thread");
const environmentId = EnvironmentId.make("mcp-decision-environment");

const threadScope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "mcp-decision-session",
  thread: {
    threadId: callerThreadId,
    providerSessionId: "mcp-decision-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};
const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "client:session-1",
  thread: undefined,
  client: { sessionId: "session-1", label: "t3 thread cli", access },
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
});
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-decision", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-decision", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const ASK = {
  title: "Resend the corrected reports to the customer?",
  reason: "Sending to a customer needs the owner.",
  category: "external_send",
  recommendation: "Wait for the code fix, then resend.",
  options: ["Wait, then resend", "Resend now"],
};

interface Calls {
  readonly created: Array<DecisionRequests.DecisionRequestCreateInput>;
  readonly withdrawn: Array<{ readonly id: DecisionRequestId; readonly threadId: ThreadId }>;
}

const stored = (input: DecisionRequests.DecisionRequestCreateInput): DecisionRequest => ({
  id: DecisionRequestId.make("dr-1"),
  threadId: input.threadId,
  raisedByThreadId: input.threadId,
  title: input.title,
  reason: input.reason,
  category: input.category,
  recommendation: input.recommendation,
  options: input.options,
  externalRef: input.externalRef ?? null,
  deadlineAt: input.deadlineAt ?? null,
  createdAt: "2026-12-12T00:00:00.000Z",
});

const makeLayer = (
  calls: Calls,
  create: DecisionRequests.DecisionRequests["Service"]["create"] = (input) =>
    Effect.sync(() => {
      calls.created.push(input);
      return stored(input);
    }),
) =>
  McpHttpServer.layerDecisionToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.succeed(id === "missing-thread" ? null : McpToolAccessTestkit.liveThreadShell(id)),
        getProjectThreadRecords: ({ threadId }) =>
          Effect.succeed(
            McpToolAccessTestkit.idleThreadProjection(
              McpToolAccessTestkit.liveThreadShell(threadId),
            ),
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(DecisionRequests.DecisionRequests)({
        create,
        withdraw: (input) =>
          Effect.sync(() => {
            calls.withdrawn.push(input);
          }),
      }),
    ),
  );

const call = (
  name: string,
  args: Record<string, unknown>,
  invocation: McpInvocationContext.McpInvocationScope,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

it.effect("an agent raises a decision request on its own thread without naming it", () => {
  const calls: Calls = { created: [], withdrawn: [] };
  return Effect.gen(function* () {
    const result = yield* call(
      "request_decision",
      { ...ASK, externalRef: "center:inbox:3868", deadline: "2026-12-12T12:00:00+08:00" },
      threadScope,
    );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({ requestId: "dr-1", threadId: callerThreadId });
    expect(calls.created).toEqual([
      {
        ...ASK,
        threadId: callerThreadId,
        externalRef: "center:inbox:3868",
        deadlineAt: "2026-12-12T12:00:00+08:00",
      },
    ]);
  }).pipe(Effect.provide(makeLayer(calls)));
});

it.effect("does not let a thread agent impersonate another requester", () => {
  const calls: Calls = { created: [], withdrawn: [] };
  return Effect.gen(function* () {
    const create = yield* call(
      "request_decision",
      { ...ASK, threadId: otherThreadId },
      threadScope,
    );
    const withdraw = yield* call(
      "withdraw_decision_request",
      { requestId: "dr-1", threadId: otherThreadId },
      threadScope,
    );
    expect(declaredFailure(create)).toMatchObject({ code: "capability_denied" });
    expect(declaredFailure(withdraw)).toMatchObject({ code: "capability_denied" });
    expect(calls).toEqual({ created: [], withdrawn: [] });
  }).pipe(Effect.provide(makeLayer(calls)));
});

it.effect("a command-line client must name the thread, and may not write when read-only", () => {
  const calls: Calls = { created: [], withdrawn: [] };
  return Effect.gen(function* () {
    // The tool is offered to outside clients: the CLI is one.
    const server = yield* McpServer.McpServer;
    expect(server.tools.map(({ tool }) => tool.name).toSorted()).toEqual([
      "request_decision",
      "withdraw_decision_request",
    ]);

    const untargeted = yield* call("request_decision", ASK, clientScope("full-access"));
    expect(declaredFailure(untargeted)).toMatchObject({ code: "target_required" });

    const readOnly = yield* call(
      "request_decision",
      { ...ASK, threadId: otherThreadId },
      clientScope("read-only"),
    );
    expect(declaredFailure(readOnly)).toMatchObject({ code: "capability_denied" });

    const missing = yield* call(
      "request_decision",
      { ...ASK, threadId: "missing-thread" },
      clientScope("full-access"),
    );
    expect(declaredFailure(missing)).toMatchObject({ code: "thread_not_found" });
    expect(calls.created).toEqual([]);

    const targeted = yield* call(
      "request_decision",
      { ...ASK, threadId: otherThreadId },
      clientScope("full-access"),
    );
    expect(targeted.structuredContent).toEqual({ requestId: "dr-1", threadId: otherThreadId });
    expect(calls.created.map((input) => input.threadId)).toEqual([otherThreadId]);
  }).pipe(Effect.provide(makeLayer(calls)));
});

it.effect("refuses a request the schema or the service rejects, with the reason", () => {
  const calls: Calls = { created: [], withdrawn: [] };
  return Effect.gen(function* () {
    const oneOption = yield* call(
      "request_decision",
      { ...ASK, options: ["Only one"] },
      threadScope,
    ).pipe(Effect.flip);
    expect(oneOption.message).toContain("options");

    const unknownCategory = yield* call(
      "request_decision",
      { ...ASK, category: "urgent" },
      threadScope,
    ).pipe(Effect.flip);
    expect(unknownCategory.message).toContain("category");

    const tooMany = yield* call("request_decision", ASK, threadScope);
    expect(declaredFailure(tooMany)).toEqual({
      _tag: "OrchestratorMcpFailure",
      code: "invalid_request",
      message:
        "This thread already has 10 open decision requests. Withdraw one that no longer matters first.",
    });
  }).pipe(
    Effect.provide(
      makeLayer(calls, () =>
        Effect.fail(new DecisionRequests.DecisionRequestInvalidError({ problem: "too_many_open" })),
      ),
    ),
  );
});

it.effect("withdraws a request for the calling thread", () => {
  const calls: Calls = { created: [], withdrawn: [] };
  return Effect.gen(function* () {
    const result = yield* call("withdraw_decision_request", { requestId: "dr-1" }, threadScope);
    expect(result.structuredContent).toEqual({ requestId: "dr-1", withdrawn: true });
    expect(calls.withdrawn).toEqual([{ id: "dr-1", threadId: callerThreadId }]);
  }).pipe(Effect.provide(makeLayer(calls)));
});
