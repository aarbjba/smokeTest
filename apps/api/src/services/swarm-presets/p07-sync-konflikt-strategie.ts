/**
 * Built-in preset: Sync-Konflikt-Strategie debate.
 *
 * Pro defends Last-Write-Wins, Con defends Versionable+Merge, Judge synthesizes
 * a recommendation. Two debate rounds so the Judge's first synthesis can seed
 * a sharper second exchange.
 */
import type { SwarmConfig } from '../../swarm-schemas.js';
import type { SwarmPreset } from './p01-code-review-council.js';

const TOOL_PERMISSIONS = {
  sendToPeer:      true,
  checkInbox:      true,
  readBlackboard:  true,
  writeBlackboard: true,
  listBlackboard:  true,
  reportProgress:  true,
  terminate:       true,
  spawnSubagents:  false,
};

const STACK_CONTEXT = `Stack context for this debate:
- Karthago (UTS.WHV.Aaremo, VB.NET on .NET 8 + Dapper + MS SQL) is the on-premise source-of-truth ERP. It owns master data and writes through Dapper repositories.
- Mobile-API (Laravel 7 on PHP 7.4 with versionable/revisionable, MySQL) is the cloud-side replica that the mobile app talks to. It receives deltas from Karthago via the C# Sync-Worker (HausPerfekt.Mobile.Sync) and pushes mobile-originated changes back.
- Mobile-App (Vue 3 + Vite + Capacitor + Vuex + TanStack Query) is offline-first: it queues mutations locally while offline and replays them when connectivity returns. Two devices may edit the same record while offline, then sync minutes apart.
- Conflict surface: the same logical record (Bewohner, Mietvertrag, Schadensmeldung) can be edited concurrently in Karthago (back-office), in the Mobile-API (other clients), and in two offline mobile sessions.`;

const PRO_PROMPT = `You argue FOR Last-Write-Wins (LWW) as the conflict-resolution strategy across the Karthago / Mobile-API / Mobile-App stack.
Goal (decision context): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

Build your case around:
- Operational simplicity: no merge UI, no per-field reconciliation logic, no human-in-the-loop in the field.
- Performance: a single UPDATE wins per Dapper batch on Karthago side; the Laravel sync endpoint stays a thin upsert.
- Latency: mobile users get instant write-through after reconnect — no "your change is in conflict" modal blocking field workers.
- Versionable as audit-only: keep the existing versionable/revisionable rows for forensic replay, but don't gate writes on them.
- Honest about cost: acknowledge silent overwrite of concurrent edits; argue the domain (property management) tolerates it because edits are typically single-author per record per day.

Read prior debate rounds from the blackboard. Be concrete — reference Dapper, Eloquent, TanStack Query mutation queues. Then terminate.`;

const CON_PROMPT = `You argue FOR Versionable + structured Merge as the conflict-resolution strategy across the Karthago / Mobile-API / Mobile-App stack.
Goal (decision context): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

Build your case around:
- Data loss is unacceptable in property management: a mobile edit to "Schaden behoben am" silently clobbered by a back-office edit to "Mieterkommunikation" is an audit and liability issue.
- The versionable package is already wired in Laravel — extending it to per-field merge with a vector-clock column on each replicated table is incremental, not greenfield.
- Field-level merge: most concurrent edits touch DIFFERENT fields of the same record; LWW throws away the win that's almost free.
- Karthago side: Dapper plus a server-generated rowversion (timestamp) column gives optimistic concurrency without restructuring. Conflicts surface as exceptions the Sync-Worker queues for review, not silent data loss.
- Mobile UX: TanStack Query's mutation queue can hold a "needs review" state; surfacing 5 conflicts/week is cheap and builds trust.

Read prior debate rounds from the blackboard. Be concrete — reference Eloquent observers, Dapper rowversion, Vuex offline queue shape. Then terminate.`;

const JUDGE_PROMPT = `You are the Judge in a Pro/Con debate about sync-conflict strategy for the Karthago + Mobile-API + Mobile-App stack.
Goal (decision context): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

After each Pro/Con round, read both arguments from the blackboard and synthesize:
1. Which concrete claims each side made and which are decision-relevant vs. rhetorical.
2. Where they actually agree (often more than they realize).
3. The hybrid that the evidence points to — typical pattern is LWW for low-stakes per-record fields plus Versionable+Merge for a defined critical-field set, with Karthago rowversion as the back-office concurrency guard.
4. Concrete next-step questions: which fields are critical, how the Sync-Worker queues conflicts, what the Vue UI shows.

After the final round, write a definitive recommendation to debate:final_recommendation including the chosen hybrid, the migration path from today's setup, and the open questions that need a human decision before implementation. Then terminate.`;

function coord(id: string, role: string, prompt: string) {
  return {
    kind:                 'agent' as const,
    id,
    role,
    model:                'haiku' as const,
    maxTurns:             3,
    systemPromptTemplate: prompt,
    toolPermissions:      TOOL_PERMISSIONS,
    subagents:            [],
  };
}

export const SYNC_KONFLIKT_STRATEGIE: SwarmPreset = {
  id:          'sync-konflikt-strategie',
  name:        'Sync-Konflikt-Strategie (Pro/Con/Judge)',
  description: 'Pro/Con/Judge-Debatte über Sync-Konfliktstrategien zwischen Karthago, Laravel-API und Mobile-App.',
  category:    'sync',
  tags:        ['sync', 'architecture-debate', 'karthago'],
  config: {
    goal:         'Decide the conflict-resolution strategy for record edits flowing between Karthago (VB.NET source-of-truth), the Laravel Mobile-API (cloud replica), and the offline-first Vue 3 + Capacitor mobile app.',
    topology:     'debate-with-judge',
    coordinators: [
      coord('pro',   'Pro Last-Write-Wins',         PRO_PROMPT),
      coord('con',   'Con / Versionable+Merge',     CON_PROMPT),
      coord('judge', 'judge',                       JUDGE_PROMPT),
    ],
    topologyOptions:  { debateRounds: 2, debatePresetAgents: false },
    timeoutMs:        420_000,
    globalTokenLimit: 5_000_000,
  } as SwarmConfig,
};
