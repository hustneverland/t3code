import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  centerInboxId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentScope } from "../../state/session";
import { cn } from "../../lib/utils";
import { formatRelativeTimeLabel, formatShortTimestamp } from "../../timestampFormat";
import type { SidebarListMarker } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Input } from "../ui/input";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SortableSidebarMarker } from "./SidebarListMarkers";
import {
  DECISION_CATEGORY_LABEL,
  formatInboxTimeLeft,
  formatInboxWaited,
  inboxFailureLabel,
  inboxSourceThreadName,
  resolveInboxAnsweredAt,
  type SidebarInboxEntry,
  type SidebarInboxProblem,
} from "./unifiedInbox.logic";
import type { SidebarInboxView } from "./useSidebarInbox";

type Thread = EnvironmentThreadShell;
type EntryOf<Kind extends SidebarInboxEntry<Thread>["kind"]> = Extract<
  SidebarInboxEntry<Thread>,
  { readonly kind: Kind }
>;

const TAG_TONES = {
  red: "bg-destructive/8 text-destructive-foreground dark:bg-destructive/16",
  blue: "bg-info/8 text-info-foreground dark:bg-info/16",
  gray: "bg-sidebar-foreground/8 text-sidebar-muted-foreground",
} as const;

const CARD_CLASS_NAME =
  "mx-0.5 grid min-w-0 grid-cols-1 gap-1.5 rounded-lg border border-warning/20 bg-warning/5 p-2.5 text-sidebar-foreground";
const CARD_BODY_CLASS_NAME = "text-sm leading-normal text-sidebar-foreground/85";
const REFERENCE_ROW_CLASS_NAME =
  "flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-(--sidebar-row-content-inset) py-1 text-left text-sm text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function useNowMs(): number {
  return Date.parse(`${useNowMinute()}:00.000Z`);
}

/** A small label that clips inside a narrow sidebar instead of pushing its line wider. */
function InboxTag(props: { tone: keyof typeof TAG_TONES; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 min-w-0 items-center rounded-sm px-1.5 text-xs font-medium",
        TAG_TONES[props.tone],
      )}
    >
      <span className="truncate">{props.children}</span>
    </span>
  );
}

export function SidebarWaitingHeader(props: {
  count: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <SortableSidebarMarker
      marker="attention-header"
      data-testid="sidebar-attention-header"
      className="relative mx-0.5 h-8"
    >
      <CollapsibleSectionHeader
        data-sidebar-row="shelf:attention"
        onClick={props.onToggle}
        expanded={props.expanded}
        variant="shelf"
        tone="waiting"
        data-testid="sidebar-attention-shelf-toggle"
        accessory={<span className="text-xs font-medium tabular-nums">{props.count}</span>}
      >
        {gt({ context: "sidebar section: what stops until the user acts" })`Waiting on you`}
      </CollapsibleSectionHeader>
    </SortableSidebarMarker>
  );
}

