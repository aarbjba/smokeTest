/**
 * LangGraph subgraph factory for the `groupchat` topology.
 *
 * Mirrors the native handler in `swarm-topology/groupchat.ts`:
 * N agents collaborate over `groupchatLoops` rounds. Per round, a speaker
 * strategy decides who talks: 'round-robin', 'random', or 'random-dynamic'
 * (random first, then follow @mentions). Coordinator IDs are the @mention
 * surface (regex `@([a-z][a-z0-9-]{2,30})`).
 *
 * Conventional blackboard keys (parity with native handler):
 *   - groupchat:conversation                   (canonical history)
 *   - groupchat:contribution_loop_<n>:<id>     (one per turn)
 *
 * The `@mention` → `send_to_peer` MCP routing happens inside the
 * Claude-CLI subprocess via the existing MCP bus path — no special
 * handling is needed here. This factory only owns turn ordering.
 *
 * Strategy selection cannot be expressed as static graph edges (random
 * picks + follow-the-mention flow are runtime decisions). Express the
 * whole loop as ONE node that contains the strategy switch, with the
 * conversation persisted to the blackboard so each spawned coordinator
 * sees the latest history.
 *
 * Inline `coordToNode` wrapper — see TODO in `debate-with-judge.ts`.
 *
 * Registration: side-effect import from `subgraph-factories/index.ts`
 * (T3.1 owns that file).
 */
import { Annotation, StateGraph, START, END, type CompiledStateGraph } from '@langchain/langgraph';
import { RunnableLambda } from '@langchain/core/runnables';
import type {
  SwarmConfig,
  CoordinatorConfig,
  AgentCoordinatorConfig,
  GroupchatSpeakerStrategy,
} from '../../../swarm-schemas.js';
import { agentLeaves } from '../../../swarm-schemas.js';
import { spawnCoordinator, type RunContext } from '../../swarm-runtime.js';
import { registerFactory } from './index.js';

// ─── State shape ────────────────────────────────────────────────────────────

const GroupchatState = Annotation.Root({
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
  /** In-memory conversation log mirror (source of truth: blackboard). */
  conversation: Annotation<string[]>({
    reducer: (prev, next) => [...prev, ...next],
    default: () => [],
  }),
});

type GroupchatStateType = typeof GroupchatState.State;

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

function writeBlackboard(ctx: RunContext, key: string, value: string): void {
  try {
    ctx.runDb.transaction(() => {
      ctx.runDb.prepare('UPDATE blackboard SET is_current = 0 WHERE key = ? AND is_current = 1').run(key);
      const vRow = ctx.runDb
        .prepare('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM blackboard WHERE key = ?')
        .get(key) as { v: number };
      ctx.runDb.prepare(
        'INSERT INTO blackboard (key, value, version, written_by, written_at, is_current) VALUES (?, ?, ?, ?, ?, 1)',
      ).run(key, value, vRow.v, 'swarm', Date.now());
    })();
  } catch {
    // Smoke-test stub ctx without runDb: silently skip.
  }
}

const MENTION_REGEX = /@([a-z][a-z0-9-]{2,30})/gi;

function extractMentions(text: string, knownIds: ReadonlySet<string>): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(MENTION_REGEX)) {
    const id = match[1]!.toLowerCase();
    if (knownIds.has(id) && !seen.has(id)) {
      seen.add(id);
      found.push(id);
    }
  }
  return found;
}

// ─── One-turn helper (used by every strategy) ───────────────────────────────

async function runOneTurn(
  ctx: RunContext,
  coord: AgentCoordinatorConfig,
  loop: number,
  totalLoops: number,
  strategy: GroupchatSpeakerStrategy,
  roster: string,
): Promise<string> {
  const contribKey   = `groupchat:contribution_loop_${loop}:${coord.id}`;
  const conversation = readBlackboard(ctx, 'groupchat:conversation');
  await spawnCoordinator(coord, ctx, {
    loop:                String(loop),
    total_loops:         String(totalLoops),
    strategy,
    peer_roster:         roster,
    conversation_so_far: conversation,
    contribution_key:    contribKey,
    max_turns_hint:      String(coord.maxTurns ?? 8),
  });
  const contribution = readBlackboard(ctx, contribKey);
  if (contribution) {
    const updated = `${conversation}\n## ${coord.id} (${coord.role || 'agent'}):\n${contribution}\n`;
    writeBlackboard(ctx, 'groupchat:conversation', updated);
  }
  return contribution;
}

