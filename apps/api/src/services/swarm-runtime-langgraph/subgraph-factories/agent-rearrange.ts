/**
 * LangGraph subgraph factory for the agent-rearrange topology.
 *
 * Mirrors the native handler in
 * apps/api/src/services/swarm-topology/agent-rearrange.ts:
 *
 *   - Parses topologyOptions.agentRearrangeFlow into [step][agent-id] groups
 *     (sequential between "->", parallel within "," — same DSL).
 *   - Rejects "H" (human-in-the-loop) at build time.
 *   - Each step becomes one LangGraph node. Parallel steps spawn their
 *     coordinators concurrently inside that node (we can't usefully use
 *     LangGraph's per-node fan-out here because the parallel agents share
 *     the same conversation snapshot anyway).
 *   - Multiple occurrences of the same id in the flow are honoured: each
 *     occurrence is its own spawn with its own `rearrange:step_<n>:<id>`
 *     blackboard key (the n is global across loops to keep keys unique).
 *   - agentRearrangeLoops re-runs the entire flow N times, accumulating the
 *     conversation between loops just like the native handler.
 *
 * Why we don't lean on LangGraph's parallel branching primitive:
 *   The native handler already has a tight contract for parallel steps —
 *   they all see the same conversation snapshot frozen at the start of the
 *   step and don't see each other's output until the step ends. LangGraph
 *   parallel branches would obey that too, but they would also force each
 *   parallel agent into its own state-update path, which means we'd have to
 *   namespace the rearrangeOutputs reducer carefully to avoid clobbering.
 *   Doing the parallel fan-out via runCoordinatorsInParallel inside the node
 *   keeps the LangGraph-side state model small (one node = one step) without
 *   losing parallelism on the spawn side. Token tracking still works because
 *   spawnCoordinator writes to the shared run-DB regardless of caller.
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

const HUMAN_TOKEN = 'H';

/** Parse a flow string into [step][agent-id]. Trims whitespace. */
function parseFlow(flow: string): string[][] {
  return flow
    .split('->')
    .map(step => step.split(',').map(s => s.trim()).filter(Boolean));
}

interface FlowValidation {
  valid:  boolean;
  errors: string[];
  steps:  string[][];
}