function DecisionRequestCard(props: {
  marker: SidebarListMarker;
  entry: EntryOf<"decision-request">;
  inbox: SidebarInboxView;
  onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowMs();
  const [draft, setDraft] = useState("");
  const { item } = props.entry;
  const { request } = item;
  const { inbox } = props;
  const showsDetails = inbox.detailsCard === item.key;
  const centerId = centerInboxId(request.externalRef);
  const replying = centerId === null && inbox.replyCard === item.key;
  const sending = inbox.sendingCards.has(item.key);
  const reply = draft.trim();
  const submitReply = () => {
    if (reply.length === 0 || sending) return;
    void inbox.sendReply(item, reply).then((sent) => {
      if (sent) setDraft("");
    });
  };
  const handleReplyKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    // Typing here must not reach the list's shortcuts.
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      submitReply();
    } else if (event.key === "Escape") {
      event.preventDefault();
      inbox.closeReply(item.key);
    }
  };
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid="sidebar-inbox-decision"
      className="py-0.5"
    >
      <div className={CARD_CLASS_NAME}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-sidebar-muted-foreground">
          {request.category !== "other" ? (
            <InboxTag tone="red">
              {gt({ context: "a decision an agent may not make itself" })`Red line`}
              {" · "}
              {m(DECISION_CATEGORY_LABEL[request.category])}
            </InboxTag>
          ) : (
            <InboxTag tone="blue">{gt`Waiting for your call`}</InboxTag>
          )}
          <span className="ms-auto shrink-0 tabular-nums">
            {formatInboxWaited(request.createdAt, nowMs, m)}
          </span>
        </div>
        <button
          type="button"
          data-sidebar-row={props.marker}
          data-sidebar-parent="shelf:attention"
          aria-expanded={showsDetails}
          onClick={() => inbox.toggleDetails(item.key)}
          className="flex w-full cursor-pointer items-start gap-1 rounded-sm text-left text-base leading-snug font-semibold outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="min-w-0 flex-1 wrap-anywhere">{request.title}</span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "mt-1 size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
              !showsDetails && "-rotate-90",
            )}
          />
        </button>
        <p className={cn(CARD_BODY_CLASS_NAME, "whitespace-pre-wrap wrap-anywhere")}>
          {gt`Recommendation: ${{ text: request.recommendation }}`}
        </p>
        {showsDetails ? (
          <>
            <p className={cn(CARD_BODY_CLASS_NAME, "wrap-anywhere")}>
              {gt`Why only you: ${{ text: request.reason }}`}
            </p>
            {request.options.length > 0 ? (
              <ul className={cn(CARD_BODY_CLASS_NAME, "list-disc ps-4 wrap-anywhere")}>
                {request.options.map((option) => (
                  <li key={option}>{option}</li>
                ))}
              </ul>
            ) : null}
          </>
        ) : null}
        {replying ? (
          <form
            className="mt-0.5 flex items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              submitReply();
            }}
          >
            <div className="min-w-0 flex-1">
              <Input
                nativeInput
                autoFocus
                size="compact"
                dir="auto"
                value={draft}
                disabled={sending}
                aria-label={gt`Reply to this request`}
                placeholder={gt`Reply to this request`}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={handleReplyKeyDown}
                onBlur={() => {
                  if (reply.length === 0) inbox.closeReply(item.key);
                }}
              />
            </div>
            <Button type="submit" size="sm-multiline" disabled={sending || reply.length === 0}>
              {gt({ context: "verb, sends the typed reply" })`Send`}
            </Button>
          </form>
        ) : (
          <div className="mt-0.5 flex flex-wrap gap-1.5">
            {centerId !== null ? (
              <Button
                size="sm-multiline"
                variant="warning-outline"
                onClick={() => inbox.decideInDingTalk(centerId)}
              >
                {gt`Decide in DingTalk`}
              </Button>
            ) : (
              <>
                <Button
                  size="sm-multiline"
                  disabled={sending}
                  onClick={() => inbox.acceptRecommendation(item)}
                >
                  {gt`Go with the recommendation`}
                </Button>
                <Button
                  size="sm-multiline"
                  variant="outline"
                  disabled={sending}
                  onClick={() => inbox.openReply(item.key)}
                >
                  {gt({ context: "verb, opens a box to answer a decision request" })`Reply`}
                </Button>
              </>
            )}
            <Button
              size="sm-multiline"
              variant="outline"
              onClick={() =>
                props.onOpenThread(scopeThreadRef(item.environmentId, request.threadId))
              }
            >
              {gt({ context: "verb, opens the thread a request came from" })`Open thread`}
            </Button>
          </div>
        )}
      </div>
    </SortableSidebarMarker>
  );
}

/**
 * A center approval card. It is decided in DingTalk, or here with one button per option when a
 * host holds the owner's approval token.
 */
