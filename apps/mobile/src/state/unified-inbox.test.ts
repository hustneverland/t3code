import {
  DecisionRequestId,
  EnvironmentId,
  ThreadId,
  type DecisionRequest,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { readEnvironmentScope } from "./session";
import { serverEnvironment } from "./server";
import { enqueueThreadOutboxMessage } from "./thread-outbox";
import { sendDecisionCardMessage } from "./unified-inbox";

vi.mock("./atom-registry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});
vi.mock("./server", () => ({
  environmentServerConfigsAtom: {},
  serverEnvironment: { unifiedInboxLive: vi.fn() },
}));
vi.mock("./session", () => ({ readEnvironmentScope: vi.fn(() => true) }));
vi.mock("./thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    enqueueThreadOutboxMessage: vi.fn(),
    threadOutboxManager: { queuedMessagesByThreadKeyAtom: Atom.make({}) },
  };
});
vi.mock("../lib/uuid", () => ({ uuidv4: () => "test-id" }));

const request: DecisionRequest = {
  id: DecisionRequestId.make("approval"),
  threadId: ThreadId.make("owner"),
  raisedByThreadId: ThreadId.make("owner"),
  title: "Release?",
  category: "other",
  recommendation: "Wait",
  reason: "Confirmation required",
  options: ["Now", "Later"],
  externalRef: null,
  deadlineAt: null,
  createdAt: "2026-12-12T00:00:00.000Z",
};
const input = {
  environmentId: EnvironmentId.make("local"),
  request,
  action: "reply",
  text: "Wait",
} as const;
function show(current: DecisionRequest) {
  const live = Atom.make(
    AsyncResult.success({
      decisionRequests: [current],
      approvalCards: [],
      approvalSync: { configured: false, syncedAt: null, failing: false },
    }),
  );
  vi.mocked(serverEnvironment.unifiedInboxLive).mockReturnValue(
    live as unknown as ReturnType<typeof serverEnvironment.unifiedInboxLive>,
  );
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

it("queues one answer for a keyboard submit and a tap in the same frame", async () => {
  vi.useFakeTimers();
  show(request);
  const first = sendDecisionCardMessage(input);
  expect(await sendDecisionCardMessage(input)).toBeNull();
  expect(await first).toBe(true);
  expect(await sendDecisionCardMessage(input)).toBeNull();
  expect(enqueueThreadOutboxMessage).toHaveBeenCalledTimes(1);
});

it("rejects a lost operate grant and a stale card now linked to the center", async () => {
  show(request);
  vi.mocked(readEnvironmentScope).mockReturnValueOnce(false);
  expect(await sendDecisionCardMessage(input)).toBe(false);
  show({ ...request, externalRef: "center:inbox:7" });
  expect(await sendDecisionCardMessage(input)).toBe(false);
  expect(enqueueThreadOutboxMessage).not.toHaveBeenCalled();
});

it("allows a retry after the outbox rejected the first submission", async () => {
  vi.useFakeTimers();
  show(request);
  vi.mocked(enqueueThreadOutboxMessage).mockRejectedValueOnce(new Error("offline"));
  expect(await sendDecisionCardMessage(input)).toBe(false);
  expect(await sendDecisionCardMessage(input)).toBe(true);
  expect(enqueueThreadOutboxMessage).toHaveBeenCalledTimes(2);
});
