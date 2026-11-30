import type { ServerConfig, VcsStatusResult } from "@t3tools/contracts";
import { FORGE_FEATURES_ENABLED } from "@t3tools/shared/forgeFeatures";
import { describe, expect, it } from "vite-plus/test";

import { buildMenuItems, resolveQuickAction } from "./state/gitActions.ts";
import { resolveServerConfigValue } from "./state/server.ts";
import { threadPullRequestLinkMode } from "./threadPullRequestCompatibility.ts";

const status = (overrides: Partial<VcsStatusResult> = {}): VcsStatusResult => ({
  isRepo: true,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "feature/test",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
  ...overrides,
});

describe("with forge features off, as this fork ships", () => {
  it("is off", () => {
    expect(FORGE_FEATURES_ENABLED).toBe(false);
  });

  it("offers commit and push, never a pull request", () => {
    expect(buildMenuItems(status(), false).map((item) => item.id)).toEqual(["commit", "push"]);
    expect(resolveQuickAction(status({ hasWorkingTreeChanges: true }), false)).toMatchObject({
      action: "commit_push",
    });
    expect(resolveQuickAction(status({ aheadCount: 1 }), false)).toMatchObject({ action: "push" });
    expect(resolveQuickAction(status({ aheadOfDefaultCount: 2 }), false)).toMatchObject({
      kind: "show_hint",
    });
  });

  it("hides the forge capabilities of a server that still advertises them", () => {
    const config = {
      environment: {
        serverVersion: "0.1.12",
        capabilities: { pullRequests: true, issues: true, triage: true, threadSnooze: true },
      },
    } as unknown as ServerConfig;
    const resolved = resolveServerConfigValue(null, config);

    expect(resolved?.environment.capabilities).toMatchObject({
      pullRequests: false,
      issues: false,
      triage: false,
      threadPullRequestLinking: false,
      threadSnooze: true,
    });
    expect(resolveServerConfigValue(null, config)).toBe(resolved);
    expect(threadPullRequestLinkMode(resolved?.environment.capabilities)).toBe("unsupported");
  });
});
