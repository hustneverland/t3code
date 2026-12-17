import { assert, it } from "@effect/vitest";
import { NodeId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as QuietThread from "./QuietThread.ts";

const handoffThreadId = ThreadId.make("thread:quiet-handoff");
const protectedThreadId = ThreadId.make("thread:quiet-protected");

const child = (
  id: string,
  overrides: { readonly parentThreadId?: ThreadId; readonly nodeId?: string } = {},
) => ({
  id: ThreadId.make(id),
  lineage: {
    rootThreadId: overrides.parentThreadId ?? handoffThreadId,
    parentThreadId: overrides.parentThreadId ?? handoffThreadId,
    relationshipToParent: "subagent" as const,
  },
  forkedFrom: { type: "node" as const, nodeId: NodeId.make(overrides.nodeId ?? `node:${id}`) },
});

const topLevel = (id: ThreadId) => ({
  id,
  lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
});

const settings = {
  protectedIds: new Set([protectedThreadId, handoffThreadId]),
  handoff: { threadId: handoffThreadId },
} as unknown as Parameters<typeof QuietThread.scheduledRunGuard>[0];

// The parent's tasks: one quiet handoff, one ordinary app-owned delegate.
const projections = {
  getThreadRecords: (_threadId: ThreadId, _fields: unknown, filter?: unknown) => {
    const [nodeId] = (filter as { subagentIds: ReadonlyArray<string> }).subagentIds;
    const tasks: Record<string, unknown> = {
      "node:thread:quiet-child": {
        origin: "app_owned",
        childThreadId: ThreadId.make("thread:quiet-child"),
        quietDelivery: true,
      },
      "node:thread:plain-child": {
        origin: "app_owned",
        childThreadId: ThreadId.make("thread:plain-child"),
        quietDelivery: false,
      },
    };
    const task = nodeId === undefined ? undefined : tasks[nodeId];
    return Effect.succeed({ subagents: task === undefined ? [] : [task] });
  },
} as never;

it.effect("refuses scheduled runs where dispatch refuses them", () =>
  Effect.gen(function* () {
    const guard = QuietThread.scheduledRunGuard(settings, projections);
    assert.isTrue(yield* guard(topLevel(protectedThreadId)));
    assert.isTrue(yield* guard(child("thread:quiet-child")));
    assert.isFalse(yield* guard(child("thread:plain-child")));
    assert.isFalse(
      yield* guard(
        child("thread:other-parent-child", { parentThreadId: ThreadId.make("thread:elsewhere") }),
      ),
    );
    assert.isFalse(yield* guard(topLevel(ThreadId.make("thread:receiver"))));
  }),
);

it.effect("refuses nothing without quiet settings", () =>
  Effect.gen(function* () {
    const guard = QuietThread.scheduledRunGuard(undefined, projections);
    assert.isFalse(yield* guard(topLevel(protectedThreadId)));
    assert.isFalse(yield* guard(child("thread:quiet-child")));
  }),
);
