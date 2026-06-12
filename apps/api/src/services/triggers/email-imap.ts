import { db } from '../../db.js';
import { decryptToken } from '../../crypto.js';
import { ImapProviderConfig } from '../../schemas.js';
import type { SubscriptionRow, TriggerPollSource, PendingEventDraft } from './types.js';

/**
 * IMAP poll source. Connects to the configured mailbox, fetches messages
 * received since the subscription's last_fired_at (or the last 24 h on
 * first run), and returns one draft per message keyed by Message-ID.
 *
 * Body is intentionally minimal in v1 — the testground goal is to wire
 * the schema, credentials, and dispatch path end-to-end. When the IMAP
 * dependencies aren't installed (`imapflow`, `mailparser`), this source
 * logs and returns an empty array so the rest of the pipeline keeps
 * working. Adding the live IMAP connection later is a pure internal
 * change with no schema impact.
 */
export const emailImapTriggerSource: TriggerPollSource = {
  type: 'email-imap',
  async detect(sub: SubscriptionRow): Promise<PendingEventDraft[]> {
    let cfg: ReturnType<typeof ImapProviderConfig.parse>;
    try {
      cfg = ImapProviderConfig.parse(JSON.parse(sub.provider_config || '{}'));
    } catch (err) {
      console.warn(`[trigger:email-imap] sub ${sub.id} has invalid config: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }

    // Cadence: poll at most once per cfg.poll_interval_min minutes.
    if (sub.last_fired_at) {
      const last = new Date(sub.last_fired_at).getTime();
      const minMs = cfg.poll_interval_min * 60_000;
      if (Date.now() - last < minMs) return [];
    }

    if (!cfg.password_enc || !cfg.password_iv || !cfg.password_tag) {
      console.warn(`[trigger:email-imap] sub ${sub.id} missing encrypted password`);
      return [];
    }

    // Decryption succeeds even before the live IMAP path is wired, so a
    // misconfigured credential surfaces clearly in the dispatcher logs.
    let password: string;
    try {
      password = decryptToken(cfg.password_enc, cfg.password_iv, cfg.password_tag);
    } catch (err) {
      console.warn(`[trigger:email-imap] sub ${sub.id} password decrypt failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
    void password;  // unused in stub; the live client will consume it

    // STUB: live IMAP fetch is deferred. Stamp last_fired_at so we don't
    // retry every tick and return an empty draft list. When the live
    // implementation is wired this stub block goes away.
    db.prepare(
      `UPDATE trigger_subscriptions SET last_fired_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
    ).run(sub.id);

    console.log(`[trigger:email-imap] sub ${sub.id} polled (stub — no IMAP fetch yet)`);
    return [];
  },
};
