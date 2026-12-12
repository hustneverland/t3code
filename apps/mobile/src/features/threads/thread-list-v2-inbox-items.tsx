import { parseOwnerTitle } from "@t3tools/client-runtime/state/owner-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope, centerInboxId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentScope } from "../../state/session";
import { sendDecisionCardMessage } from "../../state/unified-inbox";
import type { OpenThread } from "../home/HostPressurePill";
import { showListNotice } from "../home/list-notice";
import {
  closeDecisionReply,
  openDecisionReply,
  readDecisionReplyDraft,
  setDecisionReplyDraft,
  toggleDecisionCardExpanded,
  useDecisionCardState,
  useDecisionReplyOpen,
} from "./decisionCardState";
import { ThreadListV2WaitingShelfHeader } from "./thread-list-v2-items";
import type {
  ThreadListV2ApprovalCardListItem,
  ThreadListV2DecisionRequestListItem,
  ThreadListV2InboxFoldListItem,
  ThreadListV2InboxListItem,
  ThreadListV2InboxReferenceListItem,
} from "./threadListV2";

type Pane = "screen" | "sidebar";

const DINGTALK_URL = "dingtalk://dingtalkclient/";

const TAG_TONES = {
  red: ["bg-danger", "text-danger-foreground"],
  blue: ["bg-primary/10", "text-primary-text"],
  green: ["bg-adaptive-emerald-500-a12-a16", "text-adaptive-emerald-700-300"],
  amber: ["bg-warning", "text-warning-foreground"],
} as const;

/** Stable keys for labels that keep their order and may repeat, as two threads may share a title. */
function keyedLabels(labels: ReadonlyArray<string>) {
  const seen = new Map<string, number>();
  return labels.map((label) => {
    const repeat = seen.get(label) ?? 0;
    seen.set(label, repeat + 1);
    return { key: repeat === 0 ? label : `${label}#${repeat}`, label };
  });
}

function InboxTag(props: { readonly tone: keyof typeof TAG_TONES; readonly label: string }) {
  const [background, foreground] = TAG_TONES[props.tone];
  return (
    <View className={cn("min-w-0 shrink rounded px-1.5 py-0.5", background)}>
      <Text className={cn("text-xs font-t3-bold", foreground)} numberOfLines={1}>
        {props.label}
      </Text>
    </View>
  );
}

const BUTTON_TONES = {
  primary: ["border-primary bg-primary", "text-primary-foreground"],
  plain: ["border-border bg-card", "text-foreground"],
  danger: ["border-danger-border bg-danger", "text-danger-foreground"],
} as const;

/** A card action sized for a thumb: 40pt tall, as wide as its label. */
function CardButton(props: {
  readonly label: string;
  readonly tone?: keyof typeof BUTTON_TONES;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const [container, label] = BUTTON_TONES[props.tone ?? "plain"];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled === true }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "min-h-10 items-center justify-center rounded-lg border px-3.5 active:opacity-70",
        container,
        props.disabled === true && "opacity-50",
      )}
    >
      <Text className={cn("text-sm font-t3-medium", label)} numberOfLines={1}>
        {props.label}
      </Text>
    </Pressable>
  );
}

function InboxCard(props: { readonly pane: Pane; readonly children: ReactNode }) {
  return (
    <View
      className={cn(
        "mt-2 gap-1.5 rounded-[14px] border px-3.5 py-3",
        props.pane === "sidebar"
          ? "mx-1 border-drawer-border bg-card"
          : "mx-4 border-border bg-card",
      )}
    >
      {props.children}
    </View>
  );
}

