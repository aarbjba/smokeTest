/**
 * Concurrent topology — every agent leaf coordinator runs in parallel from
 * START to END. No aggregator, no shared input ordering. Mirrors the native
 * handler in `swarm-topology/concurrent.ts` 1:1.
 *
 * LangGraph maps "all in parallel" to "every node has START as its only
 * predecessor and END as its only successor". The runtime executes such nodes
 * in a single super-step, which matches the native `runCoordinatorsInParallel`
 * semantics. The 150ms Windows spawn-stagger from `swarm-runtime.ts` is NOT
 * applied here — that's a known gap (CONTEXT § 3.5 risk #5) for the runtime
 * backbone (T2.4) to address; documenting it inline so the gap stays visible.
 */
import { END, START, StateGraph, type CompiledStateGraph } from '@langchain/langgraph';
import { RunnableLambda } from '@langchain/core/runnables';
import type { SwarmConfig, AgentCoordinatorConfig } from '../../../swarm-schemas.js';
import { agentLeaves } from '../../../swarm-schemas.js';
import { spawnCoordinator, type RunContext } from '../../swarm-runtime.js';
import { BASE_STATE, registerFactory, type SubgraphFactory } from './index.js';

/**
 * Inline `coordinatorToNode` — wraps a single agent coordinator as a
 * RunnableLambda that LangGraph can mount as a node. Spawns the Claude
 * subprocess via the existing native `spawnCoordinator` so blackboard writes,
 * MCP-tool routing, token accounting and SSE event emission all flow through
 * the canonical path.
 *
 * The returned node's state update is the empty object — the coordinator
 * communicates its result through the run-DB blackboard (read by reducers
 * higher up the call chain), not the LangGraph state channels. Channels are
 * only used for orchestration metadata (stage ordering, conversation
 * accumulation), never as a parallel transport for coordinator outputs.
 *
 * NOTE: This is a stop-gap until T2.2 ships the canonical
 * `coordinatorToNode` from `../node-coordinator.ts`. Once that lands, swap
 * the import here and delete this helper.
 */
function coordToNode(
  coord: AgentCoordinatorConfig,
  ctx:   RunContext,
  _depth: number,
) {
  return RunnableLambda.from(async (_state: unknown) => {
    await spawnCoordinator(coord, ctx, {});
    return {};
  });
}

/**
 * Build a parallel-fan-out graph: START → every coord → END. The state
 * channel layout is `BASE_STATE`; each node returns no updates because all
 * meaningful output flows through the run-DB blackboard.
 */
export const buildConcurrentSubgraph: SubgraphFactory = (
  config: SwarmConfig,
  ctx:   RunContext,
  depth: number,
): CompiledStateGraph<any, any, any> => {
  const leaves = agentLeaves(config.coordinators);
  const graph  = new StateGraph(BASE_STATE);

  for (const coord of leaves) {
    // `addNode` is overloaded — typed-strictness forbids the dynamic ID we
    // need for arbitrary coordinator IDs, so cast through `any` once at the
    // boundary to keep the call site readable.
    (graph as any).addNode(coord.id, coordToNode(coord, ctx, depth));
    (graph as any).addEdge(START, coord.id);
    (graph as any).addEdge(coord.id, END);
  }

  return graph.compile() as CompiledStateGraph<any, any, any>;
};

registerFactory('concurrent', buildConcurrentSubgraph);
