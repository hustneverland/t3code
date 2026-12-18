import { parseOwnerTitle } from "@t3tools/client-runtime/state/owner-threads";
import {
  centerDecideConfirmMessage,
  centerDecideConfirmTitle,
  centerDecideOutcomeNotice,
} from "@t3tools/client-runtime/state/unified-inbox";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope, centerInboxId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { sendDecisionCardMessage } from "../../state/unified-inbox";
import { useAtomCommand } from "../../state/use-atom-command";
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
  ThreadListV2InboxFold,
  ThreadListV2InboxListItem,
  ThreadListV2InboxReferenceListItem,
} from "./threadListV2";

type Pane = "screen" | "sidebar";

const DINGTALK_URL = "dingtalk://dingtalkclient/";

const TAG_TONES = {
  red: ["bg-danger", "text-danger-foreground"],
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
      <Text className={cn("text-sm font-t3-medium", foreground)}>{props.label}</Text>
    </View>
  );
}

const BUTTON_TONES = {
  primary: ["border-primary bg-primary", "text-primary-foreground"],
  plain: ["border-border bg-card", "text-foreground"],
  danger: ["border-danger-border bg-danger", "text-danger-foreground"],
} as const;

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
        "min-h-[44px] max-w-full items-center justify-center rounded-[10px] border px-3 py-2 active:opacity-70",
        container,
        props.disabled === true && "opacity-50",
      )}
    >
      <Text className={cn("text-center text-[15px] leading-[21px] font-t3-medium", label)}>
        {props.label}
      </Text>
    </Pressable>
  );
}

