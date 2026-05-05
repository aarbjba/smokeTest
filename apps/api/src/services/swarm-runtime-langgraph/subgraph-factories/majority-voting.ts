/**
 * Majority-voting topology — `majorityLoops` rounds of parallel voting
 * experts feeding a consensus coordinator. The consensus output of each loop
 * seeds the next loop's experts; the final loop's consensus is also written
 * to `majority:final`.
 *
 * Mirrors `swarm-topology/majority-voting.ts`. Per loop:
 *   sync_{loop-1} → expert_1, expert_2, …, expert_k → consensus_<loop> → sync_<loop>
 * After the final loop:
 *   sync_<lastLoop> → END
 *
 * Sync nodes own the canonical `majority:conversation` blackboard merge so
 * parallel experts never race on the same row. Per-expert outputs go to
 * `majority:loop_<N>:<id>`; consensus to `majority:consensus_loop_<N>` and,
 * on the final loop, also to `majority:final`. Same key shape as native.
 */
import { END, START, StateGraph, type CompiledStateGraph } from '@langchain/langgraph';
import { RunnableLambda } from '@langchain/core/runnables';
import type { SwarmConfig, AgentCoordinatorConfig } from '../../../swarm-schemas.js';
import { agentLeaves } from '../../../swarm-schemas.js';
import { spawnCoordinator, type RunContext } from '../../swarm-runtime.js';
import { BASE_STATE, registerFactory, type SubgraphFactory } from './index.js';

interface MajorityRoles {
  experts:   AgentCoordinatorConfig[];
  consensus: AgentCoordinatorConfig;
}

function resolveMajorityRoles(coords: AgentCoordinatorConfig[]): MajorityRoles | null {
  const consensusAgents = coords.filter(c => c.role.toLowerCase().includes('consensus'));
  if (consensusAgents.length !== 1) return null;
  const consensus = consensusAgents[0]!;
  const experts = coords.filter(c => c.id !== consensus.id);
  if (experts.length < 2) return null;
  return { experts, consensus };
}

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

/**
 * Inline coordToNode; replace with canonical `coordinatorToNode` from T2.2
 * once it ships.
 */
function expertNode(
  coord:      AgentCoordinatorConfig,
  ctx:        RunContext,
  loop:       number,
  totalLoops: number,
) {
  const outKey       = `majority:loop_${loop}:${coord.id}`;
  const isFinalLoop  = loop === totalLoops;
  return RunnableLambda.from(async (state: { blackboard?: Record<string, string> }) => {
    const conversation = state.blackboard?.['majority:conversation'] ?? '';
    await spawnCoordinator(coord, ctx, {
      loop:                String(loop),
      total_loops:         String(totalLoops),
      is_final_loop:       isFinalLoop ? 'true' : 'false',
      conversation_so_far: conversation,
      expert_output_key:   outKey,
      max_turns_hint:      String(coord.maxTurns ?? 8),
    });
    const written = readBlackboard(ctx, outKey);
    return { blackboard: { [outKey]: written } };
  });
}

function consensusNode(
  coord:      AgentCoordinatorConfig,
  ctx:        RunContext,
  loop:       number,
  totalLoops: number,
) {
  const isFinalLoop = loop === totalLoops;
  return RunnableLambda.from(async (state: { blackboard?: Record<string, string> }) => {
    const conversation = state.blackboard?.['majority:conversation'] ?? '';
    await spawnCoordinator(coord, ctx, {
      loop:                String(loop),
      total_loops:         String(totalLoops),
      is_final_loop:       isFinalLoop ? 'true' : 'false',
      conversation_so_far: conversation,
      max_turns_hint:      String(coord.maxTurns ?? 12),
    });
    const out = readBlackboard(ctx, `majority:consensus_loop_${loop}`);
    const updates: Record<string, string> = { [`majority:consensus_loop_${loop}`]: out };
    if (isFinalLoop && out) {
      writeBlackboard(ctx, 'majority:final', out);
      updates['majority:final'] = out;
    }
    return { blackboard: updates };
  });
}

