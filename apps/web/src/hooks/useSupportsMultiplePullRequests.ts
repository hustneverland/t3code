import type { EnvironmentId } from "@t3tools/contracts";
import { FORGE_FEATURES_ENABLED } from "@t3tools/shared/forgeFeatures";
import { useServerConfigs } from "~/state/entities";

export function useSupportsMultiplePullRequests(environmentId: EnvironmentId | null): boolean {
  const configs = useServerConfigs();
  return (
    FORGE_FEATURES_ENABLED && environmentId !== null && configs.get(environmentId) !== undefined
  );
}
