/**
 * LangGraph subgraph factory for the planner-worker topology.
 *
 * CRITICAL: shares the same per-run `swarm_tasks` SQLite table as the native
 * handler (apps/api/src/services/swarm-topology/planner-worker.ts). Workers
 * are real Claude-CLI subprocesses spawned via spawnCoordinator, and they
 * call the publish_tasks / claim_task / complete_task / fail_task MCP tools
 * exposed by apps/mcp/src/swarm-server.ts. That MCP server runs against the
 * very same run-DB handle (DB_PATH is wired in by buildSwarmMcpConfigFile),
 * so the queue, optimistic-locking version field, dependency-readiness
 * check, and atomic claim-transaction all keep working unchanged.
 *
 * That means this factory does NOT replicate any of the queue SQL — the
 * "task-queue helpers" the T3.3 spec mentions are owned by the MCP server
 * and reached transparently. The factory's only direct DB touches are:
 *   - reading swarm_tasks for the judge's task_report and for the
 *     taskQueueState visibility channel
 *   - the same DELETE-from-swarm_tasks pruning between cycles that the
 *     native handler's prepareNextCycle does (mirrors the kyegomez
 *     reference _prepare_next_cycle behaviour: needs_fresh_start wipes
 *     all rows, otherwise only non-terminal rows are dropped)
 *
 * Per-cycle node layout:
 *   plan_<n>   → planner (publishes task DAG via publish_tasks MCP tool)
 *   work_<n>   → workers in parallel (each loops claim → execute → complete
 *                /fail through MCP until claim_task returns null)
 *   judge_<n>  → optional judge; parses verdict JSON; updates taskQueueState
 *
 * Multi-cycle iteration:
 *   - Requires a judge (the native validator already enforces this; the
 *     factory throws if missing).
 *   - The router after each judge node decides END vs the next cycle's
 *     plan node based on `is_complete` and a remaining-cycles check. With
 *     no judge the chain is single-cycle by construction.
 *   - Loop termination: the LangGraph topology already bounds the work at
 *     plannerWorkerLoops cycles. Within a cycle, workers terminate when
 *     claim_task returns null (no more ready tasks).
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

// ─── Role resolution (mirrors native) ──────────────────────────────────────

interface PlannerWorkerRoles {
  planner: AgentCoordinatorConfig;
  workers: AgentCoordinatorConfig[];
  judge:   AgentCoordinatorConfig | null;
}

function findOnlyRole(coords: AgentCoordinatorConfig[], needle: string): AgentCoordinatorConfig[] {
  const lower = needle.toLowerCase();
  return coords.filter(c => c.role.toLowerCase().includes(lower));
}

function resolveRoles(coords: AgentCoordinatorConfig[]): PlannerWorkerRoles | null {
  const planners = findOnlyRole(coords, 'planner');
  if (planners.length !== 1) return null;
  const planner = planners[0]!;
  const judges = findOnlyRole(coords, 'judge');
  if (judges.length > 1) return null;
  const judge = judges[0] ?? null;
  const workers = coords.filter(c => c.id !== planner.id && (judge === null || c.id !== judge.id));
  if (workers.length < 1) return null;
  return { planner, workers, judge };
}

// ─── Verdict parsing (mirrors native) ──────────────────────────────────────

interface CycleVerdict {
  is_complete:            boolean;
  overall_quality:        number;
  summary:                string;
  gaps:                   string[];
  follow_up_instructions: string;
  needs_fresh_start:      boolean;
}

function stripFence(raw: string): string {
  const m = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  return m ? m[1]! : raw;
}

function parseVerdict(raw: string): CycleVerdict | null {
  const cleaned = stripFence(raw).trim();
  if (!cleaned) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(cleaned); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const o = parsed as Record<string, unknown>;
  if (typeof o['is_complete'] !== 'boolean') return null;
  if (typeof o['overall_quality'] !== 'number') return null;
  if (typeof o['summary'] !== 'string') return null;
  if (typeof o['follow_up_instructions'] !== 'string') return null;
  const gaps = Array.isArray(o['gaps'])
    ? (o['gaps'] as unknown[]).filter((g): g is string => typeof g === 'string')
    : [];
  return {
    is_complete:            o['is_complete'],
    overall_quality:        o['overall_quality'],
    summary:                o['summary'],
    gaps,
    follow_up_instructions: o['follow_up_instructions'],
    needs_fresh_start:      typeof o['needs_fresh_start'] === 'boolean' ? o['needs_fresh_start'] : false,
  };
}

// ─── Direct swarm_tasks reads (visibility + judge report; not queue ops) ──

function readKey(ctx: RunContext, key: string): string {
  const row = ctx.runDb
    .prepare('SELECT value FROM blackboard WHERE key = ? AND is_current = 1')
    .get(key) as { value: string } | undefined;
  return row?.value ?? '';
}

interface TaskRow {
  id:        string;
  title:     string;
  status:    string;
  result:    string | null;
  error_msg: string | null;
}

function renderTaskReport(ctx: RunContext): string {
  const rows = ctx.runDb
    .prepare('SELECT id, title, status, result, error_msg FROM swarm_tasks ORDER BY created_at ASC')
    .all() as TaskRow[];
  if (rows.length === 0) return '(no tasks were published)';
  return rows
    .map(r => `- [${r.status}] ${r.id} — ${r.title}\n    ${r.result ?? r.error_msg ?? '(no result)'}`)
    .join('\n');
}

interface QueueCounts { published: number; completed: number; failed: number }

function countTasks(ctx: RunContext): QueueCounts {
  const row = ctx.runDb.prepare(
    `SELECT
       COUNT(*)                                                AS published,
       SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END)   AS completed,
       SUM(CASE WHEN status = 'failed'    THEN 1 ELSE 0 END)   AS failed
     FROM swarm_tasks`,
  ).get() as { published: number; completed: number | null; failed: number | null };
  return {
    published: row.published ?? 0,
    completed: row.completed ?? 0,
    failed:    row.failed    ?? 0,
  };
}

/**
 * Mirror of the native handler's prepareNextCycle (planner-worker.ts:284).
 * needs_fresh_start wipes everything; otherwise only non-terminal rows go.
 */
