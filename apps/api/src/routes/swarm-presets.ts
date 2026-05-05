import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { db } from '../db.js';
import {
  SwarmPresetSchema,
  type SwarmPreset,
  type SwarmPresetRow,
} from '../swarm-preset-schema.js';

export const swarmPresetsRouter = Router();

// ─── Repository helpers ──────────────────────────────────────────────────────
//
// Thin SQL adapters around the `swarm_presets` table. Route handlers call
// these so they never juggle JSON parsing or column ordering themselves.

interface RawPresetRow {
  id: string;
  name: string;
  description: string;
  category: string;
  tags: string;
  config_json: string;
  is_builtin: number;
  source: string;
  version: number;
  hidden: number;
  created_at: number;
  updated_at: number;
}

function rowToPreset(row: RawPresetRow): SwarmPresetRow {
  return {
    id:          row.id,
    name:        row.name,
    description: row.description,
    category:    row.category,
    tags:        safeParseJsonArray(row.tags),
    config:      JSON.parse(row.config_json),
    is_builtin:  (row.is_builtin ? 1 : 0) as 0 | 1,
    source:      row.source,
    version:     row.version,
    hidden:      (row.hidden ? 1 : 0) as 0 | 1,
    created_at:  row.created_at,
    updated_at:  row.updated_at,
  };
}

function safeParseJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

function findPresetRow(id: string): RawPresetRow | undefined {
  return db.prepare(
    `SELECT id, name, description, category, tags, config_json,
            is_builtin, source, version, hidden, created_at, updated_at
     FROM swarm_presets WHERE id = ?`,
  ).get(id) as RawPresetRow | undefined;
}

interface ListFilters {
  category?: string;
  tag?: string;
  onlyUser: boolean;
  includeHidden: boolean;
}

function listPresetRows(filters: ListFilters): SwarmPresetRow[] {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  if (filters.category) {
    where.push('category = @category');
    params['category'] = filters.category;
  }
  if (filters.onlyUser) where.push('is_builtin = 0');
  // Hidden flag only applies to built-ins (user presets have hidden=0 by
  // construction). Hide hidden built-ins by default.
  if (!filters.includeHidden) where.push('(is_builtin = 0 OR hidden = 0)');
  const sql =
    `SELECT id, name, description, category, tags, config_json,
            is_builtin, source, version, hidden, created_at, updated_at
     FROM swarm_presets
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY is_builtin DESC, category ASC, name ASC`;
  const rows = db.prepare(sql).all(params) as RawPresetRow[];
  const presets = rows.map(rowToPreset);
  // Tag filter is applied in JS because tags are JSON-encoded; substring SQL
  // matching produces false positives (e.g. 'php' matching 'php74').
  if (filters.tag) {
    const tag = filters.tag;
    return presets.filter(p => p.tags.includes(tag));
  }
  return presets;
}

interface InsertParams {
  preset: SwarmPreset;
  isBuiltin: 0 | 1;
  source: string;
  version: number;
}

function insertPreset({ preset, isBuiltin, source, version }: InsertParams): SwarmPresetRow {
  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    `INSERT INTO swarm_presets
       (id, name, description, category, tags, config_json,
        is_builtin, source, version, hidden, created_at, updated_at)
     VALUES (@id, @name, @description, @category, @tags, @config_json,
             @is_builtin, @source, @version, 0, @now, @now)`,
  ).run({
    id:          preset.id,
    name:        preset.name,
    description: preset.description,
    category:    preset.category,
    tags:        JSON.stringify(preset.tags),
    config_json: JSON.stringify(preset.config),
    is_builtin:  isBuiltin,
    source,
    version,
    now,
  });
  // Re-fetch so we return the canonical row including DB defaults.
  const created = findPresetRow(preset.id);
  if (!created) throw new Error('insert succeeded but row not found');
  return rowToPreset(created);
}