function validateFlow(flow: string, knownIds: ReadonlySet<string>): FlowValidation {
  const errors: string[] = [];
  if (!flow.trim()) {
    errors.push('agentRearrangeFlow is required');
    return { valid: false, errors, steps: [] };
  }
  if (!flow.includes('->')) {
    errors.push('agentRearrangeFlow must contain "->" to denote at least one step transition');
  }
  const steps = parseFlow(flow);
  if (steps.length < 2) {
    errors.push('agentRearrangeFlow must contain at least 2 steps separated by "->"');
  }
  for (const step of steps) {
    if (step.length === 0) {
      errors.push('agentRearrangeFlow contains an empty step');
      continue;
    }
    for (const id of step) {
      if (id === HUMAN_TOKEN) {
        errors.push('agentRearrangeFlow contains "H" (human-in-the-loop) which is not supported');
        continue;
      }
      if (!knownIds.has(id)) {
        errors.push(`agentRearrangeFlow references unknown coordinator id "${id}"`);
      }
    }
  }
  return { valid: errors.length === 0, errors, steps };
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

/**
 * Build the conventional "rearrange:step_<n>:<id>" blackboard key. n is the
 * global step index (1-based, monotonically increasing across loops) so two
 * occurrences of the same agent id never collide.
 */
function stepOutputKey(globalStep: number, agentId: string): string {
  return `rearrange:step_${globalStep}:${agentId}`;
}

// ─── Factory ────────────────────────────────────────────────────────────────

export function buildAgentRearrange(
  config: SwarmConfig,
  ctx:    RunContext,
  _depth: number,
): CompiledStateGraph<unknown, unknown> {
  const flow       = config.topologyOptions?.agentRearrangeFlow  ?? '';
  const totalLoops = config.topologyOptions?.agentRearrangeLoops ?? 1;

  const knownIds  = new Set(config.coordinators.map(c => c.id));
  const validated = validateFlow(flow, knownIds);
  if (!validated.valid) {
    throw new Error(`agent-rearrange: ${validated.errors.join('; ')}`);
  }
  const steps = validated.steps;

  const byId = new Map(
    agentLeaves(config.coordinators).map(c => [c.id, c] as const),
  );

  // ── State schema ──
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const State = Annotation.Root({
    ...(BASE_STATE as any).spec,
    rearrangeOutputs: Annotation<Record<string, string>>({
      reducer: (a, b) => ({ ...(a ?? {}), ...(b ?? {}) }),
      default: () => ({}),
    }),
    /** Monotonic global step counter; survives across loops. */
    globalStep: Annotation<number>({
      reducer: (_old, next) => next,
      default: () => 0,
    }),
  });

  const graph = new StateGraph(State);

  // Seed conversation once before the first step runs.
  const seedNode = async (s: typeof State.State) => {
    writeKey(ctx, 'rearrange:conversation', `# Task\n${config.goal}\n`);
    return { goal: config.goal, loop: 1, globalStep: 0 } as Partial<typeof State.State>;
  };
  graph.addNode('seed', seedNode);

  // One node per (loop, step) pair so the LangGraph topology mirrors the
  // execution order one-to-one. Names: "loop1_step1", "loop1_step2", ...
  // Node body: snapshot the conversation, spawn agents (parallel within step),
  // append outputs to the conversation.
  const stepNodeNames: string[] = [];
  for (let loop = 1; loop <= totalLoops; loop++) {
    for (let stepIdx = 0; stepIdx < steps.length; stepIdx++) {
      const step      = steps[stepIdx]!;
      const nodeName  = `loop${loop}_step${stepIdx + 1}`;
      const lastInLoop = stepIdx === steps.length - 1;
      stepNodeNames.push(nodeName);

      // capture loop-local values
      const loopHere    = loop;
      const stepIdxHere = stepIdx;

      graph.addNode(nodeName, async (s: typeof State.State) => {
        if (ctx.abort.signal.aborted) return {};

        const conversation = readKey(ctx, 'rearrange:conversation');
        const startStep    = ((s as { globalStep?: number }).globalStep ?? 0) + 1;

        emitTopologyEvent(ctx, 'topology:phase_change', {
          topology:   'agent-rearrange',
          phase:      'step',
          loop:       loopHere,
          totalLoops,
          stepNumber: stepIdxHere + 1,
          totalSteps: steps.length,
          stepAgents: step,
        });

        const sharedVars = (id: string, role: string, idxInStep: number): Record<string, string> => ({
          loop:                String(loopHere),
          total_loops:         String(totalLoops),
          step_n:              String(stepIdxHere + 1),
          total_steps:         String(steps.length),
          flow_structure:      steps.map((s2, i) => `Step ${i + 1}: ${s2.join(', ')}`).join('\n'),
          awareness_line:      describeNeighbours(steps, stepIdxHere),
          conversation_so_far: conversation,
          step_output_key:     stepOutputKey(startStep + idxInStep, id),
          role,
          max_turns_hint:      '8',
        });

        if (step.length === 1) {
          const id = step[0]!;
          const coord = byId.get(id)!;
          await spawnCoordinator(coord, ctx, {
            ...sharedVars(id, coord.role, 0),
            max_turns_hint: String(coord.maxTurns ?? 8),
          });
        } else {
          // Parallel fan-out via the same staggered spawner the native handler
          // uses — gives us Windows-safe spawn timing for free.
          await runCoordinatorsInParallel(
            step.map((id, idx) => () => {
              const coord = byId.get(id)!;
              return spawnCoordinator(coord, ctx, {
                ...sharedVars(id, coord.role, idx),
                max_turns_hint: String(coord.maxTurns ?? 8),
              });
            }),
          );
        }

        if (ctx.abort.signal.aborted) return {};

        // Append this step's outputs to the canonical conversation in flow order.
        const blocks: string[] = [];
        const newOutputs: Record<string, string> = {};
        for (let idx = 0; idx < step.length; idx++) {
          const id    = step[idx]!;
          const coord = byId.get(id)!;
          const key   = stepOutputKey(startStep + idx, id);
          const out   = readKey(ctx, key);
          if (out) {
            blocks.push(`## Loop ${loopHere} – Step ${stepIdxHere + 1} – ${id} (${coord.role || 'agent'}):\n${out}`);
            newOutputs[key] = out;
          }
        }
        if (blocks.length > 0) {
          writeKey(ctx, 'rearrange:conversation', `${conversation}\n${blocks.join('\n\n')}\n`);
        }

        const delta: Partial<typeof State.State> = {
          rearrangeOutputs: newOutputs,
          globalStep:       startStep + step.length - 1,
        };
        if (lastInLoop) delta.loop = loopHere + 1;
        return delta;
      });
    }
  }

  // Final node persists the canonical conversation under a stable key.
  graph.addNode('finalize', async () => {
    writeKey(ctx, 'rearrange:final', readKey(ctx, 'rearrange:conversation'));
    return {};
  });

  // Wire the chain: START → seed → loop1_step1 → ... → finalize → END
  // Cast string node names to `any`-compatible to avoid LangGraph's
  // string-literal type narrowing — the node names are dynamically built.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = graph as unknown as { addEdge: (from: string, to: string) => unknown };
  g.addEdge(START as unknown as string, 'seed');
  g.addEdge('seed', stepNodeNames[0]!);
  for (let i = 0; i < stepNodeNames.length - 1; i++) {
    g.addEdge(stepNodeNames[i]!, stepNodeNames[i + 1]!);
  }
  g.addEdge(stepNodeNames[stepNodeNames.length - 1]!, 'finalize');
  g.addEdge('finalize', END as unknown as string);

  return graph.compile() as unknown as CompiledStateGraph<unknown, unknown>;
}

function describeNeighbours(steps: readonly (readonly string[])[], stepIdx: number): string {
  const parts: string[] = [];
  if (stepIdx > 0) parts.push(`Agents ahead (just ran): ${steps[stepIdx - 1]!.join(', ')}`);
  if (stepIdx < steps.length - 1) parts.push(`Agents behind (will run after this step): ${steps[stepIdx + 1]!.join(', ')}`);
  return parts.length === 0 ? '(no neighbours)' : parts.join(' | ');
}

registerFactory('agent-rearrange', buildAgentRearrange as never);
