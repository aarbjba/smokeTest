/**
 * LangGraph subgraph factory for the graph-workflow (DAG) topology.
 *
 * Mirrors the native handler in
 * apps/api/src/services/swarm-topology/graph-workflow.ts:
 *
 *   - Validates topologyOptions.graphWorkflowEdges against the coordinator
 *     roster, rejects self-loops and references to unknown ids.
 *   - Computes topological layers via Kahn's algorithm; rejects cycles.
 *   - Each layer becomes one LangGraph node; nodes within a layer spawn
 *     their coordinators in parallel via runCoordinatorsInParallel inside
 *     the node body (same Windows-safe stagger as the native handler).
 *   - Each coordinator writes to "graph:node:<id>" (loop-suffixed to keep
 *     subsequent loops from clobbering predecessor lookups).
 *   - graphWorkflowLoops re-runs the entire DAG; end-node outputs from
 *     loop N seed loop N+1's entry-node prompts via the prior_loop_outputs
 *     template variable.
 *
 * Why one-node-per-layer (not one-node-per-coordinator):
 *   LangGraph would let us declare every coordinator as its own node and
 *   wire predecessor-edges directly, but each parallel sibling would then
 *   need to write to a distinct state slot to avoid reducer conflicts. Doing
 *   the layer-internal fan-out inside a single LangGraph node keeps the
 *   state schema flat (one nodeOutputs map per loop) while still letting
 *   spawnCoordinator parallelise the actual subprocesses. Token tracking
 *   and abort propagation are unaffected.
 */
import {
  Annotation,
  StateGraph,
  START,
  END,
  type CompiledStateGraph,
} from '@langchain/langgraph';
import type { SwarmConfig, AgentCoordinatorConfig } from '../../../swarm-schemas.js';
import { agentLeaves } from '../../../swarm-schemas.js';
import {
  spawnCoordinator,
  runCoordinatorsInParallel,
  emitTopologyEvent,
  type RunContext,
} from '../../swarm-runtime.js';
import { BASE_STATE, registerFactory } from './index.js';

interface DagAnalysis {
  layers:    string[][];
  predsById: Map<string, string[]>;
  succsById: Map<string, string[]>;
  endPoints: string[];
}

