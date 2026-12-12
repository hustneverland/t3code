import { useSyncExternalStore } from "react";

/** A short confirmation for the thread list's bottom notice slot, such as what was just copied. */
interface ListNotice {
  readonly message: string;
}

const LIST_NOTICE_MS = 6_000;

let notice: ListNotice | null = null;
let expiry: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function readListNotice() {
  return notice;
}

export function dismissListNotice() {
  clearTimeout(expiry);
  if (notice === null) return;
  notice = null;
  notify();
}

export function showListNotice(message: string) {
  clearTimeout(expiry);
  notice = { message };
  notify();
  expiry = setTimeout(dismissListNotice, LIST_NOTICE_MS);
}

export function useListNotice() {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, readListNotice);
}
