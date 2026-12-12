import type { LegendListRef } from "@legendapp/list/react-native";
import { KeyboardController, KeyboardEvents } from "react-native-keyboard-controller";

const KEYBOARD_GAP = 12;

let pendingReveal: { remove: () => void } | null = null;

/**
 * Scrolls a list row clear of the keyboard, for a row whose input just took focus. The keyboard
 * reports its height only once it is up, so a reveal asked for earlier waits for it.
 */
export function revealListItemAboveKeyboard(
  list: Pick<LegendListRef, "scrollItemIntoView"> | null,
  item: unknown,
  /** Height of a bar the list scrolls under at its top, which the row must clear too. */
  topInset = 0,
) {
  pendingReveal?.remove();
  pendingReveal = null;
  const reveal = (keyboardHeight: number) => {
    void list?.scrollItemIntoView({
      item,
      viewportMargin: { start: topInset, end: keyboardHeight + KEYBOARD_GAP },
    });
  };
  if (KeyboardController.isVisible()) {
    reveal(KeyboardController.state().height);
    return;
  }
  const shown = KeyboardEvents.addListener("keyboardDidShow", (event) => {
    shown.remove();
    if (pendingReveal === shown) pendingReveal = null;
    reveal(event.height);
  });
  pendingReveal = shown;
}
