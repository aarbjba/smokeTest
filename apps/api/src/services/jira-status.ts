// Single source of truth for the board status set and its Jira mapping.
//
// The board mirrors the AAR Jira workflow 1:1. Six statuses appear as board
// columns (in this order), plus `pending` which is a local-only "info-gathering"
// state that never appears on the board and has no Jira analogue.
//
// Keep this in sync with apps/web/src/types.ts (TodoStatus, STATUS_LABELS,
// BOARD_STATUSES) — the two apps share only the HTTP contract, so the frontend
// mirrors these values by hand.

export type LocalStatus =
  | 'backlog'
  | 'selected'
  | 'in_progress'
  | 'implemented'
  | 'test'
  | 'done'
  | 'pending';

/** Statuses rendered as board columns, in left-to-right order. */
export const BOARD_STATUSES: readonly LocalStatus[] = [
  'backlog',
  'selected',
  'in_progress',
  'implemented',
  'test',
  'done',
] as const;

/** Every valid status value (board columns + the off-board `pending`). */
export const ALL_STATUSES: readonly LocalStatus[] = [...BOARD_STATUSES, 'pending'] as const;

/**
 * Local status → the exact Jira status NAME we transition an issue into on
 * writeback. These names are the AAR workflow's statuses (German). `pending`
 * is intentionally absent: it never writes back.
 */
const JIRA_STATUS_NAME: Record<Exclude<LocalStatus, 'pending'>, string> = {
  backlog: 'Backlog',
  selected: 'Zur Entwicklung ausgewählt',
  in_progress: 'In Arbeit',
  implemented: 'Umgesetzt',
  test: 'Test',
  done: 'Geschlossen',
};

/**
 * Reverse map: Jira status name (lower-cased) → local status. Built from
 * JIRA_STATUS_NAME so the two directions can never drift.
 */
const LOCAL_BY_JIRA_NAME: Map<string, LocalStatus> = new Map(
  Object.entries(JIRA_STATUS_NAME).map(([local, jira]) => [jira.toLowerCase(), local as LocalStatus]),
);

/** Target Jira status name for a local status, or null for `pending`. */
export function jiraStatusNameFor(status: LocalStatus): string | null {
  if (status === 'pending') return null;
  return JIRA_STATUS_NAME[status];
}

/**
 * Board-order index (0-based, left-to-right) for a Jira status NAME, or -1 if
 * the name isn't one of the AAR workflow statuses. Lets writeback reason about
 * how far apart two Jira statuses are without knowing the name↔order mapping,
 * which lives only here.
 */
export function boardIndexForJiraName(name: string | undefined): number {
  if (!name) return -1;
  const local = LOCAL_BY_JIRA_NAME.get(name.trim().toLowerCase());
  if (!local) return -1;
  return BOARD_STATUSES.indexOf(local);
}

/**
 * Map an incoming Jira issue to a local board status. Prefers an exact status
 * NAME match (faithful mirror of the AAR workflow); falls back to the coarse
 * statusCategory for any unrecognised status from other workflows so the issue
 * still lands in a sensible column.
 */
export function localStatusForJira(name: string | undefined, category: string | undefined): LocalStatus {
  if (name) {
    const hit = LOCAL_BY_JIRA_NAME.get(name.trim().toLowerCase());
    if (hit) return hit;
  }
  if (category === 'done') return 'done';
  if (category === 'indeterminate') return 'in_progress';
  return 'backlog';
}
