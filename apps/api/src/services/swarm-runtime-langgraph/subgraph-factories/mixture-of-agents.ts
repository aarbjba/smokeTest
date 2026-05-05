/**
 * Mixture-of-Agents topology — `moaLayers` rounds of parallel experts feeding
 * into a final aggregator. Each layer reads the conversation accumulated
 * after the previous layer's outputs were merged in.
 *
 * Mirrors `swarm-topology/mixture-of-agents.ts`. The native handler keeps a
 * canonical `moa:conversation` blackboard key that grows monotonically; we
 * preserve that key (so SSE/Replay clients see the same data) and also expose
 * each expert's output under `moa:layer_<L>:<id>` plus the aggregator's
 * answer under `moa:final` — same conventions as the native runtime.
 *
 * Graph shape per layer L (experts E1..Ek):
 *   sync_{L-1} → E1, E2, …, Ek → sync_L
 * After all layers:
 *   sync_<lastLayer> → aggregator → END
 *
 * The `sync_L` nodes own the cross-expert merge: they snapshot expert
 * outputs from the run-DB, append them to the moa:conversation blackboard
 * row, and seed `state.blackboard['moa:conversation']` for the next layer's
 * experts to read via their template variables.
 */
import { END, START, StateGraph, type CompiledStateGraph } from '@langchain/langgraph';
import { RunnableLambda } from '@langchain/core/runnables';
import type { SwarmConfig, AgentCoordinatorConfig } from '../../../swarm-schemas.js';
import { agentLeaves } from '../../../swarm-schemas.js';
import { spawnCoordinator, type RunContext } from '../../swarm-runtime.js';
import { BASE_STATE, registerFactory, type SubgraphFactory } from './index.js';

interface MoaRoles {
  experts:    AgentCoordinatorConfig[];
  aggregator: AgentCoordinatorConfig;
}

function resolveMoaRoles(coords: AgentCoordinatorConfig[]): MoaRoles | null {
  const aggregators = coords.filter(c => c.role.toLowerCase().includes('aggregator'));
  if (aggregators.length !== 1) return null;
  const aggregator = aggregators[0]!;
  const experts = coords.filter(c => c.id !== aggregator.id);
  if (experts.length < 1) return null;
  return { experts, aggregator };
}

function readBlackboard(ctx: RunContext, key: string): string {
  const row = ctx.runDb
    .prepare('SELECT value FROM blackboard WHERE key = ? AND is_current = 1')
    .get(key) as { value: string } | undefined;
  return row?.value ?? '';
}

/**
 * Versioned blackboard write — same shape as the MCP `write_blackboard`
 * tool. Used by the layer-sync and seed nodes to keep the run-DB the
 * canonical record while LangGraph state mirrors it.
 */
function writeBlackboard(ctx: RunContext, key: string, value: string): void {
  ctx.runDb.transaction(() => {
    ctx.runDb.prepare('UPDATE blackboard SET is_current = 0 WHERE key = ? AND is_current = 1').run(key);
    const vRow = ctx.runDb
      .prepare('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM blackboard WHERE key = ?')
      .get(key) as { v: number };
    ctx.runDb.prepare(
      'INSERT INTO blackboard (key, value, version, written_by, written_at, is_current) VALUES (?, ?, ?, ?, ?, 1)',
    ).run(key, value, vRow.v, 'swarm', Date.now());
  })();
}

/**
 * Inline coordToNode — replace with canonical `coordinatorToNode` from T2.2
 * once it ships. Each expert sees the layer index, the conversation snapshot
 * taken at sync_{L-1}, and writes to `moa:layer_<L>:<id>`.
 */
function expertNode(
  coord:       AgentCoordinatorConfig,
  ctx:         RunContext,
  layer:       number,
  totalLayers: number,
) {
  const outKey = `moa:layer_${layer}:${coord.id}`;
  return RunnableLambda.from(async (state: { blackboard?: Record<string, string> }) => {
    const conversation = state.blackboard?.['moa:conversation'] ?? '';
    await spawnCoordinator(coord, ctx, {
      layer:               String(layer),
      total_layers:        String(totalLayers),
      conversation_so_far: conversation,
      expert_output_key:   outKey,
      max_turns_hint:      String(coord.maxTurns ?? 8),
    });
    const written = readBlackboard(ctx, outKey);
    return { blackboard: { [outKey]: written } };
  });
}

