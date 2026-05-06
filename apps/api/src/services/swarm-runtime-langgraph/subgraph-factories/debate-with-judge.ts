/**
 * LangGraph subgraph factory for the `debate-with-judge` topology.
 *
 * Mirrors the native handler in `swarm-topology/debate-with-judge.ts`:
 * three coordinators matched by case-insensitive role substring
 * 'pro' / 'con' / 'judge', N sequential rounds. Per round: pro → con →
 * judge. The judge writes a synthesis that seeds the next round's topic.
 *
 * Conventional blackboard keys (read by callers / parity with native run):
 *   - debate:round_<n>:pro
 *   - debate:round_<n>:con
 *   - debate:round_<n>:judge
 *   - debate:current_topic   (judge synthesis seeds the next round)
 *
 * The `coord-as-node` wrapper is intentionally inlined as a tiny helper
 * (TODO: replace with the shared `coordinatorToNode` from T2.2 once that
 * module lands). Keeping it inline here avoids a hard dependency on the
 * registry / wrapper modules that other Wave-3 tasks own and lets this
 * factory compile in isolation.
 *
 * Registration: `registerFactory('debate-with-judge', buildDebateWithJudge)`
 * is performed via side-effect import from `subgraph-factories/index.ts`
 * (owned by T3.1). This file does not touch that registry directly.
 */
import { Annotation, StateGraph, START, END, type CompiledStateGraph } from '@langchain/langgraph';
import { RunnableLambda } from '@langchain/core/runnables';
import type { SwarmConfig, CoordinatorConfig, AgentCoordinatorConfig } from '../../../swarm-schemas.js';
import { agentLeaves } from '../../../swarm-schemas.js';
import { spawnCoordinator, type RunContext } from '../../swarm-runtime.js';
import { registerFactory } from './index.js';

// ─── State shape ────────────────────────────────────────────────────────────
//
// Shared `BASE_STATE` slice (goal + blackboard surface mirror) plus a
// debate-specific `debateRounds` log of per-round contributions. The
// blackboard remains the source of truth — these channels are an in-memory
// projection so downstream nodes do not have to re-query SQLite for the
// last few writes within a single subgraph run.
//
// TODO(T2.1): factor `goal`, `blackboard`, `terminated` into a shared
// `BASE_STATE` annotation and spread it into every factory. Inlined here
// to keep this file independent until that lands.

