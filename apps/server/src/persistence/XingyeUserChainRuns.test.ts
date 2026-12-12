import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "./Migrations.ts";
import { hasPendingXingyeSchema } from "./XingyeSchema.ts";
import { backfillUserChainRuns, stampUserChainRun } from "./XingyeUserChainRuns.ts";

const THREAD = "thread-1";

interface RunInput {
  readonly ordinal: number;
  readonly status?: string;
  readonly completedAt?: string | null;
  readonly providerThreadId?: string | null;
  readonly payload?: Record<string, unknown>;
  /** The prompt that started the run; omitted for a run whose prompt has not landed. */
  readonly prompt?: Record<string, unknown>;
  readonly threadId?: string;
}

const runId = (ordinal: number, threadId = THREAD) => `run:${threadId}:${ordinal}`;
const promptId = (ordinal: number, threadId = THREAD) => `prompt:${threadId}:${ordinal}`;
const at = (minute: number) => `2026-12-11T05:${String(minute).padStart(2, "0")}:00.000Z`;

const insertMessage = Effect.fnUntraced(function* (input: {
  readonly id: string;
  readonly runId: string;
  readonly createdAt: string;
  readonly payload: Record<string, unknown>;
  readonly threadId?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
    )
    VALUES (
      ${input.id}, ${input.threadId ?? THREAD}, ${input.runId}, NULL, 'user', 0,
      ${input.createdAt}, ${input.createdAt}, ${JSON.stringify(input.payload)}
    )
  `;
});

const insertRun = Effect.fnUntraced(function* (input: RunInput) {
  const sql = yield* SqlClient.SqlClient;
  const threadId = input.threadId ?? THREAD;
  const id = runId(input.ordinal, threadId);
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at,
      completed_at, payload_json
    )
    VALUES (
      ${id}, ${threadId}, ${input.ordinal}, 'codex',
      ${input.providerThreadId === undefined ? "provider-thread-1" : input.providerThreadId},
      ${input.status ?? "completed"}, ${at(input.ordinal)},
      ${input.completedAt === undefined ? at(input.ordinal) : input.completedAt},
      ${JSON.stringify({ userMessageId: promptId(input.ordinal, threadId), ...input.payload })}
    )
  `;
  if (input.prompt !== undefined) {
    yield* insertMessage({
      id: promptId(input.ordinal, threadId),
      runId: id,
      createdAt: at(input.ordinal),
      payload: input.prompt,
      threadId,
    });
  }
  return id;
});

const USER_PROMPT = { createdBy: "user", creationSource: "mobile" };
const AGENT_PROMPT = { createdBy: "agent", creationSource: "mcp", senderThreadId: "thread-9" };
const wake = (kind: string, extra: Record<string, unknown> = {}) => ({
  createdBy: "agent",
  creationSource: "provider",
  notification: { source: { kind, ...extra }, outcome: "completed", summary: "done" },
});

const chainRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly run_id: string;
    readonly origin: string;
    readonly asked_at: string;
    readonly root_run_id: string;
    readonly parent_run_id: string | null;
  }>`
    SELECT run_id, origin, asked_at, root_run_id, parent_run_id
    FROM xingye_user_chain_runs
    ORDER BY run_id
  `;
  return rows.map((row) => ({ ...row }));
});

const stamp = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* stampUserChainRun(sql, id);
});

const migrated = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    yield* runMigrations();
    return yield* effect;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

