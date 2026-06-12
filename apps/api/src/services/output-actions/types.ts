import type Database from 'better-sqlite3';
import type { Classification, OutputAction } from '../../schemas.js';

export interface OutputActionContext {
  runId:          string;
  runDb:          Database.Database;   // read-only handle to the per-run DB
  classification: Classification;
  pendingEventId: number;
  /** swarm_runs.error_message — non-null when the run did not reach 'done'. */
  errorMessage:   string | null;
  /** swarm_runs.status — 'done' | 'error' | 'aborted'. */
  runStatus:      'done' | 'error' | 'aborted';
}

export interface OutputActionHandler {
  type: OutputAction['type'];
  run(action: OutputAction, ctx: OutputActionContext): Promise<void> | void;
}
