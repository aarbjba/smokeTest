/**
 * Autonomous dispatcher.
 *
 * Single overlap-guarded ticker that drives the pending_events FSM:
 *   pending → classifying → classified → dispatching → running → finalizing → done
 *
 * The dispatcher does not await long-running swarms. Once a swarm row exists
 * (phase='running' with swarm_run_id set), the next tick's `watchRuns` step
 * polls `swarm_runs.status` and advances the row to 'finalizing' / 'done'
 * when the run reaches a terminal state. This is the same overlap-guarded
 * pattern used by scheduler.ts (5 min provider sync) and
 * recurrence-generator.ts (10 min recurrence fire).
 *
 * Crash recovery: every phase transition is a single SQL UPDATE that also
 * writes the phase's artifact (classification_json, proposed_config,
 * swarm_run_id). If the process crashes mid-phase, the row stays at the
 * pre-update phase and the next tick retries. `attempts` increments on
 * thrown errors; after 5 attempts the row goes to 'dead'.
 */
import { existsSync } from 'node:fs';
import { db } from '../db.js';
import { openRunDb } from './swarm-db.js';
import type { Classification, PendingEventPhase, TriggerType } from '../schemas.js';
import { ClassificationSchema } from '../schemas.js';
import { classify } from './classifier.js';
import { buildSwarmConfig } from './architect-runtime.js';
import { startRunAsync, tagSwarmRunWithTrigger } from './swarm-dispatch.js';
import { runOutputActions } from './output-actions/index.js';
import { installGithubNewIssueCallback } from './triggers/github-new-issue.js';
import { installJiraNewIssueCallback } from './triggers/jira-new-issue.js';
import { cronTriggerSource } from './triggers/cron.js';
import { emailImapTriggerSource } from './triggers/email-imap.js';
import type { PendingEventDraft, SubscriptionRow, TriggerPollSource } from './triggers/types.js';

const TICK_MS        = Number(process.env.AGENT_TICK_MS ?? 30_000);
const WARMUP_MS      = 12_000;
const MAX_CONCURRENT = Number(process.env.AGENT_MAX_CONCURRENT ?? 3);
const MAX_ATTEMPTS   = 5;

const POLL_SOURCES: TriggerPollSource[] = [cronTriggerSource, emailImapTriggerSource];

let ticking = false;
const inFlight = new Set<number>();

interface PendingRow {
  id:                  number;
  subscription_id:     number;
  trigger_type:        TriggerType;
  source_ref:          string;
  payload:             string;
  phase:               PendingEventPhase;
  classification_json: string | null;
  proposed_config:     string | null;
  swarm_run_id:        string | null;
  attempts:            number;
  last_error:          string | null;
  next_fire_at:        string;
}

function backoffMs(attempts: number): number {
  // 30s, 60s, 120s, 240s, 480s
  return 30_000 * Math.pow(2, Math.min(attempts, 4));
}

function recordFailure(id: number, err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  const row = db.prepare(`SELECT attempts FROM pending_events WHERE id = ?`).get(id) as { attempts: number } | undefined;
  const attempts = (row?.attempts ?? 0) + 1;
  if (attempts >= MAX_ATTEMPTS) {
    db.prepare(
      `UPDATE pending_events SET phase = 'dead', attempts = ?, last_error = ? WHERE id = ?`,
    ).run(attempts, msg, id);
    console.warn(`[dispatcher] pending_event ${id} reached MAX_ATTEMPTS — marked dead: ${msg}`);
  } else {
    const next = new Date(Date.now() + backoffMs(attempts)).toISOString();
    db.prepare(
      `UPDATE pending_events SET phase = 'error', attempts = ?, last_error = ?, next_fire_at = ? WHERE id = ?`,
    ).run(attempts, msg, next, id);
    console.warn(`[dispatcher] pending_event ${id} failed (attempt ${attempts}): ${msg}`);
  }
}

// ─── Detect ────────────────────────────────────────────────────────────────

