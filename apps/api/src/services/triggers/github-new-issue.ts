import { db } from '../../db.js';
import { registerGithubNewItemCallback } from '../sync-callbacks.js';
import type { GithubNewItem } from '../github.js';
import { GithubProviderConfig } from '../../schemas.js';
import type { SubscriptionRow } from './types.js';

/**
 * Register a callback with the existing GitHub sync so every newly-imported
 * issue enqueues a pending_event for any subscription whose allowlist
 * matches the repo. The sync runs every 5 min (or on-demand via
 * /api/integrations/github/sync); we do NOT poll GitHub ourselves.
 *
 * Calling this twice replaces the previous registration — safe to call from
 * the dispatcher's startup.
 */
export function installGithubNewIssueCallback() {
  registerGithubNewItemCallback((item: GithubNewItem) => {
    if (item.kind !== 'issue') return;  // PRs handled separately if we ever add them
    enqueueForMatchingSubs(item);
  });
}

function enqueueForMatchingSubs(item: GithubNewItem) {
  const subs = db.prepare(
    `SELECT * FROM trigger_subscriptions
      WHERE enabled = 1 AND trigger_type = 'github-new-issue'`,
  ).all() as SubscriptionRow[];

  if (subs.length === 0) return;

  const insert = db.prepare(
    `INSERT OR IGNORE INTO pending_events
       (subscription_id, trigger_type, source_ref, payload, phase, next_fire_at)
     VALUES (?, 'github-new-issue', ?, ?, 'pending', datetime('now'))`,
  );

  for (const sub of subs) {
    try {
      const cfg = GithubProviderConfig.parse(JSON.parse(sub.provider_config || '{}'));
      if (cfg.repos_allowlist.length > 0 && !cfg.repos_allowlist.includes(item.repo)) continue;
      insert.run(sub.id, item.source_ref, JSON.stringify({
        kind:    item.kind,
        repo:    item.repo,
        number:  item.number,
        title:   item.title,
        body:    item.body,
        url:     item.url,
      }));
    } catch (err) {
      console.warn(`[trigger:github] skipping sub ${sub.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
