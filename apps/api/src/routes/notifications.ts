import { Router } from 'express';
import { db } from '../db.js';

export const notificationsRouter = Router();

interface NotificationRow {
  id: number;
  kind: string;
  title: string;
  body: string;
  link: string | null;
  read_at: string | null;
  created_at: string;
}

notificationsRouter.get('/', (req, res) => {
  const onlyUnread = String(req.query.unread ?? '') === '1';
  const limit = Math.min(Number(req.query.limit ?? 50), 200);
  const where = onlyUnread ? 'WHERE read_at IS NULL' : '';
  const rows = db.prepare(
    `SELECT * FROM notifications ${where} ORDER BY id DESC LIMIT ?`,
  ).all(limit) as NotificationRow[];
  const unread = (db.prepare(
    `SELECT COUNT(*) AS c FROM notifications WHERE read_at IS NULL`,
  ).get() as { c: number }).c;
  res.json({ notifications: rows, unread_count: unread });
});

notificationsRouter.post('/:id/read', (req, res) => {
  db.prepare(
    `UPDATE notifications SET read_at = datetime('now') WHERE id = ? AND read_at IS NULL`,
  ).run(Number(req.params.id));
  res.status(204).end();
});

notificationsRouter.post('/read-all', (_req, res) => {
  db.prepare(
    `UPDATE notifications SET read_at = datetime('now') WHERE read_at IS NULL`,
  ).run();
  res.status(204).end();
});
