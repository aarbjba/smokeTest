import { db } from '../../db.js';
import type { OutputActionHandler, OutputActionContext } from './types.js';
import { extractFinalSummary } from './blackboard-summary.js';

/**
 * Insert a todo summarising the swarm result. Keeps `source='local'` so the
 * existing `todos.source` CHECK doesn't need rebuilding — the link back to
 * the swarm run lives on the `agent_run_id` column instead.
 */
export const createTodoAction: OutputActionHandler = {
  type: 'create_todo',
  run(_action, ctx: OutputActionContext) {
    const cls = ctx.classification;
    const summary = ctx.runStatus === 'done' ? extractFinalSummary(ctx.runDb) : null;

    const title = ctx.runStatus === 'done'
      ? `[Agent] ${cls.summary}`
      : `[Agent · ${ctx.runStatus}] ${cls.summary}`;

    const lines: string[] = [];
    lines.push(`Auslöser: ${cls.category} · Schwere: ${cls.severity} · Dringlichkeit: ${cls.urgency}`);
    lines.push('');
    lines.push(`Klassifizierung: ${cls.rationale}`);
    lines.push('');
    if (summary) {
      lines.push(`Ergebnis (${summary.key}):`);
      lines.push(summary.value);
    } else if (ctx.errorMessage) {
      lines.push(`Lauf-Fehler: ${ctx.errorMessage}`);
    } else {
      lines.push('Der Swarm lieferte kein zusammenfassbares Ergebnis. Siehe Replay-Ansicht für Details.');
    }
    lines.push('');
    lines.push(`Replay: /swarm/runs/${ctx.runId}`);

    const tags = ['agent', cls.category, cls.severity, `agent:${ctx.runId}`];

    const info = db.prepare(
      `INSERT INTO todos (title, description, status, priority, tags, source, agent_run_id, task_type)
       VALUES (?, ?, 'backlog', ?, ?, 'local', ?, 'other')`,
    ).run(
      title.slice(0, 500),
      lines.join('\n').slice(0, 20_000),
      cls.severity === 'critical' ? 1 : cls.severity === 'high' ? 1 : cls.severity === 'medium' ? 2 : 3,
      JSON.stringify(tags),
      ctx.runId,
    );

    db.prepare(
      `UPDATE swarm_runs SET agent_todo_id = ?, agent_summary = ? WHERE id = ?`,
    ).run(Number(info.lastInsertRowid), summary?.value?.slice(0, 2000) ?? null, ctx.runId);
  },
};
