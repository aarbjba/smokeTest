import { db } from '../../db.js';
import { registerJiraNewItemCallback } from '../sync-callbacks.js';
import type { JiraNewItem } from '../jira.js';
import { JiraProviderConfig } from '../../schemas.js';
import type { SubscriptionRow } from './types.js';

/**
 * Mirror of github-new-issue.ts for Jira. Fires for every freshly-imported
 * issue from the existing Jira sync (no extra network traffic).
 */
export function installJiraNewIssueCallback() {
  registerJiraNewItemCallback((item: JiraNewItem) => {
    enqueueForMatchingSubs(item);
  });
}

function enqueueForMatchingSubs(item: JiraNewItem) {
  const subs = db.prepare(
    `SELECT * FROM trigger_subscriptions
      WHERE enabled = 1 AND trigger_type = 'jira-new-issue'`,
  ).all() as SubscriptionRow[];
  if (subs.length === 0) return;

  const insert = db.prepare(
    `INSERT OR IGNORE INTO pending_events
       (subscription_id, trigger_type, source_ref, payload, phase, next_fire_at)
     VALUES (?, 'jira-new-issue', ?, ?, 'pending', datetime('now'))`,
  );

  const projectKey = item.key.split('-')[0];
  for (const sub of subs) {
    try {
      const cfg = JiraProviderConfig.parse(JSON.parse(sub.provider_config || '{}'));
      if (cfg.projects_allowlist.length > 0 && !cfg.projects_allowlist.includes(projectKey)) continue;
      insert.run(sub.id, item.source_ref, JSON.stringify({
        key:   item.key,
        title: item.title,
        body:  item.body,
        url:   item.url,
      }));
    } catch (err) {
      console.warn(`[trigger:jira] skipping sub ${sub.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