function DecisionRequestCard(props: {
  readonly item: ThreadListV2DecisionRequestListItem;
  readonly pane: Pane;
  readonly onOpenThread: OpenThread;
  readonly onRevealItem: (item: ThreadListV2InboxListItem) => void;
}) {
  const gt = useGT();
  const { item } = props;
  const { request } = item;
  const centerId = centerInboxId(request.externalRef);
  const canSend = useEnvironmentScope(item.environmentId, AuthOrchestrationOperateScope);
  const { replying, draft, expanded } = useDecisionCardState(item.key);
  const send = async (action: "accept" | "reply", text: string) => {
    const queued = await sendDecisionCardMessage({
      environmentId: item.environmentId,
      request,
      action,
      text,
    });
    if (queued === false) Dialog.alert(gt`Could not send your answer. Try again.`);
    return queued;
  };
  const submitReply = () => {
    const text = readDecisionReplyDraft(item.key).trim();
    if (text.length === 0) return;
    closeDecisionReply(item.key);
    // A reply that could not be queued keeps its draft for the card that comes back.
    void send("reply", text).then((queued) => {
      if (queued) setDecisionReplyDraft(item.key, "");
    });
  };
  return (
    <InboxCard pane={props.pane}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${item.tagLabel}, ${request.title}`}
        accessibilityState={{ expanded }}
        className="gap-1.5 active:opacity-70"
        onPress={() => toggleDecisionCardExpanded(item.key)}
      >
        <View className="flex-row items-center gap-2">
          <InboxTag tone={item.tier === "red" ? "red" : "blue"} label={item.tagLabel} />
          <Text className="ml-auto shrink-0 text-xs tabular-nums text-foreground-tertiary">
            {item.waitedLabel}
          </Text>
        </View>
        <Text className="text-base font-t3-medium">{request.title}</Text>
        <Text className="text-sm text-foreground-muted">
          {gt`Recommendation: ${{ text: request.recommendation }}`}
        </Text>
        {expanded ? (
          <>
            {request.reason.length > 0 ? (
              <Text className="text-sm text-foreground-muted">
                {gt`Why only you: ${{ text: request.reason }}`}
              </Text>
            ) : null}
            {keyedLabels(request.options).map((option) => (
              // Options are read-only here; the user answers in words or takes the recommendation.
              <Text key={option.key} className="text-sm text-foreground-muted">
                {`· ${option.label}`}
              </Text>
            ))}
          </>
        ) : null}
      </Pressable>
      <View className="mt-0.5 flex-row flex-wrap gap-2">
        {centerId !== null ? (
          <DingTalkButton inboxId={centerId} />
        ) : (
          <>
            <CardButton
              tone="primary"
              disabled={!canSend}
              label={gt`Go with the recommendation`}
              onPress={() => {
                void send(
                  "accept",
                  gt`Go with the recommendation for "${{ title: request.title }}": ${{ recommendation: request.recommendation }}`,
                );
              }}
            />
            <CardButton
              disabled={!canSend}
              label={gt({
                context: "decision card button, opens a one-line reply to the request",
              })`Reply`}
              onPress={() =>
                replying ? closeDecisionReply(item.key) : openDecisionReply(item.key)
              }
            />
          </>
        )}
        <CardButton
          label={gt({ context: "decision card button, opens the thread that asked" })`Open thread`}
          onPress={() =>
            props.onOpenThread({
              environmentId: item.environmentId,
              threadId: request.threadId,
            })
          }
        />
      </View>
      {centerId === null && replying ? (
        <View className="mt-0.5 flex-row items-center gap-2">
          {/* Uncontrolled, so an input method composing text is never interrupted; the key
              remounts it when a recycled cell draws another request. */}
          <AppTextInput
            key={item.key}
            autoFocus
            accessibilityLabel={gt`Reply to this request`}
            className="min-h-10 flex-1 rounded-lg py-2 text-sm"
            defaultValue={draft}
            placeholder={gt`Reply to this request`}
            returnKeyType="send"
            submitBehavior="blurAndSubmit"
            onChangeText={(text) => setDecisionReplyDraft(item.key, text)}
            onSubmitEditing={submitReply}
            onFocus={() => props.onRevealItem(item)}
            onBlur={() => {
              if (readDecisionReplyDraft(item.key).trim().length === 0) {
                closeDecisionReply(item.key);
              }
            }}
          />
          <CardButton
            tone="primary"
            label={gt({ context: "verb, sends the message" })`Send`}
            disabled={!canSend || draft.trim().length === 0}
            onPress={submitReply}
          />
        </View>
      ) : null}
    </InboxCard>
  );
}

function DingTalkButton({ inboxId }: { readonly inboxId: number }) {
  const gt = useGT();
  const decideInDingTalk = async () => {
    // The approval bot in DingTalk reads this command in Chinese, whatever the app's language.
    const command = `详情 ${inboxId}`;
    if (await tryCopyTextWithHaptic(command, { target: "approval-command" })) {
      showListNotice(gt`Copied "${{ command }}". Send it to the approval bot in DingTalk.`);
    }
    // Android would need a manifest query to ask first, so open and let a missing app fail.
    await tryOpenExternalUrl(DINGTALK_URL);
  };
  return (
    <CardButton
      tone="danger"
      label={gt`Decide in DingTalk`}
      onPress={() => void decideInDingTalk()}
    />
  );
}

function ApprovalCard(props: {
  readonly item: ThreadListV2ApprovalCardListItem;
  readonly pane: Pane;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const { item } = props;
  const { card, threadId } = item;
  return (
    <InboxCard pane={props.pane}>
      <View className="flex-row">
        <InboxTag tone="red" label={item.tagLabel} />
      </View>
      <Text className="text-base font-t3-medium" numberOfLines={3}>
        {card.title}
      </Text>
      {card.summary.length > 0 ? (
        <Text className="text-sm text-foreground-muted" numberOfLines={3}>
          {card.summary}
        </Text>
      ) : null}
      {item.recommendation === null ? null : (
        <Text className="text-sm text-foreground-muted" numberOfLines={3}>
          {gt`Recommendation: ${{ text: item.recommendation }}`}
        </Text>
      )}
      {/* Plain lines: a card is decided in DingTalk, so its options are not buttons here. */}
      {card.options.map((option) => (
        <Text key={option.key} className="text-sm text-foreground-muted" numberOfLines={2}>
          {`· ${option.label}`}
        </Text>
      ))}
      <View className="flex-row flex-wrap gap-1">
        {keyedLabels(item.sourceLabels).map((source) => (
          <View
            key={source.key}
            className="max-w-full rounded bg-adaptive-neutral-500-a10-a16 px-1.5 py-0.5"
          >
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {source.label}
            </Text>
          </View>
        ))}
      </View>
      <View className="mt-0.5 flex-row flex-wrap gap-2">
        <DingTalkButton inboxId={card.inboxId} />
        {threadId === null ? null : (
          <CardButton
            label={gt({
              context: "decision card button, opens the thread that asked",
            })`Open thread`}
            onPress={() => props.onOpenThread({ environmentId: item.environmentId, threadId })}
          />
        )}
      </View>
    </InboxCard>
  );
}

function InboxLine(props: { readonly pane: Pane; readonly label: string }) {
  return (
    <Text
      className={cn(
        "mt-3 text-xs",
        props.pane === "sidebar"
          ? "px-3 text-drawer-foreground-muted"
          : "px-5 text-foreground-tertiary",
      )}
    >
      {props.label}
    </Text>
  );
}

function InboxFoldRow(props: {
  readonly item: ThreadListV2InboxFoldListItem;
  readonly pane: Pane;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const { item } = props;
  const answered = item.kind === "answered";
  const tag = answered
    ? gt({
        context: "thread list: threads whose answer the user has not opened, with their count",
      })`Answered ${{ count: item.count }}`
    : gt({
        context: "thread list: threads with a failed run or a missed check-in, with their count",
      })`Problems ${{ count: item.count }}`;
  const summary = answered ? gt`You asked, it answered, you have not looked` : item.summary;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={summary === null ? tag : `${tag}, ${summary}`}
      accessibilityHint={
        answered
          ? item.expanded
            ? gt`Collapses the answered threads.`
            : gt`Expands the answered threads.`
          : item.expanded
            ? gt`Collapses the threads with problems.`
            : gt`Expands the threads with problems.`
      }
      accessibilityState={{ disabled: item.disabled, expanded: item.expanded }}
      disabled={item.disabled}
      onPress={props.onToggle}
      className={cn(
        "mt-2 min-h-11 flex-row items-center gap-2",
        props.pane === "sidebar" ? "px-3" : "px-5",
      )}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <InboxTag tone={answered ? "green" : "amber"} label={tag} />
      {summary === null ? null : (
        <Text
          className={cn(
            "min-w-0 flex-1 text-xs",
            props.pane === "sidebar" ? "text-drawer-foreground-muted" : "text-foreground-muted",
          )}
          numberOfLines={1}
        >
          {summary}
        </Text>
      )}
      <View className="ml-auto">
        <SymbolView
          name="chevron.down"
          size={10}
          tintColorClassName={
            props.pane === "sidebar" ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
          }
          type="monochrome"
          style={{ transform: [{ rotate: item.expanded ? "180deg" : "0deg" }] }}
        />
      </View>
    </Pressable>
  );
}

function InboxReferenceRow(props: {
  readonly item: ThreadListV2InboxReferenceListItem;
  readonly pane: Pane;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
}) {
  const { item } = props;
  const sidebar = props.pane === "sidebar";
  const title = parseOwnerTitle(item.thread.title)?.name || item.thread.title;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${item.detail}`}
      onPress={() => props.onSelectThread(item.thread)}
      className={cn("min-h-11 flex-row items-center gap-2", sidebar ? "px-3" : "px-5")}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <Text
        className={cn("min-w-0 flex-1 text-sm", sidebar ? "text-drawer-foreground" : undefined)}
        numberOfLines={1}
      >
        {title}
      </Text>
      <Text
        className={cn(
          "max-w-[55%] shrink-0 text-xs tabular-nums",
          item.kind === "problems"
            ? "text-warning-foreground"
            : sidebar
              ? "text-drawer-foreground-muted"
              : "text-foreground-tertiary",
        )}
        numberOfLines={1}
      >
        {item.detail}
      </Text>
      <SymbolView
        name="chevron.right"
        size={10}
        tintColorClassName={sidebar ? "accent-drawer-foreground-muted" : "accent-foreground-muted"}
        type="monochrome"
      />
    </Pressable>
  );
}

