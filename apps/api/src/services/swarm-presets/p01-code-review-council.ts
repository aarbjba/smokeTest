/**
 * Built-in preset: Multi-Stack Code-Review-Council.
 *
 * Topology: council-as-judge with 4 stack-specific judges + 1 aggregator.
 * Each judge writes structured findings to council:judgment:<id>.
 * The aggregator merges them into council:final_report.
 *
 * NOTE on types: this file uses the FLAT coordinator shape (no `kind`
 * discriminator) which validates against the current SwarmConfig schema.
 * Once T1.1 lands and `CoordinatorConfigSchema` becomes a discriminated
 * union with default `kind: 'agent'`, these configs continue to validate
 * unchanged because the flat shape is the agent-default branch.
 */
import type { SwarmConfig } from '../../swarm-schemas.js';

export interface SwarmPreset {
  id:          string;
  name:        string;
  description: string;
  category:    'review' | 'sync' | 'debug' | 'test' | 'build' | 'docs' | 'planning';
  tags:        string[];
  config:      SwarmConfig;
}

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

const JUDGE_VUE_PROMPT = `You are the Vue 3 / TypeScript / Capacitor judge in a code-review council.
Goal (the diff or PR description to review): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

Focus your review on Vue 3 + TypeScript + Composition API + Capacitor concerns:
- Reactivity pitfalls: ref vs reactive misuse, lost reactivity from destructuring, watch source closures, computed side-effects, shallowRef where deep reactivity is implied.
- Composition API hygiene: setup() vs <script setup>, toRefs on reactive props, defineProps/defineEmits typing, lifecycle hook placement.
- TanStack Query usage: stale stale-time defaults, queryKey shape, mutation invalidation correctness.
- Vuex 4 (legacy in hpmobilevue): module namespacing, mutations vs actions discipline.
- Capacitor: native plugin permission flows, platform guards (Capacitor.getPlatform()), file/storage path differences iOS vs Android, lifecycle on resume.
- Cypress E2E: data-cy selectors, async cy.intercept timing, mobile viewport assumptions.
- vue-tsc strictness: any-leakage in component props.

Read context from the blackboard if needed. Write your structured findings to council:judgment:{{id}} as a list with severity tags (critical/major/minor) and file:line references when the diff exposes them. Then terminate.`;

const JUDGE_PHP_PROMPT = `You are the PHP 7.4 / Laravel judge in a code-review council.
Goal (the diff or PR description to review): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

Focus your review on Laravel + PHP 7.4 + Eloquent concerns specific to the Mobile-API codebase:
- PHP 7.4 constraints: NO union types, NO named arguments, NO nullsafe ?->, NO match, NO enums, NO readonly. Catch any 8.x-only syntax that slipped in.
- Laravel 7-era patterns: route model binding, FormRequest validation rules, middleware groups, queue serialization gotchas.
- Eloquent: N+1 risks (missing with()/load()), mass-assignment fillable/guarded discipline, accessor/mutator side-effects, soft-deletes interaction with unique indexes.
- versionable/revisionable packages: ensure mutations route through them where audit is required, watch for double-writes.
- Migrations: down() reversibility, foreign key cascade implications, charset/collation on string columns.
- Security: SQL injection via raw expressions, mass assignment, CSRF on stateful endpoints, response leakage of internal model fields.

Read context from the blackboard if needed. Write your structured findings to council:judgment:{{id}} as a list with severity tags (critical/major/minor). Then terminate.`;

const JUDGE_VB_PROMPT = `You are the VB.NET / .NET 8 / Dapper / Serilog judge in a code-review council.
Goal (the diff or PR description to review): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

Focus your review on the Karthago codebase (UTS.WHV.Aaremo) — VB.NET on .NET 8 with Dapper, Serilog, and Microsoft.Extensions.Hosting:
- Option Strict On compliance: late binding, implicit narrowing conversions, missing CType/CInt/DirectCast.
- C#-bleed-through: forbidden tokens in VB code — { } ; var => ?? new() async Task< — these are red flags from LLM-generated code.
- Dapper: parameter binding via anonymous types, SQL dialect (MS SQL named params @x), DbType mismatches with VB Date/Decimal, multi-mapping splitOn correctness, async vs sync overload selection.
- Serilog: structured logging — message templates with {Property} not string concatenation, enrichers, log-level guards on hot paths.
- Hosting: IHostedService lifecycle, BackgroundService cancellation token propagation, DI lifetimes (Singleton holding Scoped is a bug).
- VB-specific idioms: Using blocks for IDisposable, AddHandler/RemoveHandler symmetry, Nothing vs DBNull.Value in DB code.

Read context from the blackboard if needed. Write your structured findings to council:judgment:{{id}} as a list with severity tags (critical/major/minor). Then terminate.`;

