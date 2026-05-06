/**
 * LangGraph subgraph factory for the heavy-swarm topology.
 *
 * Mirrors the native handler in
 * apps/api/src/services/swarm-topology/heavy-swarm.ts:
 *
 *   - Resolves the captain (role contains "captain"|"question"), the
 *     synthesis agent (role contains "synthesis"), and the remaining
 *     coordinators as specialists. Same role-resolution rules as native.
 *   - Each loop expands to three LangGraph nodes:
 *       captain  → spawns the captain, parses the JSON questions block from
 *                  blackboard 'heavy:questions', stages per-specialist
 *                  questions under 'heavy:question:<id>'
 *       answer   → spawns the addressed specialists in parallel; each
 *                  writes to 'heavy:answer:<id>'
 *       synth    → spawns the synthesis agent, which writes the executive
 *                  report to 'heavy:final_report'
 *   - heavyLoops re-runs the chain; each subsequent loop sees the prior
 *     synthesis as context (priorSynthesis state channel).
 *
 * Convention deviation from native: the native handler uses key prefix
 * "heavy:result:<id>" for specialist outputs; T3.3 says use
 * "heavy:answer:<id>". We honour the T3.3 convention here. Both prefixes
 * coexist on the same blackboard table without collision.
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

interface HeavyRoles {
  captain:     AgentCoordinatorConfig;
  specialists: AgentCoordinatorConfig[];
  synthesis:   AgentCoordinatorConfig;
}

function findOnlyRole(coords: AgentCoordinatorConfig[], needles: string[]): AgentCoordinatorConfig[] {
  return coords.filter(c => needles.some(n => c.role.toLowerCase().includes(n)));
}

function resolveHeavyRoles(coords: AgentCoordinatorConfig[]): HeavyRoles | null {
  const captains = findOnlyRole(coords, ['captain', 'question']);
  if (captains.length !== 1) return null;
  const captain = captains[0]!;
  const synths = findOnlyRole(coords, ['synthesis']);
  if (synths.length !== 1) return null;
  const synthesis = synths[0]!;
  if (synthesis.id === captain.id) return null;
  const specialists = coords.filter(c => c.id !== captain.id && c.id !== synthesis.id);
  if (specialists.length < 1) return null;
  return { captain, specialists, synthesis };
}

// ─── Blackboard helpers ────────────────────────────────────────────────────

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

function stripFence(raw: string): string {
  const m = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  return m ? m[1]! : raw;
}

interface CaptainQuestions { questions: Record<string, string> }

/** Parse the captain's JSON; only specialist ids in `knownIds` survive. */
function parseCaptainQuestions(raw: string, knownIds: ReadonlySet<string>): CaptainQuestions | null {
  const cleaned = stripFence(raw).trim();
  if (!cleaned) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(cleaned); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const qBlock = (parsed as Record<string, unknown>)['questions'];
  if (!qBlock || typeof qBlock !== 'object') return null;
  const validQuestions: Record<string, string> = {};
  for (const [id, q] of Object.entries(qBlock as Record<string, unknown>)) {
    if (knownIds.has(id) && typeof q === 'string' && q.trim()) {
      validQuestions[id] = q.trim();
    }
  }
  return { questions: validQuestions };
}

// ─── Factory ───────────────────────────────────────────────────────────────

