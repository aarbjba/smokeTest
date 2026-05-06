/**
 * LangGraph subgraph factory for the `hierarchical` topology.
 *
 * Mirrors the native handler in `swarm-topology/hierarchical.ts`:
 * one Director (role contains "director") plans a JSON SwarmSpec, the
 * named Workers run in parallel, the Director re-evaluates and either
 * loops or terminates with a verdict. Repeats up to
 * `topologyOptions.maxDirectorLoops` (default 3) iterations.
 *
 * Conventional blackboard keys (parity with native handler):
 *   - director:plan          (JSON: { plan, orders[] })
 *   - worker:<id>:result     (one per worker per loop)
 *   - director:verdict       (JSON: { continue, feedback })
 *
 * Loop semantics:
 *   The graph cannot be statically unrolled (loop count is bounded but the
 *   verdict can early-exit). Express the loop with a single conditional
 *   edge from `evaluate` back to `plan` until either:
 *     1. the parsed verdict has `continue: false`
 *     2. the loop counter reaches `maxDirectorLoops`
 *     3. parsing fails (loud abort, mirrors native special-general split)
 *
 * Inline `coordToNode` wrapper — see TODO in `debate-with-judge.ts`.
 *
 * Registration: side-effect import from `subgraph-factories/index.ts`
 * (T3.1 owns that file).
 */
import { Annotation, StateGraph, START, END, type CompiledStateGraph } from '@langchain/langgraph';
import { RunnableLambda } from '@langchain/core/runnables';
import type { SwarmConfig, AgentCoordinatorConfig } from '../../../swarm-schemas.js';
import { agentLeaves } from '../../../swarm-schemas.js';
import { spawnCoordinator, runCoordinatorsInParallel, type RunContext } from '../../swarm-runtime.js';
import { registerFactory } from './index.js';

// ─── State shape ────────────────────────────────────────────────────────────

const HierarchicalState = Annotation.Root({
  goal: Annotation<string>({
    reducer: (_p, n) => n,
    default: () => '',
  }),
  blackboard: Annotation<Record<string, string>>({
    reducer: (prev, next) => ({ ...prev, ...next }),
    default: () => ({}),
  }),
  terminated: Annotation<string[]>({
    reducer: (prev, next) => [...prev, ...next],
    default: () => [],
  }),
  /** Last director plan text, for downstream visibility. */
  directorPlan: Annotation<string>({
    reducer: (_p, n) => n,
    default: () => '',
  }),
  /** Per-worker result text from the most recent loop. */
  workerResults: Annotation<Record<string, string>>({
    reducer: (prev, next) => ({ ...prev, ...next }),
    default: () => ({}),
  }),
  /** Latest director verdict text (the JSON blob from the blackboard). */
  directorVerdict: Annotation<string>({
    reducer: (_p, n) => n,
    default: () => '',
  }),
  /** Current loop counter (1-based). Driven by the loop nodes. */
  loop: Annotation<number>({
    reducer: (_p, n) => n,
    default: () => 0,
  }),
});

type HierarchicalStateType = typeof HierarchicalState.State;

// ─── Role resolution ────────────────────────────────────────────────────────

interface HierarchicalRoles { director: AgentCoordinatorConfig; workers: AgentCoordinatorConfig[]; }

function resolveRoles(coords: AgentCoordinatorConfig[]): HierarchicalRoles {
  const directors = coords.filter(c => c.role.toLowerCase().includes('director'));
  if (directors.length !== 1) {
    throw new Error('hierarchical requires exactly one coordinator with role containing "director"');
  }
  const director = directors[0]!;
  const workers = coords.filter(c => c.id !== director.id);
  if (workers.length < 1) {
    throw new Error('hierarchical requires at least one worker coordinator');
  }
  return { director, workers };
}

// ─── Blackboard helpers ─────────────────────────────────────────────────────

function readBlackboard(ctx: RunContext, key: string): string {
  try {
    const row = ctx.runDb
      .prepare('SELECT value FROM blackboard WHERE key = ? AND is_current = 1')
      .get(key) as { value: string } | undefined;
    return row?.value ?? '';
  } catch {
    return '';
  }
}

interface SwarmSpec { plan: string; orders: Array<{ agent_name: string; task: string }>; }
interface DirectorVerdict { continue: boolean; feedback: string; }

function stripFence(raw: string): string {
  const m = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  return m ? m[1]! : raw;
}

function parseSpec(raw: string): SwarmSpec | null {
  const cleaned = stripFence(raw).trim();
  if (!cleaned) return null;
  try {
    const obj = JSON.parse(cleaned) as Record<string, unknown>;
    if (typeof obj['plan'] !== 'string' || !Array.isArray(obj['orders'])) return null;
    const orders: SwarmSpec['orders'] = [];
    for (const o of obj['orders'] as unknown[]) {
      if (!o || typeof o !== 'object') return null;
      const r = o as Record<string, unknown>;
      if (typeof r['agent_name'] !== 'string' || typeof r['task'] !== 'string') return null;
      orders.push({ agent_name: r['agent_name'], task: r['task'] });
    }
    return { plan: obj['plan'], orders };
  } catch { return null; }
}

function parseVerdict(raw: string): DirectorVerdict | null {
  const cleaned = stripFence(raw).trim();
  if (!cleaned) return null;
  try {
    const obj = JSON.parse(cleaned) as Record<string, unknown>;
    if (typeof obj['continue'] !== 'boolean' || typeof obj['feedback'] !== 'string') return null;
    return { continue: obj['continue'], feedback: obj['feedback'] };
  } catch { return null; }
}