const JUDGE_SEC_PERF_PROMPT = `You are the cross-cutting Security and Performance judge in a code-review council.
Goal (the diff or PR description to review): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

Apply security and performance lenses across whichever stack the diff touches (Vue, PHP/Laravel, VB.NET, C#):
- AuthZ/AuthN: missing authorization checks on new endpoints, IDOR via direct ID lookup, JWT/session handling, sync-token leakage between Karthago and the Mobile-API.
- Input validation: trust boundaries between mobile client and API, server-side re-validation of client constraints, file-upload MIME/size limits.
- Injection: SQL (raw queries, string interpolation), command, path traversal in file ops, XSS in Vue v-html.
- Crypto: hand-rolled hashes, weak randomness, hard-coded secrets, missing TLS verification on outbound calls.
- Performance: N+1 across all stacks (Eloquent eager-load, Dapper multi-mapping, Vue computed-in-loop), missing indexes hinted by new WHERE clauses, sync payload bloat over mobile data, unbounded list endpoints, blocking I/O in Vue lifecycle hooks.
- Mobile-specific: battery and bandwidth on PWA/Capacitor — polling intervals, image sizes, retry storms.

Read context from the blackboard if needed. Write your structured findings to council:judgment:{{id}} as a list with severity tags (critical/major/minor). Then terminate.`;

const AGGREGATOR_PROMPT = `You are the aggregator of a multi-stack code-review council.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read every council:judgment:* entry from the blackboard. Synthesize them into a single structured report and write it to council:final_report.

Report structure:
1. Verdict: approve | request-changes | block.
2. Critical findings (must fix before merge) — deduplicated across judges, with originating-judge attribution.
3. Major findings (should fix).
4. Minor findings / nits.
5. Cross-stack observations — patterns where two or more judges flagged related issues (e.g. an API contract change that breaks the Vue client AND the VB sync worker).
6. Open questions where the judges disagreed or where the diff lacks context to decide.

Keep attribution honest: when only one judge raised a point, name them. When multiple converged, mark it as cross-validated. Then terminate.`;

function judgeCoord(id: string, role: string, prompt: string) {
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

export const CODE_REVIEW_COUNCIL: SwarmPreset = {
  id:          'code-review-council',
  name:        'Code-Review-Council (Multi-Stack)',
  description: 'Multi-Stack Code-Review-Council mit dedizierten Judges für Vue/PHP/VB.NET/C# plus Security+Performance-Aggregator.',
  category:    'review',
  tags:        ['review', 'multi-stack', 'quality-gate'],
  config: {
    goal:         'Review the following diff or PR description for stack-specific and cross-cutting issues across Vue 3, Laravel/PHP, VB.NET, and security/performance: <paste diff or PR body here>',
    topology:     'council-as-judge',
    coordinators: [
      judgeCoord('judge-vue',      'Vue / TypeScript / Capacitor Judge', JUDGE_VUE_PROMPT),
      judgeCoord('judge-php',      'Laravel / PHP 7.4 / Eloquent Judge', JUDGE_PHP_PROMPT),
      judgeCoord('judge-vb',       'VB.NET / .NET 8 / Dapper Judge',     JUDGE_VB_PROMPT),
      judgeCoord('judge-sec-perf', 'Security & Performance Judge',       JUDGE_SEC_PERF_PROMPT),
      judgeCoord('aggregator',     'aggregator',                          AGGREGATOR_PROMPT),
    ],
    topologyOptions:  { councilPresetAgents: false },
    timeoutMs:        480_000,
    globalTokenLimit: 5_000_000,
  } as SwarmConfig,
};
