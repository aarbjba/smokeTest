/**
 * Round-robin topology — `roundRobinLoops` rounds, each round runs every
 * coordinator sequentially in a freshly-shuffled order. Every coordinator
 * sees the conversation accumulated so far and appends its own contribution
 * before the next coordinator runs.
 *
 * Mirrors `swarm-topology/round-robin.ts`. Graph shape:
 *   START → seed → loop1_pos1 → loop1_pos2 → … → loop1_posN
 *                             → loop2_pos1 → … → loop2_posN
 *                             → … → END
 *
 * Each per-position node spawns its coordinator, reads the result from the
 * `round_robin:loop_<L>:<id>` blackboard key, appends it to the canonical
 * `round_robin:conversation`, and mirrors both into state.blackboard +
 * state.conversation. Conversation is append-only via the BASE_STATE reducer.
 *
 * Shuffle order is decided ONCE at graph-build time so the LangGraph DAG is
 * deterministic for a given run; the native handler shuffles inside its run
 * loop for the same effect. Both yield "different order each loop" — the
 * difference is just *when* the randomness is sampled.
 */
import { END, START, StateGraph, type CompiledStateGraph } from '@langchain/langgraph';
import { RunnableLambda } from '@langchain/core/runnables';
import type { SwarmConfig, AgentCoordinatorConfig } from '../../../swarm-schemas.js';
import { agentLeaves } from '../../../swarm-schemas.js';
import { spawnCoordinator, type RunContext } from '../../swarm-runtime.js';
import { BASE_STATE, registerFactory, type SubgraphFactory } from './index.js';

function readBlackboard(ctx: RunContext, key: string): string {
  const row = ctx.runDb
    .prepare('SELECT value FROM blackboard WHERE key = ? AND is_current = 1')
    .get(key) as { value: string } | undefined;
  return row?.value ?? '';
}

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

function shuffle<T>(input: readonly T[]): T[] {
  const arr = [...input];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j]!, arr[i]!];
  }
  return arr;
}

function seedNode(ctx: RunContext) {
  return RunnableLambda.from(async () => {
    const seed = `# Task\n${ctx.config.goal}\n`;
    writeBlackboard(ctx, 'round_robin:conversation', seed);
    return {
      blackboard:   { 'round_robin:conversation': seed },
      conversation: [seed],
    };
  });
}

/**
 * Inline coordToNode — replace with canonical `coordinatorToNode` from T2.2
 * once it ships. Position-aware so the prompt template variables match the
 * native handler's `{{position}}`, `{{agent_count}}`, `{{agent_order}}`.
 */
function turnNode(
  coord:       AgentCoordinatorConfig,
  ctx:         RunContext,
  loop:        number,
  totalLoops:  number,
  position:    number,
  order:       readonly AgentCoordinatorConfig[],
) {
  const contribKey = `round_robin:loop_${loop}:${coord.id}`;
  const orderListing = order
    .map((c, i) => `${i + 1}. ${c.id} (${c.role || 'agent'})`)
    .join('\n');

  return RunnableLambda.from(async (state: { blackboard?: Record<string, string> }) => {
    const conversationSnapshot = state.blackboard?.['round_robin:conversation']
      ?? readBlackboard(ctx, 'round_robin:conversation');

    await spawnCoordinator(coord, ctx, {
      loop:                String(loop),
      total_loops:         String(totalLoops),
      position:            String(position),
      agent_count:         String(order.length),
      agent_order:         orderListing,
      conversation_so_far: conversationSnapshot,
      contribution_key:    contribKey,
      max_turns_hint:      String(coord.maxTurns ?? 8),
    });

    const contribution = readBlackboard(ctx, contribKey);
    if (!contribution) {
      // Failure / no-op — leave the conversation unchanged so subsequent
      // turns get partial coverage rather than an empty append marker.
      return { blackboard: { [contribKey]: '' } };
    }
    const updated = `${conversationSnapshot}\n## Loop ${loop} – ${coord.id} (${coord.role || 'agent'}):\n${contribution}\n`;
    writeBlackboard(ctx, 'round_robin:conversation', updated);
    return {
      blackboard:   { [contribKey]: contribution, 'round_robin:conversation': updated },
      conversation: [`${coord.id}: ${contribution}`],
    };
  });
}

export const buildRoundRobinSubgraph: SubgraphFactory = (
  config: SwarmConfig,
  ctx:   RunContext,
  _depth: number,
): CompiledStateGraph<any, any, any> => {
  const leaves = agentLeaves(config.coordinators);
  if (leaves.length === 0) {
    return new StateGraph(BASE_STATE).compile() as CompiledStateGraph<any, any, any>;
  }

  const loops = config.topologyOptions?.roundRobinLoops ?? 1;
  const graph = new StateGraph(BASE_STATE);

  (graph as any).addNode('__rr_seed__', seedNode(ctx));
  (graph as any).addEdge(START, '__rr_seed__');

  let prevNodeId = '__rr_seed__';
  for (let loop = 1; loop <= loops; loop++) {
    const order = shuffle(leaves);
    for (let pos = 0; pos < order.length; pos++) {
      const coord  = order[pos]!;
      const nodeId = `__rr_l${loop}_p${pos + 1}_${coord.id}__`;
      (graph as any).addNode(nodeId, turnNode(coord, ctx, loop, loops, pos + 1, order));
      (graph as any).addEdge(prevNodeId, nodeId);
      prevNodeId = nodeId;
    }
  }
  (graph as any).addEdge(prevNodeId, END);

  return graph.compile() as CompiledStateGraph<any, any, any>;
};

registerFactory('round-robin', buildRoundRobinSubgraph);
