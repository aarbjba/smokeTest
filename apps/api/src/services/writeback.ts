import { db } from '../db.js';
import { decryptToken } from '../crypto.js';
import { type LocalStatus, jiraStatusNameFor, BOARD_STATUSES, boardIndexForJiraName } from './jira-status.js';

type IntegrationRow = {
  token_enc: string | null;
  token_iv: string | null;
  token_tag: string | null;
  config: string;
};

export type { LocalStatus };

export type TodoForWriteback = {
  id: number;
  source: 'local' | 'github' | 'jira';
  source_ref: string | null;
  status: LocalStatus;
  oldStatus?: LocalStatus;
};

/**
 * Map local status to GitHub's binary issue state.
 * Everything except 'done' keeps the issue open.
 */
function toGithubState(s: LocalStatus): 'open' | 'closed' {
  return s === 'done' ? 'closed' : 'open';
}

function loadToken(provider: 'github' | 'jira'): { token: string; config: Record<string, unknown> } {
  const row = db.prepare(`SELECT * FROM integrations WHERE provider = ?`).get(provider) as IntegrationRow | undefined;
  if (!row || !row.token_enc || !row.token_iv || !row.token_tag) {
    throw new Error(`${provider} not configured`);
  }
  return { token: decryptToken(row.token_enc, row.token_iv, row.token_tag), config: JSON.parse(row.config) };
}

function markWritebackError(todoId: number, error: string | null) {
  db.prepare(
    `UPDATE todos SET last_writeback_at = datetime('now'), last_writeback_error = ? WHERE id = ?`
  ).run(error, todoId);
}

// -------- GitHub --------

function parseGithubRef(ref: string): { owner: string; repo: string; number: number } | null {
  // Format: "owner/repo#issue-123" or "owner/repo#pr-456"
  const m = ref.match(/^([^/]+)\/([^#]+)#(?:issue|pr)-(\d+)$/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
}

export async function writebackGithubStatus(todo: TodoForWriteback): Promise<void> {
  if (!todo.source_ref) throw new Error('missing source_ref');
  const parsed = parseGithubRef(todo.source_ref);
  if (!parsed) throw new Error(`unexpected source_ref: ${todo.source_ref}`);
  const { token } = loadToken('github');
  const state = toGithubState(todo.status);
  const url = `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/issues/${parsed.number}`;
  const resp = await fetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'werkbank@aarbjba',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ state }),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`GitHub ${resp.status}: ${text.slice(0, 200)}`);
  }
}

// -------- Jira --------

type JiraTransition = {
  id: string;
  name: string;
  to?: { id?: string; name?: string; statusCategory?: { key: string } };
};

/**
 * Pick the transition that advances the issue one step toward `targetName`
 * along the board's status order. A transition that lands directly on the
 * target wins outright (covers single-hop moves and any shortcut Jira allows).
 * Otherwise we step monotonically in the target's direction without crossing
 * it — forward takes the furthest status that doesn't pass the goal, backward
 * the nearest — so a multi-hop move never overshoots (e.g. Backlog → Test won't
 * jump to "Geschlossen" just because that's also reachable from Backlog).
 * Returns null when no transition makes progress toward the target.
 */
function chooseTransition(
  transitions: JiraTransition[],
  currentName: string,
  targetName: string,
): JiraTransition | null {
  const direct = transitions.find((t) => t.to?.name?.toLowerCase() === targetName.toLowerCase());
  if (direct) return direct;

  const targetIdx = boardIndexForJiraName(targetName);
  const currentIdx = boardIndexForJiraName(currentName);
  if (targetIdx < 0 || currentIdx < 0) return null;
  const forward = targetIdx > currentIdx;

  let best: JiraTransition | null = null;
  let bestIdx = -1;
  for (const t of transitions) {
    const idx = boardIndexForJiraName(t.to?.name);
    if (idx < 0) continue;
    const towardTarget = forward ? idx > currentIdx && idx <= targetIdx : idx < currentIdx && idx >= targetIdx;
    if (!towardTarget) continue;
    if (best === null || (forward ? idx > bestIdx : idx < bestIdx)) {
      best = t;
      bestIdx = idx;
    }
  }
  return best;
}

