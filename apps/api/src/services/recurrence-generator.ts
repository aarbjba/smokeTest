import { db } from '../db.js';
import { computeNextFireAt, type Frequency } from './cron-utils.js';

export { computeNextFireAt };

type RecurrenceRow = {
  id: number;
  title: string;
  description: string;
  tags: string;
  priority: number;
  frequency: Frequency;
  time_of_day: string;
  next_fire_at: string;
  enabled: 0 | 1;
};

/**
 * Poll enabled recurrences whose next_fire_at has passed, create a todo for
 * each, and advance their next_fire_at. Idempotent: if called twice quickly
 * the second call finds nothing to fire.
 */
export function fireDueRecurrences(now: Date = new Date()): number {
  const nowIso = now.toISOString();
  const due = db
    .prepare(`SELECT * FROM recurrences WHERE enabled = 1 AND next_fire_at <= ?`)
    .all(nowIso) as RecurrenceRow[];

  if (due.length === 0) return 0;

  const insertTodo = db.prepare(
    `INSERT INTO todos (title, description, status, priority, tags, due_date, source)
     VALUES (@title, @description, 'backlog', @priority, @tags, @due_date, 'local')`,
  );
  const updateRecurrence = db.prepare(
    `UPDATE recurrences SET next_fire_at = ?, updated_at = datetime('now') WHERE id = ?`,
  );

  const tx = db.transaction((rows: RecurrenceRow[]) => {
    for (const r of rows) {
      insertTodo.run({
        title: r.title,
        description: r.description,
        priority: r.priority,
        tags: r.tags, // already JSON-encoded in the recurrence row
        due_date: r.next_fire_at,
      });
      const next = computeNextFireAt(r.frequency, r.time_of_day, now);
      updateRecurrence.run(next.toISOString(), r.id);
    }
  });
  tx(due);

  console.log(`[recurrence] fired ${due.length} recurring todo(s)`);
  return due.length;
}

const CHECK_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes — plan allows hourly but 10min is cheap on SQLite

export function startRecurrenceScheduler() {
  // Initial tick ~15s after boot so missed fires from downtime catch up fast.
  setTimeout(() => {
    try { fireDueRecurrences(); } catch (err) { console.warn('[recurrence] fire error:', err); }
  }, 15_000);

  setInterval(() => {
    try { fireDueRecurrences(); } catch (err) { console.warn('[recurrence] fire error:', err); }
  }, CHECK_INTERVAL_MS);

  console.log(`[recurrence] scheduler enabled (interval: ${CHECK_INTERVAL_MS / 1000}s)`);
}
