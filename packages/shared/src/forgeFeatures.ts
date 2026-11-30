/**
 * This fork ships without forge-facing features: pull requests, reviews, CI checks, issues and
 * triage. Local git (commit, branch, worktree, push) is unaffected. The code stays so upstream
 * merges apply cleanly; flip this to bring the features back.
 */
export const FORGE_FEATURES_ENABLED: boolean = false;
