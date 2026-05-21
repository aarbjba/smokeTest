import { Router } from 'express';
import { db } from '../db.js';

export const agentRunsRouter = Router();

interface AgentRunRow {
  id: string;
  goal: string;
  status: 'running' | 'done' | 'error' | 'aborted';
  trigger_type: string | null;
  trigger_source_ref: string | null;
  subscription_id: number | null;
  classification_json: string | null;
  agent_todo_id: number | null;
  agent_summary: string | null;
  coordinator_count: number;
  total_tokens: number;
  started_at: number;
  ended_at: number | null;
  config_json: string;
  error_message: string | null;
}

function hydrate(row: AgentRunRow, extras: { phase?: string; pending_event_id?: number; proposed_config?: unknown } = {}) {
  return {
    id:                  row.id,
    goal:                row.goal,
    status:              row.status,
    trigger_type:        row.trigger_type,
    trigger_source_ref:  row.trigger_source_ref,
    subscription_id:     row.subscription_id,
    classification:      row.classification_json ? JSON.parse(row.classification_json) : null,
    topology:            (() => {
      try { return (JSON.parse(row.config_json) as { topology?: string }).topology ?? null; }
      catch { return null; }
    })(),
    agent_todo_id:       row.agent_todo_id,
    agent_summary:       row.agent_summary,
    coordinator_count:   row.coordinator_count,
    total_tokens:        row.total_tokens,
    started_at:          row.started_at,
    ended_at:            row.ended_at,
    error_message:       row.error_message,
    phase:               extras.phase,
    pending_event_id:    extras.pending_event_id,
    proposed_config:     extras.proposed_config,
  };
}

agentRunsRouter.get('/', (req, res) => {
  const limit  = Math.min(Number(req.query.limit  ?? 50), 200);
  const offset = Number(req.query.offset ?? 0);

  const rows = db.prepare(
    `SELECT sr.id, sr.goal, sr.status, sr.trigger_type, sr.trigger_source_ref,
            sr.subscription_id, sr.classification_json, sr.agent_todo_id,
            sr.agent_summary, sr.coordinator_count, sr.total_tokens,
            sr.started_at, sr.ended_at, sr.config_json, sr.error_message,
            pe.phase            AS phase,
            pe.id               AS pending_event_id
       FROM swarm_runs sr
       LEFT JOIN pending_events pe ON pe.swarm_run_id = sr.id
      WHERE sr.trigger_type IS NOT NULL
      ORDER BY sr.started_at DESC
      LIMIT ? OFFSET ?`,
  ).all(limit, offset) as Array<AgentRunRow & { phase: string | null; pending_event_id: number | null }>;

  const total = (db.prepare(`SELECT COUNT(*) AS c FROM swarm_runs WHERE trigger_type IS NOT NULL`).get() as { c: number }).c;

  res.json({
    runs: rows.map((r) => hydrate(r, {
      phase:            r.phase ?? undefined,
      pending_event_id: r.pending_event_id ?? undefined,
    })),
    total,
  });
});

agentRunsRouter.get('/:id', (req, res) => {
  const row = db.prepare(
    `SELECT * FROM swarm_runs WHERE id = ? AND trigger_type IS NOT NULL`,
  ).get(req.params.id) as AgentRunRow | undefined;
  if (!row) return res.status(404).json({ error: 'Agent run not found' });

  const pe = db.prepare(
    `SELECT id, phase, proposed_config, classification_json, attempts, last_error, created_at
       FROM pending_events WHERE swarm_run_id = ?`,
  ).get(row.id) as {
    id: number;
    phase: string;
    proposed_config: string | null;
    classification_json: string | null;
    attempts: number;
    last_error: string | null;
    created_at: string;
  } | undefined;

  res.json({
    run: hydrate(row, {
      phase: pe?.phase,
      pending_event_id: pe?.id,
      proposed_config: pe?.proposed_config ? JSON.parse(pe.proposed_config) : null,
    }),
    pending_event: pe ?? null,
  });
});
