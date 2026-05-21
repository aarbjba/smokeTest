import { Router } from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { db } from '../db.js';
import { encryptToken, decryptToken } from '../crypto.js';
import {
  CreateTriggerSubscriptionSchema,
  UpdateTriggerSubscriptionSchema,
  SyntheticTriggerPayloadSchema,
  CronProviderConfig,
  ImapProviderConfig,
  WebhookProviderConfig,
  GithubProviderConfig,
  JiraProviderConfig,
  type TriggerType,
} from '../schemas.js';
import { computeNextFireAt, type Frequency } from '../services/cron-utils.js';

export const triggersRouter = Router();

interface SubscriptionRow {
  id: number;
  trigger_type: TriggerType;
  name: string;
  classifier_id: string;
  output_actions: string;
  provider_config: string;
  enabled: 0 | 1;
  next_fire_at: string | null;
  last_fired_at: string | null;
  created_at: string;
  updated_at: string;
}

function maskProviderConfig(triggerType: TriggerType, raw: string): Record<string, unknown> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw || '{}') as Record<string, unknown>;
  } catch {
    return {};
  }
  // Strip every *_enc/_iv/_tag triplet from outbound payloads so secrets
  // never leave the server. The frontend only learns "is set?" booleans.
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (k.endsWith('_enc') || k.endsWith('_iv') || k.endsWith('_tag')) continue;
    out[k] = v;
  }
  if (triggerType === 'email-imap') out['password_set'] = !!parsed['password_enc'];
  if (triggerType === 'email-webhook') out['hmac_secret_set'] = !!parsed['hmac_secret_enc'];
  return out;
}

function hydrate(row: SubscriptionRow) {
  return {
    id:              row.id,
    trigger_type:    row.trigger_type,
    name:            row.name,
    classifier_id:   row.classifier_id,
    output_actions:  JSON.parse(row.output_actions || '[]'),
    provider_config: maskProviderConfig(row.trigger_type, row.provider_config),
    enabled:         row.enabled === 1,
    next_fire_at:    row.next_fire_at,
    last_fired_at:   row.last_fired_at,
    created_at:      row.created_at,
    updated_at:      row.updated_at,
  };
}

/**
 * Validate provider_config against the per-trigger Zod shape and merge any
 * encrypted secrets (IMAP password, webhook HMAC) into it.
 */
function buildProviderConfig(
  triggerType: TriggerType,
  raw: Record<string, unknown>,
  extras: { imap_password?: string; webhook_hmac_secret?: string },
): { stored: Record<string, unknown>; nextFireAt: string | null } {
  let nextFireAt: string | null = null;
  switch (triggerType) {
    case 'cron': {
      const cfg = CronProviderConfig.parse(raw);
      nextFireAt = computeNextFireAt(cfg.frequency as Frequency, cfg.time_of_day, new Date()).toISOString();
      return { stored: cfg, nextFireAt };
    }
    case 'email-imap': {
      const cfg = ImapProviderConfig.parse(raw);
      if (extras.imap_password) {
        const { enc, iv, tag } = encryptToken(extras.imap_password);
        cfg.password_enc = enc;
        cfg.password_iv  = iv;
        cfg.password_tag = tag;
      }
      return { stored: cfg, nextFireAt };
    }
    case 'email-webhook': {
      const cfg = WebhookProviderConfig.parse(raw);
      if (extras.webhook_hmac_secret) {
        const { enc, iv, tag } = encryptToken(extras.webhook_hmac_secret);
        cfg.hmac_secret_enc = enc;
        cfg.hmac_secret_iv  = iv;
        cfg.hmac_secret_tag = tag;
      }
      return { stored: cfg, nextFireAt };
    }
    case 'github-new-issue':
      return { stored: GithubProviderConfig.parse(raw), nextFireAt };
    case 'jira-new-issue':
      return { stored: JiraProviderConfig.parse(raw), nextFireAt };
  }
}

// ─── Subscription CRUD ──────────────────────────────────────────────────────

triggersRouter.get('/subscriptions', (_req, res) => {
  const rows = db.prepare(
    `SELECT * FROM trigger_subscriptions ORDER BY created_at DESC`,
  ).all() as SubscriptionRow[];
  res.json({ subscriptions: rows.map(hydrate) });
});

