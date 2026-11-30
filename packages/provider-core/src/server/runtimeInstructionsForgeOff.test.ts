import { assert, describe, it } from "@effect/vitest";

import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("with forge features off, as this fork ships", () => {
  it("tells agents nothing about linking pull requests or issues", () => {
    const instructions = buildRuntimeInstructions({ harness: "Codex" });

    assert.include(instructions, "through the Codex harness");
    assert.notInclude(instructions, "pull_request");
    assert.notInclude(instructions, "link_issue");
  });
});
