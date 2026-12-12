import { useAtomValue } from "@effect/atom-react";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, UnifiedInboxSnapshot } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";

export interface EnvironmentInboxSnapshot {
  readonly environmentId: EnvironmentId;
  readonly snapshot: UnifiedInboxSnapshot;
}

const NO_SNAPSHOTS: ReadonlyArray<EnvironmentInboxSnapshot> = [];
const noSnapshotsAtom = Atom.make(NO_SNAPSHOTS).pipe(
  Atom.withLabel("web-unified-inbox:no-snapshots"),
);

const liveAtom = (environmentId: EnvironmentId) =>
  serverEnvironment.unifiedInboxLive({ environmentId, input: {} });

/**
 * The latest inbox of every environment that serves one. An environment whose subscription is
 * loading or failed is left out, which reads as an empty inbox. The list keeps its identity
 * until a snapshot changes, so a reader re-renders only then.
 */
const unifiedInboxSnapshotsAtom = Atom.make((get) => {
  const next: EnvironmentInboxSnapshot[] = [];
  for (const [environmentId, config] of get(environmentServerConfigsAtom)) {
    // Older servers lack the method, so they are never asked.
    if (config.environment?.capabilities?.unifiedInbox !== true) continue;
    const snapshot = selectEnvironmentQueryData(get(liveAtom(environmentId)));
    if (snapshot !== null) next.push({ environmentId, snapshot });
  }
  const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentInboxSnapshot>>());
  const unchanged =
    previous !== null &&
    previous.length === next.length &&
    previous.every(
      (entry, index) =>
        entry.environmentId === next[index]!.environmentId &&
        entry.snapshot === next[index]!.snapshot,
    );
  return unchanged ? previous : next;
}).pipe(Atom.withLabel("web-unified-inbox:snapshots"));

/** Subscribes only while `enabled`, so a list that does not show the inbox holds no stream open. */
export function useUnifiedInboxSnapshots(
  enabled: boolean,
): ReadonlyArray<EnvironmentInboxSnapshot> {
  return useAtomValue(enabled ? unifiedInboxSnapshotsAtom : noSnapshotsAtom);
}

/** The snapshot on screen right now, for a handler that resumes after an await. */
export function readUnifiedInboxSnapshot(
  environmentId: EnvironmentId,
): UnifiedInboxSnapshot | null {
  return (
    appAtomRegistry
      .get(unifiedInboxSnapshotsAtom)
      .find((entry) => entry.environmentId === environmentId)?.snapshot ?? null
  );
}