function InboxCard(props: { readonly pane: Pane; readonly children: ReactNode }) {
  return (
    <View
      className={cn(
        "mb-2 gap-2.5 rounded-[14px] border border-warning-border bg-warning p-4",
        props.pane === "sidebar" ? "mx-1" : "mx-4",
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
        className="gap-2 active:opacity-70"
        onPress={() => toggleDecisionCardExpanded(item.key)}
      >
        <View className="flex-row items-center gap-2">
          <InboxTag tone={item.tier === "red" ? "red" : "amber"} label={item.tagLabel} />
          <Text className="ml-auto max-w-[50%] text-sm tabular-nums text-foreground/75">
            {item.waitedLabel}
          </Text>
          {request.reason.length > 0 || request.options.length > 0 ? (
            <SymbolView
              name="chevron.down"
              size={14}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
              style={{ transform: [{ rotate: expanded ? "180deg" : "0deg" }] }}
            />
          ) : null}
        </View>
        <Text className="text-lg leading-[26px] font-t3-bold">{request.title}</Text>
        <Text className="text-base text-foreground/85">
          {gt`Recommendation: ${{ text: request.recommendation }}`}
        </Text>
        {expanded ? (
          <>
            {request.reason.length > 0 ? (
              <Text className="text-base text-foreground/85">
                {gt`Why only you: ${{ text: request.reason }}`}
              </Text>
            ) : null}
            {keyedLabels(request.options).map((option) => (
              // Options are read-only here; the user answers in words or takes the recommendation.
              <Text key={option.key} className="text-base text-foreground/85">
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
            className="min-h-[44px] flex-1 rounded-lg py-2 text-base"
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
  const m = useMessages();
  const { item } = props;
  const { card, threadId, deciderEnvironmentId } = item;
  const canOperate = useEnvironmentScope(deciderEnvironmentId, AuthOrchestrationOperateScope);
  const decidesHere = deciderEnvironmentId !== null && canOperate && card.options.length > 0;
  const decide = useAtomCommand(serverEnvironment.decideCenterApprovalCard, {
    label: "decide center approval card",
    reportFailure: false,
  });
  const [deciding, setDeciding] = useState(false);
  // Two taps can land before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const pick = (option: { readonly key: string; readonly label: string }) => {
    if (deciderEnvironmentId === null || inFlight.current) return;
    Dialog.confirm({
      title: centerDecideConfirmTitle(option.label, m),
      message: centerDecideConfirmMessage(card.title, m),
      confirmText: gt({ context: "confirms picking an option of an approval card" })`Confirm`,
      onConfirm: () => {
        if (inFlight.current) return;
        inFlight.current = true;
        setDeciding(true);
        void decide({
          environmentId: deciderEnvironmentId,
          input: { cardId: card.cardId, inboxId: card.inboxId, decisionKey: option.key },
        }).then((result) => {
          inFlight.current = false;
          setDeciding(false);
          const notice = centerDecideOutcomeNotice(
            result._tag === "Success" ? result.value : { outcome: "failed" },
            option.label,
            m,
          );
          if (notice.success) showListNotice(notice.message);
          else Dialog.alert(notice.message);
        });
      },
    });
  };
  return (
    <InboxCard pane={props.pane}>
      <View className="flex-row">
        <InboxTag tone="red" label={item.tagLabel} />
      </View>
      <Text className="text-lg leading-[26px] font-t3-bold">{card.title}</Text>
      {card.summary.length > 0 ? (
        <Text className="text-base text-foreground/85">{card.summary}</Text>
      ) : null}
      {item.recommendation === null ? null : (
        <Text className="text-base text-foreground/85">
          {gt`Recommendation: ${{ text: item.recommendation }}`}
        </Text>
      )}
      {/* Plain lines unless a host holds the approval token; then each option is a button. */}
      {decidesHere ? (
        <View className="flex-row flex-wrap gap-2">
          {card.options.map((option, index) => (
            <CardButton
              key={option.key}
              tone={index === 0 ? "primary" : "plain"}
              disabled={deciding}
              label={option.label}
              onPress={() => pick(option)}
            />
          ))}
        </View>
      ) : (
        card.options.map((option) => (
          <Text key={option.key} className="text-base text-foreground/85">
            {`· ${option.label}`}
          </Text>
        ))
      )}
      <View className="flex-row flex-wrap gap-1">
        {keyedLabels(item.sourceLabels).map((source) => (
          <View
            key={source.key}
            className="max-w-full rounded bg-adaptive-neutral-500-a10-a16 px-1.5 py-0.5"
          >
            <Text className="text-sm text-foreground/75" numberOfLines={1}>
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
        "py-2 text-[15px] leading-[21px] text-warning-foreground",
        props.pane === "sidebar" ? "px-3" : "px-5",
      )}
    >
      {props.label}
    </Text>
  );
}

function InboxFoldButton(props: {
  readonly item: ThreadListV2InboxFold;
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
      className="min-h-[48px] max-w-full flex-row items-center gap-1.5 py-2 active:opacity-60"
    >
      <Text
        className={cn(
          "min-w-0 shrink text-[15px] leading-[21px] font-t3-medium",
          props.pane === "sidebar" && "text-drawer-foreground",
          !answered && "text-warning-foreground",
        )}
      >
        {tag}
      </Text>
      <SymbolView
        name="chevron.down"
        size={14}
        tintColorClassName={
          props.pane === "sidebar" ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
        }
        type="monochrome"
        style={{ transform: [{ rotate: item.expanded ? "180deg" : "0deg" }] }}
      />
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
      className={cn("min-h-[48px] flex-row items-center gap-2", sidebar ? "px-3" : "px-5")}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <Text
        className={cn(
          "min-w-0 flex-1 text-[15px] leading-[21px]",
          sidebar ? "text-drawer-foreground" : undefined,
        )}
        numberOfLines={1}
      >
        {title}
      </Text>
      <Text
        className={cn(
          "max-w-[55%] shrink-0 text-sm tabular-nums",
          item.kind === "problems"
            ? "text-warning-foreground"
            : sidebar
              ? "text-drawer-foreground-muted"
              : "text-foreground-muted",
        )}
        numberOfLines={1}
      >
        {item.detail}
      </Text>
      <SymbolView
        name="chevron.right"
        size={14}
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
    case "v2-inbox-fold": {
      const problems = item.folds.find((fold) => fold.kind === "problems");
      return (
        <View
          className={cn(
            "border-b",
            pane === "sidebar" ? "mx-3 border-drawer-border" : "mx-5 border-border-subtle",
          )}
        >
          <View className="flex-row flex-wrap items-center gap-x-6">
            {item.folds.map((fold) => (
              <InboxFoldButton
                key={fold.kind}
                item={fold}
                pane={pane}
                onToggle={
                  fold.kind === "answered"
                    ? props.onToggleAnsweredShelf
                    : props.onToggleProblemsShelf
                }
              />
            ))}
          </View>
          {problems?.summary && !problems.expanded ? (
            <Pressable
              accessible={false}
              importantForAccessibility="no-hide-descendants"
              disabled={problems.disabled}
              onPress={props.onToggleProblemsShelf}
              className="pb-3 active:opacity-60"
            >
              <Text
                className={cn(
                  "text-[15px] leading-[21px]",
                  pane === "sidebar" ? "text-drawer-foreground" : "text-foreground/85",
                )}
                numberOfLines={2}
              >
                {problems.summary}
              </Text>
            </Pressable>
          ) : null}
        </View>
      );
    }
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