describe("user chain runs", () => {
  it.effect("creates the fork tables after the numbered migrations", () =>
    migrated(
      Effect.gen(function* () {
        assert.isFalse(yield* hasPendingXingyeSchema());
        const sql = yield* SqlClient.SqlClient;
        const recorded = yield* sql<{ readonly name: string }>`
          SELECT name FROM effect_sql_migrations WHERE name LIKE '%ingye%'
        `;
        // A numbered row would make the next upstream migration with that id be skipped.
        assert.deepStrictEqual(recorded, []);
      }),
    ),
  );

  it.effect("repairs existing memberships on upgrade, including a scheduled user prompt", () =>
    migrated(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const scheduled = yield* insertRun({
          ordinal: 1,
          prompt: { ...USER_PROMPT, scheduledTaskId: "daily" },
        });
        const wakeId = yield* insertRun({ ordinal: 2, prompt: wake("command") });
        const asked = yield* insertRun({ ordinal: 3, prompt: USER_PROMPT });
        yield* sql`DROP TABLE xingye_user_chain_runs`;
        yield* sql`
          CREATE TABLE xingye_user_chain_runs (
            run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, asked_at TEXT NOT NULL,
            origin TEXT NOT NULL, root_run_id TEXT NOT NULL, parent_run_id TEXT
          )
        `;
        yield* sql`
          INSERT INTO xingye_user_chain_runs VALUES
            (${scheduled}, ${THREAD}, ${at(1)}, 'direct', ${scheduled}, NULL),
            (${wakeId}, ${THREAD}, ${at(1)}, 'continuation', ${scheduled}, ${scheduled})
        `;
        assert.isTrue(yield* hasPendingXingyeSchema());
        yield* runMigrations();
        assert.isFalse(yield* hasPendingXingyeSchema());
        assert.deepStrictEqual(
          (yield* chainRows).map((row) => row.run_id),
          [asked],
        );
        yield* insertMessage({
          id: "steer",
          runId: scheduled,
          createdAt: at(4),
          payload: USER_PROMPT,
        });
        yield* stamp(scheduled);
        const repaired = yield* chainRows;
        assert.deepStrictEqual(
          repaired.map((row) => [row.run_id, row.asked_at]),
          [
            [scheduled, at(4)],
            [wakeId, at(4)],
            [asked, at(3)],
          ],
        );
        yield* runMigrations();
        assert.deepStrictEqual(yield* chainRows, repaired);
      }),
    ),
  );

  it.effect(
    "repairs only changes made by a downgraded writer, then leaves automatic runs alone",
    () =>
      migrated(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const original = yield* insertRun({ ordinal: 1, prompt: USER_PROMPT });
          yield* stamp(original);
          // The old writer updates projections but knows nothing about the new membership rules.
          yield* insertRun({ ordinal: 2, prompt: AGENT_PROMPT });
          const added = yield* insertRun({ ordinal: 3, prompt: USER_PROMPT });
          const resumed = yield* insertRun({ ordinal: 4, prompt: wake("command") });
          yield* insertRun({ ordinal: 5, prompt: AGENT_PROMPT });
          assert.isTrue(yield* hasPendingXingyeSchema());
          assert.strictEqual(
            (yield* sql`SELECT ordinal FROM xingye_user_chain_dirty`)[0]?.ordinal,
            2,
          );
          yield* sql`
            CREATE TRIGGER protect_unchanged BEFORE DELETE ON xingye_user_chain_runs
            WHEN OLD.ordinal = 1 BEGIN SELECT RAISE(ABORT, 'replayed unchanged history'); END
          `;
          yield* runMigrations();
          assert.deepStrictEqual(
            (yield* chainRows).map((row) => row.run_id),
            [original, added, resumed],
          );
          assert.isFalse(yield* hasPendingXingyeSchema());
          const before = yield* sql`SELECT total_changes() AS writes`;
          yield* runMigrations();
          assert.deepStrictEqual(yield* sql`SELECT total_changes() AS writes`, before);
          yield* sql`
            UPDATE orchestration_v2_projection_messages SET run_id = NULL WHERE message_id = ${promptId(3)}
          `;
          yield* runMigrations();
          assert.deepStrictEqual(
            (yield* chainRows).map((row) => row.run_id),
            [original],
          );
          assert.isFalse(yield* hasPendingXingyeSchema());
        }),
      ),
  );

  it.effect("uses the named task on a reused child, never a future assignment", () =>
    migrated(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const first = yield* insertRun({ ordinal: 1, prompt: USER_PROMPT });
        const other = yield* insertRun({ ordinal: 2, prompt: AGENT_PROMPT });
        const named = yield* insertRun({
          ordinal: 3,
          prompt: wake("delegated_task", { taskIds: ["first"], childThreadId: "child" }),
        });
        yield* insertRun({ ordinal: 4, prompt: wake("subagent", { childThreadId: "child" }) });
        const future = yield* insertRun({ ordinal: 5, prompt: USER_PROMPT });
        for (const [task, parent, minute] of [
          ["first", first, 1],
          ["other", other, 2],
          ["future", future, 5],
        ] as const) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_subagents (
              subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
              status, started_at, updated_at, payload_json
            ) VALUES (
              ${task}, ${THREAD}, ${parent}, 'node', 'codex', 'child', 'provider',
              'completed', ${at(minute)}, ${at(minute)}, '{}'
            )
          `;
        }
        yield* stampUserChainRun(sql);
        const incremental = yield* chainRows;
        yield* backfillUserChainRuns(sql);
        assert.deepStrictEqual(yield* chainRows, incremental);
        assert.deepStrictEqual(
          incremental.map((row) => [row.run_id, row.parent_run_id]),
          [
            [first, null],
            [named, first],
            [future, null],
          ],
        );
        yield* sql`
          UPDATE orchestration_v2_projection_subagents SET run_id = ${other} WHERE subagent_id = 'first'
        `;
        yield* stampUserChainRun(sql);
        assert.deepStrictEqual(
          (yield* chainRows).map((row) => row.run_id),
          [first, future],
        );
      }),
    ),
  );

  it.effect("records the run the user wrote in and leaves an agent's run unrecorded", () =>
    migrated(
      Effect.gen(function* () {
        const asked = yield* insertRun({ ordinal: 1, prompt: USER_PROMPT });
        const woken = yield* insertRun({ ordinal: 2, prompt: AGENT_PROMPT });
        yield* stamp(asked);
        yield* stamp(woken);
        assert.deepStrictEqual(yield* chainRows, [
          {
            run_id: asked,
            origin: "direct",
            asked_at: at(1),
            root_run_id: asked,
            parent_run_id: null,
          },
        ]);
      }),
    ),
  );

  it.effect("records a run once its prompt lands after the run row", () =>
    migrated(
      Effect.gen(function* () {
        const id = yield* insertRun({ ordinal: 1 });
        yield* stamp(id);
        assert.deepStrictEqual(yield* chainRows, []);
        yield* insertMessage({
          id: promptId(1),
          runId: id,
          createdAt: at(1),
          payload: USER_PROMPT,
        });
        yield* stamp(id);
        assert.deepStrictEqual(
          (yield* chainRows).map((row) => row.origin),
          ["direct"],
        );
      }),
    ),
  );

  it.effect("turns an agent's run into the user's when the user follows up in it", () =>
    migrated(
      Effect.gen(function* () {
        const id = yield* insertRun({ ordinal: 1, prompt: AGENT_PROMPT });
        yield* stamp(id);
        assert.deepStrictEqual(yield* chainRows, []);
        yield* insertMessage({ id: "steer-1", runId: id, createdAt: at(3), payload: USER_PROMPT });
        yield* stamp(id);
        assert.deepStrictEqual(yield* chainRows, [
          { run_id: id, origin: "direct", asked_at: at(3), root_run_id: id, parent_run_id: null },
        ]);
      }),
    ),
  );

  it.effect("does not count the compaction sent for the user as the user writing", () =>
    migrated(
      Effect.gen(function* () {
        const id = yield* insertRun({
          ordinal: 1,
          prompt: { ...USER_PROMPT, text: "/compact", idleCompaction: "onReturn" },
        });
        yield* stamp(id);
        assert.deepStrictEqual(yield* chainRows, []);
      }),
    ),
  );

  it.effect("continues the user's chain through delegated work that reports back", () =>
    migrated(
      Effect.gen(function* () {
        const asked = yield* insertRun({ ordinal: 1, prompt: USER_PROMPT });
        const closing = yield* insertRun({
          ordinal: 2,
          prompt: {
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: { parentRunId: asked, generation: 1, taskIds: [] },
          },
        });
        const second = yield* insertRun({
          ordinal: 3,
          prompt: {
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: { parentRunId: closing, generation: 1, taskIds: [] },
          },
        });
        for (const id of [asked, closing, second]) yield* stamp(id);
        assert.deepStrictEqual(
          (yield* chainRows).map((row) => [row.run_id, row.origin, row.asked_at, row.root_run_id]),
          [
            [asked, "direct", at(1), asked],
            [closing, "continuation", at(1), asked],
            [second, "continuation", at(1), asked],
          ],
        );
      }),
    ),
  );

  it.effect("continues through a subagent wake by the run that started the subagent", () =>
    migrated(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const asked = yield* insertRun({ ordinal: 1, prompt: USER_PROMPT });
        const unrelated = yield* insertRun({ ordinal: 2, prompt: AGENT_PROMPT });
        yield* sql`
          INSERT INTO orchestration_v2_projection_subagents (
            subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin,
            status, started_at, updated_at, payload_json
          )
          VALUES (
            'subagent-1', ${THREAD}, ${asked}, 'node-1', 'codex', 'child-1', 'provider',
            'completed', ${at(1)}, ${at(4)}, '{}'
          )
        `;
        // Stored sources keep the legacy encoding of a subagent wake.
        const closing = yield* insertRun({
          ordinal: 3,
          prompt: wake("background_task", { work: "subagent", childThreadId: "child-1" }),
        });
        for (const id of [asked, unrelated, closing]) yield* stamp(id);
        assert.deepStrictEqual(
          (yield* chainRows).map((row) => [row.run_id, row.parent_run_id]),
          [
            [asked, null],
            [closing, asked],
          ],
        );
      }),
    ),
  );

  it.effect("follows a background wake only to the run right before it", () =>
    migrated(
      Effect.gen(function* () {
        const asked = yield* insertRun({ ordinal: 1, prompt: USER_PROMPT });
        const firstWake = yield* insertRun({ ordinal: 2, prompt: wake("background_command") });
        const secondWake = yield* insertRun({ ordinal: 3, prompt: wake("monitor") });
        const agentTurn = yield* insertRun({ ordinal: 4, prompt: AGENT_PROMPT });
        const wakeAfterAgent = yield* insertRun({ ordinal: 5, prompt: wake("command") });
        for (const id of [asked, firstWake, secondWake, agentTurn, wakeAfterAgent]) {
          yield* stamp(id);
        }
        assert.deepStrictEqual(
          (yield* chainRows).map((row) => row.run_id),
          [asked, firstWake, secondWake],
        );
      }),
    ),
  );

  it.effect(
    "skips a compaction turn and a rolled-back run when finding the run before a wake",
    () =>
      migrated(
        Effect.gen(function* () {
          const asked = yield* insertRun({ ordinal: 1, prompt: USER_PROMPT });
          yield* insertRun({
            ordinal: 2,
            prompt: { ...USER_PROMPT, text: "/compact", idleCompaction: "beforeCacheExpires" },
          });
          yield* insertRun({ ordinal: 3, status: "rolled_back", prompt: AGENT_PROMPT });
          yield* insertRun({
            ordinal: 4,
            prompt: {
              createdBy: "agent",
              creationSource: "server",
              text: "　/COMPACT ",
              attachments: [],
            },
          });
          const closing = yield* insertRun({ ordinal: 5, prompt: wake("background_command") });
          const sql = yield* SqlClient.SqlClient;
          assert.strictEqual(yield* backfillUserChainRuns(sql), 5);
          assert.deepStrictEqual(
            (yield* chainRows).map((row) => [row.run_id, row.parent_run_id]),
            [
              [asked, null],
              [closing, asked],
            ],
          );
        }),
      ),
  );

  it.effect("does not follow a wake into another provider conversation", () =>
    migrated(
      Effect.gen(function* () {
        const asked = yield* insertRun({ ordinal: 1, prompt: USER_PROMPT });
        const elsewhere = yield* insertRun({
          ordinal: 2,
          providerThreadId: "provider-thread-2",
          prompt: wake("background_command"),
        });
        const unknown = yield* insertRun({
          ordinal: 3,
          providerThreadId: null,
          prompt: wake("background_command"),
        });
        for (const id of [asked, elsewhere, unknown]) yield* stamp(id);
        assert.deepStrictEqual(
          (yield* chainRows).map((row) => row.run_id),
          [asked],
        );
      }),
    ),
  );

  it.effect("continues a restarted run and never crosses into another thread", () =>
    migrated(
      Effect.gen(function* () {
        const asked = yield* insertRun({ ordinal: 1, prompt: USER_PROMPT });
        const resumed = yield* insertRun({
          ordinal: 2,
          payload: { restartContinuationOfRunId: asked },
          prompt: { createdBy: "agent", creationSource: "server" },
        });
        const foreign = yield* insertRun({
          ordinal: 1,
          threadId: "thread-2",
          payload: { restartContinuationOfRunId: asked },
          prompt: { createdBy: "agent", creationSource: "server" },
        });
        yield* insertMessage({
          id: "foreign-delivery",
          threadId: "thread-2",
          runId: foreign,
          createdAt: at(3),
          payload: { ...AGENT_PROMPT, delegatedCompletion: { parentRunId: resumed } },
        });
        for (const id of [asked, resumed, foreign]) yield* stamp(id);
        assert.deepStrictEqual(
          (yield* chainRows).map((row) => row.run_id),
          [asked, resumed],
        );
      }),
    ),
  );
});
