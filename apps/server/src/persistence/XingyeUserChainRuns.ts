import { IDLE_COMPACTION_TEXT } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

export const USER_CHAIN_RUNS_TABLE = "xingye_user_chain_runs";
// Installing this index and rebuilding membership are one transaction. An older database
// has the same table name, but neither the indexed outcome nor the corrected membership.
export const USER_CHAIN_VERSION_INDEX = "xingye_user_chain_runs_terminal_v2_idx";
export const USER_CHAIN_DIRTY_TABLE = "xingye_user_chain_dirty";

interface RunFacts {
  readonly run_id: string;
  readonly thread_id: string;
  readonly ordinal: number;
  readonly terminal_at: string | null;
  readonly provider_thread_id: string | null;
  readonly asked_at: string | null;
  readonly recorded_parent: string | null;
  readonly source_kind: string | null;
  readonly source_work: string | null;
  readonly source_child: string | null;
  readonly source_tasks: string | null;
  readonly prompt_at: string | null;
}

interface ChainParent {
  readonly run_id: string;
  readonly asked_at: string;
  readonly root_run_id: string;
}

// Mirror idleCompactionOf, including JavaScript trim whitespace and pre-marker server prompts.
export function idleCompactionMessageSql(sql: SqlClient.SqlClient, alias: string) {
  const payload = sql.literal(`${alias}.payload_json`);
  return sql`(
    ${sql.literal(`${alias}.role`)} = 'user'
    AND lower(trim(json_extract(${payload}, '$.text'),
      char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195,
        8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
    )) = ${IDLE_COMPACTION_TEXT}
    AND coalesce(json_array_length(${payload}, '$.attachments'), 0) = 0
    AND (
      json_extract(${payload}, '$.idleCompaction') IS NOT NULL
      OR (
        json_extract(${payload}, '$.createdBy') = 'agent'
        AND json_extract(${payload}, '$.creationSource') = 'server'
      )
    )
  )`;
}

// These triggers keep working while a previous build owns the database. Only the earliest
// changed ordinal per thread needs replay. A message can leave one run and join another.
const installChangeTracking = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS xingye_user_chain_dirty (
      thread_id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL
    )
  `;
  const operations = [
    { action: "INSERT", sides: ["NEW"] },
    { action: "UPDATE", sides: ["OLD", "NEW"] },
    { action: "DELETE", sides: ["OLD"] },
  ] as const;
  for (const table of ["runs", "messages", "subagents"] as const) {
    for (const { action, sides } of operations) {
      const changes = sides.map((side) => {
        const from =
          table === "runs"
            ? `VALUES (${side}.thread_id, ${side}.ordinal)`
            : `SELECT thread_id, ordinal FROM orchestration_v2_projection_runs
             WHERE run_id = ${side}.run_id${table === "messages" ? ` AND ${side}.role = 'user'` : ""}`;
        return `INSERT INTO xingye_user_chain_dirty (thread_id, ordinal)
          ${from}
          ON CONFLICT(thread_id) DO UPDATE SET ordinal = excluded.ordinal
          WHERE excluded.ordinal < xingye_user_chain_dirty.ordinal;`;
      });
      let guard = "";
      if (table === "subagents" && action === "UPDATE") {
        guard = `WHEN (OLD.run_id, OLD.child_thread_id, OLD.started_at, OLD.thread_id)
                   IS NOT (NEW.run_id, NEW.child_thread_id, NEW.started_at, NEW.thread_id)`;
      }
      if (table === "messages") {
        guard = "WHEN " + sides.map((side) => `${side}.role = 'user'`).join(" OR ");
      }
      // Output submissions and cancellation notes update only the run payload.
      const operation =
        table === "runs" && action === "UPDATE"
          ? "UPDATE OF thread_id, ordinal, status, provider_thread_id, requested_at, completed_at"
          : action;
      yield* sql.unsafe(`
        CREATE TRIGGER IF NOT EXISTS xingye_user_chain_${table}_${action}
        AFTER ${operation} ON orchestration_v2_projection_${table}
        ${guard}
        BEGIN
          ${changes.join("\n")}
        END
      `);
    }
  }
});

export const createUserChainRunsTable = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS xingye_user_chain_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      asked_at TEXT NOT NULL,
      origin TEXT NOT NULL,
      root_run_id TEXT NOT NULL,
      parent_run_id TEXT,
      ordinal INTEGER,
      terminal_at TEXT
    )
  `;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(xingye_user_chain_runs)`;
  if (!columns.some((column) => column.name === "ordinal")) {
    yield* sql`ALTER TABLE xingye_user_chain_runs ADD COLUMN ordinal INTEGER`;
  }
  if (!columns.some((column) => column.name === "terminal_at")) {
    yield* sql`ALTER TABLE xingye_user_chain_runs ADD COLUMN terminal_at TEXT`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS xingye_user_chain_runs_thread_ordinal_idx
    ON xingye_user_chain_runs(thread_id, ordinal)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS ${sql.literal(USER_CHAIN_VERSION_INDEX)}
    ON xingye_user_chain_runs(thread_id, terminal_at DESC, ordinal DESC)
    WHERE terminal_at IS NOT NULL
  `;
  yield* installChangeTracking(sql);
});

