import { db } from '../../db.js';
import { computeNextFireAt, type Frequency } from '../cron-utils.js';
import type { SubscriptionRow, TriggerPollSource, PendingEventDraft } from './types.js';
import { CronProviderConfig } from '../../schemas.js';

/**
 * Cron-style trigger source. When a subscription's next_fire_at has passed,
 * emit a single pending_event with the subscription's prompt as payload and
 * advance next_fire_at to the next slot.
 *
 * Idempotency comes from the source_ref being the next_fire_at ISO string:
 * if the dispatcher restarts mid-fire, the UNIQUE constraint blocks a
 * duplicate enqueue for the same slot.
 */
export const cronTriggerSource: TriggerPollSource = {
  type: 'cron',
  async detect(sub: SubscriptionRow): Promise<PendingEventDraft[]> {
    const cfg = CronProviderConfig.parse(JSON.parse(sub.provider_config || '{}'));
    const now = new Date();
    const fireAt = sub.next_fire_at ? new Date(sub.next_fire_at) : null;
    if (!fireAt || fireAt.getTime() > now.getTime()) return [];

    const sourceRef = fireAt.toISOString();
    const draft: PendingEventDraft = {
      subscription_id: sub.id,
      trigger_type:    'cron',
      source_ref:      sourceRef,
      payload: {
        scheduled_for: sourceRef,
        prompt:        cfg.prompt,
        frequency:     cfg.frequency,
      },
    };

    // Advance next_fire_at + last_fired_at in the same transaction the caller
    // uses to insert the draft. We update here independently because the
    // dispatcher only owns insertion; advancing schedule is a trigger detail.
    const next = computeNextFireAt(cfg.frequency as Frequency, cfg.time_of_day, now);
    db.prepare(
      `UPDATE trigger_subscriptions
          SET next_fire_at = ?, last_fired_at = datetime('now'), updated_at = datetime('now')
        WHERE id = ?`,
    ).run(next.toISOString(), sub.id);

    return [draft];
  },
};
