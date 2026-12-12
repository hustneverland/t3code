import { UnifiedInboxError, type UnifiedInboxSnapshot } from "@t3tools/contracts";
import * as Stream from "effect/Stream";

import type * as CenterApprovalCards from "./CenterApprovalCards.ts";
import type * as DecisionRequests from "./DecisionRequests.ts";

/**
 * What waits on the user beyond thread state: open decision requests and the duty center's
 * pending approval cards. One stream, so a client that pairs a request with its card by
 * reference never holds one without the other.
 */
export function streamSnapshots(
  decisionRequests: DecisionRequests.DecisionRequests["Service"],
  approvalCards: CenterApprovalCards.CenterApprovalCards["Service"],
): Stream.Stream<UnifiedInboxSnapshot, UnifiedInboxError> {
  return Stream.zipLatest(decisionRequests.streamOpen, approvalCards.streamChanges).pipe(
    Stream.map(([requests, center]) => ({
      decisionRequests: requests,
      approvalCards: center.cards,
      approvalSync: center.sync,
    })),
    Stream.mapError((error) => new UnifiedInboxError({ message: error.message })),
  );
}
