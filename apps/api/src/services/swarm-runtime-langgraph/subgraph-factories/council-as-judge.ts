/**
 * LangGraph subgraph factory for the `council-as-judge` topology.
 *
 * Mirrors the native handler in `swarm-topology/council-as-judge.ts`:
 * N parallel dimension-judges (any coordinator whose role does NOT
 * contain "aggregator") + exactly one aggregator (role contains
 * "aggregator"). Quality-gate pattern.
 *
 * Conventional blackboard keys (parity with native handler):
 *   - council:judgment:<id>   (one per judge)
 *   - council:final_report    (single, written by aggregator)
 *
 * Topology shape:
 *
 *     START ──┬─→ judge_1 ─┐
 *             ├─→ judge_2 ─┤
 *             │   …         ├─→ aggregate ─→ END
 *             └─→ judge_N ─┘
 *
 * The fan-out works because LangGraph schedules nodes in parallel when
 * multiple `addEdge(from, to)` calls share the same `from`. The implicit
 * barrier before `aggregate` is created by adding an edge from every
 * judge node into `aggregate`.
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
import { spawnCoordinator, type RunContext } from '../../swarm-runtime.js';
import { registerFactory } from './index.js';

// ─── State shape ────────────────────────────────────────────────────────────

const CouncilState = Annotation.Root({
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
  /** Per-judge rationale text, keyed by coordinator id. */
  judgments: Annotation<Record<string, string>>({
    reducer: (prev, next) => ({ ...prev, ...next }),
    default: () => ({}),
  }),
});

type CouncilStateType = typeof CouncilState.State;

// ─── Inline coord-as-node wrapper (TODO: replace with shared T2.2 helper) ───

function coordToNode(
  coord: AgentCoordinatorConfig,
  ctx: RunContext,
  _depth: number,
  buildVars: (state: CouncilStateType) => Record<string, string>,
  postProject?: (state: CouncilStateType) => Partial<CouncilStateType>,
) {
  return RunnableLambda.from(async (state: CouncilStateType): Promise<Partial<CouncilStateType>> => {
    if (ctx.abort.signal.aborted) {
      return { terminated: [coord.id] };
    }
    await spawnCoordinator(coord, ctx, buildVars(state));
    return postProject ? postProject(state) : {};
  });
}

// ─── Role resolution ────────────────────────────────────────────────────────

interface CouncilRoles { judges: AgentCoordinatorConfig[]; aggregator: AgentCoordinatorConfig; }

function resolveRoles(coords: AgentCoordinatorConfig[]): CouncilRoles {
  const aggregators = coords.filter(c => c.role.toLowerCase().includes('aggregator'));
  if (aggregators.length !== 1) {
    throw new Error('council-as-judge requires exactly one coordinator with role containing "aggregator"');
  }
  const aggregator = aggregators[0]!;
  const judges = coords.filter(c => c.id !== aggregator.id);
  if (judges.length < 1) {
    throw new Error('council-as-judge requires at least one judge coordinator');
  }
  return { judges, aggregator };
}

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

const judgmentKey = (id: string): string => `council:judgment:${id}`;

// ─── Factory ────────────────────────────────────────────────────────────────

export function buildCouncilAsJudge(
  config: SwarmConfig,
  ctx: RunContext,
  depth: number,
): CompiledStateGraph<CouncilStateType, Partial<CouncilStateType>, string> {
  const roles = resolveRoles(agentLeaves(config.coordinators));
  const graph = new StateGraph(CouncilState);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g: any = graph;

  // Judge nodes — fan out from START in parallel.
  for (const judge of roles.judges) {
    const node = coordToNode(
      judge,
      ctx,
      depth,
      _state => ({
        dimension_label: judge.role || 'general-quality',
        judgment_key:    judgmentKey(judge.id),
        max_turns_hint:  String(judge.maxTurns ?? 8),
      }),
      _state => ({
        judgments: { [judge.id]: readBlackboard(ctx, judgmentKey(judge.id)) },
      }),
    );
    // LangGraph reserves ':' in node names — use underscore separator.
    g.addNode(`judge_${judge.id}`, node);
    g.addEdge(START, `judge_${judge.id}`);
  }

  // Aggregator node. Reads each judgment from the blackboard at run time
  // (NOT from state) so the rationales block always reflects the latest
  // versioned write — same source-of-truth rule as the native handler.
  const aggregateNode = RunnableLambda.from(async (_s: CouncilStateType): Promise<Partial<CouncilStateType>> => {
    if (ctx.abort.signal.aborted) {
      return { terminated: [roles.aggregator.id] };
    }
    const blocks: string[] = [];
    for (const judge of roles.judges) {
      const text = readBlackboard(ctx, judgmentKey(judge.id));
      const label = judge.role || judge.id;
      blocks.push(`--- ${label.toUpperCase()} ANALYSIS (${judge.id}) ---\n${text || '(no judgment produced)'}`);
    }
    await spawnCoordinator(roles.aggregator, ctx, {
      rationales_block: blocks.join('\n\n') || '(no judge rationales were produced)',
      max_turns_hint:   String(roles.aggregator.maxTurns ?? 12),
    });
    return {};
  });

  g.addNode('aggregate', aggregateNode);
  for (const judge of roles.judges) {
    g.addEdge(`judge_${judge.id}`, 'aggregate');
  }
  g.addEdge('aggregate', END);

  return graph.compile() as CompiledStateGraph<CouncilStateType, Partial<CouncilStateType>, string>;
}

registerFactory('council-as-judge', buildCouncilAsJudge as never);
