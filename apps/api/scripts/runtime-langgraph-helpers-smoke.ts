/**
 * Standalone smoke for the LangGraph runtime backbone helpers.
 *
 * Run via: npx tsx apps/api/scripts/runtime-langgraph-helpers-smoke.ts
 *
 * Exercises:
 *   - ensureTokensKindColumn migration (assert column added on first call,
 *     no-op on second)
 *   - rollupSubswarmTokens vs. globalLeafTokenSum exclusion (the kind=rollup
 *     row must NOT contribute to the leaf sum)
 *   - writeBlackboardKey + readBlackboardKey round-trip with version bump
 *
 * Uses an in-memory DB so the smoke leaves no files behind and runs
 * identically on Windows and Linux.
 */
import Database from 'better-sqlite3';
import {
  ensureTokensKindColumn,
  rollupSubswarmTokens,
  globalLeafTokenSum,
  TOKEN_KIND_LEAF,
} from '../src/services/swarm-runtime-langgraph/token-rollup.js';
import {
  writeBlackboardKey,
  readBlackboardKey,
} from '../src/services/swarm-runtime-langgraph/blackboard-adapter.js';
import type { RunContext, SwarmEvent } from '../src/services/swarm-runtime.js';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    console.error('FAIL:', msg);
    process.exit(1);
  }
}

// ─── Build a minimal in-memory run-DB matching the production schema ────────
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE tokens (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id      TEXT    NOT NULL,
    turn_index    INTEGER NOT NULL DEFAULT 0,
    input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read    INTEGER NOT NULL DEFAULT 0,
    cache_write   INTEGER NOT NULL DEFAULT 0,
    recorded_at   INTEGER NOT NULL
  );
  CREATE TABLE blackboard (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    key        TEXT    NOT NULL,
    value      TEXT    NOT NULL,
    version    INTEGER NOT NULL DEFAULT 1,
    written_by TEXT    NOT NULL,
    written_at INTEGER NOT NULL,
    is_current INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE events (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT    NOT NULL,
    type     TEXT    NOT NULL,
    data     TEXT    NOT NULL DEFAULT '{}',
    ts       INTEGER NOT NULL,
    seq      INTEGER NOT NULL DEFAULT 0
  );
`);

// ─── Migration ──────────────────────────────────────────────────────────────
const added = ensureTokensKindColumn(db);
assert(added, 'ensureTokensKindColumn should add the column on first call');

const cols = db.prepare(`PRAGMA table_info('tokens')`).all() as Array<{ name: string }>;
assert(cols.some(c => c.name === 'kind'), 'tokens.kind column missing after migration');

const second = ensureTokensKindColumn(db);
assert(!second, 'ensureTokensKindColumn should be a no-op on the second call');

// ─── Token rollup exclusion ─────────────────────────────────────────────────
// Insert one leaf row contributing 100 tokens (60 input + 40 output)
db.prepare(
  `INSERT INTO tokens (agent_id, turn_index, input_tokens, output_tokens, cache_read, cache_write, recorded_at, kind)
   VALUES ('leaf-coord', 0, 60, 40, 0, 0, ?, ?)`,
).run(Date.now(), TOKEN_KIND_LEAF);

const events: SwarmEvent[] = [];
const ctx = {
  runId:           'smoke-run',
  runDb:           db,
  config:          {} as never,
  emitEvent:       (e: SwarmEvent) => { events.push(e); },
  abort:           new AbortController(),
  coordinatorPids: new Map(),
  seqCounters:     new Map(),
  pendingToolUse:  new Map(),
  turnCounters:    new Map(),
} as unknown as RunContext;

rollupSubswarmTokens(ctx, 'subg-1', 200);

const leafSum = globalLeafTokenSum(ctx);
assert(
  leafSum === 100,
  `globalLeafTokenSum should be 100 (leaf-only); got ${leafSum} — rollup row leaked into the sum`,
);

const totalIncludingRollup = (db.prepare(
  `SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS t FROM tokens`,
).get() as { t: number }).t;
assert(
  totalIncludingRollup === 300,
  `unfiltered sum should still see both rows (300); got ${totalIncludingRollup}`,
);

// ─── Blackboard round-trip ──────────────────────────────────────────────────
const w1 = writeBlackboardKey(ctx, 'leaf-coord', 'subswarm:foo:output', 'first');
assert(w1.version === 1, `first write should be version 1; got ${w1.version}`);
const r1 = readBlackboardKey(ctx, 'subswarm:foo:output');
assert(r1 === 'first', `read should return 'first'; got ${r1}`);

const w2 = writeBlackboardKey(ctx, 'leaf-coord', 'subswarm:foo:output', 'second');
assert(w2.version === 2, `second write should bump to version 2; got ${w2.version}`);
const r2 = readBlackboardKey(ctx, 'subswarm:foo:output');
assert(r2 === 'second', `read should return latest 'second'; got ${r2}`);

const currentRows = db.prepare(
  `SELECT COUNT(*) AS c FROM blackboard WHERE key = ? AND is_current = 1`,
).get('subswarm:foo:output') as { c: number };
assert(
  currentRows.c === 1,
  `exactly one is_current row per key; got ${currentRows.c} — version-bump invariant broken`,
);

const eventRows = db.prepare(`SELECT COUNT(*) AS c FROM events WHERE type = 'blackboard:write'`)
  .get() as { c: number };
assert(eventRows.c === 2, `two write events expected; got ${eventRows.c}`);

const inboxWrite = writeBlackboardKey(ctx, 'leaf-coord', 'inbox:foo', 'msg');
assert(inboxWrite.version === 1, `inbox write should still version-bump`);
const inboxEvents = db.prepare(`SELECT COUNT(*) AS c FROM events WHERE type = 'blackboard:write'`)
  .get() as { c: number };
assert(
  inboxEvents.c === 2,
  `inbox writes must NOT emit blackboard:write events; got ${inboxEvents.c}`,
);

// ─── Live emitEvent fan-out ────────────────────────────────────────────────
assert(
  events.filter(e => e.type === 'blackboard:write').length === 2,
  'live emitEvent should fire once per non-inbox write',
);

console.log('OK');
