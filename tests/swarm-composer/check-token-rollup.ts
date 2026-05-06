import Database from 'better-sqlite3';
import { rollupSubswarmTokens, globalLeafTokenSum } from '../../apps/api/src/services/swarm-runtime-langgraph/token-rollup.js';

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE tokens (
    agent_id TEXT NOT NULL,
    turn_index INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read INTEGER NOT NULL DEFAULT 0,
    cache_write INTEGER NOT NULL DEFAULT 0,
    recorded_at INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'leaf'
  );
`);
db.prepare(`INSERT INTO tokens (agent_id, turn_index, input_tokens, output_tokens, cache_read, cache_write, recorded_at, kind) VALUES (?, 0, ?, 0, 0, 0, ?, 'leaf')`).run('coord-1', 100, Date.now());
db.prepare(`INSERT INTO tokens (agent_id, turn_index, input_tokens, output_tokens, cache_read, cache_write, recorded_at, kind) VALUES (?, 0, ?, 0, 0, 0, ?, 'leaf')`).run('coord-2', 50, Date.now());

const ctx = {
  runDb: db,
  runId: 'smoke',
  config: null,
  emitEvent: () => {},
  abort: new AbortController(),
  coordinatorPids: new Map(),
  seqCounters: new Map(),
  pendingToolUse: new Map(),
  turnCounters: new Map(),
} as any;

rollupSubswarmTokens(ctx, 'subswarm-1', 999);
const sum = globalLeafTokenSum(ctx);
db.close();

process.stdout.write(JSON.stringify({ ok: sum === 150, sum }));
