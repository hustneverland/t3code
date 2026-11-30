import { describe, expect, it } from "vite-plus/test";

import { detectComposerPullRequestTrigger } from "./composerTrigger.ts";

describe("with forge features off, as this fork ships", () => {
  it("leaves # in the composer as plain text", () => {
    expect(detectComposerPullRequestTrigger("#12", 3)).toBeNull();
  });
});
