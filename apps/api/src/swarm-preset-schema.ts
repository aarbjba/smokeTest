import { z } from 'zod';
import { SwarmConfigSchema } from './swarm-schemas.js';

/**
 * Public preset shape — what import/export and the Composer round-trip through.
 *
 * `id` is the stable PRIMARY KEY in `swarm_presets`. Built-ins ship with stable
 * ids like `p01-code-review-council`; user presets choose their own. The regex
 * keeps ids URL- and filename-safe (used unescaped in `Content-Disposition`).
 */
export const SwarmPresetSchema = z.object({
  id:          z.string().min(1).max(64).regex(/^[a-z0-9-]+$/, 'id must match [a-z0-9-]'),
  name:        z.string().min(1).max(120),
  description: z.string().default(''),
  category:    z.string().min(1).max(64),
  tags:        z.array(z.string()).default([]),
  config:      SwarmConfigSchema,
});
export type SwarmPreset = z.infer<typeof SwarmPresetSchema>;

/**
 * Full DB row shape. Adds the bookkeeping fields that the schema above hides
 * from the public surface (built-ins are immutable; user-presets always carry
 * `is_builtin=0`/`source='user'`/`version=1`).
 */
export interface SwarmPresetRow extends SwarmPreset {
  is_builtin: 0 | 1;
  source: string;
  version: number;
  hidden: 0 | 1;
  created_at: number;
  updated_at: number;
}
