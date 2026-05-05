/**
 * Smoke test for the LangGraph subgraph factories.
 *
 * Imports register-all to populate the registry, then iterates over every
 * SwarmTopology and tries to compile its factory using the canonical
 * sample config from `swarm-topology/metadata.ts`. Topologies whose factory
 * isn't registered yet are skipped (so this smoke grows automatically as
 * Wave 3 lands the remaining factories).
 *
 * The graph is NOT invoked — that would spawn Claude processes. Compilation
 * alone catches schema/state/edge mismatches at the narrowest interface.
 *
 * Run via: npx tsx apps/api/scripts/subgraph-factories-smoke.ts
 */
import Database from 'better-sqlite3';
import { TOPOLOGY_METADATA } from '../src/services/swarm-topology/metadata.js';
import '../src/services/swarm-runtime-langgraph/subgraph-factories/register-all.js';
import { getSubgraphFactory } from '../src/services/swarm-runtime-langgraph/subgraph-factories/index.js';
import type { RunContext } from '../src/services/swarm-runtime.js';
import type { SwarmTopology } from '../src/swarm-schemas.js';

const ALL_TOPOLOGIES: SwarmTopology[] = [
  'concurrent',
  'sequential',
  'mixture-of-agents',
  'majority-voting',
  'round-robin',
  'debate-with-judge',
  'council-as-judge',
  'hierarchical',
  'groupchat',
  'agent-rearrange',
  'graph-workflow',
  'heavy-swarm',
  'planner-worker',
];

/**
 * Build a synthetic RunContext that satisfies the factory closures without
 * touching real Claude processes or persistent state. Factories may read
 * `ctx.runDb` (during seed/sync nodes — but we never invoke the graph) and
 * `ctx.config.goal`. An in-memory SQLite plus the minimum schema covers it.
 */
function fakeContext(config: typeof TOPOLOGY_METADATA[SwarmTopology]['sampleConfig']): RunContext {
  const runDb = new Database(':memory:');
  runDb.exec(`
    CREATE TABLE IF NOT EXISTS blackboard (
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      version INTEGER NOT NULL,
      written_by TEXT NOT NULL,
      written_at INTEGER NOT NULL,
      is_current INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  return {
    runId:           'smoke-run',
    runDb,
    config,
    emitEvent:       () => {},
    abort:           new AbortController(),
    coordinatorPids: new Map(),
    seqCounters:     new Map(),
    pendingToolUse:  new Map(),
    turnCounters:    new Map(),
  };
}

let ok = 0;
let skip = 0;
let fail = 0;

for (const topology of ALL_TOPOLOGIES) {
  const sample  = TOPOLOGY_METADATA[topology].sampleConfig;
  let factory;
  try {
    factory = getSubgraphFactory(topology);
  } catch {
    console.log(`SKIP ${topology}  (factory not yet registered)`);
    skip += 1;
    continue;
  }

  const ctx = fakeContext(sample);
  try {
    const compiled = factory(sample, ctx, 0);
    if (!compiled || typeof (compiled as { invoke?: unknown }).invoke !== 'function') {
      throw new Error('factory result missing .invoke — not a CompiledStateGraph');
    }
    console.log(`OK   ${topology}`);
    ok += 1;
  } catch (err) {
    fail += 1;
    const message = err instanceof Error ? err.message : String(err);
    console.error(`FAIL ${topology}: ${message}`);
  } finally {
    ctx.runDb.close();
  }
}

console.log(`\n${ok} ok, ${skip} skipped, ${fail} failed (of ${ALL_TOPOLOGIES.length} total)`);
if (fail > 0) process.exit(1);
