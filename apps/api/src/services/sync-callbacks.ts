import type { GithubNewItem } from './github.js';
import type { JiraNewItem } from './jira.js';

// Module-local registry of "new item" callbacks. The autonomous dispatcher
// registers here at boot; the scheduler and the manual /integrations/*/sync
// routes both look up the callback via the getters below so the same code
// path runs whether sync was triggered by cron or by a button click.

let githubCb: ((item: GithubNewItem) => void) | null = null;
let jiraCb:   ((item: JiraNewItem)   => void) | null = null;

export function registerGithubNewItemCallback(cb: (item: GithubNewItem) => void) {
  githubCb = cb;
}
export function registerJiraNewItemCallback(cb: (item: JiraNewItem) => void) {
  jiraCb = cb;
}
export function getGithubNewItemCallback(): ((item: GithubNewItem) => void) | undefined {
  return githubCb ?? undefined;
}
export function getJiraNewItemCallback(): ((item: JiraNewItem) => void) | undefined {
  return jiraCb ?? undefined;
}