const readRuns = (sql: SqlClient.SqlClient, where: Statement.Fragment) => sql<RunFacts>`
  SELECT run.run_id, run.thread_id, run.ordinal, run.provider_thread_id,
    CASE
      WHEN run.status = 'completed' THEN run.completed_at
      WHEN run.status IN ('failed', 'interrupted')
        OR (run.status = 'cancelled' AND json_extract(run.payload_json, '$.startedAt') IS NOT NULL)
      THEN coalesce(run.completed_at, json_extract(run.payload_json, '$.startedAt'), run.requested_at)
    END AS terminal_at,
    (
      SELECT MAX(message.created_at)
      FROM orchestration_v2_projection_messages message
        INDEXED BY orchestration_v2_projection_messages_run_idx
      WHERE message.run_id = run.run_id AND message.thread_id = run.thread_id
        AND message.role = 'user'
        AND json_extract(message.payload_json, '$.createdBy') = 'user'
        AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
        AND json_extract(message.payload_json, '$.idleCompaction') IS NULL
    ) AS asked_at,
    coalesce(
      json_extract(run.payload_json, '$.restartContinuationOfRunId'),
      json_extract(run.payload_json, '$.usageLimitContinuationOfRunId'),
      json_extract(run.payload_json, '$.manualContinuationOfRunId')
    ) AS recorded_parent,
    json_extract(prompt.payload_json, '$.notification.source.kind') AS source_kind,
    json_extract(prompt.payload_json, '$.notification.source.work') AS source_work,
    json_extract(prompt.payload_json, '$.notification.source.childThreadId') AS source_child,
    json_extract(prompt.payload_json, '$.notification.source.taskIds') AS source_tasks,
    prompt.created_at AS prompt_at
  FROM orchestration_v2_projection_runs run
  LEFT JOIN orchestration_v2_projection_messages prompt
    ON prompt.message_id = json_extract(run.payload_json, '$.userMessageId')
    AND prompt.run_id = run.run_id AND prompt.thread_id = run.thread_id AND prompt.role = 'user'
  WHERE ${where}
  ORDER BY run.thread_id, run.ordinal
`;

const wakeParentRunId = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, run: RunFacts) {
  const named = run.source_tasks !== null && run.source_tasks !== "[]";
  if (named || run.source_child !== null) {
    // Choose the actual assignment before checking ownership. A later automatic assignment
    // must not make an earlier question look like the parent of this wake.
    // Keep the task lookup outermost. Starting with owner walks every earlier run.
    const source = named
      ? sql`json_each(${run.source_tasks}) ids
          CROSS JOIN orchestration_v2_projection_subagents task ON task.subagent_id = ids.value`
      : sql`orchestration_v2_projection_subagents task
          INDEXED BY orchestration_v2_projection_subagents_child_thread_idx`;
    const tasks = yield* sql<{ readonly run_id: string }>`
      SELECT task.run_id FROM ${source}
      CROSS JOIN orchestration_v2_projection_runs owner ON owner.run_id = task.run_id
      WHERE task.thread_id = ${run.thread_id} AND owner.thread_id = task.thread_id
        AND owner.ordinal < ${run.ordinal}
        AND (task.started_at IS NULL OR task.started_at <= ${run.prompt_at})
        ${run.source_child === null ? sql`` : sql`AND task.child_thread_id = ${run.source_child}`}
      ORDER BY task.started_at DESC, owner.ordinal DESC, task.subagent_id DESC
      LIMIT 1
    `;
    return tasks[0]?.run_id ?? null;
  }
  if (
    run.provider_thread_id === null ||
    run.source_work === "subagent" ||
    !["command", "background_command", "background_task", "monitor"].includes(run.source_kind ?? "")
  ) {
    return null;
  }
  const previous = yield* sql<{
    readonly run_id: string;
    readonly provider_thread_id: string | null;
  }>`
    SELECT previous.run_id, previous.provider_thread_id
    FROM orchestration_v2_projection_runs previous
    WHERE previous.thread_id = ${run.thread_id} AND previous.ordinal < ${run.ordinal}
      AND previous.status NOT IN ('queued', 'rolled_back')
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages prompt
        WHERE prompt.message_id = json_extract(previous.payload_json, '$.userMessageId')
          AND prompt.run_id = previous.run_id AND prompt.thread_id = previous.thread_id
          AND (json_extract(prompt.payload_json, '$.idleCompaction') IS NOT NULL
            OR ${idleCompactionMessageSql(sql, "prompt")})
      )
    ORDER BY previous.ordinal DESC LIMIT 1
  `;
  return previous[0]?.provider_thread_id === run.provider_thread_id ? previous[0].run_id : null;
});