triggersRouter.post('/subscriptions', (req, res) => {
  const data = CreateTriggerSubscriptionSchema.parse(req.body);
  const { stored, nextFireAt } = buildProviderConfig(data.trigger_type, data.provider_config, {
    imap_password:       data.imap_password,
    webhook_hmac_secret: data.webhook_hmac_secret,
  });

  const info = db.prepare(
    `INSERT INTO trigger_subscriptions
       (trigger_type, name, classifier_id, output_actions, provider_config, enabled, next_fire_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    data.trigger_type,
    data.name,
    data.classifier_id,
    JSON.stringify(data.output_actions),
    JSON.stringify(stored),
    data.enabled ? 1 : 0,
    nextFireAt,
  );
  const row = db.prepare(`SELECT * FROM trigger_subscriptions WHERE id = ?`).get(info.lastInsertRowid) as SubscriptionRow;
  res.status(201).json({ subscription: hydrate(row) });
});

triggersRouter.patch('/subscriptions/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare(`SELECT * FROM trigger_subscriptions WHERE id = ?`).get(id) as SubscriptionRow | undefined;
  if (!existing) return res.status(404).json({ error: 'Not found' });

  const patch = UpdateTriggerSubscriptionSchema.parse(req.body);
  const triggerType = (patch.trigger_type ?? existing.trigger_type) as TriggerType;
  const rawProvider = patch.provider_config ?? JSON.parse(existing.provider_config || '{}');
  const { stored, nextFireAt } = buildProviderConfig(triggerType, rawProvider, {
    imap_password:       patch.imap_password,
    webhook_hmac_secret: patch.webhook_hmac_secret,
  });

  db.prepare(
    `UPDATE trigger_subscriptions SET
       trigger_type    = ?,
       name            = ?,
       classifier_id   = ?,
       output_actions  = ?,
       provider_config = ?,
       enabled         = ?,
       next_fire_at    = COALESCE(?, next_fire_at),
       updated_at      = datetime('now')
     WHERE id = ?`,
  ).run(
    triggerType,
    patch.name ?? existing.name,
    patch.classifier_id ?? existing.classifier_id,
    patch.output_actions !== undefined ? JSON.stringify(patch.output_actions) : existing.output_actions,
    JSON.stringify(stored),
    patch.enabled === undefined ? existing.enabled : (patch.enabled ? 1 : 0),
    nextFireAt,
    id,
  );

  const row = db.prepare(`SELECT * FROM trigger_subscriptions WHERE id = ?`).get(id) as SubscriptionRow;
  res.json({ subscription: hydrate(row) });
});

triggersRouter.delete('/subscriptions/:id', (req, res) => {
  db.prepare(`DELETE FROM trigger_subscriptions WHERE id = ?`).run(Number(req.params.id));
  res.status(204).end();
});

// ─── Email webhook ──────────────────────────────────────────────────────────

/**
 * Mailgun-format webhook. Body contains `{ signature: { timestamp, token, signature }, ... }`.
 * The HMAC-SHA256 of `timestamp||token` (Mailgun's contract) must match the
 * subscription's stored secret. We verify before any DB write, so an
 * unsigned request never reaches the queue.
 */
const WebhookBody = z.object({
  signature: z.object({
    timestamp: z.string(),
    token:     z.string(),
    signature: z.string(),
  }),
  'event-data': z.record(z.unknown()).optional(),
  message:     z.record(z.unknown()).optional(),
});

triggersRouter.post('/email/webhook', (req, res) => {
  const body = WebhookBody.parse(req.body);

  const subs = db.prepare(
    `SELECT * FROM trigger_subscriptions WHERE enabled = 1 AND trigger_type = 'email-webhook'`,
  ).all() as SubscriptionRow[];

  let matched = false;
  for (const sub of subs) {
    const cfg = WebhookProviderConfig.parse(JSON.parse(sub.provider_config || '{}'));
    if (!cfg.hmac_secret_enc || !cfg.hmac_secret_iv || !cfg.hmac_secret_tag) continue;
    let secret: string;
    try {
      secret = decryptToken(cfg.hmac_secret_enc, cfg.hmac_secret_iv, cfg.hmac_secret_tag);
    } catch {
      continue;
    }
    const expected = createHmac('sha256', secret)
      .update(body.signature.timestamp + body.signature.token)
      .digest('hex');
    let valid = false;
    try {
      valid = timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(body.signature.signature, 'hex'));
    } catch {
      valid = false;
    }
    if (!valid) continue;

    matched = true;
    const eventData = body['event-data'] ?? body.message ?? {};
    const messageId = (eventData['message-id'] ?? body.signature.token) as string;
    db.prepare(
      `INSERT OR IGNORE INTO pending_events
         (subscription_id, trigger_type, source_ref, payload, phase, next_fire_at)
       VALUES (?, 'email-webhook', ?, ?, 'pending', datetime('now'))`,
    ).run(sub.id, String(messageId).slice(0, 500), JSON.stringify(eventData));
  }

  if (!matched) {
    return res.status(401).json({ error: 'no subscription matched a valid signature' });
  }
  res.status(202).json({ accepted: true });
});

// ─── Synthetic test payload ─────────────────────────────────────────────────

/**
 * Inject a synthetic pending_event so the pipeline can be exercised without
 * any external system. Required for the testground goal: the user can fire
 * any trigger type via POST and watch the classifier → architect → swarm
 * → output-actions chain end-to-end.
 */
triggersRouter.post('/test', (req, res) => {
  const data = SyntheticTriggerPayloadSchema.parse(req.body);

  let sub: SubscriptionRow | undefined;
  if (data.subscription_id) {
    sub = db.prepare(`SELECT * FROM trigger_subscriptions WHERE id = ?`).get(data.subscription_id) as SubscriptionRow | undefined;
  } else if (data.trigger_type) {
    sub = db.prepare(
      `SELECT * FROM trigger_subscriptions WHERE enabled = 1 AND trigger_type = ? ORDER BY id LIMIT 1`,
    ).get(data.trigger_type) as SubscriptionRow | undefined;
  }
  if (!sub) {
    return res.status(404).json({
      error: 'No matching enabled subscription. Create one first or pass subscription_id explicitly.',
    });
  }

  const sourceRef = data.source_ref ?? `synthetic-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const info = db.prepare(
    `INSERT OR IGNORE INTO pending_events
       (subscription_id, trigger_type, source_ref, payload, phase, next_fire_at)
     VALUES (?, ?, ?, ?, 'pending', datetime('now'))`,
  ).run(sub.id, sub.trigger_type, sourceRef, JSON.stringify(data.payload));

  if (info.changes === 0) {
    return res.status(409).json({ error: 'duplicate source_ref for this subscription' });
  }

  res.status(202).json({
    pending_event_id: Number(info.lastInsertRowid),
    subscription_id:  sub.id,
    source_ref:       sourceRef,
  });
});