/** Every unified inbox row that is not a thread card: the header, the cards, and the one-line rows. */
export function ThreadListV2InboxRow(props: {
  readonly item: ThreadListV2InboxListItem;
  readonly pane?: Pane;
  readonly onToggleWaitingShelf: () => void;
  readonly onToggleAnsweredShelf: () => void;
  readonly onToggleProblemsShelf: () => void;
  readonly onOpenThread: OpenThread;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  /** Scrolls the row clear of the keyboard once its reply input has focus. */
  readonly onRevealItem: (item: ThreadListV2InboxListItem) => void;
}) {
  const gt = useGT();
  const { item } = props;
  const pane = props.pane ?? "screen";
  switch (item.type) {
    case "v2-waiting-shelf":
      return (
        <ThreadListV2WaitingShelfHeader
          count={item.count}
          disabled={item.disabled}
          expanded={item.expanded}
          onToggle={props.onToggleWaitingShelf}
          pane={pane}
        />
      );
    case "v2-waiting-empty":
      return <InboxLine pane={pane} label={gt`Nothing is waiting on you`} />;
    case "v2-decision-request":
      return (
        <DecisionRequestCard
          item={item}
          pane={pane}
          onOpenThread={props.onOpenThread}
          onRevealItem={props.onRevealItem}
        />
      );
    case "v2-approval-card":
      return <ApprovalCard item={item} pane={pane} onOpenThread={props.onOpenThread} />;
    case "v2-center-sync":
      return <InboxLine pane={pane} label={item.label} />;
    case "v2-inbox-fold":
      return (
        <InboxFoldRow
          item={item}
          pane={pane}
          onToggle={
            item.kind === "answered" ? props.onToggleAnsweredShelf : props.onToggleProblemsShelf
          }
        />
      );
    case "v2-inbox-reference":
      return <InboxReferenceRow item={item} pane={pane} onSelectThread={props.onSelectThread} />;
  }
}

/**
 * Room at the end of the list while a card's reply input is up, so the list can scroll that
 * card clear of the keyboard even when its content is shorter than the screen.
 */
export function ThreadListV2ReplyKeyboardSpacer() {
  const replying = useDecisionReplyOpen();
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);
  return replying && keyboardHeight > 0 ? <View style={{ height: keyboardHeight }} /> : null;
}
