/**
 * BetterSqliteSaver — a `BaseCheckpointSaver` backed by the host process's
 * existing `better-sqlite3` Database handle.
 *
 * Why this exists: `@langchain/langgraph-checkpoint-sqlite` ships against
 * `node-sqlite3`. Werkbank already has a `better-sqlite3` connection (see
 * `apps/api/src/db.ts`) opened in WAL mode. Two writers against the same
 * file cannot share WAL state cleanly, and pulling in a second native
 * binding is undesirable. So we implement the small `BaseCheckpointSaver`
 * contract directly over the connection we already own.
 *
 * The interface is intentionally narrow — callers wire this into a
 * LangGraph runtime as a checkpointer and never see the SQL underneath.
 * Storage format and table layout are private; the only documented
 * promise is "what you put goes back exactly".
 */

import {
  BaseCheckpointSaver,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointTuple,
  type ChannelVersions,
  type PendingWrite,
  type SerializerProtocol,
  copyCheckpoint,
} from "@langchain/langgraph-checkpoint";
import type { RunnableConfig } from "@langchain/core/runnables";
import type { Database } from "better-sqlite3";

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS langgraph_checkpoints (
    thread_id TEXT NOT NULL,
    checkpoint_ns TEXT NOT NULL DEFAULT '',
    checkpoint_id TEXT NOT NULL,
    parent_checkpoint_id TEXT,
    type TEXT,
    checkpoint_data BLOB NOT NULL,
    metadata_data BLOB NOT NULL,
    PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
  );
  CREATE TABLE IF NOT EXISTS langgraph_writes (
    thread_id TEXT NOT NULL,
    checkpoint_ns TEXT NOT NULL DEFAULT '',
    checkpoint_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    channel TEXT NOT NULL,
    type TEXT,
    value BLOB,
    PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
  );