function ApprovalCard(props: {
  marker: SidebarListMarker;
  entry: EntryOf<"approval-card">;
  inbox: SidebarInboxView;
  onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowMs();
  const { item } = props.entry;
  const { card } = item;
  const [request] = item.requests;
  const deciderEnvironmentId = item.deciderEnvironmentId ?? null;
  const canOperate = useEnvironmentScope(
    deciderEnvironmentId ?? item.environmentId,
    AuthOrchestrationOperateScope,
  );
  const decidesHere = deciderEnvironmentId !== null && canOperate && card.options.length > 0;
  const deciding = props.inbox.sendingCards.has(item.key);
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid="sidebar-inbox-approval"
      className="py-0.5"
    >
      <div className={CARD_CLASS_NAME}>
        <div className="flex min-w-0 items-center">
          <InboxTag tone="red">
            {gt({ context: "an approval request the duty center holds" })`Approval card`}
            {" · "}
            {formatInboxTimeLeft(card.expiresAt, nowMs, m)}
          </InboxTag>
        </div>
        <p className="text-base leading-snug font-semibold wrap-anywhere">{card.title}</p>
        {card.summary.length > 0 ? (
          <p className={cn(CARD_BODY_CLASS_NAME, "wrap-anywhere")}>{card.summary}</p>
        ) : null}
        {card.options.length > 0 && !decidesHere ? (
          <ul className={cn(CARD_BODY_CLASS_NAME, "list-disc ps-4 wrap-anywhere")}>
            {card.options.map((option) => (
              <li key={option.key}>{option.label}</li>
            ))}
          </ul>
        ) : null}
        {request === undefined ? null : (
          <p className={cn(CARD_BODY_CLASS_NAME, "wrap-anywhere")}>
            {gt`Recommendation: ${{ text: request.recommendation }}`}
          </p>
        )}
        <div className="flex min-w-0 flex-wrap gap-1">
          {item.sources.map((source) =>
            source.kind === "dingtalk" ? (
              <InboxTag key="dingtalk" tone="gray">
                {gt({ context: "where an approval came from" })`DingTalk card`}
              </InboxTag>
            ) : source.kind === "center" ? (
              <InboxTag key="center" tone="gray">
                {gt({ context: "where an approval came from" })`Center ticket`}
              </InboxTag>
            ) : (
              <InboxTag
                key={scopedThreadKey(scopeThreadRef(source.environmentId, source.threadId))}
                tone="gray"
              >
                {inboxSourceThreadName(
                  props.inbox.sourceThreadTitles.get(
                    scopedThreadKey(scopeThreadRef(source.environmentId, source.threadId)),
                  ),
                ) ?? gt({ context: "where an approval came from" })`Owner thread`}
              </InboxTag>
            ),
          )}
        </div>
        {decidesHere ? (
          <div
            className="mt-0.5 flex flex-wrap gap-1.5"
            data-testid="sidebar-inbox-approval-options"
          >
            {card.options.map((option, index) => (
              <Button
                key={option.key}
                size="sm-multiline"
                variant={index === 0 ? "default" : "outline"}
                disabled={deciding}
                onClick={() => void props.inbox.decideApprovalCard(item, option)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        ) : null}
        <div className="mt-0.5 flex flex-wrap gap-1.5">
          <Button
            size="sm-multiline"
            variant="warning-outline"
            data-sidebar-row={props.marker}
            data-sidebar-parent="shelf:attention"
            onClick={() => props.inbox.decideInDingTalk(card.inboxId)}
          >
            {gt`Decide in DingTalk`}
          </Button>
          {request === undefined ? null : (
            <Button
              size="sm-multiline"
              variant="outline"
              onClick={() =>
                props.onOpenThread(scopeThreadRef(item.environmentId, request.threadId))
              }
            >
              {gt({ context: "verb, opens the thread a request came from" })`Open thread`}
            </Button>
          )}
        </div>
      </div>
    </SortableSidebarMarker>
  );
}

function CenterSyncLine(props: { marker: SidebarListMarker; entry: EntryOf<"center-sync"> }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <SortableSidebarMarker marker={props.marker} data-testid="sidebar-inbox-center-sync">
      <p className="px-(--sidebar-row-content-inset) py-1 text-sm text-warning-foreground">
        {props.entry.syncedAt === null
          ? gt`Center unavailable`
          : gt`Center synced at ${{ time: formatShortTimestamp(props.entry.syncedAt, timestampFormat) }}`}
      </p>
    </SortableSidebarMarker>
  );
}

function useProblemText(problem: SidebarInboxProblem<Thread>): string {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  if (problem.overdueAt !== null) {
    return gt`Check-in at ${{ time: formatShortTimestamp(problem.overdueAt, timestampFormat) }} passed with no word`;
  }
  return inboxFailureLabel(problem.thread, m);
}

function threadName(thread: Thread): string {
  return inboxSourceThreadName(thread.title) ?? thread.title;
}

function ResultToggle(props: {
  shelf: "answered" | "problems";
  label: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  summary: string;
}) {
  return (
    <div className="min-w-0" data-testid={`sidebar-inbox-${props.shelf}`}>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              data-sidebar-row={`shelf:${props.shelf}`}
              aria-expanded={props.expanded}
              onClick={props.onToggle}
              className={cn(
                "flex h-8 w-full cursor-pointer items-center gap-1 rounded-md px-2 text-left text-sm font-medium outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                props.shelf === "problems"
                  ? "text-warning-foreground"
                  : "text-sidebar-foreground/85",
              )}
            >
              <span className="truncate">{props.label}</span>{" "}
              <span className="shrink-0 tabular-nums">{props.count}</span>
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 transition-transform",
                  !props.expanded && "-rotate-90",
                )}
              />
            </button>
          }
        />
        <TooltipPopup>{props.summary}</TooltipPopup>
      </Tooltip>
    </div>
  );
}