/** Seed `majority:conversation` with the task + voting roster. */
function seedNode(ctx: RunContext, experts: AgentCoordinatorConfig[]) {
  return RunnableLambda.from(async () => {
    const roster = experts
      .map(e => `- ${e.id} (${e.role || 'expert'})`)
      .join('\n');
    const seed = `# Task\n${ctx.config.goal}\n\n# Voting panel\n${roster}\n`;
    writeBlackboard(ctx, 'majority:conversation', seed);
    return { blackboard: { 'majority:conversation': seed } };
  });
}

/**
 * Per-loop sync: append this loop's experts + consensus output to the
 * canonical `majority:conversation` so the next loop's experts see them.
 */
function syncNode(
  ctx:       RunContext,
  loop:      number,
  experts:   AgentCoordinatorConfig[],
  consensus: AgentCoordinatorConfig,
) {
  return RunnableLambda.from(async () => {
    const prior = readBlackboard(ctx, 'majority:conversation');
    const chunks: string[] = [];
    for (const e of experts) {
      const out = readBlackboard(ctx, `majority:loop_${loop}:${e.id}`);
      if (out) chunks.push(`## Loop ${loop} – ${e.id} (${e.role || 'expert'}):\n${out}`);
    }
    const consensusOut = readBlackboard(ctx, `majority:consensus_loop_${loop}`);
    if (consensusOut) {
      chunks.push(`## Loop ${loop} – CONSENSUS (${consensus.id}):\n${consensusOut}`);
    }
    if (chunks.length === 0) {
      return { blackboard: { 'majority:conversation': prior } };
    }
    const next = `${prior}\n${chunks.join('\n\n')}\n`;
    writeBlackboard(ctx, 'majority:conversation', next);
    return { blackboard: { 'majority:conversation': next } };
  });
}

export const buildMajorityVotingSubgraph: SubgraphFactory = (
  config: SwarmConfig,
  ctx:   RunContext,
  _depth: number,
): CompiledStateGraph<any, any, any> => {
  const roles = resolveMajorityRoles(agentLeaves(config.coordinators));
  if (!roles) {
    return new StateGraph(BASE_STATE).compile() as CompiledStateGraph<any, any, any>;
  }

  const loops = config.topologyOptions?.majorityLoops ?? 1;
  const graph = new StateGraph(BASE_STATE);

  (graph as any).addNode('__mv_seed__', seedNode(ctx, roles.experts));
  (graph as any).addEdge(START, '__mv_seed__');

  let prevSyncId: string = '__mv_seed__';
  for (let loop = 1; loop <= loops; loop++) {
    const expertNodeIds: string[] = [];
    for (const expert of roles.experts) {
      const nodeId = `__mv_l${loop}_${expert.id}__`;
      (graph as any).addNode(nodeId, expertNode(expert, ctx, loop, loops));
      (graph as any).addEdge(prevSyncId, nodeId);
      expertNodeIds.push(nodeId);
    }

    // Sequential gate: experts → consensus_<loop>. We need an explicit
    // fan-in node first, otherwise multiple expert edges to consensus would
    // execute consensus once per expert (LangGraph treats multiple incoming
    // edges as parallel triggers unless joined). Use the loop's sync_pre
    // as the join point.
    const preSyncId = `__mv_pre_consensus_${loop}__`;
    (graph as any).addNode(preSyncId, RunnableLambda.from(async () => ({})));
    for (const eid of expertNodeIds) {
      (graph as any).addEdge(eid, preSyncId);
    }
    const consensusNodeId = `__mv_consensus_${loop}_${roles.consensus.id}__`;
    (graph as any).addNode(consensusNodeId, consensusNode(roles.consensus, ctx, loop, loops));
    (graph as any).addEdge(preSyncId, consensusNodeId);

    const syncId = `__mv_sync_${loop}__`;
    (graph as any).addNode(syncId, syncNode(ctx, loop, roles.experts, roles.consensus));
    (graph as any).addEdge(consensusNodeId, syncId);

    prevSyncId = syncId;
  }
  (graph as any).addEdge(prevSyncId, END);

  return graph.compile() as CompiledStateGraph<any, any, any>;
};

registerFactory('majority-voting', buildMajorityVotingSubgraph);
