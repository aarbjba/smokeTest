/**
 * In-process equivalent of the architect MCP's `generate_config` tool
 * (apps/mcp/src/architect-server.ts:376-466).
 *
 * The MCP server is a stdio child that calls back into our own HTTP API to
 * do this work. Spawning it from inside the API process — just to round-trip
 * to ourselves — is pure overhead, so the autonomous dispatcher calls this
 * helper directly. The MCP surface remains the canonical interface for
 * external Claude sessions; both paths produce identical configs because
 * they share the topology metadata and validation logic.
 */
import type { Classification } from '../schemas.js';
import { SwarmConfigSchema, type SwarmConfig, type SwarmTopology, type ModelTier } from '../swarm-schemas.js';
import { getTopologyHandler } from './swarm-topology/index.js';
import { TOPOLOGY_METADATA } from './swarm-topology/metadata.js';

// Topology-specific preset flag names. Lifted verbatim from
// apps/mcp/src/architect-server.ts:362-374 so MCP and autonomous flows agree.
const PRESET_FLAG_MAP: Partial<Record<SwarmTopology, string>> = {
  'debate-with-judge': 'debatePresetAgents',
  'mixture-of-agents': 'moaPresetAggregator',
  'majority-voting':   'majorityPresetConsensus',
  'hierarchical':      'hierarchicalPresetAgents',
  'planner-worker':    'plannerWorkerPresetAgents',
  'round-robin':       'roundRobinPresetAgents',
  'council-as-judge':  'councilPresetAgents',
  'groupchat':         'groupchatPresetAgents',
  'heavy-swarm':       'heavyPresetAgents',
  'agent-rearrange':   'agentRearrangePresetAgents',
  'graph-workflow':    'graphWorkflowPresetAgents',
};

export interface BuildSwarmConfigInput {
  goal:           string;
  classification: Classification;
  topologyHint?:  SwarmTopology;
  modelTier?:     ModelTier;
}

export interface BuildSwarmConfigResult {
  config:    SwarmConfig;
  topology:  SwarmTopology;
  fallback?: 'minimal';
}

/**
 * Pick a topology when the classifier didn't give a hint.
 *
 * We bias toward topologies that produce a clear single output the
 * create-todo output action can present back to the user:
 *   - bug / damage_report / incident → hierarchical (director + workers,
 *     suits root-cause + fix planning).
 *   - feature_request → planner-worker (decompose + execute).
 *   - question → mixture-of-agents (parallel perspectives + synthesis).
 *   - anything else → hierarchical (general-purpose fallback).
 */
function pickTopology(classification: Classification): SwarmTopology {
  switch (classification.category) {
    case 'bug':
    case 'damage_report':
    case 'incident':
      return 'hierarchical';
    case 'feature_request':
      return 'planner-worker';
    case 'question':
      return 'mixture-of-agents';
    default:
      return 'hierarchical';
  }
}

/**
 * Pick the model tier when the caller doesn't pass one. Severity drives
 * cost: low → haiku, medium → sonnet, high/critical → opus.
 */
function pickModelTier(classification: Classification): ModelTier {
  if (classification.severity === 'critical' || classification.severity === 'high') return 'opus';
  if (classification.severity === 'medium') return 'sonnet';
  return 'haiku';
}

function buildOne(topology: SwarmTopology, goal: string, modelTier: ModelTier): SwarmConfig {
  const meta = TOPOLOGY_METADATA[topology];
  // Deep-clone the sample so mutations don't bleed into the shared metadata.
  const config = JSON.parse(JSON.stringify(meta.sampleConfig)) as SwarmConfig;
  config.goal = goal;
  for (const c of config.coordinators) {
    if ('model' in c) {
      (c as { model: ModelTier }).model = modelTier;
    }
  }
  const presetFlag = PRESET_FLAG_MAP[topology];
  if (presetFlag) {
    const opts = (config.topologyOptions ?? {}) as Record<string, unknown>;
    opts[presetFlag] = true;
    config.topologyOptions = opts;
  }
  return config;
}

function validateLocally(config: SwarmConfig): { ok: true; config: SwarmConfig } | { ok: false; reason: string } {
  const parsed = SwarmConfigSchema.safeParse(config);
  if (!parsed.success) {
    return { ok: false, reason: 'schema: ' + parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') };
  }
  const handler = getTopologyHandler(parsed.data.topology);
  const v = handler.validate(parsed.data);
  if (!v.valid) {
    return { ok: false, reason: `topology(${parsed.data.topology}): ${v.errors.join('; ')}` };
  }
  return { ok: true, config: parsed.data };
}

/**
 * Build a runnable SwarmConfig from a goal + classification.
 *
 * Pipeline:
 *  1. Pick a topology — hint wins, else category-based default.
 *  2. Build from the topology's sampleConfig (correct roles, options).
 *  3. Substitute goal and model tier; toggle the topology's preset flag.
 *  4. Validate via Zod + topology handler.
 *  5. On validation failure: retry with the category-based default. If that
 *     also fails, fall back to a minimal `hierarchical` so the pipeline
 *     always produces a runnable result. The caller can inspect
 *     `result.fallback` to know this happened.
 *
 * Throws only if even the minimal hierarchical config fails validation —
 * that would indicate a broken topology sample, which is a bug to fix.
 */
export function buildSwarmConfig(input: BuildSwarmConfigInput): BuildSwarmConfigResult {
  const tier   = input.modelTier ?? pickModelTier(input.classification);
  const chosen = input.topologyHint ?? pickTopology(input.classification);

  let firstAttempt = buildOne(chosen, input.goal, tier);
  let v = validateLocally(firstAttempt);
  if (v.ok) return { config: v.config, topology: chosen };

  // Retry with default topology if hint failed.
  const defaultTopology = pickTopology(input.classification);
  if (defaultTopology !== chosen) {
    const second = buildOne(defaultTopology, input.goal, tier);
    v = validateLocally(second);
    if (v.ok) return { config: v.config, topology: defaultTopology, fallback: 'minimal' };
  }

  // Last-resort: minimal hierarchical with a single coordinator.
  const minimal = buildOne('hierarchical', input.goal, tier);
  v = validateLocally(minimal);
  if (v.ok) return { config: v.config, topology: 'hierarchical', fallback: 'minimal' };

  throw new Error(`architect-runtime: even minimal hierarchical failed validation — ${(v as { reason: string }).reason}`);
}
