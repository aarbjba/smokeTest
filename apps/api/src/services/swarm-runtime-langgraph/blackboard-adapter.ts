/**
 * Blackboard adapter for the LangGraph runtime.
 *
 * Mirrors the EXACT versioning + event-emission semantics of the MCP server's
 * `write_blackboard` tool (`apps/mcp/src/swarm-server.ts`). Both paths must
 * agree on:
 *
 *   - the row layout (`blackboard` table with `is_current`, `version`),
 *   - the version-bump rule (`MAX(version) + 1`, atomic in one transaction
 *     with the `is_current = 0` flip on the prior row),
 *   - the side-effect of inserting a `blackboard:write` event so SSE
 *     consumers see reducer-driven writes the same way they see tool-driven
 *     writes — without this, the UI would silently miss any state mutation
 *     that came through a LangGraph reducer instead of a Claude tool call.
 *
 * Keeping the two write paths bit-for-bit identical is the whole point of
 * this module: any divergence becomes a race condition the moment a native
 * topology and a langgraph topology touch the same key.
 */
import type { RunContext } from '../swarm-runtime.js';

/**
 * Atomically write `value` under `key` in the run-DB blackboard, bumping the
 * version and flipping the prior `is_current` row to 0. Returns the new
 * version number so callers can audit-trail or detect concurrent writes.
 *
 * Inserts an `events` row of type `blackboard:write` so SSE consumers observe
 * the change exactly as they would for an MCP-tool-driven write. Inbox-style
 * keys (`inbox:*`) skip the event mirror — same exception the MCP server
 * makes, otherwise per-message inbox traffic floods the event log.
 */
export function writeBlackboardKey(
  ctx:      RunContext,
  callerId: string,
  key:      string,
  value:    string,
): { version: number } {
  const isInbox = key.startsWith('inbox:');
  const tx = ctx.runDb.transaction(() => {
    ctx.runDb
      .prepare('UPDATE blackboard SET is_current = 0 WHERE key = ? AND is_current = 1')
      .run(key);
    const vRow = ctx.runDb
      .prepare('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM blackboard WHERE key = ?')
      .get(key) as { v: number };
    const version = vRow.v;
    const writtenAt = Date.now();
    ctx.runDb
      .prepare(
        'INSERT INTO blackboard (key, value, version, written_by, written_at, is_current) VALUES (?, ?, ?, ?, ?, 1)',
      )
      .run(key, value, version, callerId, writtenAt);
    if (!isInbox) {
      // Same seq scheme used by `emitAndStore` — but we mint it inline rather
      // than re-using the helper because emitAndStore also fires the SSE
      // emitEvent, and we deliberately fan that out separately so the route
      // can decide whether to debounce reducer writes vs. tool writes.
      const seqRow = ctx.runDb
        .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM events WHERE agent_id = ?')
        .get(callerId) as { s: number };
      ctx.runDb
        .prepare('INSERT INTO events (agent_id, type, data, ts, seq) VALUES (?, ?, ?, ?, ?)')
        .run(
          callerId,
          'blackboard:write',
          JSON.stringify({ key, value, version }),
          writtenAt,
          seqRow.s,
        );
    }
    return version;
  });
  const version = tx();

  if (!isInbox) {
    // Forward to the live SSE emitter so subscribers don't have to poll the
    // events table. Mirrors what the MCP server's tool path produces from the
    // Claude-CLI side.
    ctx.emitEvent({
      type: 'blackboard:write',
      data: { agentId: callerId, key, value, version },
    });
  }

  return { version };
}

/**
 * Read the current value under `key`, or null if the key has never been
 * written (or its sole row was superseded by another write — should not
 * happen with the version-bump invariant, but the null return makes this
 * defensive). Mirrors the MCP server's `read_blackboard` shape.
 */
export function readBlackboardKey(ctx: RunContext, key: string): string | null {
  const row = ctx.runDb
    .prepare('SELECT value FROM blackboard WHERE key = ? AND is_current = 1')
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}
