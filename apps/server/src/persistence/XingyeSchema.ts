import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  backfillUserChainRuns,
  createUserChainRunsTable,
  USER_CHAIN_RUNS_TABLE,
} from "./XingyeUserChainRuns.ts";

const DECISION_REQUESTS_TABLE = "xingye_decision_requests";

/**
 * Tables this fork owns, kept out of the numbered migrations. The migrator skips every id up to
 * the highest recorded one, so a fork-only id would collide with the next upstream migration and
 * the database would refuse to open. Each table is created once, by name, after the migrations.
 */
const XINGYE_TABLES = [USER_CHAIN_RUNS_TABLE, DECISION_REQUESTS_TABLE] as const;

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

const presentTables = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'xingye_%'
  `;
  return new Set(rows.map((row) => row.name));
});

/** Whether a table is still to be created, which changes the schema a running server uses. */
export const hasPendingXingyeSchema = Effect.fn("hasPendingXingyeSchema")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const present = yield* presentTables(sql);
  return XINGYE_TABLES.some((table) => !present.has(table));
});

export const ensureXingyeSchema = Effect.fn("ensureXingyeSchema")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const present = yield* presentTables(sql);
  if (XINGYE_TABLES.every((table) => present.has(table))) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (!present.has(USER_CHAIN_RUNS_TABLE)) {
        yield* createUserChainRunsTable(sql);
        const runs = yield* backfillUserChainRuns(sql);
        yield* Effect.log("Recorded which existing runs belong to the user's own work").pipe(
          Effect.annotateLogs({ runs }),
        );
      }
      if (!present.has(DECISION_REQUESTS_TABLE)) yield* createDecisionRequestsTable(sql);
    }),
  );
});
