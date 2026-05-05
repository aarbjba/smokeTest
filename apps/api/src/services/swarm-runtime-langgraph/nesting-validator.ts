import type { SwarmConfig, CoordinatorConfig } from '../../swarm-schemas.js';

/**
 * Pre-flight check enforcing the architectural invariants on a (possibly
 * nested) SwarmConfig before any runtime work begins.
 *
 * Invariants:
 *   1. Tree depth must not exceed MAX_DEPTH (root = 0, leaf-only configs = 0).
 *   2. The total number of coordinator nodes (counted across all nesting
 *      levels) must not exceed MAX_NODES.
 *   3. No sub-swarm coordinator may reuse the id of any of its ancestor
 *      sub-swarm coordinators (self-reference / cycle prevention). Pure tree
 *      construction can't create graph cycles, so this collapses to the
 *      ancestor-id check.
 *
 * Returns the deepest depth seen and the total node count for diagnostics
 * (UI can display "X coordinators across Y levels"). On invalid input the
 * `errors` array carries one human-readable line per failed invariant — the
 * caller decides whether to throw, return 400, or surface them in the UI.
 *
 * The legacy flat shape (no `kind` discriminator) is treated as agent leaves,
 * keeping pre-discriminated-union configs valid.
 */

export const MAX_DEPTH = 3;
export const MAX_NODES = 30;

export interface NestingValidationResult {
  valid:     boolean;
  errors:    string[];
  depth:     number;
  nodeCount: number;
}

export function validateNesting(config: SwarmConfig): NestingValidationResult {
  const errors: string[] = [];
  let deepest = 0;
  let total   = 0;

  // Recursive walk. `ancestorIds` is the stack of sub-swarm coord ids on the
  // path from the root to the current node — used for self-reference checks.
  function walk(coords: ReadonlyArray<CoordinatorConfig>, depth: number, ancestorIds: ReadonlySet<string>): void {
    if (depth > deepest) deepest = depth;

    if (depth > MAX_DEPTH) {
      errors.push(`Nesting depth ${depth} exceeds maximum of ${MAX_DEPTH}.`);
      // Stop descending this branch — further errors would be redundant noise.
      return;
    }

    for (const coord of coords) {
      total += 1;

      if (isSubSwarm(coord)) {
        if (ancestorIds.has(coord.id)) {
          errors.push(`Sub-swarm coordinator "${coord.id}" appears as its own ancestor (cycle / self-reference).`);
          continue;
        }
        const childCoords = coord.config?.coordinators ?? [];
        const nextAncestors = new Set(ancestorIds);
        nextAncestors.add(coord.id);
        walk(childCoords, depth + 1, nextAncestors);
      }
    }
  }

  walk(config.coordinators, 0, new Set());

  if (total > MAX_NODES) {
    errors.push(`Total coordinator count ${total} exceeds maximum of ${MAX_NODES}.`);
  }

  return {
    valid:     errors.length === 0,
    errors,
    depth:     deepest,
    nodeCount: total,
  };
}

// ─── Internal ────────────────────────────────────────────────────────────────

interface SubSwarmCoordShape {
  kind:   'subSwarm';
  id:     string;
  config: SwarmConfig;
}

/**
 * Duck-typed discriminator check. The schema migration (T1.1) adds
 * `kind: 'agent' | 'subSwarm'`; configs persisted before that migration
 * have no `kind` field and are treated as agent leaves. This shape-check
 * works for both eras without forcing a hard dependency on the new schema.
 */
function isSubSwarm(coord: CoordinatorConfig): coord is CoordinatorConfig & SubSwarmCoordShape {
  const c = coord as unknown as { kind?: unknown; config?: unknown };
  return c.kind === 'subSwarm' && typeof c.config === 'object' && c.config !== null;
}