const readParent = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, run: RunFacts) {
  const parentById = (id: string) => sql<ChainParent>`
    SELECT run_id, asked_at, root_run_id FROM xingye_user_chain_runs
    WHERE run_id = ${id} AND thread_id = ${run.thread_id} AND ordinal < ${run.ordinal}
  `;
  if (run.recorded_parent !== null) {
    const [recorded] = yield* parentById(run.recorded_parent);
    if (recorded) return recorded;
  }
  // Delivery can be steered into an already running turn. Inspect all of its messages and
  // prefer the newest delivery with a valid, earlier parent in this thread.
  const deliveries = yield* sql<ChainParent | { readonly run_id: null }>`
    SELECT parent.run_id, parent.asked_at, parent.root_run_id
    FROM orchestration_v2_projection_messages message
      INDEXED BY orchestration_v2_projection_messages_run_idx
    LEFT JOIN xingye_user_chain_runs parent
      ON parent.run_id = json_extract(message.payload_json, '$.delegatedCompletion.parentRunId')
      AND parent.thread_id = message.thread_id AND parent.ordinal < ${run.ordinal}
    WHERE message.run_id = ${run.run_id} AND message.thread_id = ${run.thread_id}
      AND message.role = 'user'
      AND json_extract(message.payload_json, '$.delegatedCompletion.parentRunId') IS NOT NULL
    ORDER BY parent.run_id IS NULL, message.created_at DESC, message.message_id DESC
    LIMIT 1
  `;
  if (deliveries.length > 0 || run.recorded_parent !== null) {
    return deliveries[0]?.run_id != null ? deliveries[0] : null;
  }
  const wake = yield* wakeParentRunId(sql, run);
  return wake === null ? null : ((yield* parentById(wake))[0] ?? null);
});

const recordRuns = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  runs: ReadonlyArray<RunFacts>,
) {
  for (const run of runs) {
    const parent = run.asked_at === null ? yield* readParent(sql, run) : null;
    const askedAt = run.asked_at ?? parent?.asked_at;
    if (askedAt === undefined) continue;
    yield* sql`
      INSERT INTO xingye_user_chain_runs (
        run_id, thread_id, asked_at, origin, root_run_id, parent_run_id, ordinal, terminal_at
      ) VALUES (
        ${run.run_id}, ${run.thread_id}, ${askedAt}, ${parent ? "continuation" : "direct"},
        ${parent?.root_run_id ?? run.run_id}, ${parent?.run_id ?? null}, ${run.ordinal}, ${run.terminal_at}
      )
    `;
  }
  return runs.length;
});

export const stampUserChainRun = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  runId?: string,
) {
  if (runId !== undefined) {
    yield* sql`
      INSERT INTO xingye_user_chain_dirty (thread_id, ordinal)
      SELECT thread_id, ordinal FROM orchestration_v2_projection_runs WHERE run_id = ${runId}
      ON CONFLICT(thread_id) DO UPDATE SET ordinal = min(ordinal, excluded.ordinal)
    `;
  }
  const dirty = yield* sql<{ readonly thread_id: string; readonly ordinal: number }>`
    SELECT thread_id, ordinal FROM xingye_user_chain_dirty
  `;
  for (const start of dirty) {
    // Older writers can leave a chain row without an ordinal. Its run is in this suffix too.
    yield* sql`
      DELETE FROM xingye_user_chain_runs
      WHERE thread_id = ${start.thread_id} AND ordinal >= ${start.ordinal}
    `;
    yield* sql`
      DELETE FROM xingye_user_chain_runs WHERE thread_id = ${start.thread_id} AND ordinal IS NULL
    `;
  }
  for (const start of dirty) {
    const runs = yield* readRuns(
      sql,
      sql`run.thread_id = ${start.thread_id} AND run.ordinal >= ${start.ordinal}`,
    );
    yield* recordRuns(sql, runs);
    yield* sql`DELETE FROM xingye_user_chain_dirty WHERE thread_id = ${start.thread_id}`;
  }
});

export const backfillUserChainRuns = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`DELETE FROM xingye_user_chain_runs`;
  const count = yield* recordRuns(sql, yield* readRuns(sql, sql`1`));
  yield* sql`DELETE FROM xingye_user_chain_dirty`;
  return count;
});
