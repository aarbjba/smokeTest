/**
 * Subgraph factory registry.
 *
 * One factory per supported topology, keyed by `SwarmTopology`. Each factory
 * compiles a `StateGraph` whose nodes wrap the existing native
 * `spawnCoordinator` calls — the LangGraph runtime then executes that compiled
 * graph instead of the native topology handler. This keeps the native runtime
 * untouched while allowing nested sub-swarms to be expressed as
 * `CompiledStateGraph` sub-nodes (T3.x → Wave 3).
 *
 * Factories self-register via `registerFactory()` at module-load time. The
 * side-effect imports below pull each topology file in so any caller of
 * `getSubgraphFactory` sees a populated registry without an explicit setup
 * call. Adding a new topology = drop a file next to these and add one import
 * line.
 *
 * The shared `BASE_STATE` Annotation defines the channel shape every factory
 * starts from. Factories may extend it locally for their own bookkeeping
 * (e.g. director verdicts), but the keys here are the only ones the lifecycle
 * propagator (T2.4) and blackboard adapter (T2.3) read.
 */
import { Annotation, type CompiledStateGraph } from '@langchain/langgraph';
import type { SwarmConfig, SwarmTopology } from '../../../swarm-schemas.js';
import type { RunContext } from '../../swarm-runtime.js';

/**
 * Factory contract — every topology exposes the same shape so the runtime
 * dispatcher (`runSwarmLangGraph` in `../index.ts`) can pick one purely by
 * topology name without branching on return type.
 *
 * The `depth` argument is propagated unchanged from the parent call site so
 * sub-swarm factories can enforce/observe nesting depth without reading global
 * state. Top-level invocations pass `0`.
 *
 * `State`/`Update`/`Nodes` generics are intentionally `any` for now — the
 * channel layout is enforced at runtime via `BASE_STATE`. Tightening the
 * generics would require parameterising every factory by its private extension
 * of the base annotation, which is noisy for v1 and adds no safety the
 * runtime doesn't already provide. Document for a future refactor pass.
 */
export type SubgraphFactory = (
  config: SwarmConfig,
  ctx:    RunContext,
  depth:  number,
) => CompiledStateGraph<any, any, any>;

/**
 * Channel shape shared by every topology. Reducers are deliberately
 * monotonic — partial-update merges (`{...a, ...b}`) and append-only arrays —
 * so concurrent branches in `concurrent`, `mixture-of-agents`, etc. can write
 * without coordinating with each other.
 *
 *  - `goal`         — original task, set once at graph entry.
 *  - `blackboard`   — mirror of the SQLite blackboard relevant to this run.
 *                     Reducer merges partial maps. Last writer wins per key.
 *  - `stageOutputs` — sequential / DAG stage results, keyed `stage_<n>` etc.
 *  - `conversation` — round-robin / groupchat append-only transcript.
 *  - `tokensUsed`   — running sum; rollup is handled by `token-rollup.ts` (T2.4).
 */
export const BASE_STATE = Annotation.Root({
  goal:          Annotation<string>(),
  blackboard:    Annotation<Record<string, string>>({
    reducer: (a, b) => ({ ...a, ...b }),
    default: () => ({}),
  }),
  stageOutputs:  Annotation<Record<string, string>>({
    reducer: (a, b) => ({ ...a, ...b }),
    default: () => ({}),
  }),
  conversation:  Annotation<string[]>({
    reducer: (a, b) => [...a, ...b],
    default: () => [],
  }),
  tokensUsed:    Annotation<number>({
    reducer: (a, b) => a + b,
    default: () => 0,
  }),
});

const FACTORIES: Partial<Record<SwarmTopology, SubgraphFactory>> = {};

/**
 * Register a factory for one topology. Idempotent on the same factory
 * function — re-registering with a different function throws so duplicate
 * registrations during hot-reload are surfaced immediately rather than
 * silently overwriting.
 */
export function registerFactory(topology: SwarmTopology, factory: SubgraphFactory): void {
  const existing = FACTORIES[topology];
  if (existing && existing !== factory) {
    throw new Error(
      `registerFactory: topology "${topology}" already registered with a different factory`,
    );
  }
  FACTORIES[topology] = factory;
}

/**
 * Look up the factory for a topology. Throws when the topology has no
 * registered factory — callers should not assume the lookup is total because
 * the LangGraph runtime is being filled topology by topology (Wave 3).
 */
export function getSubgraphFactory(topology: SwarmTopology): SubgraphFactory {
  const factory = FACTORIES[topology];
  if (!factory) {
    throw new Error(
      `getSubgraphFactory: no LangGraph factory registered for topology "${topology}"`,
    );
  }
  return factory;
}

// Side-effect registration is performed by importing `./register-all.js`.
// We deliberately do NOT trigger those imports from this file — doing so
// creates a circular dependency (factories import BASE_STATE/registerFactory
// from here), which the JS module evaluator surfaces as a TDZ error
// (`Cannot access 'FACTORIES' before initialization`). Consumers must:
//
//     import './subgraph-factories/register-all.js';     // populates registry
//     import { getSubgraphFactory } from './subgraph-factories/index.js';
//
// The runtime entry (`runSwarmLangGraph`) and the smoke script both follow
// this pattern. This split keeps `index.ts` evaluable in isolation, which is
// what the factory files themselves need to break the cycle.