function updateUserPreset(id: string, preset: SwarmPreset): SwarmPresetRow {
  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    `UPDATE swarm_presets
     SET name = @name, description = @description, category = @category,
         tags = @tags, config_json = @config_json, updated_at = @now
     WHERE id = @id AND is_builtin = 0`,
  ).run({
    id,
    name:        preset.name,
    description: preset.description,
    category:    preset.category,
    tags:        JSON.stringify(preset.tags),
    config_json: JSON.stringify(preset.config),
    now,
  });
  const updated = findPresetRow(id);
  if (!updated) throw new Error('update target vanished');
  return rowToPreset(updated);
}

function setHidden(id: string, hidden: 0 | 1): void {
  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    `UPDATE swarm_presets SET hidden = ?, updated_at = ? WHERE id = ? AND is_builtin = 1`,
  ).run(hidden, now, id);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const BUILTIN_IMMUTABLE_MSG = 'built-in presets are immutable; clone first';

function sendBuiltinImmutable(res: Response): void {
  res.status(403).json({ error: BUILTIN_IMMUTABLE_MSG });
}

function sendNotFound(res: Response): void {
  res.status(404).json({ error: 'preset not found' });
}

function nextSuffixedId(baseId: string): string {
  const ts = Math.floor(Date.now() / 1000);
  return `${baseId}-${ts}`;
}

// ─── GET /presets — list with filters ────────────────────────────────────────

const ListQuerySchema = z.object({
  category:       z.string().optional(),
  tag:            z.string().optional(),
  only_user:      z.union([z.literal('1'), z.literal('true')]).optional(),
  include_hidden: z.union([z.literal('1'), z.literal('true')]).optional(),
});

swarmPresetsRouter.get('/presets', (req: Request, res: Response) => {
  const q = ListQuerySchema.parse(req.query);
  const presets = listPresetRows({
    category:      q.category,
    tag:           q.tag,
    onlyUser:      Boolean(q.only_user),
    includeHidden: Boolean(q.include_hidden),
  });
  res.json({ presets });
});

// ─── GET /presets/:id ────────────────────────────────────────────────────────

swarmPresetsRouter.get('/presets/:id', (req: Request, res: Response) => {
  const row = findPresetRow(req.params['id']!);
  if (!row) { sendNotFound(res); return; }
  res.json({ preset: rowToPreset(row) });
});

// ─── POST /presets — create user preset ──────────────────────────────────────

swarmPresetsRouter.post('/presets', (req: Request, res: Response) => {
  const preset = SwarmPresetSchema.parse(req.body);
  if (findPresetRow(preset.id)) {
    res.status(409).json({ error: `preset id '${preset.id}' already exists` });
    return;
  }
  const created = insertPreset({ preset, isBuiltin: 0, source: 'user', version: 1 });
  res.status(201).json({ preset: created });
});

// ─── PUT /presets/:id — update user preset ───────────────────────────────────

swarmPresetsRouter.put('/presets/:id', (req: Request, res: Response) => {
  const id = req.params['id']!;
  const existing = findPresetRow(id);
  if (!existing) { sendNotFound(res); return; }
  if (existing.is_builtin) { sendBuiltinImmutable(res); return; }

  // The body's id must either match the URL id or be omitted; reject mismatch
  // up front so callers can't silently rename a row by PUT.
  const body = (req.body ?? {}) as Record<string, unknown>;
  const preset = SwarmPresetSchema.parse({ ...body, id });
  const updated = updateUserPreset(id, preset);
  res.json({ preset: updated });
});

// ─── DELETE /presets/:id — user preset only ──────────────────────────────────

swarmPresetsRouter.delete('/presets/:id', (req: Request, res: Response) => {
  const id = req.params['id']!;
  const existing = findPresetRow(id);
  if (!existing) { sendNotFound(res); return; }
  if (existing.is_builtin) { sendBuiltinImmutable(res); return; }
  db.prepare(`DELETE FROM swarm_presets WHERE id = ?`).run(id);
  res.status(204).end();
});