// ─── Strategy implementations ───────────────────────────────────────────────

async function runRoundRobin(
  ctx: RunContext,
  agents: AgentCoordinatorConfig[],
  loop: number,
  totalLoops: number,
  roster: string,
): Promise<void> {
  const start = (loop - 1) % agents.length;
  for (let i = 0; i < agents.length; i++) {
    if (ctx.abort.signal.aborted) break;
    const coord = agents[(start + i) % agents.length]!;
    await runOneTurn(ctx, coord, loop, totalLoops, 'round-robin', roster);
  }
}

async function runRandom(
  ctx: RunContext,
  agents: AgentCoordinatorConfig[],
  loop: number,
  totalLoops: number,
  roster: string,
): Promise<void> {
  const coord = agents[Math.floor(Math.random() * agents.length)]!;
  await runOneTurn(ctx, coord, loop, totalLoops, 'random', roster);
}

async function runRandomDynamic(
  ctx: RunContext,
  agents: AgentCoordinatorConfig[],
  loop: number,
  totalLoops: number,
  roster: string,
  knownIds: ReadonlySet<string>,
): Promise<void> {
  const cap = agents.length * 3;
  const spoken = new Set<string>();
  const byId = new Map(agents.map(a => [a.id, a] as const));
  let next: AgentCoordinatorConfig | undefined = agents[Math.floor(Math.random() * agents.length)];

  for (let iter = 0; iter < cap && spoken.size < agents.length; iter++) {
    if (ctx.abort.signal.aborted) break;
    if (!next) break;

    let coord: AgentCoordinatorConfig = next as AgentCoordinatorConfig;
    if (spoken.has(coord.id)) {
      const remaining = agents.find(a => !spoken.has(a.id));
      if (!remaining) break;
      coord = remaining;
    }

    const contribution = await runOneTurn(ctx, coord, loop, totalLoops, 'random-dynamic', roster);
    spoken.add(coord.id);

    const mentions = extractMentions(contribution, knownIds).filter(id => !spoken.has(id));
    if (mentions.length === 0) break;
    next = byId.get(mentions[0]!);
  }
}

// ─── Factory ────────────────────────────────────────────────────────────────

export function buildGroupchat(
  config: SwarmConfig,
  ctx: RunContext,
  _depth: number,
): CompiledStateGraph<GroupchatStateType, Partial<GroupchatStateType>, string> {
  if (config.coordinators.length < 2) {
    throw new Error('groupchat requires at least 2 coordinators');
  }
  const totalLoops = config.topologyOptions?.groupchatLoops           ?? 1;
  const strategy   = config.topologyOptions?.groupchatSpeakerStrategy ?? 'round-robin';
  const agents     = [...agentLeaves(config.coordinators)];
  const knownIds   = new Set(agents.map(a => a.id));
  const roster     = agents.map(a => `- @${a.id} (${a.role || 'agent'})`).join('\n');

  // Single-node graph: the strategy switch + per-loop driver lives inside
  // one RunnableLambda. This is the right depth — exposing 1 node per turn
  // would force the static graph to encode runtime choices it cannot know.
  const chatNode = RunnableLambda.from(async (_state: GroupchatStateType): Promise<Partial<GroupchatStateType>> => {
    // Seed the canonical conversation with the task on first run.
    writeBlackboard(ctx, 'groupchat:conversation', `# Task\n${config.goal}\n`);

    for (let loop = 1; loop <= totalLoops; loop++) {
      if (ctx.abort.signal.aborted) break;
      switch (strategy) {
        case 'round-robin':    await runRoundRobin(ctx, agents, loop, totalLoops, roster); break;
        case 'random':         await runRandom(ctx, agents, loop, totalLoops, roster); break;
        case 'random-dynamic': await runRandomDynamic(ctx, agents, loop, totalLoops, roster, knownIds); break;
      }
    }
    const final = readBlackboard(ctx, 'groupchat:conversation');
    return { conversation: final ? [final] : [] };
  });

  const graph = new StateGraph(GroupchatState);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g: any = graph;
  g.addNode('chat', chatNode);
  g.addEdge(START, 'chat');
  g.addEdge('chat', END);

  return graph.compile() as CompiledStateGraph<GroupchatStateType, Partial<GroupchatStateType>, string>;
}


registerFactory('groupchat', buildGroupchat as never);
