import { useAtomValue } from "@effect/atom-react";
import { supportsUnifiedInbox } from "@t3tools/client-runtime/state/unified-inbox";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { environmentServerConfigsAtom } from "../../state/server";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

export function useThreadListV2ShelfPreferences(environmentId: EnvironmentId | null = null) {
  const configs = useAtomValue(environmentServerConfigsAtom);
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
  const unifiedInboxEnabled =
    loaded &&
    preferencesResult.value.threadListUnifiedInboxEnabled !== false &&
    supportsUnifiedInbox(configs, environmentId);
  const waitingShelfExpanded =
    loaded && preferencesResult.value.threadListWaitingShelfExpanded !== false;
  const answeredShelfExpanded =
    loaded && preferencesResult.value.threadListAnsweredShelfExpanded === true;
  const problemsShelfExpanded =
    loaded && preferencesResult.value.threadListProblemsShelfExpanded === true;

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
  const toggleWaitingShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListWaitingShelfExpanded: current.threadListWaitingShelfExpanded === false,
      }),
    });
  };
  const toggleAnsweredShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListAnsweredShelfExpanded: current.threadListAnsweredShelfExpanded !== true,
      }),
    });
  };
  const toggleProblemsShelf = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListProblemsShelfExpanded: current.threadListProblemsShelfExpanded !== true,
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
    unifiedInboxEnabled,
    waitingShelfExpanded,
    answeredShelfExpanded,
    problemsShelfExpanded,
    toggleSettledShelf,
    toggleSnoozedShelf,
    toggleWorkingShelf,
    toggleAttentionShelf,
    toggleOwnerShelf,
    togglePinnedShelf,
    toggleRecentShelf,
    toggleWaitingShelf,
    toggleAnsweredShelf,
    toggleProblemsShelf,
  } as const;
}