// ─── POST /presets/import — import a preset blob as user preset ──────────────

const ImportQuerySchema = z.object({
  force_id_suffix: z.union([z.literal('1'), z.literal('true')]).optional(),
});

swarmPresetsRouter.post('/presets/import', (req: Request, res: Response) => {
  const q = ImportQuerySchema.parse(req.query);
  const incoming = SwarmPresetSchema.parse(req.body);

  let targetId = incoming.id;
  if (findPresetRow(targetId)) {
    if (!q.force_id_suffix) {
      res.status(409).json({
        error: `preset id '${targetId}' already exists`,
        hint:  'retry with ?force_id_suffix=1 to auto-suffix the id',
      });
      return;
    }
    targetId = nextSuffixedId(incoming.id);
    // Belt-and-braces against a (vanishingly unlikely) suffix collision.
    while (findPresetRow(targetId)) targetId = nextSuffixedId(`${incoming.id}-x`);
  }

  const created = insertPreset({
    preset:    { ...incoming, id: targetId },
    isBuiltin: 0,
    source:    'user',
    version:   1,
  });
  res.status(201).json({ preset: created });
});

// ─── GET /presets/:id/export — download preset as JSON ───────────────────────

swarmPresetsRouter.get('/presets/:id/export', (req: Request, res: Response) => {
  const id = req.params['id']!;
  const row = findPresetRow(id);
  if (!row) { sendNotFound(res); return; }
  const preset = rowToPreset(row);
  // Strip bookkeeping fields — exported file should be re-importable on a
  // fresh DB without leaking source-of-origin or timestamps.
  const exported: SwarmPreset = {
    id:          preset.id,
    name:        preset.name,
    description: preset.description,
    category:    preset.category,
    tags:        preset.tags,
    config:      preset.config,
  };
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${id}.json"`);
  res.send(JSON.stringify(exported, null, 2));
});

// ─── POST /presets/:id/clone — clone (any) into a new user preset ────────────

const CloneBodySchema = z.object({
  new_id:   z.string().min(1).max(64).regex(/^[a-z0-9-]+$/).optional(),
  new_name: z.string().min(1).max(120).optional(),
}).default({});

swarmPresetsRouter.post('/presets/:id/clone', (req: Request, res: Response) => {
  const id = req.params['id']!;
  const sourceRow = findPresetRow(id);
  if (!sourceRow) { sendNotFound(res); return; }
  const source = rowToPreset(sourceRow);

  const body = CloneBodySchema.parse(req.body ?? {});
  const newId = body.new_id ?? `${id}-copy-${Math.floor(Date.now() / 1000)}`;
  if (findPresetRow(newId)) {
    res.status(409).json({ error: `preset id '${newId}' already exists` });
    return;
  }
  const newName = body.new_name ?? `${source.name} (Kopie)`;

  const cloned = insertPreset({
    preset: {
      id:          newId,
      name:        newName,
      description: source.description,
      category:    source.category,
      tags:        source.tags,
      config:      source.config,
    },
    isBuiltin: 0,
    source:    'user',
    version:   1,
  });
  res.status(201).json({ preset: cloned });
});

// ─── POST /presets/:id/hide and /unhide — built-in only ──────────────────────

function hideRoute(hidden: 0 | 1) {
  return (req: Request, res: Response) => {
    const id = req.params['id']!;
    const row = findPresetRow(id);
    if (!row) { sendNotFound(res); return; }
    if (!row.is_builtin) {
      res.status(400).json({ error: 'hide/unhide is only valid for built-in presets' });
      return;
    }
    setHidden(id, hidden);
    const updated = findPresetRow(id);
    res.json({ preset: updated ? rowToPreset(updated) : null });
  };
}

swarmPresetsRouter.post('/presets/:id/hide',   hideRoute(1));
swarmPresetsRouter.post('/presets/:id/unhide', hideRoute(0));
