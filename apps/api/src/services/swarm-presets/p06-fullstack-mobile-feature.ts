/**
 * Built-in preset: Full-Stack Mobile Feature.
 *
 * NESTED preset (depth 2). Outer topology is `agent-rearrange`:
 *   spec -> [vue, php, sync, vb] -> integration -> reviewer
 *
 * The four middle slots are sub-swarms cloned from the single-stack builder
 * presets (p02 Vue, p03 Laravel, p04 VB.NET, p05 C# sync). Each sub-swarm's
 * goal is templated to the spec field that names its responsibility.
 *
 * NODE-COUNT TRIMMING:
 * The combined raw node count of p02+p03+p04+p05 plus our 7 outer coords
 * exceeds the MAX_NODES (30) limit enforced by the nesting validator. We
 * therefore trim the embedded sub-swarms to their core builder pipelines:
 *   - vue (p02):  drop inner review council  →  3 stages (spec/scaffold/implement)
 *   - php (p03):  drop inner MoA aggregator  →  4 layer experts under director
 *   - sync (p05): drop inner review council  →  3 stages (analyze/interface/implement)
 *   - vb (p04):   keep all 4 stages (already minimal)
 * The outer `integration` and `reviewer` agents perform the cross-cutting
 * review that the dropped inner councils would have done locally.
 *
 * All sub-swarm slots use failureMode: 'abort' — a failed sub-stack breaks
 * the integration plan; downstream stages cannot proceed without it.
 *
 * Embeddings deep-clone the source preset's `.config` so that mutating the
 * goal here cannot accidentally rewrite the shared singleton exported by
 * the source preset module.
 */
import type { SwarmConfig } from '../../swarm-schemas.js';
import type { SwarmPreset } from './p01-code-review-council.js';
import { VUE3_MOBILE_COMPONENT_BUILDER }    from './p02-vue3-mobile-component-builder.js';
import { LARAVEL_PHP74_ENDPOINT_BUILDER }   from './p03-laravel-php74-endpoint-builder.js';
import { VBNET_KARTHAGO_SERVICE_BUILDER }   from './p04-vbnet-karthago-service-builder.js';
import { CSHARP_SYNC_WORKER_BUILDER }       from './p05-csharp-sync-worker-builder.js';
import { validateNesting }                  from '../swarm-runtime-langgraph/nesting-validator.js';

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

const SPEC_PROMPT = `You are the spec architect for a full-stack mobile feature.
Goal (high-level user-facing feature request): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

The HausPerfekt mobile stack spans four codebases that this feature will touch end-to-end:
- hpmobilevue (Vue 3 + Capacitor mobile UI)
- Mobile-API (Laravel 7 / PHP 7.4 backend serving the mobile app)
- HausPerfekt.Mobile.Sync (C# .NET 8 worker syncing data between Mobile-API and Karthago)
- UTS.WHV.Aaremo / Karthago (VB.NET .NET 8 master system)

Decompose the feature into a structured spec and write it to blackboard key rearrange:step_0:spec as JSON with EXACTLY these fields:
{
  "user_story":              "As a <role> I want <capability> so that <benefit>",
  "vue_responsibilities":    "<concrete description of the Vue 3 component(s) needed: name, screens, props, store interactions, mobile concerns>",
  "php_endpoint_signature":  "<HTTP verb + path + request shape + response shape + auth requirements + audit/versioning needs>",
  "sync_worker_role":        "<which entity, sync direction (push/pull/bidirectional), conflict-detection signal, idempotency key>",
  "vb_karthago_changes":     "<which Karthago service/repository needs to expose or consume data, Dapper queries, DI lifetime, integration module>",
  "integration_concerns":    "<API contract verification, Capacitor offline-queue handling, sync conflict scenarios, deployment ordering, rollback considerations>"
}

Be concrete. Each field is the verbatim goal that the corresponding stack-specific sub-swarm will receive. Then terminate.`;