function prepareNextCycle(ctx: RunContext, verdict: CycleVerdict): void {
  if (verdict.needs_fresh_start) {
    ctx.runDb.prepare('DELETE FROM swarm_tasks').run();
  } else {
    ctx.runDb.prepare("DELETE FROM swarm_tasks WHERE status NOT IN ('completed', 'failed')").run();
  }
}

function renderPriorVerdict(verdict: CycleVerdict | null, cycle: number): string {
  if (!verdict || cycle === 1) return '(this is cycle 1 — no previous cycle)';
  const gapsList = verdict.gaps.length > 0
    ? verdict.gaps.map(g => `- ${g}`).join('\n')
    : '(judge listed no specific gaps)';
  return [
    `# Previous cycle ${cycle - 1} verdict:`,
    `- Quality score: ${verdict.overall_quality}/10`,
    `- Summary: ${verdict.summary}`,
    `# Gaps the judge identified:`,
    gapsList,
    `# Judge's follow-up instructions:`,
    verdict.follow_up_instructions || '(none)',
    verdict.needs_fresh_start
      ? `\nThe judge requested a fresh start — all prior tasks have been cleared. Plan from scratch.`
      : `\nCompleted tasks from prior cycles remain in the run history; build on them, do not re-do them.`,
  ].join('\n');
}

// ─── Factory ───────────────────────────────────────────────────────────────

