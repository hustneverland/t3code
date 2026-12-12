import {
  parseDecisionCardMessageId,
  type DecisionRequestId,
  type EnvironmentId,
  type MessageId,
  type UnifiedInboxSnapshot,
} from "@t3tools/contracts";

import type { ThreadListV2InboxSource } from "../features/threads/threadListV2";

export function decisionRequestKey(
  environmentId: EnvironmentId,
  requestId: DecisionRequestId,
): string {
  return `${environmentId}:${requestId}`;
}

/** The requests that a card reply still in the outbox answers. */
export function queuedDecisionRequestKeys(
  queuedMessages: Iterable<{
    readonly environmentId: EnvironmentId;
    readonly messageId: MessageId;
  }>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const message of queuedMessages) {
    const reply = parseDecisionCardMessageId(message.messageId);
    if (reply !== null) keys.add(decisionRequestKey(message.environmentId, reply.requestId));
  }
  return keys;
}

/**
 * One environment's inbox as the list shows it. A request the user answered from its card is
 * left out while the reply waits in the outbox, and after that until a new snapshot says whether
 * the server resolved it.
 */
export function presentUnifiedInbox(input: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: UnifiedInboxSnapshot;
  readonly queuedRequestKeys: ReadonlySet<string>;
  /** The snapshot each answered request was in when its reply was sent. */
  readonly answeredIn: ReadonlyMap<string, UnifiedInboxSnapshot>;
}): ThreadListV2InboxSource {
  const { snapshot } = input;
  const shown = snapshot.decisionRequests.filter((request) => {
    const key = decisionRequestKey(input.environmentId, request.id);
    return !input.queuedRequestKeys.has(key) && input.answeredIn.get(key) !== snapshot;
  });
  return {
    environmentId: input.environmentId,
    decisionRequests:
      shown.length === snapshot.decisionRequests.length ? snapshot.decisionRequests : shown,
    approvalCards: snapshot.approvalCards,
    approvalSync: snapshot.approvalSync,
  };
}

/** Whether two builds list the same requests and cards, so the list can keep its layout. */
export function unifiedInboxesAreEqual(
  previous: ReadonlyArray<ThreadListV2InboxSource>,
  next: ReadonlyArray<ThreadListV2InboxSource>,
): boolean {
  return (
    previous.length === next.length &&
    previous.every((inbox, index) => {
      const other = next[index]!;
      return (
        inbox.environmentId === other.environmentId &&
        inbox.approvalCards === other.approvalCards &&
        inbox.approvalSync === other.approvalSync &&
        inbox.decisionRequests.length === other.decisionRequests.length &&
        inbox.decisionRequests.every(
          (request, requestIndex) => request === other.decisionRequests[requestIndex],
        )
      );
    })
  );
}
