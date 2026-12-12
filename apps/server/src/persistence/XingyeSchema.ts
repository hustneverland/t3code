import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  backfillUserChainRuns,
  createUserChainRunsTable,
  stampUserChainRun,
  USER_CHAIN_DIRTY_TABLE,
  USER_CHAIN_RUNS_TABLE,
  USER_CHAIN_VERSION_INDEX,
} from "./XingyeUserChainRuns.ts";

const DECISION_REQUESTS_TABLE = "xingye_decision_requests";

/**
 * Tables this fork owns, kept out of the numbered migrations. The migrator skips every id up to
 * the highest recorded one, so a fork-only id would collide with the next upstream migration and
 * the database would refuse to open. Each table is created once, by name, after the migrations.
 */
const CHAIN_OBJECTS = [USER_CHAIN_RUNS_TABLE, USER_CHAIN_DIRTY_TABLE, USER_CHAIN_VERSION_INDEX];

const createDecisionRequestsTable = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS xingye_decision_requests (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      raised_by_thread_id TEXT NOT NULL,
      title TEXT NOT NULL,
      reason TEXT NOT NULL,
      category TEXT NOT NULL,
      recommendation TEXT NOT NULL,
      options_json TEXT NOT NULL,
      external_ref TEXT,
      deadline_at TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      resolution TEXT,
      resolved_by_message_id TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS xingye_decision_requests_open_idx
    ON xingye_decision_requests(thread_id, created_at)
    WHERE resolved_at IS NULL
  `;
});

const pendingChanges = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE type IN ('table', 'index') AND name LIKE 'xingye_%'
  `;
  const present = new Set(rows.map((row) => row.name));
  const rebuild = CHAIN_OBJECTS.some((name) => !present.has(name));
  const decisions = !present.has(DECISION_REQUESTS_TABLE);
  if (rebuild || decisions) return { rebuild, decisions };
  const pending = yield* sql`SELECT 1 FROM xingye_user_chain_dirty LIMIT 1`;
  return pending.length > 0 ? { rebuild, decisions } : null;
});

/** The CLI must hold the database ownership lock before a repair as well as a schema change. */
export const hasPendingXingyeSchema = Effect.fn("hasPendingXingyeSchema")(function* () {
  return (yield* pendingChanges(yield* SqlClient.SqlClient)) !== null;
});

export const ensureXingyeSchema = Effect.fn("ensureXingyeSchema")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pending = yield* pendingChanges(sql);
  if (!pending) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (pending.rebuild) {
        yield* createUserChainRunsTable(sql);
        const runs = yield* backfillUserChainRuns(sql);
        yield* Effect.log("Recorded which existing runs belong to the user's own work").pipe(
          Effect.annotateLogs({ runs }),
        );
      } else {
        yield* stampUserChainRun(sql);
      }
      if (pending.decisions) yield* createDecisionRequestsTable(sql);
    }),
  );
});
