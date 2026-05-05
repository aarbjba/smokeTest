/**
 * Sequential topology — chain `START → c0 → c1 → … → cN → END`. Each stage
 * sees the previous stage's output as its `previous_output` template variable
 * and writes its own output to `state.stageOutputs[stage_<n>]`.
 *
 * Mirrors the single-loop path of the native handler in
 * `swarm-topology/sequential.ts`. Multi-loop and drift-detection from the
 * native handler are out of scope for this T3.1 batch — they ride on
 * topologyOptions and will be ported when the runtime backbone (T2.x) lands a
 * canonical `coordinatorToNode`. The `sequential:loop_1:stage_<n>:<id>`
 * blackboard key convention is preserved verbatim so consumers that diff
 * native vs langgraph runs see matching outputs.
 *
 * Why we write to BOTH the SQLite blackboard AND state.stageOutputs:
 *  - state.stageOutputs is what *next nodes in this graph* read (cheap, in-mem)
 *  - the SQLite blackboard is what the SSE consumers, Replay UI, and any
 *    out-of-graph observers (MCP tool callers, the audit trail) read.
 *  Mirror writes keep both views consistent without forcing every caller to
 *  know which side of the bridge they're on.
 */
import { END, START, StateGraph, type CompiledStateGraph } from '@langchain/langgraph';
import { RunnableLambda } from '@langchain/core/runnables';
import type { SwarmConfig, AgentCoordinatorConfig } from '../../../swarm-schemas.js';
import { agentLeaves } from '../../../swarm-schemas.js';
import { spawnCoordinator, type RunContext } from '../../swarm-runtime.js';
import { BASE_STATE, registerFactory, type SubgraphFactory } from './index.js';

/** Per-stage blackboard key — same shape as the native handler emits. */
function stageKey(stage: number, id: string): string {
  return `sequential:loop_1:stage_${stage}:${id}`;
}

/** Read a `is_current=1` blackboard row, or '' if absent. */
function readBlackboard(ctx: RunContext, key: string): string {
  const row = ctx.runDb
    .prepare('SELECT value FROM blackboard WHERE key = ? AND is_current = 1')
    .get(key) as { value: string } | undefined;
  return row?.value ?? '';
}

/**
 * Inline coordToNode — same shape as the one in concurrent.ts. Replace with
 * the canonical `coordinatorToNode` from T2.2 when it ships. Sequential adds
 * a per-stage `extraVars` payload so the coordinator gets the conventional
 * `previous_output`, `stage`, `total_stages`, `stage_output_key` template
 * variables that the existing prompts already expect.
 */
function coordToNode(
  coord:        AgentCoordinatorConfig,
  ctx:          RunContext,
  _depth:       number,
  stage:        number,
  totalStages:  number,
  prevCoordId:  string | null,
) {
  const outKey = stageKey(stage, coord.id);

  return RunnableLambda.from(async (state: { stageOutputs?: Record<string, string> }) => {
    const previous = prevCoordId
      ? state.stageOutputs?.[`stage_${stage - 1}`] ?? ''
      : '';

    await spawnCoordinator(coord, ctx, {
      previous_output:  previous || '(no prior stage — you are the first stage of this pipeline)',
      stage:            String(stage),
      total_stages:     String(totalStages),
      loop:             '1',
      total_loops:      '1',
      stage_output_key: outKey,
      max_turns_hint:   String(coord.maxTurns ?? 8),
    });

    // Mirror the coordinator's blackboard write into the channel state so
    // the next node sees it without a second SQLite round-trip.
    const written = readBlackboard(ctx, outKey);
    return {
      stageOutputs: { [`stage_${stage}`]: written },
      blackboard:   { [outKey]: written },
    };
  });
}

export const buildSequentialSubgraph: SubgraphFactory = (
  config: SwarmConfig,
  ctx:   RunContext,
  depth: number,
): CompiledStateGraph<any, any, any> => {
  const pipeline = agentLeaves(config.coordinators);
  if (pipeline.length === 0) {
    // Degenerate case — return a no-op graph so callers can compile without
    // branching. The native handler's validate() would reject this earlier.
    return new StateGraph(BASE_STATE).compile() as CompiledStateGraph<any, any, any>;
  }

  const graph = new StateGraph(BASE_STATE);
  const total = pipeline.length;

  for (let i = 0; i < pipeline.length; i++) {
    const coord = pipeline[i]!;
    const prev  = i > 0 ? pipeline[i - 1]!.id : null;
    (graph as any).addNode(coord.id, coordToNode(coord, ctx, depth, i + 1, total, prev));
  }

  (graph as any).addEdge(START, pipeline[0]!.id);
  for (let i = 1; i < pipeline.length; i++) {
    (graph as any).addEdge(pipeline[i - 1]!.id, pipeline[i]!.id);
  }
  (graph as any).addEdge(pipeline[pipeline.length - 1]!.id, END);

  return graph.compile() as CompiledStateGraph<any, any, any>;
};

registerFactory('sequential', buildSequentialSubgraph);
