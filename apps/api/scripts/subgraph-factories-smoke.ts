/**
 * Smoke test for the LangGraph subgraph factories (T3.1).
 *
 * Imports each factory, calls it with the matching sample config from
 * `swarm-topology/metadata.ts`, and confirms a CompiledStateGraph is
 * returned without throwing. The graph is NOT invoked — that would spawn
 * Claude processes, which the smoke test deliberately avoids.
 *
 * Run via: npx tsx apps/api/scripts/subgraph-factories-smoke.ts
 */
import Database from 'better-sqlite3';
import { TOPOLOGY_METADATA } from '../src/services/swarm-topology/metadata.js';
import '../src/services/swarm-runtime-langgraph/subgraph-factories/register-all.js';
import { getSubgraphFactory } from '../src/services/swarm-runtime-langgraph/subgraph-factories/index.js';
import type { RunContext } from '../src/services/swarm-runtime.js';
import type { SwarmTopology } from '../src/swarm-schemas.js';

const TARGET_TOPOLOGIES: SwarmTopology[] = [
  'concurrent',
  'sequential',
  'mixture-of-agents',
  'majority-voting',
  'round-robin',
];

/**
 * Build a synthetic RunContext that satisfies the factory closures without
 * touching real Claude processes or persistent state. The factories only
 * read `ctx.runDb` (during seed/sync nodes — but we never invoke the graph)
 * and `ctx.config.goal`. An in-memory SQLite suffices.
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

let failures = 0;
for (const topology of TARGET_TOPOLOGIES) {
  const sample  = TOPOLOGY_METADATA[topology].sampleConfig;
  const ctx     = fakeContext(sample);
  try {
    const factory  = getSubgraphFactory(topology);
    const compiled = factory(sample, ctx, 0);
    if (!compiled) {
      throw new Error('factory returned a falsy value');
    }
    if (typeof (compiled as { invoke?: unknown }).invoke !== 'function') {
      throw new Error('returned object is missing .invoke — not a CompiledStateGraph');
    }
    console.log(`OK ${topology}`);
  } catch (err) {
    failures += 1;
    const message = err instanceof Error ? err.message : String(err);
    console.error(`FAIL ${topology}: ${message}`);
  } finally {
    ctx.runDb.close();
  }
}

if (failures > 0) {
  console.error(`\n${failures} factory smoke check(s) failed.`);
  process.exit(1);
}
console.log(`\nAll ${TARGET_TOPOLOGIES.length} factories compiled cleanly.`);
