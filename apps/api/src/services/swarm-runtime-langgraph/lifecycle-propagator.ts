/**
 * Sub-swarm lifecycle propagation.
 *
 * Wraps a compiled LangGraph subgraph (one nested swarm) so that:
 *
 *   - successful completion emits `subswarm:<coordId>:coordinator:end` and
 *     yields the subgraph's final state slice as a state update for the
 *     parent reducer,
 *   - thrown errors emit `subswarm:<coordId>:coordinator:error` and then
 *     branch on `failureMode`:
 *       * `'abort'`    → call `ctx.abort.abort()` to halt the parent run and
 *                        re-throw so LangGraph cancels in-flight siblings,
 *       * `'continue'` → swallow the error, return `{error, blackboard: {}}`
 *                        so the parent reducer continues with a degraded but
 *                        well-formed state slice (matches the per-topology
 *                        defaults documented in CONTEXT § G3).
 *
 * The wrapper is the single seam between "subgraph internals" and "parent
 * graph contract". Topology factories should never call `graph.invoke`
 * directly — always go through this helper so the failure-mode toggle and
 * the namespaced lifecycle events stay consistent.
 */
import { RunnableLambda } from '@langchain/core/runnables';
import type { CompiledStateGraph } from '@langchain/langgraph';
import type { RunContext } from '../swarm-runtime.js';
import { emitTopologyEvent } from '../swarm-runtime.js';

export type SubgraphFailureMode = 'continue' | 'abort';

/**
 * The shape every subgraph emits as its final state. Subgraph factories may
 * extend it, but they must at minimum surface a `blackboard` map so the
 * parent reducer has something to merge.
 */
export interface SubgraphResult {
  blackboard?: Record<string, string>;
  error?:      string;
  [k: string]: unknown;
}

/**
 * Wrap a compiled subgraph as a `RunnableLambda` that honours `failureMode`
 * and emits namespaced lifecycle events on the parent's emitter.
 *
 * `coordId` becomes the prefix for every emitted event, matching the
 * `subswarm:<coordId>:` convention used by the SSE consumers.
 */
export function wrapSubgraphForLifecycle(
  graph:       CompiledStateGraph<unknown, unknown, string>,
  coordId:     string,
  ctx:         RunContext,
  failureMode: SubgraphFailureMode,
): RunnableLambda<unknown, SubgraphResult> {
  return RunnableLambda.from(async (input: unknown): Promise<SubgraphResult> => {
    try {
      const result = (await graph.invoke(input as never)) as SubgraphResult;
      emitTopologyEvent(ctx, 'coordinator:end', {
        agentId: `subswarm:${coordId}`,
        scope:   `subswarm:${coordId}:coordinator:end`,
      });
      return result ?? { blackboard: {} };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      emitTopologyEvent(ctx, 'coordinator:error', {
        agentId: `subswarm:${coordId}`,
        scope:   `subswarm:${coordId}:coordinator:error`,
        message,
      });
      if (failureMode === 'abort') {
        ctx.abort.abort();
        throw err;
      }
      return { error: message, blackboard: {} };
    }
  });
}
