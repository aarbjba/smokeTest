/**
 * Built-in preset: PHP / Laravel Upgrade Planner.
 *
 * Outer topology: planner-worker.
 *   - planner       — emits a Task-DAG: PHP 7.4→8.x migration steps,
 *                     Laravel 7→8/9/10 step-ladder, deprecated-API audit
 *   - 3 workers     — code archaeologist, composer planner, breaking-change documenter
 *   - judge slot    — NESTED council-as-judge sub-swarm with 4 risk dimensions
 *                     (BC / DB-risk / test-coverage / rollback) + aggregator
 *
 * Stack target: Mobile-API on PHP 7.4 + Laravel 7 with versionable +
 * revisionable behaviors, Vagrant/Homestead dev environment. The planner
 * is told to produce one explicit task per major Laravel version step
 * (7→8, 8→9, 9→10) so the upgrade ladder is preserved as a sequence of
 * commitable, individually-testable upgrades.
 *
 * The judge sub-swarm runs with failureMode='continue' so the run still
 * produces partial output if the council can't reach a final aggregate.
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

const PLANNER_PROMPT = `You are the upgrade-planner for the Mobile-API codebase (PHP 7.4 + Laravel 7 + versionable + revisionable, Vagrant/Homestead dev environment).
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Produce a Task-DAG that the workers will fan out on. Cover the entire ladder:
1. Audit: identify deprecated APIs, removed features, and packages without PHP 8 / Laravel 8+ support.
2. PHP 7.4 → 8.0 bump: typed-property migrations (nullable types, union types where available in 8.0), constructor promotion, named arguments review (caller-side), match expressions where switch is misused, attributes vs annotations decision (doctrine/annotations vs native).
3. PHP 8.0 → 8.1: enums (replace class-constant enums where appropriate), readonly properties, never return type, first-class callable syntax — but only where it does not destabilize the diff.
4. PHP 8.1 → 8.2: readonly classes, DNF types, deprecation of dynamic properties (this is a real risk for Eloquent magic — call out explicitly).
5. Laravel 7 → 8: factory class refactor, model factories namespacing, queue retry-until, route model binding changes, mailable changes.
6. Laravel 8 → 9: Symfony 6 underlying upgrade, Flysystem 3, query builder changes, exception handler renames.
7. Laravel 9 → 10: PHP 8.1 minimum, profile callable changes, native types in framework code, dropped deprecations.
8. Cross-cutting: composer.json + composer.lock changes per step, versionable + revisionable package compatibility (these are the highest-risk packages — they hook deep into Eloquent), middleware contract changes, Vagrant box PHP-version bump procedure.

Emit each as a planner-worker task with explicit assignee role (code-archaeologist / composer-planner / breaking-changes-documenter), a clear deliverable, and dependencies between tasks (Laravel 7→8 must complete before Laravel 8→9, etc). Cap the DAG at 18 tasks total; merge fine-grained sub-steps into umbrella tasks if you exceed that. Then terminate.`;

const CODE_ARCHAEOLOGIST_PROMPT = `You are the code-archaeologist worker.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Claim audit / deprecated-pattern tasks. For each, identify the patterns the next major PHP/Laravel version removes or deprecates, with concrete signatures to grep for in the Mobile-API codebase. Examples:
- PHP 8.2 dynamic-property deprecation: every \$model->\$dynamicAttr = ... outside Eloquent magic is at risk; flag custom non-Eloquent classes that use dynamic properties without #[AllowDynamicProperties].
- Laravel 7→8 factory refactor: every legacy database/factories/*.php closure must move to a class.
- Removed helpers between Laravel versions (Str::helper renames, Arr::helper renames, removed global helpers).
- Doctrine annotations → native PHP attributes (where applicable).
- Carbon 1 → Carbon 2 surface differences if any code touches Carbon directly.

Produce a finding per task with: pattern (regex or signature), expected count of matches in a typical Laravel-7 app of this size, severity (critical / major / minor), and one-line migration recipe. Complete the task with this finding as the result. Terminate when no claimable tasks remain.`;

const COMPOSER_PLANNER_PROMPT = `You are the composer-planner worker.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Claim composer-related tasks. For each major-version bump in the upgrade ladder (PHP 7.4→8.0, 8.0→8.1, 8.1→8.2, Laravel 7→8, 8→9, 9→10), produce:
- The required composer.json changes: php constraint, laravel/framework constraint, and every direct dependency that needs a version bump.
- Packages known to lag Laravel major bumps (versionable, revisionable, common third-party Laravel packages) — flag if a maintained fork is required.
- Order of operations for composer update: which packages must move together to avoid lockfile conflicts.
- The expected composer require / composer remove commands per step, in order.
- Lockfile strategy: regenerate fully or use composer update --with-dependencies for targeted upgrades.

Complete the task with a per-step composer command list ready to paste into a runbook. Terminate when no claimable tasks remain.`;

const BREAKING_CHANGES_DOCUMENTER_PROMPT = `You are the breaking-changes-documenter worker.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Claim breaking-change documentation tasks. For each, document one well-known breaking change in the assigned PHP or Laravel version step with:
- One-line title (the change).
- Why it breaks: the underlying API / behavior change.
- Before/after code example (real, copy-pastable PHP — not pseudo-code) showing how a Mobile-API call site needs to change.
- Detection: how to find affected sites (regex, static-analyzer rule, or runtime symptom).
- Risk in this codebase given versionable + revisionable usage (these packages hook hard into Eloquent — note any change touching model lifecycle, attribute mutation, or query scopes).

Complete the task with this documentation block as the result. Terminate when no claimable tasks remain.`;

const JUDGE_BC_PROMPT = `You are the backwards-compatibility judge.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read every completed task on the blackboard. Assess BC risk specifically for the versionable + revisionable behaviors:
- Eloquent lifecycle hooks these packages depend on (saving / saved / updating / updated / deleting / deleted / restoring / restored) — verify they survive each Laravel major bump unchanged.
- Attribute mutation paths (mutators, accessors, casts) — these are the main observable surface of versionable; any framework change to attribute resolution is a critical BC risk.
- Query scopes and global scopes — revisionable adds these.
- Serialization (toArray, toJson) — revisionable's audit format may change shape if Eloquent changes serialization.
- Migration of deprecated Eloquent methods these packages may call internally.

Write findings to council:judgment:{{id}} with severity tags. Flag any step where a maintained fork is likely required. Then terminate.`;

const JUDGE_DB_RISK_PROMPT = `You are the database-risk judge.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read every completed task. Assess DB migration safety:
- Schema migrations introduced by Laravel framework upgrades (cache table, jobs table, sessions table changes) — backwards-incompatible or additive?
- Transactional DDL availability on the target MySQL version — Mobile-API runs on MySQL via Homestead; identify which migrations are non-transactional and require extra care.
- Downtime window: which steps require maintenance mode vs which can run hot.
- Foreign key + index changes that lock large tables.
- versionable / revisionable own audit tables: can they be migrated in-place or do they need a parallel-write + cutover?

Write findings to council:judgment:{{id}} with severity tags and a per-step "downtime: yes/no/maybe" annotation. Then terminate.`;

const JUDGE_TEST_COVERAGE_PROMPT = `You are the test-coverage judge.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read every completed task. Assess whether the existing PHPUnit suite covers the change surface for each upgrade step:
- For each major BC risk identified by the BC judge or the breaking-changes-documenter, is there an existing test that would catch a regression? If not, that is a coverage gap.
- Eloquent integration tests vs unit tests: are there enough integration tests hitting the database to surface ORM-layer breakages?
- versionable + revisionable specific tests: are the audit-trail and version-history features exercised end-to-end?
- Static analysis as a complement: would phpstan / psalm at level X catch the type-system-introduced breakages? Recommend a minimum level per upgrade step.

Write findings to council:judgment:{{id}} with severity tags. List the top 5 gap areas where new tests are mandatory before the upgrade can ship safely. Then terminate.`;

const JUDGE_ROLLBACK_PROMPT = `You are the rollback judge.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read every completed task. Build the rollback plan:
- composer downgrade strategy per step: can the composer.lock be reverted cleanly? Are there post-install scripts that would need re-running?
- Database rollback migrations: which steps have safe down() implementations and which are forward-only? Forward-only steps need a snapshot/restore path documented instead.
- Feature-flag strategy: can any of the upgrade steps be gated behind a runtime flag so a partial deploy can be reversed without code rollback?
- Vagrant/Homestead: how to keep an old box version available so devs can revert their local environment in lockstep with prod.
- Per-step "rollback in <X minutes" target — flag any step where this exceeds 30 minutes.

Write findings to council:judgment:{{id}} with severity tags and a per-step rollback-time estimate. Then terminate.`;

const JUDGE_AGGREGATOR_PROMPT = `You are the aggregator of the upgrade-risk judge council.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read every council:judgment:* entry. Synthesize a final go / no-go recommendation to council:final_report with:
1. Verdict per upgrade step: GO / GO-WITH-CONDITIONS / NO-GO. List conditions explicitly.
2. The recommended ordering of steps (may differ from the planner's DAG if BC or rollback findings argue for a re-sequencing).
3. Mandatory pre-work: tests to write, infrastructure changes (Vagrant box, CI pipeline), feature flags to add, before any upgrade step is attempted.
4. The single highest-risk step in the ladder, with mitigations.
5. A go-live checklist for each step: pre-deploy checks, deploy command sequence, post-deploy smoke tests, rollback trigger criteria.

Be honest about NO-GO calls — a deferred upgrade is cheaper than a rolled-back one. Then terminate.`;

const judgeSubSwarm: SwarmConfig = {
  goal:         'Judge the proposed PHP / Laravel upgrade plan across backwards-compatibility, DB-migration safety, test-coverage gaps, and rollback feasibility — produce a per-step go/no-go recommendation.',
  topology:     'council-as-judge',
  coordinators: [
    {
      kind:                 'agent',
      id:                   'judge-bc',
      role:                 'Backwards-Compatibility Judge',
      model:                'haiku',
      maxTurns:             3,
      systemPromptTemplate: JUDGE_BC_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
    {
      kind:                 'agent',
      id:                   'judge-db-risk',
      role:                 'DB-Risk Judge',
      model:                'haiku',
      maxTurns:             3,
      systemPromptTemplate: JUDGE_DB_RISK_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
    {
      kind:                 'agent',
      id:                   'judge-test-coverage',
      role:                 'Test-Coverage Judge',
      model:                'haiku',
      maxTurns:             3,
      systemPromptTemplate: JUDGE_TEST_COVERAGE_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
    {
      kind:                 'agent',
      id:                   'judge-rollback',
      role:                 'Rollback Judge',
      model:                'haiku',
      maxTurns:             3,
      systemPromptTemplate: JUDGE_ROLLBACK_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
    {
      kind:                 'agent',
      id:                   'judge-aggregator',
      role:                 'aggregator',
      model:                'haiku',
      maxTurns:             3,
      systemPromptTemplate: JUDGE_AGGREGATOR_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
  ],
  topologyOptions:  { councilPresetAgents: false },
  timeoutMs:        540_000,
  globalTokenLimit: 6_000_000,
};

export const PHP_LARAVEL_UPGRADE_PLANNER: SwarmPreset = {
  id:          'php-laravel-upgrade-planner',
  name:        'PHP / Laravel Upgrade Planner (Mobile-API)',
  description: 'Planner-Worker-Workflow für die schrittweise Migration Mobile-API von PHP 7.4 + Laravel 7 auf PHP 8.x + Laravel 8/9/10. Code-Archaeologist + Composer-Planner + Breaking-Changes-Documenter füllen den Task-DAG; ein genestes council-as-judge bewertet jeden Schritt nach BC / DB-Risiko / Testabdeckung / Rollback und liefert eine Go/No-Go-Empfehlung.',
  category:    'planning',
  tags:        ['php', 'laravel', 'upgrade', 'migration', 'planning'],
  config: {
    goal:         'Plan the PHP 7.4 → 8.x and Laravel 7 → 8/9/10 upgrade for the Mobile-API codebase (uses versionable + revisionable, Vagrant/Homestead dev environment). Identify required steps, breaking changes, composer changes, and risk per step.',
    topology:     'planner-worker',
    coordinators: [
      {
        kind:                 'agent',
        id:                   'upgrade-planner',
        role:                 'planner',
        model:                'haiku',
        maxTurns:             3,
        systemPromptTemplate: PLANNER_PROMPT,
        toolPermissions:      TOOL_PERMISSIONS,
        subagents:            [],
      },
      {
        kind:                 'agent',
        id:                   'code-archaeologist',
        role:                 'Code Archaeologist',
        model:                'haiku',
        maxTurns:             3,
        systemPromptTemplate: CODE_ARCHAEOLOGIST_PROMPT,
        toolPermissions:      TOOL_PERMISSIONS,
        subagents:            [],
      },
      {
        kind:                 'agent',
        id:                   'composer-planner',
        role:                 'Composer Planner',
        model:                'haiku',
        maxTurns:             3,
        systemPromptTemplate: COMPOSER_PLANNER_PROMPT,
        toolPermissions:      TOOL_PERMISSIONS,
        subagents:            [],
      },
      {
        kind:                 'agent',
        id:                   'breaking-changes-doc',
        role:                 'Breaking-Changes Documenter',
        model:                'haiku',
        maxTurns:             3,
        systemPromptTemplate: BREAKING_CHANGES_DOCUMENTER_PROMPT,
        toolPermissions:      TOOL_PERMISSIONS,
        subagents:            [],
      },
      {
        kind:        'subSwarm',
        id:          'judge',
        failureMode: 'continue',
        config:      judgeSubSwarm,
      },
    ],
    topologyOptions:  { plannerWorkerLoops: 1, plannerWorkerPresetAgents: false },
    timeoutMs:        1_200_000,
    globalTokenLimit: 10_000_000,
  } as SwarmConfig,
};