const DebateState = Annotation.Root({
  goal: Annotation<string>({
    reducer: (_prev, next) => next,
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
  // Debate-specific: per-round Pro/Con/Judge log.
  debateRounds: Annotation<Array<{ pro: string; con: string; judge: string }>>({
    reducer: (prev, next) => [...prev, ...next],
    default: () => [],
  }),
});

type DebateStateType = typeof DebateState.State;

// ─── Coordinator → node wrapper (inlined, see TODO above) ───────────────────

/**
 * Wrap one coordinator spawn as a `RunnableLambda` so it can sit on a
 * LangGraph node. The lambda takes the current state, runs the spawn
 * with extra template variables, then returns a partial state update
 * (caller decides what to project from the blackboard back into state).
 *
 * The blackboard write happens inside the Claude-CLI subprocess via the
 * MCP `write_blackboard` tool — there is nothing for us to do here.
 */
function coordToNode(
  coord: AgentCoordinatorConfig,
  ctx: RunContext,
  _depth: number,
  buildVars: (state: DebateStateType) => Record<string, string>,
) {
  return RunnableLambda.from(async (state: DebateStateType): Promise<Partial<DebateStateType>> => {
    if (ctx.abort.signal.aborted) {
      return { terminated: [coord.id] };
    }
    const extraVars = buildVars(state);
    await spawnCoordinator(coord, ctx, extraVars);
    return {};
  });
}

// ─── Role resolution (mirrors native handler) ───────────────────────────────

interface DebateRoles { pro: AgentCoordinatorConfig; con: AgentCoordinatorConfig; judge: AgentCoordinatorConfig; }

function findByRole(coords: AgentCoordinatorConfig[], needle: string): AgentCoordinatorConfig | null {
  const n = needle.toLowerCase();
  return coords.find(c => c.role.toLowerCase().includes(n)) ?? null;
}

function resolveRoles(coords: AgentCoordinatorConfig[]): DebateRoles {
  const pro   = findByRole(coords, 'pro');
  const con   = findByRole(coords, 'con');
  const judge = findByRole(coords, 'judge');
  if (!pro || !con || !judge) {
    throw new Error('debate-with-judge requires coordinators whose role contains "pro", "con", and "judge"');
  }
  if (pro.id === con.id || pro.id === judge.id || con.id === judge.id) {
    throw new Error('debate-with-judge needs three distinct coordinators');
  }
  return { pro, con, judge };
}

// ─── Blackboard read helper (used to project results into state) ────────────

function readBlackboard(ctx: RunContext, key: string): string {
  try {
    const row = ctx.runDb
      .prepare('SELECT value FROM blackboard WHERE key = ? AND is_current = 1')
      .get(key) as { value: string } | undefined;
    return row?.value ?? '';
  } catch {
    // The smoke test passes a stub ctx without a real runDb; tolerate that.
    return '';
  }
}

// ─── Factory ────────────────────────────────────────────────────────────────

/**
 * Build a CompiledStateGraph that runs Pro → Con → Judge for `debateRounds`
 * iterations. The graph is linear within a round; rounds chain sequentially.
 * Round count is read from `config.topologyOptions.debateRounds` (default 3).
 */
export function buildDebateWithJudge(
  config: SwarmConfig,
  ctx: RunContext,
  depth: number,
): CompiledStateGraph<DebateStateType, Partial<DebateStateType>, string> {
  const rounds = config.topologyOptions?.debateRounds ?? 3;
  const roles  = resolveRoles(agentLeaves(config.coordinators));

  const graph = new StateGraph(DebateState);

  // Build one node per (round, speaker). Naming `round_<n>:<speaker>` so the
  // graph topology is self-documenting in dev tools / streaming output.
  for (let round = 1; round <= rounds; round++) {
    const isFinal = round === rounds;

    const proNode   = coordToNode(roles.pro,   ctx, depth, _state => buildSpeakerVars(ctx, round, rounds, isFinal, 'pro'));
    const conNode   = coordToNode(roles.con,   ctx, depth, _state => buildSpeakerVars(ctx, round, rounds, isFinal, 'con'));
    const judgeNode = coordToNode(roles.judge, ctx, depth, _state => buildSpeakerVars(ctx, round, rounds, isFinal, 'judge'));

    // After judge runs, project the round's outputs into state for downstream
    // visibility. Reads use conventional `debate:round_<n>:<speaker>` keys.
    const projectNode = RunnableLambda.from(async (_s: DebateStateType): Promise<Partial<DebateStateType>> => {
      const pro   = readBlackboard(ctx, `debate:round_${round}:pro`);
      const con   = readBlackboard(ctx, `debate:round_${round}:con`);
      const judge = readBlackboard(ctx, `debate:round_${round}:judge`);
      return { debateRounds: [{ pro, con, judge }] };
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g: any = graph;
    g.addNode(`round_${round}_pro`,     proNode);
    g.addNode(`round_${round}_con`,     conNode);
    g.addNode(`round_${round}_judge`,   judgeNode);
    g.addNode(`round_${round}_project`, projectNode);
  }

  // Wire edges: START → r1_pro → r1_con → r1_judge → r1_project → r2_pro → …
  // (LangGraph reserves ':' in node names — underscore separator is required.)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g: any = graph;
  g.addEdge(START, 'round_1_pro');
  for (let round = 1; round <= rounds; round++) {
    g.addEdge(`round_${round}_pro`,   `round_${round}_con`);
    g.addEdge(`round_${round}_con`,   `round_${round}_judge`);
    g.addEdge(`round_${round}_judge`, `round_${round}_project`);
    if (round < rounds) {
      g.addEdge(`round_${round}_project`, `round_${round + 1}_pro`);
    } else {
      g.addEdge(`round_${round}_project`, END);
    }
  }

  return graph.compile() as CompiledStateGraph<DebateStateType, Partial<DebateStateType>, string>;
}

function buildSpeakerVars(
  ctx: RunContext,
  round: number,
  totalRounds: number,
  isFinalRound: boolean,
  speaker: 'pro' | 'con' | 'judge',
): Record<string, string> {
  // Same template surface as the native handler so user-supplied prompts
  // continue to work. The conventional per-round keys are documented in
  // the file header — coordinators are expected to write to them.
  const currentTopic = readBlackboard(ctx, 'debate:current_topic');
  const priorTurn    = readBlackboard(ctx, 'debate:history');
  return {
    round:           String(round),
    total_rounds:    String(totalRounds),
    is_final_round:  isFinalRound ? 'true' : 'false',
    speaker,
    current_topic:   currentTopic,
    prior_turn:      priorTurn || '(no prior turns yet)',
    contribution_key: `debate:round_${round}:${speaker}`,
    max_turns_hint:  '8',
  };
}


registerFactory('debate-with-judge', buildDebateWithJudge as never);
