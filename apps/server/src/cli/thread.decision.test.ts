import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import * as McpBridge from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { threadCommand } from "./thread.ts";

vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueMcpClientSession: () =>
        Effect.map(DateTime.now, (expiresAt) => ({
          sessionId: AuthSessionId.make("test-session"),
          token: "synthetic-token",
          expiresAt,
        })),
      revokeSession: () => Effect.succeed(true),
    }),
  };
});

interface ToolCall {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
}

/** A running server whose MCP endpoint records what the command sends. */
const withServer = <A, E, R>(
  run: (input: {
    readonly baseDir: string;
    readonly calls: Array<ToolCall>;
  }) => Effect.Effect<A, E, R>,
  env: NodeJS.ProcessEnv = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-decision-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<ToolCall> = [];
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (tool, args) => {
          calls.push({ tool, args });
          if (tool === "request_decision") {
            return Effect.succeed({
              structuredContent: { requestId: "dr-1", threadId: args.threadId },
            });
          }
          if (tool === "withdraw_decision_request") {
            return Effect.succeed({
              structuredContent: { requestId: args.requestId, withdrawn: true },
            });
          }
          return Effect.die(`unexpected ${tool} call`);
        },
      }),
    );
    return yield* run({ baseDir, calls });
  }).pipe(
    Effect.scoped,
    Effect.provideService(HostProcess.Environment, env),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

const runThread = (argv: ReadonlyArray<string>) =>
  Command.runWith(threadCommand, { version: "0.0.0" })([...argv]);

const ASK = [
  "--title",
  "Resend the corrected reports to the customer?",
  "--why",
  "Sending to a customer needs the owner.",
  "--category",
  "external_send",
  "--recommendation",
  "Wait for the code fix, then resend.",
  "--option",
  "Wait, then resend",
  "--option",
  "Resend now",
];

it.effect("request-decision asks for the thread the agent's shell names", () =>
  withServer(
    ({ baseDir, calls }) =>
      Effect.gen(function* () {
        yield* runThread([
          "request-decision",
          ...ASK,
          "--ref",
          "center:inbox:3868",
          "--deadline",
          "2026-12-12T12:00:00+08:00",
          "--base-dir",
          baseDir,
        ]);
        assert.deepStrictEqual(calls, [
          {
            tool: "request_decision",
            args: {
              threadId: "thread-from-shell",
              title: "Resend the corrected reports to the customer?",
              reason: "Sending to a customer needs the owner.",
              category: "external_send",
              recommendation: "Wait for the code fix, then resend.",
              options: ["Wait, then resend", "Resend now"],
              externalRef: "center:inbox:3868",
              deadline: "2026-12-12T12:00:00+08:00",
            },
          },
        ]);
        assert.strictEqual(
          (yield* TestConsole.logLines).at(-1),
          "Asked. Request dr-1 waits on the user.",
        );
      }),
    { T3CODE_THREAD_ID: " thread-from-shell " },
  ),
);

it.effect("request-decision prefers --thread and prints JSON when asked", () =>
  withServer(
    ({ baseDir, calls }) =>
      Effect.gen(function* () {
        yield* runThread([
          "request-decision",
          ...ASK,
          "--thread",
          "thread-named",
          "--json",
          "--base-dir",
          baseDir,
        ]);
        assert.strictEqual(calls[0]?.args.threadId, "thread-named");
        assert.isFalse("externalRef" in (calls[0]?.args ?? {}));
        assert.deepStrictEqual(JSON.parse(String((yield* TestConsole.logLines).at(-1))), {
          requestId: "dr-1",
          threadId: "thread-named",
        });
      }),
    { T3CODE_THREAD_ID: "thread-from-shell" },
  ),
);

it.effect("request-decision refuses to guess a thread or a category", () =>
  withServer(({ baseDir, calls }) =>
    Effect.gen(function* () {
      const noThread = yield* Effect.flip(
        runThread(["request-decision", ...ASK, "--base-dir", baseDir]),
      );
      assert.include(String(noThread), "Name the thread with --thread");

      const badCategory = yield* Effect.flip(
        runThread([
          "request-decision",
          ...ASK.map((value) => (value === "external_send" ? "urgent" : value)),
          "--thread",
          "thread-named",
          "--base-dir",
          baseDir,
        ]),
      );
      assert.include(String(badCategory), "--category 'urgent' is not one of money");
      assert.deepStrictEqual(calls, []);
    }),
  ),
);

it.effect("withdraw-decision withdraws by request id for the shell's thread", () =>
  withServer(
    ({ baseDir, calls }) =>
      Effect.gen(function* () {
        yield* runThread(["withdraw-decision", "dr-1", "--base-dir", baseDir]);
        assert.deepStrictEqual(calls, [
          {
            tool: "withdraw_decision_request",
            args: { threadId: "thread-from-shell", requestId: "dr-1" },
          },
        ]);
        assert.strictEqual((yield* TestConsole.logLines).at(-1), "Withdrawn.");
      }),
    { T3CODE_THREAD_ID: "thread-from-shell" },
  ),
);