const INTEGRATION_PROMPT = `You are the integration planner.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read every rearrange:step_1:* output from the blackboard:
- rearrange:step_1:vue   (Vue 3 component implementation + review)
- rearrange:step_1:php   (Laravel endpoint patch)
- rearrange:step_1:sync  (C# sync worker)
- rearrange:step_1:vb    (VB.NET Karthago service)

Produce an integration plan and write it to rearrange:step_2:integration. Required sections:
1. End-to-end test flow: a numbered sequence of user actions in the mobile app and the expected back-end side-effects across all 4 stacks.
2. API contract verification: list every Vue→PHP, PHP→Sync, Sync→Karthago contact point and confirm field names + types match across the implementations.
3. Capacitor offline-queue handling: how mutations are buffered when the device is offline, replay order on reconnect, dedup via idempotency key.
4. Sync conflict resolution scenario: walk through what happens when the same record is edited offline in mobile AND directly in Karthago, citing the conflict signal chosen by the sync worker.
5. Deployment ordering: which stack must ship first to keep older clients working (typically: DB migration → VB.NET → Sync → PHP → Mobile).
6. Open questions: contradictions or gaps you spotted between the four implementations.

Then terminate.`;

const REVIEWER_PROMPT = `You are the cross-cutting reviewer.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read rearrange:step_0:spec, every rearrange:step_1:* sub-swarm output, and rearrange:step_2:integration.

Produce a final ship-readiness review with:
1. Verdict: ship | request-changes | block — one-line justification.
2. Breaking-change risks: any field rename, removed endpoint, or schema change that breaks an older mobile client still in users' pockets. Mobile clients update lazily; assume N-2 versions in the wild.
3. Deployment order check: confirm or correct the integration plan's deployment ordering. Flag any irreversible step that needs a feature flag.
4. Rollback strategy: per stack, what does "undo" look like? DB migration down(), code revert, sync replay considerations.
5. Cross-cutting concerns the integration planner missed (auth scopes, rate limits, log correlation IDs across stacks, monitoring hooks).
6. Critical issues that block ship.

Then terminate.`;

function agentCoord(id: string, role: string, prompt: string, maxTurns = 4) {
  return {
    kind:                 'agent' as const,
    id,
    role,
    model:                'haiku' as const,
    maxTurns,
    systemPromptTemplate: prompt,
    toolPermissions:      TOOL_PERMISSIONS,
    subagents:            [],
  };
}

// ─── Sub-swarm cloning ───────────────────────────────────────────────────────
//
// Deep-clone the source preset's `.config` (NEVER mutate the singleton exported
// from the source module — other presets and tests share that reference).
// After cloning we mutate the goal to a template placeholder pointing at the
// spec field this sub-swarm consumes, and we trim coordinators down to the
// minimum needed to fit under MAX_NODES (see header).

function cloneConfig(source: SwarmConfig): SwarmConfig {
  return JSON.parse(JSON.stringify(source));
}

const VUE_SUB_SWARM_CONFIG: SwarmConfig = (() => {
  const cfg = cloneConfig(VUE3_MOBILE_COMPONENT_BUILDER.config);
  cfg.goal = 'Build the Vue 3 mobile component described in spec.vue_responsibilities (read rearrange:step_0:spec from the blackboard for the full spec). Caller expects the implemented .vue file at stage_2 and component file paths in your final response.';
  // Trim: drop the inner review sub-swarm (the outer reviewer covers cross-cutting review).
  cfg.coordinators = cfg.coordinators.filter((c) => c.id !== 'review');
  cfg.globalTokenLimit = 5_000_000;
  cfg.timeoutMs        = 540_000;
  return cfg;
})();

const PHP_SUB_SWARM_CONFIG: SwarmConfig = (() => {
  const cfg = cloneConfig(LARAVEL_PHP74_ENDPOINT_BUILDER.config);
  cfg.goal = 'Build the Laravel 7 / PHP 7.4 endpoint described in spec.php_endpoint_signature (read rearrange:step_0:spec from the blackboard for the full spec). Caller expects the assembled patch at moa:final_patch.';
  // Trim: drop the inner MoA aggregator inside the worker sub-swarm.
  // The outer integration agent will assemble layer outputs across all 4 stacks.
  for (const coord of cfg.coordinators) {
    if (coord.kind === 'subSwarm' && coord.id === 'worker') {
      coord.config.coordinators = coord.config.coordinators.filter(
        (c) => c.id !== 'inner-aggregator',
      );
    }
  }
  cfg.globalTokenLimit = 5_000_000;
  cfg.timeoutMs        = 600_000;
  return cfg;
})();