// ─── Factory ────────────────────────────────────────────────────────────────

export function buildHierarchical(
  config: SwarmConfig,
  ctx: RunContext,
  _depth: number,
): CompiledStateGraph<HierarchicalStateType, Partial<HierarchicalStateType>, string> {
  const roles    = resolveRoles(agentLeaves(config.coordinators));
  const maxLoops = config.topologyOptions?.maxDirectorLoops ?? 3;

  const graph = new StateGraph(HierarchicalState);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g: any = graph;

  // ── Plan node: director writes director:plan, we project it to state ─────
  const planNode = RunnableLambda.from(async (state: HierarchicalStateType): Promise<Partial<HierarchicalStateType>> => {
    if (ctx.abort.signal.aborted) return { terminated: [roles.director.id] };
    const nextLoop = (state.loop ?? 0) + 1;
    await spawnCoordinator(roles.director, ctx, {
      loop:           String(nextLoop),
      max_loops:      String(maxLoops),
      worker_roster:  roles.workers.map(w => `- ${w.id} (${w.role || 'worker'})`).join('\n'),
      prior_history:  state.directorVerdict || '(no prior loops)',
      plan_key:       'director:plan',
      max_turns_hint: String(roles.director.maxTurns ?? 12),
    });
    return {
      loop:         nextLoop,
      directorPlan: readBlackboard(ctx, 'director:plan'),
    };
  });

  // ── Workers node: parse plan, run named workers in parallel ──────────────
  const workersNode = RunnableLambda.from(async (state: HierarchicalStateType): Promise<Partial<HierarchicalStateType>> => {
    if (ctx.abort.signal.aborted) return { terminated: ['workers'] };
    const spec = parseSpec(state.directorPlan);
    if (!spec) {
      // Loud failure: write a synthetic verdict so the conditional edge
      // routes us to END instead of looping forever on a malformed plan.
      return { directorVerdict: JSON.stringify({ continue: false, feedback: 'malformed director:plan JSON' }) };
    }
    const workersById = new Map(roles.workers.map(w => [w.id, w] as const));
    const ordersByWorker = new Map<string, string[]>();
    for (const order of spec.orders) {
      if (!workersById.has(order.agent_name)) continue;
      const list = ordersByWorker.get(order.agent_name) ?? [];
      list.push(order.task);
      ordersByWorker.set(order.agent_name, list);
    }
    if (ordersByWorker.size === 0) {
      return { directorVerdict: JSON.stringify({ continue: false, feedback: 'no orders reference a known worker id' }) };
    }
    await runCoordinatorsInParallel(
      Array.from(ordersByWorker.entries()).map(([id, tasks]) => () => {
        const worker = workersById.get(id)!;
        const assignment = tasks.length === 1 ? tasks[0]! : tasks.map((t, i) => `${i + 1}. ${t}`).join('\n');
        return spawnCoordinator(worker, ctx, {
          loop:           String(state.loop),
          max_loops:      String(maxLoops),
          assignment,
          result_key:     `worker:${id}:result`,
          max_turns_hint: String(worker.maxTurns ?? 8),
        });
      }),
    );
    const updated: Record<string, string> = {};
    for (const id of ordersByWorker.keys()) {
      updated[id] = readBlackboard(ctx, `worker:${id}:result`);
    }
    return { workerResults: updated };
  });

  // ── Evaluate node: director reads results, writes verdict ────────────────
  const evaluateNode = RunnableLambda.from(async (state: HierarchicalStateType): Promise<Partial<HierarchicalStateType>> => {
    // If workers node already short-circuited the verdict, skip the spawn.
    if (state.directorVerdict) return {};
    if (ctx.abort.signal.aborted) return { terminated: [roles.director.id] };
    const summary = Object.entries(state.workerResults || {})
      .map(([id, out]) => `## ${id}:\n${out || '(no output)'}`)
      .join('\n\n') || '(no worker outputs this loop)';
    await spawnCoordinator(roles.director, ctx, {
      loop:            String(state.loop),
      max_loops:       String(maxLoops),
      loops_remaining: String(maxLoops - state.loop),
      worker_results:  summary,
      verdict_key:     'director:verdict',
      max_turns_hint:  String(roles.director.maxTurns ?? 8),
    });
    return { directorVerdict: readBlackboard(ctx, 'director:verdict') };
  });

  g.addNode('plan',     planNode);
  g.addNode('workers',  workersNode);
  g.addNode('evaluate', evaluateNode);

  g.addEdge(START, 'plan');
  g.addEdge('plan', 'workers');
  g.addEdge('workers', 'evaluate');

  // Conditional: loop back to plan unless verdict says stop or we hit cap.
  g.addConditionalEdges('evaluate', (state: HierarchicalStateType): string => {
    if (state.loop >= maxLoops) return 'end';
    const verdict = parseVerdict(state.directorVerdict);
    if (!verdict) return 'end';                     // malformed → abort
    if (verdict.continue === false) return 'end';
    return 'continue';
  }, {
    continue: 'plan',
    end:      END,
  });

  return graph.compile() as CompiledStateGraph<HierarchicalStateType, Partial<HierarchicalStateType>, string>;
}


registerFactory('hierarchical', buildHierarchical as never);
