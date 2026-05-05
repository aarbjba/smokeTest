/**
 * Token rollup for nested swarms.
 *
 * Two concerns wired together by one column:
 *
 *   1. The `tokens` table conflates leaf (real Claude-CLI usage) and
 *      synthetic per-subswarm aggregate rows. Without a discriminator, summing
 *      the table double-counts: every nested coordinator's tokens get added
 *      once as leaves and again as part of their parent's rollup row.
 *
 *   2. The native runtime's global token-limit check
 *      (`swarm-runtime.ts:249-254`) uses `SUM(input_tokens + output_tokens)`
 *      across every row. To plug the rollup in without that check
 *      hallucinating a 2x or 3x consumption, rollup rows must be tagged
 *      `kind='rollup'` and the limit-check (and any UI sum) must filter on
 *      `kind='leaf'`.
 *
 * The migration is additive (`ALTER TABLE … ADD COLUMN … DEFAULT 'leaf'`) so
 * pre-existing rows are interpreted as leaf data — same as before this file
 * landed. New rollup rows opt in by writing `'rollup'` explicitly.
 *
 * Wiring choice: the migration runs from `runSwarmLangGraph` early in each
 * run (right after the run-DB row insert, before any graph build) rather
 * than from `db.ts`. Reasoning:
 *   - the column lives in run-DBs, not the main DB — `db.ts`'s `initDb`
 *     never touches per-run files,
 *   - calling it lazily keeps native-only runs free of langgraph-related
 *     migration logic,
 *   - `addColumnIfMissing`-style guards make repeated invocations cheap.
 */
import type Database from 'better-sqlite3';
import type { RunContext } from '../swarm-runtime.js';

/** Kind discriminator literals — exported for adapter & test use. */
export const TOKEN_KIND_LEAF   = 'leaf'   as const;
export const TOKEN_KIND_ROLLUP = 'rollup' as const;

/**
 * Idempotent migration: add `kind TEXT DEFAULT 'leaf'` to the `tokens` table
 * if absent. Mirrors the `addColumnIfMissing` pattern from `apps/api/src/db.ts`
 * (PRAGMA table_info → check column list → conditional ALTER).
 *
 * Safe to call on every run-DB open. Returns `true` if the column was added,
 * `false` if it already existed — useful for smoke tests asserting the
 * migration actually ran on a fresh DB.
 */
export function ensureTokensKindColumn(db: Database.Database): boolean {
  const cols = db.prepare(`PRAGMA table_info('tokens')`).all() as Array<{ name: string }>;
  if (cols.some(c => c.name === 'kind')) return false;
  db.exec(`ALTER TABLE tokens ADD COLUMN kind TEXT NOT NULL DEFAULT '${TOKEN_KIND_LEAF}'`);
  return true;
}

/**
 * Insert a synthetic rollup row that aggregates a sub-swarm's leaf token
 * usage into a single `agent_id='subswarm:<coordId>'` total.
 *
 * The UI uses this to display per-subgraph aggregates without re-running the
 * SUM-by-prefix query on every render. The native runtime's global limit
 * check ignores it (filters on `kind='leaf'`).
 *
 * `tokenSum` is stored in `input_tokens` so the existing `SUM(input_tokens +
 * output_tokens)` queries still see it when callers ask for the rollup
 * (output_tokens is left at 0). This keeps the row shape compatible with
 * every existing token-table consumer.
 */
export function rollupSubswarmTokens(
  ctx:       RunContext,
  coordId:   string,
  tokenSum:  number,
): void {
  ctx.runDb.prepare(
    `INSERT INTO tokens (agent_id, turn_index, input_tokens, output_tokens, cache_read, cache_write, recorded_at, kind)
     VALUES (?, 0, ?, 0, 0, 0, ?, ?)`,
  ).run(`subswarm:${coordId}`, tokenSum, Date.now(), TOKEN_KIND_ROLLUP);
}

/**
 * Sum of `input_tokens + output_tokens` across leaf rows only. Use this in
 * place of the existing `SELECT SUM(input_tokens + output_tokens) FROM tokens`
 * query whenever rollup rows might be present — i.e. any LangGraph-runtime
 * run with sub-swarms.
 */
export function globalLeafTokenSum(ctx: RunContext): number {
  const row = ctx.runDb.prepare(
    `SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total
       FROM tokens
      WHERE kind = ?`,
  ).get(TOKEN_KIND_LEAF) as { total: number };
  return row.total;
}
