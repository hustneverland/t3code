import { useSyncExternalStore } from "react";

/**
 * What the user is doing on decision cards, by card key. It lives outside the cards: the list
 * recycles its cells, so a cell's own state would show up on whichever card it draws next.
 */
interface DecisionCardState {
  /** The one card whose reply input is showing. */
  readonly replyingKey: string | null;
  readonly drafts: ReadonlyMap<string, string>;
  /** Cards showing why the decision is the user's and the options it has. */
  readonly expandedKeys: ReadonlySet<string>;
}

let state: DecisionCardState = {
  replyingKey: null,
  drafts: new Map(),
  expandedKeys: new Set(),
};
const listeners = new Set<() => void>();

function update(next: DecisionCardState) {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function openDecisionReply(key: string) {
  if (state.replyingKey !== key) update({ ...state, replyingKey: key });
}

export function closeDecisionReply(key: string) {
  if (state.replyingKey === key) update({ ...state, replyingKey: null });
}

export function readDecisionReplyDraft(key: string): string {
  return state.drafts.get(key) ?? "";
}

export function setDecisionReplyDraft(key: string, text: string) {
  if (readDecisionReplyDraft(key) === text) return;
  const drafts = new Map(state.drafts);
  if (text.length === 0) drafts.delete(key);
  else drafts.set(key, text);
  update({ ...state, drafts });
}

export function toggleDecisionCardExpanded(key: string) {
  const expandedKeys = new Set(state.expandedKeys);
  if (!expandedKeys.delete(key)) expandedKeys.add(key);
  update({ ...state, expandedKeys });
}

export function useDecisionCardState(key: string) {
  const replying = useSyncExternalStore(subscribe, () => state.replyingKey === key);
  const draft = useSyncExternalStore(subscribe, () => readDecisionReplyDraft(key));
  const expanded = useSyncExternalStore(subscribe, () => state.expandedKeys.has(key));
  return { replying, draft, expanded };
}

/** Whether any card's reply input is showing, for the list to make room above the keyboard. */
export function useDecisionReplyOpen(): boolean {
  return useSyncExternalStore(subscribe, () => state.replyingKey !== null);
}
