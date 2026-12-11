import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

export function useThreadListV2ShelfPreferences() {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const loaded = AsyncResult.isSuccess(preferencesResult);
  const snoozedShelfExpanded =
    loaded && preferencesResult.value.threadListSnoozedShelfExpanded === true;
  const settledShelfExpanded =
    loaded && preferencesResult.value.threadListSettledShelfExpanded === true;
  const workingShelfEnabled = loaded && preferencesResult.value.workingShelfEnabled !== false;
  const workingShelfExpanded =
    loaded && preferencesResult.value.threadListWorkingShelfExpanded !== false;
  const attentionShelfExpanded =
    loaded && preferencesResult.value.threadListAttentionShelfExpanded !== false;
  const ownerShelfExpanded =
    loaded && preferencesResult.value.threadListOwnerShelfExpanded !== false;
  const pinnedShelfExpanded =
    loaded && preferencesResult.value.threadListPinnedShelfExpanded !== false;
  const recentShelfExpanded =
    loaded && preferencesResult.value.threadListRecentShelfExpanded !== false;

  // Transforms read optimistic state so same-frame presses toggle twice.
  const toggleSnoozedShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListSnoozedShelfExpanded: current.threadListSnoozedShelfExpanded !== true,
      }),
    });
  };
  const toggleSettledShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListSettledShelfExpanded: current.threadListSettledShelfExpanded !== true,
      }),
    });
  };
  const toggleWorkingShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListWorkingShelfExpanded: current.threadListWorkingShelfExpanded === false,
      }),
    });
  };
  const toggleAttentionShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListAttentionShelfExpanded: current.threadListAttentionShelfExpanded === false,
      }),
    });
  };

  const toggleOwnerShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListOwnerShelfExpanded: current.threadListOwnerShelfExpanded === false,
      }),
    });
  };

  const togglePinnedShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListPinnedShelfExpanded: current.threadListPinnedShelfExpanded === false,
      }),
    });
  };
  const toggleRecentShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListRecentShelfExpanded: current.threadListRecentShelfExpanded === false,
      }),
    });
  };

  return {
    loaded,
    settledShelfExpanded,
    snoozedShelfExpanded,
    workingShelfEnabled,
    workingShelfExpanded,
    attentionShelfExpanded,
    ownerShelfExpanded,
    pinnedShelfExpanded,
    recentShelfExpanded,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
    toggleAttentionShelf,
    toggleOwnerShelf,
    togglePinnedShelf,
    toggleRecentShelf,
  } as const;
}
