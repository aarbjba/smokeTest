// Time-of-day cron helpers shared by recurrence-generator and the autonomous
// dispatcher's cron trigger. Anchored at wall-clock local time so a user who
// configures "every day at 08:00" still sees the slot at their 08:00 across
// DST transitions and timezone changes.

export type Frequency = 'daily' | 'weekdays' | 'weekly' | 'monthly';

/**
 * First slot strictly after `from`, computed in the host's LOCAL timezone.
 * `weekdays` skips Sat/Sun.
 *
 * Used by both the recurrence generator (turning recurrence rows into todos)
 * and the autonomous dispatcher's cron trigger (firing pending_events on a
 * schedule).
 */
export function computeNextFireAt(
  frequency: Frequency,
  timeOfDay: string,
  from: Date,
): Date {
  const [hh, mm] = timeOfDay.split(':').map(Number);
  const today = new Date(from);
  today.setHours(hh, mm, 0, 0);

  const todayValid = (() => {
    if (today.getTime() <= from.getTime()) return false;
    if (frequency === 'weekdays') {
      const dow = today.getDay();
      return dow >= 1 && dow <= 5;
    }
    return true;
  })();
  if (todayValid) return today;

  const next = new Date(today);
  switch (frequency) {
    case 'daily':
      next.setDate(next.getDate() + 1);
      return next;
    case 'weekdays': {
      do {
        next.setDate(next.getDate() + 1);
      } while (next.getDay() === 0 || next.getDay() === 6);
      return next;
    }
    case 'weekly':
      next.setDate(next.getDate() + 7);
      return next;
    case 'monthly':
      // setMonth overflows correctly (Jan 31 + 1mo → Mar 3). Users who need
      // "last day of month" should pick day-28 or model it differently.
      next.setMonth(next.getMonth() + 1);
      return next;
  }
}
