import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  centerDecideConfirmMessage,
  centerDecideConfirmTitle,
  centerDecideOutcomeNotice,
  type WaitingItem,
} from "@t3tools/client-runtime/state/unified-inbox";
import {
  AuthOrchestrationOperateScope,
  centerInboxId,
  decisionCardMessageId,
  MessageId,
  type EnvironmentId,
  type UnifiedInboxSnapshot,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { readThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { readUnifiedInboxSnapshot, useUnifiedInboxSnapshots } from "../../state/unifiedInbox";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "../../types";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  buildSidebarInbox,
  buildSidebarInboxItems,
  dingTalkDetailCommand,
  type SidebarInboxThreads,
} from "./unifiedInbox.logic";

const ANSWERED_EXPANDED_KEY = "t3code:sidebar:inbox-answered-expanded";
const PROBLEMS_EXPANDED_KEY = "t3code:sidebar:inbox-problems-expanded";
const DINGTALK_APP_URL = "dingtalk://dingtalkclient/";

type Thread = EnvironmentThreadShell;
export type SidebarDecisionRequestItem = Extract<
  WaitingItem<Thread>,
  { readonly kind: "decision-request" }
>;
type SidebarApprovalCardItem = Extract<WaitingItem<Thread>, { readonly kind: "approval-card" }>;

function threadKeyOf(thread: Pick<Thread, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

/**
 * The unified inbox at the top of the sidebar: what to list, which lines are open, and the
 * actions of its cards. Returns null while `threads` is null, which is the inbox turned off.
 */
export function useSidebarInbox(input: {
  readonly threads: SidebarInboxThreads<Thread> | null;
  /** The environment the sidebar is filtered to, or null for all. */
  readonly environmentId: EnvironmentId | null;
  /** Every thread of the sidebar's environments, for naming a card's source threads. */
  readonly allThreads: readonly Thread[];
  /** The threads a project filter lists, or null without one. Requests of other threads hide. */
  readonly scopedThreads: readonly Thread[] | null;
  readonly waitingExpanded: boolean;
  readonly routeThreadKey: string | null;
}) {
  const gt = useGT();
  const enabled = input.threads !== null;
  const liveSnapshots = useUnifiedInboxSnapshots(enabled);
  const [answeredExpanded, setAnsweredExpanded] = useLocalStorage(
    ANSWERED_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  const [problemsExpanded, setProblemsExpanded] = useLocalStorage(
    PROBLEMS_EXPANDED_KEY,
    false,
    Schema.Boolean,
  );
  // One card shows its details and one its reply box at a time; both change the list's layout.
  const [detailsCard, setDetailsCard] = useState<string | null>(null);
  const [replyCard, setReplyCard] = useState<string | null>(null);
  const [sendingCards, setSendingCards] = useState<ReadonlySet<string>>(() => new Set());
  const [sentRequests, setSentRequests] = useState<
    ReadonlyMap<string, UnifiedInboxSnapshot | null>
  >(() => new Map());
  // State lags a second click that lands before the first one renders.
  const inFlightRef = useRef(new Set<string>());
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const decideCenterCard = useAtomCommand(serverEnvironment.decideCenterApprovalCard, {
    reportFailure: false,
  });
  const { copyToClipboard } = useCopyToClipboard<{ command: string }>({
    onCopy: ({ command }) => {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: gt`Copied "${{ command }}". Send it to the approval bot in DingTalk.`,
        }),
      );
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy the command for DingTalk`,
          description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
        }),
      );
    },
  });

  const send = async (
    item: SidebarDecisionRequestItem,
    action: "accept" | "reply",
    text: string,
  ) => {
    if (centerInboxId(item.request.externalRef) !== null || inFlightRef.current.has(item.key))
      return false;
    inFlightRef.current.add(item.key);
    setSendingCards((current) => new Set(current).add(item.key));
    const { request, environmentId } = item;
    const thread = readThreadShell(scopeThreadRef(environmentId, request.threadId));
    const result = await startTurn({
      environmentId,
      input: {
        threadId: request.threadId,
        message: {
          // The server resolves this one request by the id; any other message resolves them all.
          messageId: MessageId.make(decisionCardMessageId(action, request.id, randomUUID())),
          role: "user",
          text,
          attachments: [],
        },
        runtimeMode: thread?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        interactionMode: thread?.interactionMode ?? DEFAULT_INTERACTION_MODE,
        // A thread at work takes the answer after its current run instead of being steered.
        dispatchMode: "queue",
      },
    });
    inFlightRef.current.delete(item.key);
    setSendingCards((current) => {
      const next = new Set(current);
      next.delete(item.key);
      return next;
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to send message.`,
            description:
              thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
          }),
        );
      }
      return false;
    }
    // The server drops the request once the message commits. Until this environment's next
    // snapshot says so, the card stays out of the list.
    const sentFrom = readUnifiedInboxSnapshot(environmentId);
    setSentRequests((current) => new Map(current).set(item.key, sentFrom));
    setReplyCard((current) => (current === item.key ? null : current));
    return true;
  };

  const acceptRecommendation = useStableCallback((item: SidebarDecisionRequestItem) => {
    const { title, recommendation } = item.request;
    void send(
      item,
      "accept",
      gt`Go with the recommendation for "${{ title }}": ${{ recommendation }}`,
    );
  });
  const sendReply = useStableCallback((item: SidebarDecisionRequestItem, text: string) =>
    send(item, "reply", text),
  );
  const toggleDetails = useStableCallback((key: string) =>
    setDetailsCard((current) => (current === key ? null : key)),
  );
  const openReply = useStableCallback((key: string) => setReplyCard(key));
  const closeReply = useStableCallback((key: string) =>
    setReplyCard((current) => (current === key ? null : current)),
  );
  const decideInDingTalk = useStableCallback((inboxId: number) => {
    const command = dingTalkDetailCommand(inboxId);
    copyToClipboard(command, { command });
    // Today's opener takes web links only, so this is a no-op until it allows the scheme.
    void settlePromise(async () => readLocalApi()?.shell.openExternal(DINGTALK_APP_URL));
  });
  // Picks one option of a center approval card here instead of in DingTalk, after a confirm.
  const decideApprovalCard = useStableCallback(
    async (
      item: SidebarApprovalCardItem,
      option: { readonly key: string; readonly label: string },
    ) => {
      const environmentId = item.deciderEnvironmentId;
      if (
        environmentId === undefined ||
        inFlightRef.current.has(item.key) ||
        !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      )
        return;
      const confirmed = await settlePromise(async () =>
        readLocalApi()?.dialogs.confirm(
          `${centerDecideConfirmTitle(option.label, m)}\n${centerDecideConfirmMessage(item.card.title, m)}`,
        ),
      );
      if (confirmed._tag === "Failure" || confirmed.value !== true) return;
      if (inFlightRef.current.has(item.key)) return;
      inFlightRef.current.add(item.key);
      setSendingCards((current) => new Set(current).add(item.key));
      const result = await decideCenterCard({
        environmentId,
        input: { cardId: item.card.cardId, inboxId: item.card.inboxId, decisionKey: option.key },
      });
      inFlightRef.current.delete(item.key);
      setSendingCards((current) => {
        const next = new Set(current);
        next.delete(item.key);
        return next;
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: centerDecideOutcomeNotice({ outcome: "failed" }, option.label, m).message,
            description:
              thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
          }),
        );
        return;
      }
      const notice = centerDecideOutcomeNotice(result.value, option.label, m);
      toastManager.add(
        stackedThreadToast({ type: notice.success ? "success" : "error", title: notice.message }),
      );
    },
  );
  const toggleAnswered = useStableCallback(() => setAnsweredExpanded((value) => !value));
  const toggleProblems = useStableCallback(() => setProblemsExpanded((value) => !value));

  if (input.threads === null) return null;

  const snapshots =
    input.environmentId === null
      ? liveSnapshots
      : liveSnapshots.filter((entry) => entry.environmentId === input.environmentId);
  const scopedThreadKeys =
    input.scopedThreads === null ? null : new Set(input.scopedThreads.map(threadKeyOf));
  const inbox = buildSidebarInbox({
    threads: input.threads,
    snapshots,
    sentRequests,
    isRequestListed: (environmentId, request) =>
      scopedThreadKeys === null ||
      scopedThreadKeys.has(scopedThreadKey(scopeThreadRef(environmentId, request.threadId))),
  });
  const { items, entries } = buildSidebarInboxItems({
    inbox,
    waitingExpanded: input.waitingExpanded,
    answeredExpanded,
    problemsExpanded,
    routeThreadKey: input.routeThreadKey,
  });
  const sourceThreadTitles = new Map<string, string>();
  for (const item of inbox.waiting) {
    if (item.kind !== "approval-card") continue;
    for (const source of item.sources) {
      if (source.kind !== "thread") continue;
      const key = scopedThreadKey(scopeThreadRef(source.environmentId, source.threadId));
      const title = input.allThreads.find((thread) => threadKeyOf(thread) === key)?.title;
      if (title !== undefined) sourceThreadTitles.set(key, title);
    }
  }

  return {
    ...inbox,
    items,
    entries,
    /** Threads whose home row carries the Answered mark. */
    answeredThreadKeys: new Set(inbox.answered.map(threadKeyOf)),
    sourceThreadTitles,
    answeredExpanded,
    problemsExpanded,
    toggleAnswered,
    toggleProblems,
    detailsCard,
    replyCard,
    sendingCards,
    toggleDetails,
    openReply,
    closeReply,
    acceptRecommendation,
    sendReply,
    decideInDingTalk,
    decideApprovalCard,
    /** Changes whenever an inbox line opens or closes, so list motion can skip that frame. */
    layoutKey: [answeredExpanded, problemsExpanded, detailsCard, replyCard].join(":"),
  };
}

export type SidebarInboxView = NonNullable<ReturnType<typeof useSidebarInbox>>;
