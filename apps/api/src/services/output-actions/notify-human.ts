import { db } from '../../db.js';
import type { OutputAction } from '../../schemas.js';
import type { OutputActionHandler, OutputActionContext } from './types.js';

/**
 * Insert a notification row that the new useAgentNotifications composable
 * polls. Channel='web' = browser Notification; channel='email' is a stub
 * today (no SMTP transport wired) — we log and skip rather than failing,
 * because the testground wants the rest of the pipeline to keep running.
 */
export const notifyHumanAction: OutputActionHandler = {
  type: 'notify_human',
  run(action: OutputAction, ctx: OutputActionContext) {
    if (action.type !== 'notify_human') return;
    if (action.channel === 'email') {
      console.log(`[notify-human] email channel not yet wired; skipping for run ${ctx.runId}`);
      return;
    }
    const cls = ctx.classification;
    const title = ctx.runStatus === 'done'
      ? `Agent-Lauf abgeschlossen: ${cls.summary}`
      : `Agent-Lauf ${ctx.runStatus}: ${cls.summary}`;
    const body = ctx.runStatus === 'done'
      ? `Kategorie: ${cls.category} · Schwere: ${cls.severity}`
      : (ctx.errorMessage ?? 'Lauf nicht erfolgreich');
    db.prepare(
      `INSERT INTO notifications (kind, title, body, link)
       VALUES (?, ?, ?, ?)`,
    ).run(
      ctx.runStatus === 'done' ? 'agent.run.done' : 'agent.run.error',
      title.slice(0, 280),
      body.slice(0, 1000),
      `/swarm/runs/${ctx.runId}`,
    );
  },
};