/** Kahn's algorithm; returns null on validation failure (cycle / unknown id / self-loop). */
function validateAndLayer(
  edges:   readonly (readonly [string, string])[],
  nodeIds: readonly string[],
): { ok: true; analysis: DagAnalysis } | { ok: false; errors: string[] } {
  const errors:    string[] = [];
  const knownIds  = new Set(nodeIds);
  const predsById = new Map<string, string[]>();
  const succsById = new Map<string, string[]>();
  for (const id of nodeIds) {
    predsById.set(id, []);
    succsById.set(id, []);
  }

  for (const [from, to] of edges) {
    if (from === to) {
      errors.push(`graphWorkflowEdges contains a self-loop on "${from}"`);
      continue;
    }
    if (!knownIds.has(from)) errors.push(`graphWorkflowEdges references unknown node id "${from}"`);
    if (!knownIds.has(to))   errors.push(`graphWorkflowEdges references unknown node id "${to}"`);
    if (knownIds.has(from) && knownIds.has(to)) {
      predsById.get(to)!.push(from);
      succsById.get(from)!.push(to);
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const indeg = new Map<string, number>(nodeIds.map(id => [id, predsById.get(id)!.length] as const));
  const layers: string[][] = [];
  const remaining = new Set(nodeIds);
  while (remaining.size > 0) {
    const layer: string[] = [];
    for (const id of remaining) if ((indeg.get(id) ?? 0) === 0) layer.push(id);
    if (layer.length === 0) {
      return { ok: false, errors: [`graphWorkflowEdges contains a cycle (involves: ${[...remaining].sort().join(', ')})`] };
    }
    layers.push(layer);
    for (const id of layer) {
      remaining.delete(id);
      for (const succ of succsById.get(id) ?? []) {
        indeg.set(succ, (indeg.get(succ) ?? 0) - 1);
      }
    }
  }
  const endPoints = nodeIds.filter(id => (succsById.get(id)?.length ?? 0) === 0);
  return { ok: true, analysis: { layers, predsById, succsById, endPoints } };
}

// ─── Blackboard helpers (handler-owned, mirrors native) ─────────────────────

function readKey(ctx: RunContext, key: string): string {
  const row = ctx.runDb
    .prepare('SELECT value FROM blackboard WHERE key = ? AND is_current = 1')
    .get(key) as { value: string } | undefined;
  return row?.value ?? '';
}

function writeKey(ctx: RunContext, key: string, value: string): void {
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

/** Conventional T3.3 key plus a loop suffix so multi-loop runs can read prior outputs cleanly. */
function nodeOutputKey(loop: number, id: string): string {
  return `graph:node:${id}:loop${loop}`;
}

// ─── Factory ────────────────────────────────────────────────────────────────

export function buildGraphWorkflow(
  config: SwarmConfig,
  ctx:    RunContext,
  _depth: number,
): CompiledStateGraph<unknown, unknown> {
  const edges      = config.topologyOptions?.graphWorkflowEdges ?? [];
  const totalLoops = config.topologyOptions?.graphWorkflowLoops ?? 1;
  const nodeIds    = config.coordinators.map(c => c.id);

  const result = validateAndLayer(edges, nodeIds);
  if (!result.ok) {
    throw new Error(`graph-workflow: ${result.errors.join('; ')}`);
  }
  const { layers, predsById, succsById, endPoints } = result.analysis;

  const byId = new Map(
    agentLeaves(config.coordinators).map(c => [c.id, c] as const),
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const State = Annotation.Root({
    ...(BASE_STATE as any),
    nodeOutputs: Annotation<Record<string, string>>({
      reducer: (a, b) => ({ ...(a ?? {}), ...(b ?? {}) }),
      default: () => ({}),
    }),
    /** Snapshot of the previous loop's end-node outputs, fed to the next loop's entry nodes. */
    priorLoopOutputs: Annotation<string>({
      reducer: (_old, next) => next,
      default: () => '',
    }),
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const graph = new StateGraph(State as any);

  // One node per (loop, layer) pair. Names: "loop1_layer1", "loop1_layer2", ...
  const layerNodeNames: string[] = [];
  for (let loop = 1; loop <= totalLoops; loop++) {
    for (let layerIdx = 0; layerIdx < layers.length; layerIdx++) {
      const layer        = layers[layerIdx]!;
      const nodeName     = `loop${loop}_layer${layerIdx + 1}`;
      const lastInLoop   = layerIdx === layers.length - 1;
      const loopHere     = loop;
      const layerIdxHere = layerIdx;
      layerNodeNames.push(nodeName);

      graph.addNode(nodeName, async (s: typeof State.State) => {
        if (ctx.abort.signal.aborted) return {};

        emitTopologyEvent(ctx, 'topology:phase_change', {
          topology:    'graph-workflow',
          phase:       'layer',
          loop:        loopHere,
          totalLoops,
          layerNumber: layerIdxHere + 1,
          totalLayers: layers.length,
          layerNodes:  layer,
        });

        await runCoordinatorsInParallel(
          layer.map(id => () => {
            const coord = byId.get(id)!;
            const preds = predsById.get(id) ?? [];
            const succs = succsById.get(id) ?? [];
            const predBlocks: string[] = [];
            for (const predId of preds) {
              const out = readKey(ctx, nodeOutputKey(loopHere, predId));
              const predCoord = byId.get(predId)!;
              if (out) predBlocks.push(`## ${predId} (${predCoord.role || 'agent'}):\n${out}`);
            }
            return spawnCoordinator(coord, ctx, {
              loop:                String(loopHere),
              total_loops:         String(totalLoops),
              layer_n:             String(layerIdxHere + 1),
              total_layers:        String(layers.length),
              role:                coord.role,
              predecessor_list:    preds.length === 0 ? '(none — entry node)' : preds.join(', '),
              successor_list:      succs.length === 0 ? '(none — end node)'   : succs.join(', '),
              predecessor_outputs: predBlocks.length === 0
                ? '(no predecessors — you are an entry node)'
                : predBlocks.join('\n\n'),
              prior_loop_outputs:  s.priorLoopOutputs || '(no prior loop)',
              result_key:          nodeOutputKey(loopHere, id),
              max_turns_hint:      String(coord.maxTurns ?? 8),
            });
          }),
        );
        if (ctx.abort.signal.aborted) return {};

        // Collect this layer's outputs for the state map (best-effort —
        // missing outputs are skipped, never fabricated).
        const newOutputs: Record<string, string> = {};
        for (const id of layer) {
          const out = readKey(ctx, nodeOutputKey(loopHere, id));
          if (out) newOutputs[`graph:node:${id}`] = out;
        }

        const delta: Partial<typeof State.State> = { nodeOutputs: newOutputs };

        // End-of-loop bookkeeping: snapshot end-node outputs for the next loop.
        if (lastInLoop) {
          const endBlocks: string[] = [];
          for (const id of endPoints) {
            const out = readKey(ctx, nodeOutputKey(loopHere, id));
            const coord = byId.get(id)!;
            if (out) endBlocks.push(`## ${id} (${coord.role || 'agent'}):\n${out}`);
          }
          delta.priorLoopOutputs = endBlocks.length === 0
            ? '(no end-node outputs were produced in the previous loop)'
            : `# Loop ${loopHere} end-node outputs:\n${endBlocks.join('\n\n')}`;
          delta.loop = loopHere + 1;
        }

        return delta;
      });
    }
  }

  // Final node persists the canonical end-node bundle.
  graph.addNode('finalize', async (s: typeof State.State) => {
    writeKey(ctx, 'graph:final', s.priorLoopOutputs);
    return {};
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = graph as unknown as { addEdge: (from: string, to: string) => unknown };
  g.addEdge(START as unknown as string, layerNodeNames[0]!);
  for (let i = 0; i < layerNodeNames.length - 1; i++) {
    g.addEdge(layerNodeNames[i]!, layerNodeNames[i + 1]!);
  }
  g.addEdge(layerNodeNames[layerNodeNames.length - 1]!, 'finalize');
  g.addEdge('finalize', END as unknown as string);

  return graph.compile() as unknown as CompiledStateGraph<unknown, unknown>;
}

registerFactory('graph-workflow', buildGraphWorkflow as never);