export function buildPlannerWorker(
  config: SwarmConfig,
  ctx:    RunContext,
  _depth: number,
): CompiledStateGraph<unknown, unknown> {
  const roles = resolveRoles(agentLeaves(config.coordinators));
  if (!roles) {
    throw new Error('planner-worker: needs exactly one planner (role contains "planner"), at most one judge, and >=1 worker');
  }
  const totalCycles = config.topologyOptions?.plannerWorkerLoops ?? 1;
  if (totalCycles > 1 && !roles.judge) {
    throw new Error(`planner-worker: plannerWorkerLoops=${totalCycles} requires a judge coordinator (role contains "judge")`);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const State = Annotation.Root({
    ...(BASE_STATE as any),
    /** Visibility-only mirror of swarm_tasks counts; the real queue lives in the DB. */
    taskQueueState: Annotation<QueueCounts>({
      reducer: (_old, next) => next,
      default: () => ({ published: 0, completed: 0, failed: 0 }),
    }),
    priorVerdict: Annotation<CycleVerdict | null>({
      reducer: (_old, next) => next,
      default: () => null,
    }),
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const graph = new StateGraph(State as any);

  // Build per-cycle nodes. The chain is constructed up-front for all
  // plannerWorkerLoops; the judge's verdict drives early termination via
  // a conditional edge that points to either END or the next cycle.
  for (let cycle = 1; cycle <= totalCycles; cycle++) {
    const planName  = `plan_${cycle}`;
    const workName  = `work_${cycle}`;
    const judgeName = `judge_${cycle}`;
    const cycleHere = cycle;
    const isFinal   = cycle === totalCycles;

    graph.addNode(planName, async (s: typeof State.State) => {
      if (ctx.abort.signal.aborted) return {};

      // Between-cycle pruning mirrors native handler's prepareNextCycle.
      const priorVerdict = (s as { priorVerdict: CycleVerdict | null }).priorVerdict;
      if (cycleHere > 1 && priorVerdict) {
        prepareNextCycle(ctx, priorVerdict);
      }

      emitTopologyEvent(ctx, 'topology:phase_change', {
        topology: 'planner-worker',
        phase:    'planning',
        cycle:    cycleHere,
        totalCycles,
      });

      await spawnCoordinator(roles.planner, ctx, {
        cycle:                  String(cycleHere),
        total_cycles:           String(totalCycles),
        worker_count:           String(roles.workers.length),
        previous_cycle_context: renderPriorVerdict(priorVerdict, cycleHere),
        max_turns_hint:         String(roles.planner.maxTurns ?? 12),
      });

      return { taskQueueState: countTasks(ctx) };
    });

    graph.addNode(workName, async () => {
      if (ctx.abort.signal.aborted) return {};

      emitTopologyEvent(ctx, 'topology:phase_change', {
        topology:    'planner-worker',
        phase:       'execution',
        cycle:       cycleHere,
        totalCycles,
        workerCount: roles.workers.length,
      });

      // Workers race for tasks via the MCP queue; settled (not all) so a
      // worker that crashed mid-claim doesn't block the rest. The MCP
      // server's claim transaction ensures no double-claim; fail_task is
      // the worker's escape hatch when its coord errors out (it is
      // surfaced in the prompt).
      await runCoordinatorsInParallel(
        roles.workers.map(w => () => spawnCoordinator(w, ctx, {
          cycle:          String(cycleHere),
          total_cycles:   String(totalCycles),
          worker_count:   String(roles.workers.length),
          max_turns_hint: String(w.maxTurns ?? 30),
        })),
      );

      return { taskQueueState: countTasks(ctx) };
    });

    graph.addNode(judgeName, async () => {
      if (!roles.judge || ctx.abort.signal.aborted) return {};

      emitTopologyEvent(ctx, 'topology:phase_change', {
        topology:     'planner-worker',
        phase:        'judgement',
        cycle:        cycleHere,
        totalCycles,
        isFinalCycle: isFinal,
      });

      await spawnCoordinator(roles.judge, ctx, {
        cycle:          String(cycleHere),
        total_cycles:   String(totalCycles),
        is_final_cycle: isFinal ? 'true' : 'false',
        task_report:    renderTaskReport(ctx),
        max_turns_hint: String(roles.judge.maxTurns ?? 8),
      });
      if (ctx.abort.signal.aborted) return {};

      const raw     = readKey(ctx, 'planner_worker:verdict');
      const verdict = parseVerdict(raw);
      if (!verdict) {
        emitTopologyEvent(ctx, 'coordinator:error', {
          agentId:    roles.judge.id,
          message:    `planner-worker: failed to parse cycle ${cycleHere} verdict JSON`,
          rawExcerpt: raw.slice(0, 500),
        });
      }
      return { priorVerdict: verdict, taskQueueState: countTasks(ctx) };
    });
  }

  // ── Wire edges ──
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = graph as unknown as {
    addEdge: (from: string, to: string) => unknown;
    addConditionalEdges: (from: string, router: (s: unknown) => string, mapping: Record<string, string>) => unknown;
  };

  g.addEdge(START as unknown as string, 'plan_1');

  for (let cycle = 1; cycle <= totalCycles; cycle++) {
    const planName  = `plan_${cycle}`;
    const workName  = `work_${cycle}`;
    const judgeName = `judge_${cycle}`;

    g.addEdge(planName, workName);

    if (!roles.judge) {
      // No judge → topology guarantees totalCycles=1; go straight to END.
      g.addEdge(workName, END as unknown as string);
      continue;
    }

    g.addEdge(workName, judgeName);

    if (cycle === totalCycles) {
      g.addEdge(judgeName, END as unknown as string);
    } else {
      const nextPlan = `plan_${cycle + 1}`;
      // Early-break when the verdict says is_complete=true.
      g.addConditionalEdges(
        judgeName,
        (s: unknown) => {
          const v = (s as { priorVerdict: CycleVerdict | null }).priorVerdict;
          return v?.is_complete ? 'done' : 'continue';
        },
        { done: END as unknown as string, continue: nextPlan },
      );
    }
  }

  return graph.compile() as unknown as CompiledStateGraph<unknown, unknown>;
}

registerFactory('planner-worker', buildPlannerWorker as never);