function ProblemsToggle(props: { first: SidebarInboxProblem<Thread>; inbox: SidebarInboxView }) {
  const gt = useGT();
  const text = useProblemText(props.first);
  return (
    <ResultToggle
      shelf="problems"
      label={gt({
        context: "unified inbox: threads with a failed run or a missed check-in",
      })`Problems`}
      count={props.inbox.problems.length}
      expanded={props.inbox.problemsExpanded}
      onToggle={props.inbox.toggleProblems}
      summary={`${threadName(props.first.thread)} · ${text}`}
    />
  );
}

/** A pointer to a thread that stays in its own section; opening it is all the row does. */
function ReferenceRow(props: {
  marker: SidebarListMarker;
  shelf: "answered" | "problems";
  thread: Thread;
  /** Short text beside the title. */
  meta?: ReactNode;
  /** A sentence under the title. */
  detail?: ReactNode;
  onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const { thread } = props;
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-inbox-${props.shelf}-row`}
      className="mx-0.5"
    >
      <button
        type="button"
        data-sidebar-row={props.marker}
        data-sidebar-parent={`shelf:${props.shelf}`}
        onClick={() => props.onOpenThread(scopeThreadRef(thread.environmentId, thread.id))}
        className={REFERENCE_ROW_CLASS_NAME}
      >
        <span className="grid min-w-0 flex-1">
          <span className="truncate">{threadName(thread)}</span>
          {props.detail === undefined ? null : (
            <span className="text-sm text-sidebar-foreground/80">{props.detail}</span>
          )}
        </span>
        {props.meta === undefined ? null : (
          <span className="shrink-0 text-xs text-sidebar-muted-foreground tabular-nums">
            {props.meta}
          </span>
        )}
        <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-sidebar-muted-foreground" />
      </button>
    </SortableSidebarMarker>
  );
}

function AnsweredRow(props: {
  marker: SidebarListMarker;
  entry: EntryOf<"answered">;
  onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const m = useMessages();
  const nowMs = useNowMs();
  const answeredAt = resolveInboxAnsweredAt(props.entry.thread);
  return (
    <ReferenceRow
      marker={props.marker}
      shelf="answered"
      thread={props.entry.thread}
      meta={answeredAt === null ? undefined : formatRelativeTimeLabel(answeredAt, nowMs, m)}
      onOpenThread={props.onOpenThread}
    />
  );
}

function ProblemRow(props: {
  marker: SidebarListMarker;
  entry: EntryOf<"problem">;
  onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const text = useProblemText(props.entry);
  return (
    <ReferenceRow
      marker={props.marker}
      shelf="problems"
      thread={props.entry.thread}
      {...(props.entry.overdueAt === null ? { meta: text } : { detail: text })}
      onOpenThread={props.onOpenThread}
    />
  );
}

/** One unified inbox entry that is not a thread row: a card, a fold line, or a reference. */
export function SidebarInboxEntryRow(props: {
  marker: SidebarListMarker;
  inbox: SidebarInboxView;
  onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const { marker, inbox, onOpenThread } = props;
  const entry = inbox.entries.get(marker);
  if (entry === undefined) return null;
  switch (entry.kind) {
    case "approval-card":
      return (
        <ApprovalCard marker={marker} entry={entry} inbox={inbox} onOpenThread={onOpenThread} />
      );
    case "decision-request":
      return (
        <DecisionRequestCard
          marker={marker}
          entry={entry}
          inbox={inbox}
          onOpenThread={onOpenThread}
        />
      );
    case "center-sync":
      return <CenterSyncLine marker={marker} entry={entry} />;
    case "results":
      return (
        <SortableSidebarMarker marker={marker} className="mx-0.5 flex items-center gap-1 py-1">
          {inbox.problems[0] && <ProblemsToggle first={inbox.problems[0]} inbox={inbox} />}
          {inbox.answered.length > 0 && (
            <ResultToggle
              shelf="answered"
              label={gt({
                context: "unified inbox: the user's own question has an unread answer",
              })`Answered`}
              count={inbox.answered.length}
              expanded={inbox.answeredExpanded}
              onToggle={inbox.toggleAnswered}
              summary={gt`You asked, it answered, you have not looked`}
            />
          )}
        </SortableSidebarMarker>
      );
    case "answered":
      return <AnsweredRow marker={marker} entry={entry} onOpenThread={onOpenThread} />;
    case "problem":
      return <ProblemRow marker={marker} entry={entry} onOpenThread={onOpenThread} />;
  }
}