`;

interface CheckpointRow {
  thread_id: string;
  checkpoint_ns: string;
  checkpoint_id: string;
  parent_checkpoint_id: string | null;
  type: string | null;
  checkpoint_data: Buffer;
  metadata_data: Buffer;
}

interface WriteRow {
  task_id: string;
  channel: string;
  type: string | null;
  value: Buffer | null;
  idx: number;
}

/**
 * Convert `Buffer | Uint8Array` from SQLite back into a `Uint8Array` view
 * that the LangGraph serializer accepts. better-sqlite3 returns `Buffer`
 * for BLOB columns; `Buffer` is a `Uint8Array` subclass but TypeScript
 * doesn't always agree, so normalize once.
 */
function asBytes(b: Buffer | Uint8Array): Uint8Array {
  return b instanceof Uint8Array ? b : new Uint8Array(b);
}

export class BetterSqliteSaver extends BaseCheckpointSaver {
  private readonly db: Database;

  /**
   * @param db An already-open `better-sqlite3` Database. The saver does
   *           not take ownership — it never closes the handle.
   * @param serde Optional custom serializer. Defaults to LangGraph's
   *           built-in JSON serde inherited from BaseCheckpointSaver.
   */
  constructor(db: Database, serde?: SerializerProtocol) {
    super(serde);
    this.db = db;
    this.db.exec(SCHEMA_SQL);
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const threadId = config.configurable?.thread_id as string | undefined;
    if (threadId === undefined) return undefined;
    const checkpointNs = (config.configurable?.checkpoint_ns as string | undefined) ?? "";
    const requestedId = config.configurable?.checkpoint_id as string | undefined;

    const row = requestedId
      ? (this.db
          .prepare<[string, string, string], CheckpointRow>(
            `SELECT thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id,
                    type, checkpoint_data, metadata_data
               FROM langgraph_checkpoints
              WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?`,
          )
          .get(threadId, checkpointNs, requestedId) as CheckpointRow | undefined)
      : (this.db
          .prepare<[string, string], CheckpointRow>(
            `SELECT thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id,
                    type, checkpoint_data, metadata_data
               FROM langgraph_checkpoints
              WHERE thread_id = ? AND checkpoint_ns = ?
              ORDER BY checkpoint_id DESC
              LIMIT 1`,
          )
          .get(threadId, checkpointNs) as CheckpointRow | undefined);

    if (!row) return undefined;

    const checkpoint = (await this.serde.loadsTyped(
      row.type ?? "json",
      asBytes(row.checkpoint_data),
    )) as Checkpoint;
    const metadata = (await this.serde.loadsTyped(
      row.type ?? "json",
      asBytes(row.metadata_data),
    )) as CheckpointMetadata;

    const writeRows = this.db
      .prepare<[string, string, string], WriteRow>(
        `SELECT task_id, channel, type, value, idx
           FROM langgraph_writes
          WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?
          ORDER BY task_id, idx`,
      )
      .all(threadId, checkpointNs, row.checkpoint_id) as WriteRow[];

    const pendingWrites = await Promise.all(
      writeRows.map(async (w) => {
        const value = w.value
          ? await this.serde.loadsTyped(w.type ?? "json", asBytes(w.value))
          : undefined;
        return [w.task_id, w.channel, value] as [string, string, unknown];
      }),
    );

    const tuple: CheckpointTuple = {
      config: {
        configurable: {
          thread_id: threadId,
          checkpoint_ns: checkpointNs,
          checkpoint_id: row.checkpoint_id,
        },
      },
      checkpoint,
      metadata,
      pendingWrites,
    };
    if (row.parent_checkpoint_id) {
      tuple.parentConfig = {
        configurable: {
          thread_id: threadId,
          checkpoint_ns: checkpointNs,
          checkpoint_id: row.parent_checkpoint_id,
        },
      };
    }
    return tuple;
  }

  async *list(
    config: RunnableConfig,
    options?: CheckpointListOptions,
  ): AsyncGenerator<CheckpointTuple> {
    const { limit, before, filter } = options ?? {};
    const threadId = config.configurable?.thread_id as string | undefined;
    const checkpointNs = config.configurable?.checkpoint_ns as string | undefined;
    const beforeId = before?.configurable?.checkpoint_id as string | undefined;

    const where: string[] = [];
    const args: (string | number)[] = [];
    if (threadId !== undefined) {
      where.push("thread_id = ?");
      args.push(threadId);
    }
    if (checkpointNs !== undefined) {
      where.push("checkpoint_ns = ?");
      args.push(checkpointNs);
    }
    if (beforeId !== undefined) {
      where.push("checkpoint_id < ?");
      args.push(beforeId);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const limitSql = typeof limit === "number" ? `LIMIT ${Math.max(0, limit | 0)}` : "";

    const rows = this.db
      .prepare(
        `SELECT thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id,
                type, checkpoint_data, metadata_data
           FROM langgraph_checkpoints
           ${whereSql}
          ORDER BY checkpoint_id DESC
           ${limitSql}`,
      )
      .all(...args) as CheckpointRow[];

    for (const row of rows) {
      const metadata = (await this.serde.loadsTyped(
        row.type ?? "json",
        asBytes(row.metadata_data),
      )) as CheckpointMetadata;

      // Filter is matched against decoded metadata, post-fetch — same as
      // MemorySaver. Cheap because metadata is small.
      if (filter && !Object.entries(filter).every(([k, v]) => (metadata as any)[k] === v)) {
        continue;
      }

      const checkpoint = (await this.serde.loadsTyped(
        row.type ?? "json",
        asBytes(row.checkpoint_data),
      )) as Checkpoint;

      const writeRows = this.db
        .prepare<[string, string, string], WriteRow>(
          `SELECT task_id, channel, type, value, idx
             FROM langgraph_writes
            WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?
            ORDER BY task_id, idx`,
        )
        .all(row.thread_id, row.checkpoint_ns, row.checkpoint_id) as WriteRow[];

      const pendingWrites = await Promise.all(
        writeRows.map(async (w) => {
          const value = w.value
            ? await this.serde.loadsTyped(w.type ?? "json", asBytes(w.value))
            : undefined;
          return [w.task_id, w.channel, value] as [string, string, unknown];
        }),
      );

      const tuple: CheckpointTuple = {
        config: {
          configurable: {
            thread_id: row.thread_id,
            checkpoint_ns: row.checkpoint_ns,
            checkpoint_id: row.checkpoint_id,
          },
        },
        checkpoint,
        metadata,
        pendingWrites,
      };
      if (row.parent_checkpoint_id) {
        tuple.parentConfig = {
          configurable: {
            thread_id: row.thread_id,
            checkpoint_ns: row.checkpoint_ns,
            checkpoint_id: row.parent_checkpoint_id,
          },
        };
      }
      yield tuple;
    }
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    _newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    const threadId = config.configurable?.thread_id as string | undefined;
    if (threadId === undefined) {
      throw new Error(
        'BetterSqliteSaver.put: missing "thread_id" in config.configurable',
      );
    }
    const checkpointNs = (config.configurable?.checkpoint_ns as string | undefined) ?? "";
    const parentId = (config.configurable?.checkpoint_id as string | undefined) ?? null;

    const prepared = copyCheckpoint(checkpoint);
    const [[cpType, cpBytes], [, metaBytes]] = await Promise.all([
      this.serde.dumpsTyped(prepared),
      this.serde.dumpsTyped(metadata),
    ]);

    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO langgraph_checkpoints
         (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id,
          type, checkpoint_data, metadata_data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );

    // Single-row insert; the transaction wrapper protects against partial
    // visibility if the caller is also in a transaction higher up.
    this.db.transaction(() => {
      stmt.run(
        threadId,
        checkpointNs,
        checkpoint.id,
        parentId,
        cpType,
        Buffer.from(cpBytes),
        Buffer.from(metaBytes),
      );
    })();

    return {
      configurable: {
        thread_id: threadId,
        checkpoint_ns: checkpointNs,
        checkpoint_id: checkpoint.id,
      },
    };
  }

  async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
  ): Promise<void> {
    const threadId = config.configurable?.thread_id as string | undefined;
    const checkpointNs = (config.configurable?.checkpoint_ns as string | undefined) ?? "";
    const checkpointId = config.configurable?.checkpoint_id as string | undefined;
    if (threadId === undefined || checkpointId === undefined) {
      throw new Error(
        'BetterSqliteSaver.putWrites: requires "thread_id" and "checkpoint_id" in config.configurable',
      );
    }

    const serialized = await Promise.all(
      writes.map(async ([channel, value], idx) => {
        const [type, bytes] = await this.serde.dumpsTyped(value);
        return { idx, channel, type, value: Buffer.from(bytes) };
      }),
    );

    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO langgraph_writes
         (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, type, value)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.db.transaction((rows: typeof serialized) => {
      for (const r of rows) {
        stmt.run(threadId, checkpointNs, checkpointId, taskId, r.idx, r.channel, r.type, r.value);
      }
    })(serialized);
  }

  async deleteThread(threadId: string): Promise<void> {
    this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM langgraph_writes WHERE thread_id = ?")
        .run(threadId);
      this.db
        .prepare("DELETE FROM langgraph_checkpoints WHERE thread_id = ?")
        .run(threadId);
    })();
  }
}

/**
 * Manual smoke test. Roundtrips one checkpoint through put → getTuple
 * and asserts the decoded payload matches what went in. Throws on
 * mismatch. Intended for `apps/api/scripts/checkpoint-saver-smoke.ts`.
 */
export async function selfTest(db: Database): Promise<void> {
  const saver = new BetterSqliteSaver(db);
  const threadId = `smoke-${Date.now()}`;
  const checkpointId = `cp-${Date.now()}`;
  const config: RunnableConfig = { configurable: { thread_id: threadId } };

  const checkpoint: Checkpoint = {
    v: 4,
    id: checkpointId,
    ts: new Date().toISOString(),
    channel_values: { greeting: "hallo werkbank", count: 7 },
    channel_versions: { greeting: 1, count: 1 },
    versions_seen: {},
  };
  const metadata: CheckpointMetadata = {
    source: "input",
    step: 0,
    parents: {},
  } as CheckpointMetadata;

  await saver.put(config, checkpoint, metadata, {});

  const tuple = await saver.getTuple({
    configurable: { thread_id: threadId, checkpoint_id: checkpointId },
  });
  if (!tuple) throw new Error("selfTest: getTuple returned undefined");
  if (tuple.checkpoint.id !== checkpointId) {
    throw new Error(`selfTest: id mismatch ${tuple.checkpoint.id} != ${checkpointId}`);
  }
  const got = tuple.checkpoint.channel_values as Record<string, unknown>;
  if (got.greeting !== "hallo werkbank" || got.count !== 7) {
    throw new Error(
      `selfTest: channel_values mismatch: ${JSON.stringify(got)}`,
    );
  }

  // Exercise putWrites + readback via the same getTuple path.
  await saver.putWrites(
    {
      configurable: {
        thread_id: threadId,
        checkpoint_ns: "",
        checkpoint_id: checkpointId,
      },
    },
    [["greeting", "ueberschrieben"]],
    "task-1",
  );
  const tuple2 = await saver.getTuple({
    configurable: { thread_id: threadId, checkpoint_id: checkpointId },
  });
  const writes = tuple2?.pendingWrites ?? [];
  if (writes.length !== 1 || writes[0][1] !== "greeting" || writes[0][2] !== "ueberschrieben") {
    throw new Error(`selfTest: pendingWrites mismatch: ${JSON.stringify(writes)}`);
  }

  // Exercise list().
  let listed = 0;
  for await (const t of saver.list(config)) {
    if (t.checkpoint.id === checkpointId) listed += 1;
  }
  if (listed !== 1) {
    throw new Error(`selfTest: list() yielded ${listed} matching checkpoints, expected 1`);
  }

  await saver.deleteThread(threadId);
  const after = await saver.getTuple({
    configurable: { thread_id: threadId, checkpoint_id: checkpointId },
  });
  if (after !== undefined) throw new Error("selfTest: deleteThread did not remove checkpoint");
}
