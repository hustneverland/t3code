import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Which runs belong to the user's own chain of work: the run the user wrote in, and the runs
 * that continue it after delegated or background work reports back. Runs an agent, a schedule,
 * or another thread started have no row. docs/unified-inbox.md is the contract the local
 * notifier reads this table by, so a rule change here changes that document too.
 */
export const USER_CHAIN_RUNS_TABLE = "xingye_user_chain_runs";

// A wake from a command or monitor names no parent run. Stored sources keep the legacy
// encoding, where a command is background_command.
const UNPARENTED_WAKE_SOURCES: ReadonlySet<string> = new Set([
  "command",
  "background_command",
  "background_task",
  "monitor",
]);

interface RunFacts {
  readonly thread_id: string;
  readonly ordinal: number;
  readonly provider_thread_id: string | null;
  readonly restart_parent: string | null;
  readonly usage_parent: string | null;
  readonly manual_parent: string | null;
  readonly delegated_parent: string | null;
  readonly source_kind: string | null;
  readonly source_child: string | null;
}

export const createUserChainRunsTable = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS xingye_user_chain_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      asked_at TEXT NOT NULL,
      origin TEXT NOT NULL,
      root_run_id TEXT NOT NULL,
      parent_run_id TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS xingye_user_chain_runs_thread_idx
    ON xingye_user_chain_runs(thread_id)
  `;
});

// The user's own message in the run. `/compact` sent for the user on their return is not one.
const readAskedAt = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, runId: string) {
  const rows = yield* sql<{ readonly thread_id: string | null; readonly asked_at: string | null }>`
    SELECT run.thread_id AS thread_id, MAX(message.created_at) AS asked_at
    FROM orchestration_v2_projection_runs run
    JOIN orchestration_v2_projection_messages message ON message.run_id = run.run_id
    WHERE run.run_id = ${runId}
      AND message.role = 'user'
      AND json_extract(message.payload_json, '$.createdBy') = 'user'
      AND json_extract(message.payload_json, '$.idleCompaction') IS NULL
  `;
  const row = rows[0];
  return row?.thread_id != null && row.asked_at != null
    ? { threadId: row.thread_id, askedAt: row.asked_at }
    : null;
});

const readParentRunId = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, facts: RunFacts) {
  const recorded =
    facts.restart_parent ?? facts.usage_parent ?? facts.manual_parent ?? facts.delegated_parent;
  if (recorded != null) return recorded;
  if (facts.source_child != null) {
    const owners = yield* sql<{ readonly run_id: string }>`
      SELECT run_id
      FROM orchestration_v2_projection_subagents
      WHERE thread_id = ${facts.thread_id}
        AND child_thread_id = ${facts.source_child}
        AND run_id IS NOT NULL
      ORDER BY started_at DESC
      LIMIT 1
    `;
    return owners[0]?.run_id ?? null;
  }
  if (facts.source_kind === null || !UNPARENTED_WAKE_SOURCES.has(facts.source_kind)) return null;
  if (facts.provider_thread_id === null) return null;
  // Only the run right before it can be the one that left the work running. A compaction
  // T3 Code sent on its own between the two is not a turn of the conversation.
  const previous = yield* sql<{
    readonly run_id: string;
    readonly provider_thread_id: string | null;
  }>`
    SELECT previous.run_id, previous.provider_thread_id
    FROM orchestration_v2_projection_runs previous
    WHERE previous.thread_id = ${facts.thread_id}
      AND previous.ordinal < ${facts.ordinal}
      AND previous.status NOT IN ('queued', 'rolled_back')
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages prompt
        WHERE prompt.message_id = json_extract(previous.payload_json, '$.userMessageId')
          AND json_extract(prompt.payload_json, '$.idleCompaction') IS NOT NULL
      )
    ORDER BY previous.ordinal DESC
    LIMIT 1
  `;
  return previous[0]?.provider_thread_id === facts.provider_thread_id
    ? (previous[0]?.run_id ?? null)
    : null;
});

/**
 * Records whether a run belongs to the user's chain, from what the projection holds now. The
 * run row lands before its prompt and before its provider thread is known, so callers run this
 * again when either arrives; a run already recorded only changes when the user writes in it.
 */
export const stampUserChainRun = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  runId: string,
) {
  const asked = yield* readAskedAt(sql, runId);
  if (asked !== null) {
    yield* sql`
      INSERT INTO xingye_user_chain_runs (
        run_id, thread_id, asked_at, origin, root_run_id, parent_run_id
      )
      VALUES (${runId}, ${asked.threadId}, ${asked.askedAt}, 'direct', ${runId}, NULL)
      ON CONFLICT(run_id) DO UPDATE SET
        asked_at = excluded.asked_at,
        origin = 'direct',
        root_run_id = excluded.root_run_id,
        parent_run_id = NULL
      WHERE xingye_user_chain_runs.origin <> 'direct'
        OR xingye_user_chain_runs.asked_at < excluded.asked_at
    `;
    return;
  }
  const recorded = yield* sql`
    SELECT 1 FROM xingye_user_chain_runs WHERE run_id = ${runId}
  `;
  if (recorded.length > 0) return;
  const facts = yield* sql<RunFacts>`
    SELECT
      run.thread_id,
      run.ordinal,
      run.provider_thread_id,
      json_extract(run.payload_json, '$.restartContinuationOfRunId') AS restart_parent,
      json_extract(run.payload_json, '$.usageLimitContinuationOfRunId') AS usage_parent,
      json_extract(run.payload_json, '$.manualContinuationOfRunId') AS manual_parent,
      json_extract(prompt.payload_json, '$.delegatedCompletion.parentRunId') AS delegated_parent,
      json_extract(prompt.payload_json, '$.notification.source.kind') AS source_kind,
      json_extract(prompt.payload_json, '$.notification.source.childThreadId') AS source_child
    FROM orchestration_v2_projection_runs run
    LEFT JOIN orchestration_v2_projection_messages prompt
      ON prompt.message_id = json_extract(run.payload_json, '$.userMessageId')
    WHERE run.run_id = ${runId}
  `;
  const run = facts[0];
  if (run === undefined) return;
  const parentRunId = yield* readParentRunId(sql, run);
  if (parentRunId === null) return;
  yield* sql`
    INSERT INTO xingye_user_chain_runs (
      run_id, thread_id, asked_at, origin, root_run_id, parent_run_id
    )
    SELECT ${runId}, ${run.thread_id}, parent.asked_at, 'continuation', parent.root_run_id,
      parent.run_id
    FROM xingye_user_chain_runs parent
    WHERE parent.run_id = ${parentRunId} AND parent.thread_id = ${run.thread_id}
    ON CONFLICT(run_id) DO NOTHING
  `;
});

/** Stamps every run already in the projection. A continuation always follows the run it continues. */
export const backfillUserChainRuns = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const runs = yield* sql<{ readonly run_id: string }>`
    SELECT run_id FROM orchestration_v2_projection_runs ORDER BY thread_id, ordinal
  `;
  for (const run of runs) yield* stampUserChainRun(sql, run.run_id);
  return runs.length;
});
