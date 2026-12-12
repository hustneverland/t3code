import { useAtomValue } from "@effect/atom-react";
import {
  CommandId,
  centerInboxId,
  decisionCardMessageId,
  MessageId,
  type DecisionRequest,
  type EnvironmentId,
  type UnifiedInboxSnapshot,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import type { ThreadListV2InboxSource } from "../features/threads/threadListV2";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { enqueueThreadOutboxMessage, threadOutboxManager } from "./thread-outbox";
import {
  decisionRequestKey,
  presentUnifiedInbox,
  queuedDecisionRequestKeys,
  unifiedInboxesAreEqual,
} from "./unified-inbox-model";

const NO_INBOXES: ReadonlyArray<ThreadListV2InboxSource> = [];
const NO_INBOXES_ATOM = Atom.make(NO_INBOXES).pipe(Atom.withLabel("mobile-unified-inbox:off"));

/** Requests answered from a card here, with the snapshot each was in when its reply was sent. */
const answeredDecisionRequestsAtom = Atom.make<ReadonlyMap<string, UnifiedInboxSnapshot>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("mobile-unified-inbox:answered-requests"));

// Older servers lack the subscription, so only environments that advertise it are asked. The
// ids travel as one JSON key, so the family below holds one atom per set of environments.
const unifiedInboxEnvironmentIdsKeyAtom = Atom.make((get) => {
  const environmentIds: Array<EnvironmentId> = [];
  for (const [environmentId, config] of get(environmentServerConfigsAtom)) {
    if (config.environment.capabilities.unifiedInbox === true) environmentIds.push(environmentId);
  }
  return JSON.stringify(environmentIds.sort());
}).pipe(Atom.withLabel("mobile-unified-inbox:environment-ids"));

const unifiedInboxesAcross = Atom.family((environmentIdsKey: string) => {
  const sources = (JSON.parse(environmentIdsKey) as Array<EnvironmentId>).map((environmentId) => ({
    environmentId,
    atom: serverEnvironment.unifiedInboxLive({ environmentId, input: {} }),
  }));
  let previous = NO_INBOXES;
  return Atom.make((get) => {
    const queuedRequestKeys = queuedDecisionRequestKeys(
      Object.values(get(threadOutboxManager.queuedMessagesByThreadKeyAtom)).flat(),
    );
    const answeredIn = get(answeredDecisionRequestsAtom);
    const next = sources.flatMap(({ environmentId, atom }) => {
      const result = get(atom);
      // A loading or failed subscription reads as an empty inbox.
      return AsyncResult.isSuccess(result)
        ? [
            presentUnifiedInbox({
              environmentId,
              snapshot: result.value,
              queuedRequestKeys,
              answeredIn,
            }),
          ]
        : [];
    });
    // Any outbox write lands here; the list keeps its layout while nothing it shows changed.
    if (!unifiedInboxesAreEqual(previous, next)) previous = next;
    return previous;
  }).pipe(Atom.withLabel(`mobile-unified-inbox:across:${environmentIdsKey}`));
});

const unifiedInboxesAtom = Atom.make((get) =>
  get(unifiedInboxesAcross(get(unifiedInboxEnvironmentIdsKeyAtom))),
).pipe(Atom.withLabel("mobile-unified-inbox"));

/** The live inbox of every environment that serves one; none while `enabled` is false. */
export function useUnifiedInboxes(enabled: boolean): ReadonlyArray<ThreadListV2InboxSource> {
  return useAtomValue(enabled ? unifiedInboxesAtom : NO_INBOXES_ATOM);
}

// A reply the server refused leaves the outbox without a new snapshot; past this the card returns.
const ANSWERED_HOLD_MS = 15_000;

function setAnswered(key: string, snapshot: UnifiedInboxSnapshot | null) {
  const answered = new Map(appAtomRegistry.get(answeredDecisionRequestsAtom));
  if (snapshot === null) answered.delete(key);
  else answered.set(key, snapshot);
  appAtomRegistry.set(answeredDecisionRequestsAtom, answered);
}

/**
 * Sends the user's answer to a decision request as their own message to its thread. The server
 * resolves that one request by the message's id, so nothing else is called. The card leaves the
 * list at once; false means the message could not be queued and the card is back.
 */
export async function sendDecisionCardMessage(input: {
  readonly environmentId: EnvironmentId;
  readonly request: DecisionRequest;
  readonly action: "accept" | "reply";
  readonly text: string;
}): Promise<boolean> {
  const { environmentId, request } = input;
  if (centerInboxId(request.externalRef) !== null) return false;
  const key = decisionRequestKey(environmentId, request.id);
  const live = appAtomRegistry.get(
    serverEnvironment.unifiedInboxLive({ environmentId, input: {} }),
  );
  const snapshot = AsyncResult.isSuccess(live) ? live.value : null;
  if (snapshot !== null) {
    setAnswered(key, snapshot);
    setTimeout(() => {
      if (appAtomRegistry.get(answeredDecisionRequestsAtom).get(key) === snapshot) {
        setAnswered(key, null);
      }
    }, ANSWERED_HOLD_MS);
  }
  try {
    await enqueueThreadOutboxMessage({
      environmentId,
      threadId: request.threadId,
      messageId: MessageId.make(decisionCardMessageId(input.action, request.id, uuidv4())),
      commandId: CommandId.make(uuidv4()),
      text: input.text,
      attachments: [],
      dispatchMode: "queue",
      createdAt: new Date().toISOString(),
    });
    return true;
  } catch {
    setAnswered(key, null);
    return false;
  }
}
