/**
 * Coordinator-as-LangGraph-node wrapper.
 *
 * Bridges the existing Claude-CLI coordinator spawn (`spawnCoordinator` in
 * `swarm-runtime.ts`) to the LangGraph runtime by exposing each coordinator as
 * a `RunnableLambda` that:
 *
 *   1. reads the prior stage's output from the incoming state slice
 *      (`stageOutputs[<previous>]` / `goal`) and pre-templates them into the
 *      `extraVars` argument of `spawnCoordinator`,
 *   2. spawns the coordinator (real Claude process — same code path as the
 *      native runtime, no behavioural drift),
 *   3. mirrors the produced output to BOTH the in-memory LangGraph state slice
 *      (`blackboard[<conventional-key>]`) AND the run-DB blackboard table via
 *      `writeBlackboardKey`. Mirroring keeps SSE consumers (UI, MCP peers) in
 *      sync without forcing them to learn about LangGraph's state channels.
 *
 * The convention key is `subswarm:<coord.id>:output` — matches the CONTEXT
 * doc's "subswarm:<coordId>:<topology-key>" pattern at the leaf level.
 *
 * Aborts mid-spawn propagate cleanly: `spawnCoordinator` already listens on
 * `ctx.abort.signal`, so we just throw an AbortError if the signal fires while
 * we're awaiting it. LangGraph propagates the throw through the graph and
 * cancels the run.
 */
import { RunnableLambda } from '@langchain/core/runnables';
import type { AgentCoordinatorConfig } from '../../swarm-schemas.js';
import { spawnCoordinator, type RunContext } from '../swarm-runtime.js';
import { writeBlackboardKey, readBlackboardKey } from './blackboard-adapter.js';

/** Shape of the LangGraph state slice this node reads/writes. */
export interface CoordinatorNodeState {
  goal?:           string;
  blackboard?:     Record<string, string>;
  stageOutputs?:   Record<string, string>;
  previousStage?:  string;
  [k: string]:    unknown;
}

/** Shape of the partial state update this node emits. */
export interface CoordinatorNodeUpdate {
  blackboard?:   Record<string, string>;
  stageOutputs?: Record<string, string>;
  [k: string]:  unknown;
}

/**
 * Build a `RunnableLambda` node that runs `coord` as a single Claude process.
 *
 * `depth` is purely informational right now — surfaced in the convention key
 * so deeply nested subswarms don't collide on `subswarm:foo:output` when two
 * different subgraphs both contain a coordinator named `foo`.
 */
export function coordinatorToNode(
  coord: AgentCoordinatorConfig,
  ctx:   RunContext,
  depth: number,
): RunnableLambda<CoordinatorNodeState, CoordinatorNodeUpdate> {
  const conventionKey = depth > 0
    ? `subswarm:d${depth}:${coord.id}:output`
    : `subswarm:${coord.id}:output`;

  return RunnableLambda.from(async (state: CoordinatorNodeState): Promise<CoordinatorNodeUpdate> => {
    if (ctx.abort.signal.aborted) {
      throw abortError('coordinator-node aborted before spawn');
    }

    const extraVars: Record<string, string> = {};
    if (state.goal) extraVars['goal'] = state.goal;
    if (state.previousStage && state.stageOutputs?.[state.previousStage]) {
      extraVars['previous_output'] = state.stageOutputs[state.previousStage] ?? '';
    } else {
      // Fallback: if the upstream node wrote into blackboard directly, surface
      // the most recently-written `subswarm:*:output` so a chain like
      // [A → B → C] doesn't need every author to remember the convention.
      const last = lastSubswarmOutput(state.blackboard);
      if (last !== null) extraVars['previous_output'] = last;
    }

    // Race the spawn against the abort signal. spawnCoordinator already
    // installs its own abort listener (kills the child process), but we still
    // need to surface the abort to LangGraph so it stops scheduling siblings.
    await raceWithAbort(spawnCoordinator(coord, ctx, extraVars), ctx.abort.signal);

    if (ctx.abort.signal.aborted) {
      throw abortError('coordinator-node aborted during spawn');
    }

    // The coordinator's own MCP write_blackboard tool may have written richer
    // keys already. We write a single canonical "this coordinator finished"
    // marker so downstream LangGraph nodes have a stable read target.
    const output = readBlackboardKey(ctx, conventionKey)
      ?? readBlackboardKey(ctx, `${coord.id}:result`)
      ?? '';

    if (output) {
      writeBlackboardKey(ctx, coord.id, conventionKey, output);
    }

    return {
      blackboard: { ...(state.blackboard ?? {}), [conventionKey]: output },
      stageOutputs: { ...(state.stageOutputs ?? {}), [coord.id]: output },
    };
  });
}

// ─── internals ──────────────────────────────────────────────────────────────

function lastSubswarmOutput(bb: Record<string, string> | undefined): string | null {
  if (!bb) return null;
  const keys = Object.keys(bb).filter(k => k.startsWith('subswarm:') && k.endsWith(':output'));
  if (keys.length === 0) return null;
  return bb[keys[keys.length - 1]!] ?? null;
}

function abortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Resolve when `p` resolves OR when `signal` aborts (whichever first).
 * Used so a long-running spawn can be interrupted by a sibling failure
 * without waiting for the Claude process to time out.
 */
function raceWithAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}