export function buildHeavySwarm(
  config: SwarmConfig,
  ctx:    RunContext,
  _depth: number,
): CompiledStateGraph<unknown, unknown> {
  const roles = resolveHeavyRoles(agentLeaves(config.coordinators));
  if (!roles) {
    throw new Error('heavy-swarm: needs exactly one captain (role contains "captain"|"question"), exactly one synthesis (role contains "synthesis"), and >=1 specialist');
  }
  const totalLoops = config.topologyOptions?.heavyLoops ?? 1;

  const knownSpecialistIds = new Set(roles.specialists.map(s => s.id));
  const specialistRoster = roles.specialists
    .map(s => `- ${s.id} (${s.role || 'specialist'})`)
    .join('\n');

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const State = Annotation.Root({
    ...(BASE_STATE as any),
    /** Per-loop captain JSON parsed into id → question map (last loop wins). */
    captainQuestions: Annotation<Record<string, string>>({
      reducer: (_old, next) => next,
      default: () => ({}),
    }),
    /** Per-loop specialist answers (id → answer text). Last loop wins. */
    specialistAnswers: Annotation<Record<string, string>>({
      reducer: (_old, next) => next,
      default: () => ({}),
    }),
    /** Final synthesis report from the latest loop. */
    synthesisReport: Annotation<string>({
      reducer: (_old, next) => next,
      default: () => '',
    }),
  });

  const graph = new StateGraph(State);

  // Build three nodes per loop: captain_<n>, answer_<n>, synth_<n>.
  const phaseNodes: string[] = [];
  for (let loop = 1; loop <= totalLoops; loop++) {
    const captainName = `captain_${loop}`;
    const answerName  = `answer_${loop}`;
    const synthName   = `synth_${loop}`;
    phaseNodes.push(captainName, answerName, synthName);
    const loopHere = loop;

    graph.addNode(captainName, async (s: typeof State.State) => {
      if (ctx.abort.signal.aborted) return {};
      emitTopologyEvent(ctx, 'topology:phase_change', {
        topology: 'heavy-swarm',
        loop:     loopHere,
        totalLoops,
        phase:    'questions',
      });
      await spawnCoordinator(roles.captain, ctx, {
        loop:               String(loopHere),
        total_loops:        String(totalLoops),
        specialist_roster:  specialistRoster,
        prior_synthesis:    s.synthesisReport || '(no prior loops)',
        max_turns_hint:     String(roles.captain.maxTurns ?? 10),
      });
      if (ctx.abort.signal.aborted) return {};

      const raw    = readKey(ctx, 'heavy:questions');
      const parsed = parseCaptainQuestions(raw, knownSpecialistIds);
      if (!parsed || Object.keys(parsed.questions).length === 0) {
        emitTopologyEvent(ctx, 'coordinator:error', {
          agentId:    roles.captain.id,
          message:    `heavy-swarm: failed to parse captain questions JSON on loop ${loopHere}`,
          rawExcerpt: raw.slice(0, 500),
        });
        return { captainQuestions: {} };
      }

      // Stage per-specialist questions under T3.3 convention key.
      for (const [id, q] of Object.entries(parsed.questions)) {
        writeKey(ctx, `heavy:question:${id}`, q);
        // Also clear any stale answer from a prior loop for these ids.
        writeKey(ctx, `heavy:answer:${id}`, '');
      }
      return { captainQuestions: parsed.questions };
    });

    graph.addNode(answerName, async (s: typeof State.State) => {
      if (ctx.abort.signal.aborted) return {};
      const addressedIds = Object.keys(s.captainQuestions ?? {});
      if (addressedIds.length === 0) return { specialistAnswers: {} };

      emitTopologyEvent(ctx, 'topology:phase_change', {
        topology:        'heavy-swarm',
        loop:            loopHere,
        totalLoops,
        phase:           'specialists',
        specialistCount: addressedIds.length,
      });

      const addressed = roles.specialists.filter(sp => addressedIds.includes(sp.id));
      await runCoordinatorsInParallel(
        addressed.map(sp => () => spawnCoordinator(sp, ctx, {
          loop:                String(loopHere),
          total_loops:         String(totalLoops),
          specialist_question: s.captainQuestions[sp.id]!,
          result_key:          `heavy:answer:${sp.id}`,
          max_turns_hint:      String(sp.maxTurns ?? 10),
        })),
      );
      if (ctx.abort.signal.aborted) return {};

      const answers: Record<string, string> = {};
      for (const sp of addressed) {
        const a = readKey(ctx, `heavy:answer:${sp.id}`);
        if (a) answers[sp.id] = a;
      }
      return { specialistAnswers: answers };
    });

    graph.addNode(synthName, async (s: typeof State.State) => {
      if (ctx.abort.signal.aborted) return {};

      const blocks: string[] = [];
      for (const sp of roles.specialists) {
        const ans = s.specialistAnswers?.[sp.id];
        if (ans) blocks.push(`## ${sp.id} (${sp.role || 'specialist'}):\n${ans}`);
      }
      const specialistResults = blocks.join('\n\n') || '(no specialist outputs were produced)';

      emitTopologyEvent(ctx, 'topology:phase_change', {
        topology: 'heavy-swarm',
        loop:     loopHere,
        totalLoops,
        phase:    'synthesis',
      });

      await spawnCoordinator(roles.synthesis, ctx, {
        loop:                String(loopHere),
        total_loops:         String(totalLoops),
        captain_questions:   JSON.stringify(s.captainQuestions ?? {}, null, 2),
        specialist_results:  specialistResults,
        prior_synthesis:     s.synthesisReport || '(no prior loops)',
        max_turns_hint:      String(roles.synthesis.maxTurns ?? 14),
      });
      if (ctx.abort.signal.aborted) return {};

      return { synthesisReport: readKey(ctx, 'heavy:final_report'), loop: loopHere + 1 };
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = graph as unknown as { addEdge: (from: string, to: string) => unknown };
  g.addEdge(START as unknown as string, phaseNodes[0]!);
  for (let i = 0; i < phaseNodes.length - 1; i++) {
    g.addEdge(phaseNodes[i]!, phaseNodes[i + 1]!);
  }
  g.addEdge(phaseNodes[phaseNodes.length - 1]!, END as unknown as string);

  return graph.compile() as unknown as CompiledStateGraph<unknown, unknown>;
}

registerFactory('heavy-swarm', buildHeavySwarm as never);