/**
 * Aggregator node — mirrors the native handler's final `spawnCoordinator`
 * call. Writes to `moa:final`.
 */
function aggregatorNode(
  coord:       AgentCoordinatorConfig,
  ctx:         RunContext,
  totalLayers: number,
) {
  return RunnableLambda.from(async (state: { blackboard?: Record<string, string> }) => {
    const conversation = state.blackboard?.['moa:conversation'] ?? '';
    await spawnCoordinator(coord, ctx, {
      total_layers:        String(totalLayers),
      conversation_so_far: conversation,
      max_turns_hint:      String(coord.maxTurns ?? 12),
    });
    const written = readBlackboard(ctx, 'moa:final');
    return { blackboard: { 'moa:final': written } };
  });
}

/**
 * Pre-experts seed: writes the initial `moa:conversation` (task + roster).
 * Runs once at START so the layer-1 experts have something to read.
 */
function seedNode(ctx: RunContext, experts: AgentCoordinatorConfig[]) {
  return RunnableLambda.from(async () => {
    const roster = experts
      .map(e => `- ${e.id} (${e.role || 'expert'})`)
      .join('\n');
    const seed = `# Task\n${ctx.config.goal}\n\n# Expert team\n${roster}\n`;
    writeBlackboard(ctx, 'moa:conversation', seed);
    return { blackboard: { 'moa:conversation': seed } };
  });
}

/**
 * Layer-sync node: aggregate this layer's per-expert outputs into the
 * canonical `moa:conversation`, mirror to state.blackboard, so the next
 * layer's experts (or the aggregator) start from a consistent snapshot.
 */
function syncNode(
  ctx:     RunContext,
  layer:   number,
  experts: AgentCoordinatorConfig[],
) {
  return RunnableLambda.from(async () => {
    const prior = readBlackboard(ctx, 'moa:conversation');
    const layerChunks: string[] = [];
    for (const e of experts) {
      const out = readBlackboard(ctx, `moa:layer_${layer}:${e.id}`);
      if (out) layerChunks.push(`## Layer ${layer} – ${e.id} (${e.role || 'expert'}):\n${out}`);
    }
    if (layerChunks.length === 0) {
      return { blackboard: { 'moa:conversation': prior } };
    }
    const next = `${prior}\n${layerChunks.join('\n\n')}\n`;
    writeBlackboard(ctx, 'moa:conversation', next);
    return { blackboard: { 'moa:conversation': next } };
  });
}

export const buildMixtureOfAgentsSubgraph: SubgraphFactory = (
  config: SwarmConfig,
  ctx:   RunContext,
  _depth: number,
): CompiledStateGraph<any, any, any> => {
  const roles = resolveMoaRoles(agentLeaves(config.coordinators));
  if (!roles) {
    return new StateGraph(BASE_STATE).compile() as CompiledStateGraph<any, any, any>;
  }

  const layers = config.topologyOptions?.moaLayers ?? 3;
  const graph  = new StateGraph(BASE_STATE);

  // Seed → first layer experts → sync_1 → second layer experts → sync_2 …
  // → aggregator → END.
  (graph as any).addNode('__moa_seed__', seedNode(ctx, roles.experts));
  (graph as any).addEdge(START, '__moa_seed__');

  let prevSyncId: string = '__moa_seed__';
  for (let layer = 1; layer <= layers; layer++) {
    const expertNodeIds: string[] = [];
    for (const expert of roles.experts) {
      const nodeId = `__moa_l${layer}_${expert.id}__`;
      (graph as any).addNode(nodeId, expertNode(expert, ctx, layer, layers));
      (graph as any).addEdge(prevSyncId, nodeId);
      expertNodeIds.push(nodeId);
    }
    const syncId = `__moa_sync_${layer}__`;
    (graph as any).addNode(syncId, syncNode(ctx, layer, roles.experts));
    for (const eid of expertNodeIds) {
      (graph as any).addEdge(eid, syncId);
    }
    prevSyncId = syncId;
  }

  (graph as any).addNode(roles.aggregator.id, aggregatorNode(roles.aggregator, ctx, layers));
  (graph as any).addEdge(prevSyncId, roles.aggregator.id);
  (graph as any).addEdge(roles.aggregator.id, END);

  return graph.compile() as CompiledStateGraph<any, any, any>;
};

registerFactory('mixture-of-agents', buildMixtureOfAgentsSubgraph);
