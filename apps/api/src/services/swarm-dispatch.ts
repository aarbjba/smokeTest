import { runSwarm, type SwarmEvent } from './swarm-runtime.js';
import {
  runSwarmLangGraph,
  hasSubSwarmAnywhere,
} from './swarm-runtime-langgraph/index.js';
import type { SwarmConfig } from '../swarm-schemas.js';
import { db as mainDb } from '../db.js';

/**
 * Pick the runtime for this config.
 *
 * Explicit `runtime` wins. Otherwise a config that nests sub-swarms can only
 * execute on LangGraph, so the dispatcher promotes it automatically; flat
 * configs default to the battle-tested native runner.
 *
 * Returning the function (not just a tag) keeps the call sites symmetric and
 * lets future runtimes plug in by name without touching every dispatch branch.
 */
export type RunSwarmFn = typeof runSwarm;

export function dispatchRuntime(config: SwarmConfig): RunSwarmFn {
  const useLangGraph =
    config.runtime === 'langgraph' ||
    (config.runtime !== 'native' && hasSubSwarmAnywhere(config));
  return useLangGraph ? runSwarmLangGraph : runSwarm;
}

/**
 * Start a swarm run and resolve as soon as the runId is known (i.e. the
 * `swarm:start` event fires, after the swarm_runs row is inserted). The run
 * itself continues in the background; consumers poll `swarm_runs.status` to
 * observe progress.
 *
 * Errors thrown before `swarm:start` propagate to the caller (e.g. validation
 * failures). Errors after `swarm:start` are recorded on `swarm_runs.error_message`
 * by the runtime itself.
 */
export function startRunAsync(config: SwarmConfig): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let resolved = false;
    dispatchRuntime(config)(config, (event: SwarmEvent) => {
      if (resolved) return;
      if (event.type === 'swarm:start' && typeof event.data.runId === 'string') {
        resolved = true;
        resolve(event.data.runId);
      }
    }).catch((err) => {
      if (!resolved) {
        resolved = true;
        reject(err);
      }
    });
  });
}

export interface TriggerMeta {
  triggerType: string;
  sourceRef: string;
  subscriptionId: number;
  classificationJson: string;
}

/**
 * Stamp a freshly-started swarm run with autonomous-agent metadata. Called
 * by the dispatcher right after `startRunAsync` resolves so the run shows up
 * in `/api/agent-runs` queries.
 */
export function tagSwarmRunWithTrigger(runId: string, meta: TriggerMeta): void {
  mainDb.prepare(
    `UPDATE swarm_runs
        SET trigger_type        = @triggerType,
            trigger_source_ref  = @sourceRef,
            subscription_id     = @subscriptionId,
            classification_json = @classificationJson
      WHERE id = @runId`,
  ).run({ runId, ...meta });
}
