/**
 * Smoke test for `BetterSqliteSaver`.
 *
 * Opens a throwaway SQLite database in the OS temp dir, runs the saver's
 * roundtrip self-test against it, and prints "OK" on success. No
 * dependence on Werkbank's real `db.ts` initializer — we just want to
 * confirm the BaseCheckpointSaver contract works against better-sqlite3.
 *
 * Run with: `npm -w apps/api run checkpoint-saver-smoke`
 */

import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  selfTest,
} from "../src/services/swarm-runtime-langgraph/checkpoint-saver-better-sqlite.ts";

const dir = mkdtempSync(join(tmpdir(), "werkbank-cpsaver-smoke-"));
const dbPath = join(dir, "smoke.db");
const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

try {
  await selfTest(db);
  console.log("OK");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