export async function writebackJiraStatus(todo: TodoForWriteback): Promise<void> {
  if (!todo.source_ref) throw new Error('missing source_ref');
  const targetName = jiraStatusNameFor(todo.status);
  if (!targetName) throw new Error(`status '${todo.status}' has no Jira target`);
  const { token, config } = loadToken('jira');
  const baseUrl = String(config.baseUrl ?? '').replace(/\/$/, '');
  const email = String(config.email ?? '');
  if (!baseUrl || !email) throw new Error('Jira baseUrl/email not configured');
  const auth = Buffer.from(`${email}:${token}`).toString('base64');
  const headers = { Authorization: `Basic ${auth}`, Accept: 'application/json' };
  const ref = encodeURIComponent(todo.source_ref);
  const wanted = targetName.toLowerCase();

  // Walk the AAR workflow one transition at a time toward the target. Jira only
  // exposes transitions reachable from the issue's *current* status, so a
  // multi-hop move (e.g. Backlog → Test must pass through "Zur Entwicklung
  // ausgewählt" → "In Arbeit" → "Umgesetzt") cannot be done in one call. We
  // read the current status once, then step toward the target, tracking the
  // landing status of each applied transition so we needn't re-read each hop.
  // Bounded by the column count so a workflow gap can never loop forever.
  const issueResp = await fetch(`${baseUrl}/rest/api/3/issue/${ref}?fields=status`, { headers });
  if (!issueResp.ok) throw new Error(`Jira read status ${issueResp.status}`);
  const issue = (await issueResp.json()) as { fields?: { status?: { name?: string } } };
  let currentName = issue.fields?.status?.name ?? '';

  for (let hop = 0; hop < BOARD_STATUSES.length; hop++) {
    if (currentName.toLowerCase() === wanted) return; // already on target

    const listResp = await fetch(`${baseUrl}/rest/api/3/issue/${ref}/transitions`, { headers });
    if (!listResp.ok) throw new Error(`Jira list transitions ${listResp.status}`);
    const { transitions } = (await listResp.json()) as { transitions: JiraTransition[] };

    const next = chooseTransition(transitions, currentName, targetName);
    if (!next) {
      throw new Error(
        `no Jira transition toward '${targetName}' from '${currentName || 'current status'}' (reachable: ${transitions.map((t) => t.to?.name ?? t.name).join(', ') || 'none'})`,
      );
    }

    const resp = await fetch(`${baseUrl}/rest/api/3/issue/${ref}/transitions`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ transition: { id: next.id } }),
    });
    if (!resp.ok && resp.status !== 204) {
      const text = await resp.text().catch(() => '');
      throw new Error(`Jira transition ${resp.status}: ${text.slice(0, 200)}`);
    }
    currentName = next.to?.name ?? '';
  }

  throw new Error(`could not reach Jira status '${targetName}' within ${BOARD_STATUSES.length} transitions`);
}

// -------- Dispatcher --------

export async function writebackStatus(todo: TodoForWriteback): Promise<{ ok: true } | { ok: false; error: string } | { skipped: true }> {
  // `pending` is a local-only "info-gathering" state with no remote analogue —
  // skip writeback on either side of the transition so we don't close issues
  // when the analyse-agent parks a todo in Pendliste, and don't reopen them
  // when the user moves it back.
  if (todo.status === 'pending' || todo.oldStatus === 'pending') {
    return { skipped: true };
  }
  // Skip writeback if mapping the old and new local status to the remote system's
  // status produces the same value, so we don't fire a no-op transition.
  // GitHub is binary (open/closed) so e.g. backlog <-> in_progress is a no-op there.
  if (todo.oldStatus) {
    if (todo.source === 'github' && toGithubState(todo.oldStatus) === toGithubState(todo.status)) {
      return { skipped: true };
    }
    if (todo.source === 'jira' && jiraStatusNameFor(todo.oldStatus) === jiraStatusNameFor(todo.status)) {
      return { skipped: true };
    }
  }
  try {
    if (todo.source === 'github') await writebackGithubStatus(todo);
    else if (todo.source === 'jira') await writebackJiraStatus(todo);
    else return { ok: true };
    markWritebackError(todo.id, null);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    markWritebackError(todo.id, msg);
    return { ok: false, error: msg };
  }
}

// -------- Jira Worklog --------

export async function writebackJiraWorklog(todo: TodoForWriteback, durationSeconds: number): Promise<{ ok: true } | { ok: false; error: string }> {
  if (todo.source !== 'jira' || !todo.source_ref) return { ok: true };
  if (durationSeconds < 60) return { ok: true }; // Jira requires >= 60s
  try {
    const { token, config } = loadToken('jira');
    const baseUrl = String(config.baseUrl ?? '').replace(/\/$/, '');
    const email = String(config.email ?? '');
    if (!baseUrl || !email) throw new Error('Jira baseUrl/email not configured');
    const auth = Buffer.from(`${email}:${token}`).toString('base64');

    const resp = await fetch(`${baseUrl}/rest/api/3/issue/${encodeURIComponent(todo.source_ref)}/worklog`, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        timeSpentSeconds: Math.round(durationSeconds),
        comment: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Logged via Werkbank 🔨' }] }],
        },
      }),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`Jira worklog ${resp.status}: ${text.slice(0, 200)}`);
    }
    markWritebackError(todo.id, null);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    markWritebackError(todo.id, `worklog: ${msg}`);
    return { ok: false, error: msg };
  }
}