async function detectAll() {
  for (const source of POLL_SOURCES) {
    const subs = db.prepare(
      `SELECT * FROM trigger_subscriptions WHERE enabled = 1 AND trigger_type = ?`,
    ).all(source.type) as SubscriptionRow[];
    for (const sub of subs) {
      try {
        const drafts = await source.detect(sub);
        for (const draft of drafts) insertDraft(draft);
      } catch (err) {
        console.warn(`[dispatcher] detect failed for sub ${sub.id} (${source.type}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

function insertDraft(draft: PendingEventDraft) {
  db.prepare(
    `INSERT OR IGNORE INTO pending_events
       (subscription_id, trigger_type, source_ref, payload, phase, next_fire_at)
     VALUES (?, ?, ?, ?, 'pending', datetime('now'))`,
  ).run(draft.subscription_id, draft.trigger_type, draft.source_ref, JSON.stringify(draft.payload));
}

// ─── Advance ────────────────────────────────────────────────────────────────

async function advance() {
  const slots = MAX_CONCURRENT - inFlight.size;
  if (slots <= 0) return;

  const dueWhereIn = inFlight.size > 0
    ? `AND id NOT IN (${[...inFlight].join(',')})`
    : '';

  // The 'running' rows are handled by watchRuns; we only pick up rows whose
  // next phase requires CPU here.
  const due = db.prepare(
    `SELECT * FROM pending_events
      WHERE phase IN ('pending','classified','dispatching','error')
        AND next_fire_at <= datetime('now')
        ${dueWhereIn}
      ORDER BY id LIMIT ?`,
  ).all(slots) as PendingRow[];

  for (const ev of due) {
    inFlight.add(ev.id);
    void advanceOne(ev).finally(() => inFlight.delete(ev.id));
  }
}

async function advanceOne(ev: PendingRow): Promise<void> {
  try {
    if (ev.phase === 'pending' || ev.phase === 'classifying' || ev.phase === 'error') {
      await runClassifyPhase(ev);
      return;
    }
    if (ev.phase === 'classified') {
      await runDispatchPhase(ev);
      return;
    }
    if (ev.phase === 'dispatching') {
      // A previous crash left us mid-dispatch. Retry from classified.
      db.prepare(`UPDATE pending_events SET phase = 'classified' WHERE id = ?`).run(ev.id);
      await runDispatchPhase({ ...ev, phase: 'classified' });
      return;
    }
  } catch (err) {
    recordFailure(ev.id, err);
  }
}

async function runClassifyPhase(ev: PendingRow): Promise<void> {
  db.prepare(`UPDATE pending_events SET phase = 'classifying' WHERE id = ?`).run(ev.id);
  const sub = db.prepare(`SELECT * FROM trigger_subscriptions WHERE id = ?`).get(ev.subscription_id) as SubscriptionRow | undefined;
  if (!sub) {
    db.prepare(`UPDATE pending_events SET phase = 'dead', last_error = 'subscription gone' WHERE id = ?`).run(ev.id);
    return;
  }
  const payload = JSON.parse(ev.payload) as unknown;
  const classification = await classify({
    triggerType:  ev.trigger_type,
    classifierId: sub.classifier_id,
    payload,
  });
  db.prepare(
    `UPDATE pending_events SET phase = 'classified', classification_json = ?, last_error = NULL WHERE id = ?`,
  ).run(JSON.stringify(classification), ev.id);
}

async function runDispatchPhase(ev: PendingRow): Promise<void> {
  if (!ev.classification_json) {
    throw new Error('classified phase reached without classification_json');
  }
  db.prepare(`UPDATE pending_events SET phase = 'dispatching' WHERE id = ?`).run(ev.id);
  const sub = db.prepare(`SELECT * FROM trigger_subscriptions WHERE id = ?`).get(ev.subscription_id) as SubscriptionRow | undefined;
  if (!sub) throw new Error('subscription gone');

  const classification = ClassificationSchema.parse(JSON.parse(ev.classification_json));
  const payload = JSON.parse(ev.payload) as Record<string, unknown>;
  const goal = buildGoal(ev.trigger_type, payload, classification);

  const built = buildSwarmConfig({
    goal,
    classification,
    topologyHint: classification.topology_hint,
  });

  // Persist the proposed config BEFORE starting the run so a crash here
  // doesn't lose the audit trail.
  db.prepare(`UPDATE pending_events SET proposed_config = ? WHERE id = ?`).run(JSON.stringify(built.config), ev.id);

  const runId = await startRunAsync(built.config);
  tagSwarmRunWithTrigger(runId, {
    triggerType:        ev.trigger_type,
    sourceRef:          ev.source_ref,
    subscriptionId:     ev.subscription_id,
    classificationJson: ev.classification_json,
  });

  db.prepare(
    `UPDATE pending_events SET phase = 'running', swarm_run_id = ?, last_error = NULL WHERE id = ?`,
  ).run(runId, ev.id);
}

function buildGoal(triggerType: TriggerType, payload: Record<string, unknown>, classification: Classification): string {
  const cls = classification;
  // Goal must satisfy SwarmConfigSchema's min(5). The classifier summary is
  // capped at 280 chars; the payload-derived context is appended so the
  // swarm has the raw user content to act on.
  const header = `[${triggerType} · ${cls.category} · ${cls.severity}/${cls.urgency}] ${cls.summary}`;
  const rawContext = (() => {
    if (triggerType === 'github-new-issue' || triggerType === 'jira-new-issue') {
      const title = String(payload['title'] ?? '');
      const body  = String(payload['body']  ?? '');
      const url   = String(payload['url']   ?? '');
      return `Quelle: ${url}\nTitel: ${title}\n\n${body}`;
    }
    if (triggerType === 'email-imap' || triggerType === 'email-webhook') {
      const subject = String(payload['subject'] ?? '');
      const body    = String(payload['body']    ?? payload['text'] ?? '');
      const from    = String(payload['from']    ?? '');
      return `Von: ${from}\nBetreff: ${subject}\n\n${body}`;
    }
    if (triggerType === 'cron') {
      const prompt = String(payload['prompt'] ?? '');
      return `Geplanter Anlass:\n${prompt}`;
    }
    return JSON.stringify(payload, null, 2);
  })();
  return `${header}\n\n${rawContext}`.slice(0, 8_000);
}

// ─── Watch ──────────────────────────────────────────────────────────────────

async function watchRuns() {
  const rows = db.prepare(
    `SELECT pe.id, pe.swarm_run_id, pe.classification_json, sr.status, sr.error_message, sr.db_path
       FROM pending_events pe
       LEFT JOIN swarm_runs sr ON sr.id = pe.swarm_run_id
      WHERE pe.phase = 'running'`,
  ).all() as Array<{
    id:                  number;
    swarm_run_id:        string | null;
    classification_json: string | null;
    status:              string | null;
    error_message:       string | null;
    db_path:             string | null;
  }>;

  for (const row of rows) {
    if (!row.swarm_run_id || !row.status) continue;
    if (row.status === 'running') continue;
    if (row.status !== 'done' && row.status !== 'error' && row.status !== 'aborted') continue;
    // Terminal: finalize.
    try {
      await finalize(row.id, row.swarm_run_id, row.classification_json, row.status, row.error_message, row.db_path);
    } catch (err) {
      recordFailure(row.id, err);
    }
  }
}

async function finalize(
  pendingEventId: number,
  runId: string,
  classificationJson: string | null,
  status: string,
  errorMessage: string | null,
  dbPath: string | null,
): Promise<void> {
  db.prepare(`UPDATE pending_events SET phase = 'finalizing' WHERE id = ?`).run(pendingEventId);

  const sub = db.prepare(
    `SELECT ts.output_actions
       FROM pending_events pe
       JOIN trigger_subscriptions ts ON ts.id = pe.subscription_id
      WHERE pe.id = ?`,
  ).get(pendingEventId) as { output_actions: string } | undefined;

  if (!classificationJson) {
    throw new Error('finalize called without classification_json');
  }
  if (!dbPath || !existsSync(dbPath)) {
    // The run row exists but its DB is gone — bail to error.
    throw new Error(`run DB missing at ${dbPath ?? '(null)'}`);
  }
  const runDb = openRunDb(dbPath, true);
  try {
    const { ran, failed, errors } = await runOutputActions(sub?.output_actions ?? '[]', {
      runId,
      runDb,
      classification: ClassificationSchema.parse(JSON.parse(classificationJson)),
      pendingEventId,
      errorMessage,
      runStatus: status as 'done' | 'error' | 'aborted',
    });
    if (failed > 0) {
      console.warn(`[dispatcher] finalize for ${runId}: ${ran} ok, ${failed} failed — ${errors.join('; ')}`);
    }
  } finally {
    runDb.close();
  }
  db.prepare(`UPDATE pending_events SET phase = 'done' WHERE id = ?`).run(pendingEventId);
}

// ─── Tick loop ──────────────────────────────────────────────────────────────

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    await detectAll();
    await advance();
    await watchRuns();
  } catch (err) {
    console.warn('[dispatcher] tick error:', err);
  } finally {
    ticking = false;
  }
}

export function startAutonomousDispatcher() {
  // Wire callback-based sources at startup.
  installGithubNewIssueCallback();
  installJiraNewIssueCallback();

  setTimeout(() => { void tick(); }, WARMUP_MS);
  setInterval(() => { void tick(); }, TICK_MS);
  console.log(`[dispatcher] autonomous agent enabled (tick=${TICK_MS}ms max_concurrent=${MAX_CONCURRENT})`);
}
