import type Database from 'better-sqlite3';

// Topology-specific blackboard keys where the coordinator preset prompts
// write the canonical final result. Order = preference.
const KNOWN_FINAL_KEYS = [
  'moa:final',
  'majority:final',
  'council:final_report',
  'heavy:final_report',
];

interface BlackboardRow {
  key:        string;
  value:      string;
  written_by: string;
  written_at: number;
}

/**
 * Extract a human-readable summary from a finished swarm run's blackboard.
 *
 * Strategy:
 *  1. Look for one of the well-known topology final keys (most reliable —
 *     these are emitted by the built-in preset prompts).
 *  2. Otherwise return the most recent `is_current=1` entry.
 *  3. If the blackboard is empty, return null and let the caller surface the
 *     run status instead.
 *
 * Returns the raw value string — callers decide how to render it (the
 * create-todo action uses it as the todo description body).
 */
export function extractFinalSummary(runDb: Database.Database): { key: string; value: string } | null {
  for (const key of KNOWN_FINAL_KEYS) {
    const row = runDb.prepare(
      `SELECT key, value, written_by, written_at
         FROM blackboard
        WHERE is_current = 1 AND key = ?`,
    ).get(key) as BlackboardRow | undefined;
    if (row?.value) return { key: row.key, value: row.value };
  }
  const fallback = runDb.prepare(
    `SELECT key, value, written_by, written_at
       FROM blackboard
      WHERE is_current = 1 AND key NOT LIKE 'inbox:%'
      ORDER BY written_at DESC LIMIT 1`,
  ).get() as BlackboardRow | undefined;
  if (fallback?.value) return { key: fallback.key, value: fallback.value };
  return null;
}
