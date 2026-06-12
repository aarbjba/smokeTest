import type { TriggerType } from '../../schemas.js';

export interface PendingEventDraft {
  subscription_id: number;
  trigger_type:    TriggerType;
  source_ref:      string;        // idempotency key
  payload:         unknown;
}

export interface SubscriptionRow {
  id:               number;
  trigger_type:     TriggerType;
  name:             string;
  classifier_id:    string;
  output_actions:   string;       // JSON
  provider_config:  string;       // JSON
  enabled:          0 | 1;
  next_fire_at:     string | null;
  last_fired_at:    string | null;
  created_at:       string;
  updated_at:       string;
}

/**
 * A trigger source produces draft pending events when polled. Stateless —
 * the dispatcher persists drafts to the pending_events table and handles
 * deduplication via the UNIQUE(subscription_id, source_ref) constraint.
 */
export interface TriggerPollSource {
  type: TriggerType;
  detect(sub: SubscriptionRow): Promise<PendingEventDraft[]>;
}