const SYNC_SUB_SWARM_CONFIG: SwarmConfig = (() => {
  const cfg = cloneConfig(CSHARP_SYNC_WORKER_BUILDER.config);
  cfg.goal = 'Build the C# sync worker described in spec.sync_worker_role (read rearrange:step_0:spec from the blackboard for the full spec). Caller expects the .cs file at stage_2.';
  // Trim: drop the inner review sub-swarm (outer reviewer covers cross-cutting concerns).
  cfg.coordinators = cfg.coordinators.filter((c) => c.id !== 'review');
  cfg.globalTokenLimit = 5_000_000;
  cfg.timeoutMs        = 540_000;
  return cfg;
})();

const VB_SUB_SWARM_CONFIG: SwarmConfig = (() => {
  const cfg = cloneConfig(VBNET_KARTHAGO_SERVICE_BUILDER.config);
  cfg.goal = 'Build the VB.NET Karthago service described in spec.vb_karthago_changes (read rearrange:step_0:spec from the blackboard for the full spec). Caller expects stage_1..stage_4 outputs (repository / service / wireup / smoke test).';
  // p04 worker is already a 4-stage minimum sequential pipeline; no further trim needed.
  cfg.globalTokenLimit = 5_000_000;
  cfg.timeoutMs        = 600_000;
  return cfg;
})();

export const FULLSTACK_MOBILE_FEATURE: SwarmPreset = {
  id:          'fullstack-mobile-feature',
  name:        'Full-Stack Mobile Feature (End-to-End)',
  description: 'End-to-End Full-Stack Feature für die HausPerfekt-Mobile-Stack: Vue 3 Component, Laravel-API-Endpoint, C#-Sync-Worker und VB.NET-Karthago-Service parallel via Sub-Swarms, mit Integration- und Review-Stage.',
  category:    'build',
  tags:        ['fullstack', 'mobile', 'e2e', 'vue', 'php', 'csharp', 'vbnet'],
  config: {
    goal:         'Implement an end-to-end mobile feature that spans Vue 3 (hpmobilevue), Laravel/PHP 7.4 (Mobile-API), C# .NET 8 sync worker (HausPerfekt.Mobile.Sync) and VB.NET .NET 8 (Karthago/Aaremo): <describe the user-facing capability, the data it touches, and any audit/sync constraints here>',
    topology:     'agent-rearrange',
    coordinators: [
      agentCoord('spec', 'spec architect (decomposes feature across 4 stacks)', SPEC_PROMPT),
      {
        kind:        'subSwarm' as const,
        id:          'vue',
        failureMode: 'abort' as const,
        config:      VUE_SUB_SWARM_CONFIG,
      },
      {
        kind:        'subSwarm' as const,
        id:          'php',
        failureMode: 'abort' as const,
        config:      PHP_SUB_SWARM_CONFIG,
      },
      {
        kind:        'subSwarm' as const,
        id:          'sync',
        failureMode: 'abort' as const,
        config:      SYNC_SUB_SWARM_CONFIG,
      },
      {
        kind:        'subSwarm' as const,
        id:          'vb',
        failureMode: 'abort' as const,
        config:      VB_SUB_SWARM_CONFIG,
      },
      agentCoord('integration', 'integration planner (E2E + contracts + offline + sync conflict)', INTEGRATION_PROMPT),
      agentCoord('reviewer',    'cross-cutting reviewer (breaking changes, deploy order, rollback)', REVIEWER_PROMPT),
    ],
    topologyOptions: {
      agentRearrangeFlow:         'spec -> vue, php, sync, vb -> integration -> reviewer',
      agentRearrangeLoops:        1,
      agentRearrangePresetAgents: false,
    },
    timeoutMs:        1_800_000,
    globalTokenLimit: 20_000_000,
  } as SwarmConfig,
};

// ─── Self-validation guard (runs once at module load) ────────────────────────
//
// The nesting validator is the source of truth for depth/node-count limits.
// Catching a violation at module-evaluation time fails the API boot loudly
// instead of silently shipping a preset the runtime would later reject.
{
  const result = validateNesting(FULLSTACK_MOBILE_FEATURE.config);
  if (!result.valid) {
    throw new Error(
      `Preset "${FULLSTACK_MOBILE_FEATURE.id}" failed nesting validation: ` +
      `depth=${result.depth} nodeCount=${result.nodeCount} errors=${JSON.stringify(result.errors)}`,
    );
  }
}
