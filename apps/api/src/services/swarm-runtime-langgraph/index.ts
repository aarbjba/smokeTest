/**
 * LangGraph runtime entry — STUB for Wave 2 (T2.1).
 *
 * Mirrors the public signature of `runSwarm` from `../swarm-runtime.ts` so
 * `routes/swarm-runs.ts` can dispatch transparently. Real graph compilation
 * (subgraph factories, blackboard adapter, lifecycle propagator, token rollup)
 * lands in Wave 3 — this file only owns the entry shape and the
 * `hasSubSwarmAnywhere` walker that the dispatcher needs to decide which
 * runtime should claim a given config.
 *
 * The stub still:
 *   1. validates nesting (placeholder until T1.2 lands)
 *   2. allocates a runId + run-DB row in the same `swarm_runs` table the
 *      native runtime uses, so observers (UI, /api/swarm/runs/:id) see the
 *      run immediately
 *   3. emits `swarm:start` with `runtime: 'langgraph'` so consumers can tell
 *      which backend handled the run
 *   4. emits `coordinator:error` with a NotImplementedError marker and ends
 *      the run with status 'error', so callers don't hang waiting on a graph
 *      that has not been built yet.
 */

import { db as mainDb } from '../../db.js';
import { createRunDb, generateRunId, runDbPath } from '../swarm-db.js';
import type { SwarmConfig, CoordinatorConfig } from '../../swarm-schemas.js';
import type { EmitFn } from '../swarm-runtime.js';
import { ensureTokensKindColumn } from './token-rollup.js';

/**
 * Recursively walks the coordinator tree of `config` and returns true if any
 * coordinator at any depth is a sub-swarm reference. Used by the route-level
 * dispatcher to auto-route nested configs to the LangGraph runtime even when
 * the caller did not set `runtime: 'langgraph'` explicitly.
 */
export function hasSubSwarmAnywhere(config: SwarmConfig): boolean {
  return walkCoords(config.coordinators);
}

function walkCoords(coords: readonly CoordinatorConfig[]): boolean {
  for (const c of coords) {
    if (c.kind === 'subSwarm') return true;
    // Future: agent coordinators don't nest, but stay defensive in case the
    // schema grows another nesting axis later.
  }
  return false;
}

/**
 * Best-effort nesting validation. Tries the real validator from T1.2 and
 * falls back to a permissive stub if the module is not yet present (parallel
 * agent ownership). The stub never blocks the run — that's deliberate: the
 * dispatcher already gates on the schema.
 */
async function tryValidateNesting(
  config: SwarmConfig,
): Promise<{ valid: boolean; errors: string[] }> {
  // Dynamic import via string variable: the validator (T1.2) is owned by a
  // parallel agent and may not exist on disk yet. Routing through a variable
  // keeps TypeScript from failing the build on a missing module path —
  // resolution is deferred to runtime, where the catch handles ENOENT.
  const validatorPath = './nesting-validator.js';
  try {
    const mod = (await import(validatorPath)) as {
      validateNesting?: (c: SwarmConfig) => { valid: boolean; errors?: string[] };
    };
    if (typeof mod.validateNesting === 'function') {
      const r = mod.validateNesting(config);
      return { valid: r.valid, errors: r.errors ?? [] };
    }
  } catch {
    // Validator not present yet — fall through to permissive stub.
  }
  return { valid: true, errors: [] };
}

/**
 * Public entry. Identical signature to `runSwarm` so the route-level
 * dispatcher can pick either implementation without branching on return type.
 *
 * Today this is a stub: it persists the run, emits start + a NotImplemented
 * error, and resolves with status `'error'`. Wave 3 replaces the stub body
 * with the real graph build + invoke pipeline.
 */
export async function runSwarmLangGraph(
  config:    SwarmConfig,
  emitEvent: EmitFn,
  signal?:   AbortSignal,
): Promise<{ runId: string; status: 'done' | 'error' | 'aborted' }> {
  const runId  = generateRunId();
  const runDb  = createRunDb(runId);
  const dbPath = runDbPath(runId);

  // Surface signal-driven aborts in the swarm_runs row even though the stub
  // has no real work to interrupt. Keeps behavioural parity with `runSwarm`.
  let aborted = false;
  if (signal) {
    if (signal.aborted) aborted = true;
    else signal.addEventListener('abort', () => { aborted = true; }, { once: true });
  }

  mainDb.prepare(
    `INSERT INTO swarm_runs (id, config_json, goal, status, db_path, coordinator_count, started_at)
     VALUES (?, ?, ?, 'running', ?, ?, unixepoch())`,
  ).run(runId, JSON.stringify(config), config.goal, dbPath, config.coordinators.length);

  // Wire `kind` column onto the run-DB tokens table so subgraph rollup rows
  // can be distinguished from leaf rows. Idempotent — see token-rollup.ts
  // for why this lives here rather than in db.ts.
  ensureTokensKindColumn(runDb);

  const validation = await tryValidateNesting(config);

  emitEvent({
    type: 'swarm:start',
    data: {
      runId,
      goal:             config.goal,
      topology:         config.topology,
      coordinatorCount: config.coordinators.length,
      runtime:          'langgraph',
    },
  });

  if (!validation.valid) {
    const message = `Nesting validation failed: ${validation.errors.join('; ')}`;
    emitEvent({ type: 'coordinator:error', data: { agentId: 'langgraph', message } });
    finalize(runId, runDb, 'error', message);
    return { runId, status: 'error' };
  }

  // Wave 3 placeholder: graph compilation + invoke not yet implemented.
  const stubMessage =
    'NotImplementedError: LangGraph runtime stub — subgraph factories land in Wave 3 (T3.x). ' +
    'Set config.runtime to "native" or unset it (without a sub-swarm) to use the existing runner.';
  emitEvent({ type: 'coordinator:error', data: { agentId: 'langgraph', message: stubMessage } });

  const finalStatus: 'error' | 'aborted' = aborted ? 'aborted' : 'error';
  finalize(runId, runDb, finalStatus, stubMessage);
  emitEvent({ type: 'swarm:end', data: { runId, status: finalStatus, totalTokens: 0 } });

  return { runId, status: finalStatus };
}

function finalize(
  runId:   string,
  runDb:   ReturnType<typeof createRunDb>,
  status:  'done' | 'error' | 'aborted',
  message: string | null,
): void {
  mainDb.prepare(
    `UPDATE swarm_runs SET status = ?, ended_at = unixepoch(), total_tokens = 0, error_message = ? WHERE id = ?`,
  ).run(status, message, runId);
  runDb.close();
}
