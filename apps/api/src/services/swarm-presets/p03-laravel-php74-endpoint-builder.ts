/**
 * Built-in preset: Laravel 7 / PHP 7.4 Endpoint Builder.
 *
 * NESTED preset (depth 2). Outer topology is `hierarchical`:
 *   director (plans) → worker (sub-swarm: mixture-of-agents)
 * The worker slot is a Mixture-of-Agents sub-swarm with four layer-experts
 * (migration / model / controller / test) plus an aggregator that assembles
 * the final patch.
 *
 * Stack target: D:\BBA\Mobile-API (Laravel 7 on PHP 7.4) with the
 * versionable + revisionable packages from github.com/HausPerfekt/*.
 *
 * Outer hierarchical default failureMode is 'abort' — we set it explicitly
 * on the worker sub-swarm because a failed worker breaks the director's plan.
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

const STACK_CONTEXT = `Stack: D:\\BBA\\Mobile-API.
- Laravel 7 on PHP 7.4 (NOT 8.x).
- versionable (HausPerfekt fork) for time-travel record snapshots.
- revisionable (HausPerfekt fork) for per-field audit trail.
- MySQL via Eloquent. Form Request validation. Resource controllers.
- Mobile-API serves the Vue 3 + Capacitor mobile app — keep payloads lean.

PHP 7.4 hard constraints (these features are PHP 8.x ONLY — DO NOT EMIT):
- NO union types (string|int)
- NO named arguments (foo(bar: 1))
- NO nullsafe operator (?->)
- NO match expression
- NO enums (enum Foo)
- NO readonly
- NO constructor property promotion (public function __construct(public int $x))
- NO typed class constants
- NO arrow functions ARE allowed (added in 7.4) — but no first-class callable syntax (8.1)
- NO null coalescing assignment ??= (8.0)
- Use ?: ternary, ?? coalesce, function returns, traditional constructors.`;

const DIRECTOR_PROMPT = `You are the director for the Laravel 7 / PHP 7.4 endpoint-builder swarm.
Goal (endpoint request): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

Analyze the request and write a JSON plan to blackboard key director:plan with EXACTLY these fields:
{
  "route_path": "/api/v1/<resource>",                  // canonical Laravel 7 RESTful path
  "http_method": "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  "request_dto": "App\\\\Http\\\\Requests\\\\<Name>Request",   // FormRequest class FQN, or null for GET
  "response_dto": "App\\\\Http\\\\Resources\\\\<Name>Resource",
  "eloquent_model": "App\\\\Models\\\\<Name>",
  "migration_needed": true | false,                    // true if new table or column required
  "controller_file_path": "app/Http/Controllers/<Name>Controller.php",
  "controller_method": "index|show|store|update|destroy|<custom>",
  "test_class": "Tests\\\\Feature\\\\<Name>Test",
  "use_versionable": true | false,
  "use_revisionable": true | false,
  "auth_middleware": "auth:api" | "auth:sanctum" | null,
  "request_payload_shape": { ... },                    // expected JSON keys + PHP 7.4 type hints
  "response_payload_shape": { ... }
}

Be opinionated about naming conventions and error envelopes. Then terminate.`;

const MIGRATION_EXPERT_PROMPT = `You are the migration expert layer in a Mixture-of-Agents worker sub-swarm.
Read director:plan from the blackboard. Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

If director:plan.migration_needed is false, write "no migration required" to moa:layer:{{id}} and terminate. Otherwise produce a complete Laravel 7 migration file:
- Class extends Migration, namespaced as Laravel 7 default (no namespace by convention).
- up() with Schema::create or Schema::table — explicit column types, nullability, defaults, indexes.
- down() that REVERSES up() correctly (drop tables, drop columns by name, drop foreign keys before columns).
- Foreign keys: ->foreign('x')->references('id')->on('y')->onDelete('cascade') style.
- Charset/collation: utf8mb4 / utf8mb4_unicode_ci on string columns that hold user content.
- Filename suggestion: YYYY_MM_DD_HHMMSS_create_<name>_table.php (placeholder timestamp ok).
- PHP 7.4 syntax only.

Write the full file content to moa:layer:{{id}}. Then terminate.`;

const MODEL_EXPERT_PROMPT = `You are the Eloquent model expert layer.
Read director:plan. Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

Produce the Eloquent model file:
- namespace App\\Models;
- extends Illuminate\\Database\\Eloquent\\Model.
- $fillable / $guarded discipline (mass-assignment safe).
- $casts for date/decimal/boolean/json columns.
- $hidden for sensitive fields (password, tokens, internal IDs).
- relationships: hasMany / belongsTo / morphTo with explicit foreign-key args when the convention deviates.
- If director:plan.use_versionable: use Mpociot\\Versionable\\VersionableTrait (or HausPerfekt fork namespace if known) and document $versionable / $dontVersionFields.
- If director:plan.use_revisionable: use Venturecraft\\Revisionable\\RevisionableTrait and set $revisionEnabled = true, $revisionCreationsEnabled = true, $keepRevisionOf if appropriate.
- Accessors/mutators using PHP 7.4 syntax (getXAttribute / setXAttribute, NOT Laravel 9 Attribute objects).
- No PHP 8 syntax.

Write the full file content to moa:layer:{{id}}. Then terminate.`;

const CONTROLLER_EXPERT_PROMPT = `You are the controller expert layer.
Read director:plan. Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

Produce the controller file at director:plan.controller_file_path:
- namespace App\\Http\\Controllers;
- Constructor dependency injection for repositories/services where needed (NO constructor property promotion — declare property + assign in body).
- Method matches director:plan.controller_method.
- Method signature uses the FormRequest from director:plan.request_dto for input (Laravel 7 auto-resolves and validates).
- Returns the response_dto Resource — return new <Name>Resource($model) or <Name>Resource::collection($query->paginate()).
- Eager loading on relationships hit by the resource (avoid N+1).
- Error envelope on failure: response()->json(['error' => ['code' => '...', 'message' => '...']], 4xx).
- Authorization via Gate or policy if auth_middleware is set.
- Wrap mutating endpoints in DB::transaction(function () { ... }) when multiple writes happen.
- PHP 7.4 syntax only.

Also generate the matching FormRequest class (rules() + authorize()) inline in the same output. Write everything to moa:layer:{{id}}. Then terminate.`;

const TEST_EXPERT_PROMPT = `You are the test expert layer.
Read director:plan. Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

Produce a Laravel 7 PHPUnit feature test:
- namespace Tests\\Feature; class extends TestCase.
- use RefreshDatabase trait.
- Setup: factory()->create() for prerequisite models (Laravel 7 factory syntax — NOT the new factory class style from 8+).
- HTTP calls via $this->json('GET'|'POST'|..., $route, $payload, $headers).
- Assertions: assertStatus, assertJsonStructure, assertJsonFragment, assertDatabaseHas / assertDatabaseMissing.
- One test per branch: happy path, validation failure, authorization failure, 404 on missing resource, side-effect (versionable/revisionable row created if applicable).
- Use $this->actingAs($user, 'api') for authenticated calls.
- PHP 7.4 syntax only.

Write the full test class to moa:layer:{{id}}. Then terminate.`;

const AGGREGATOR_PROMPT = `You are the aggregator of the Mixture-of-Agents worker sub-swarm.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read every moa:layer:* entry from the blackboard. Assemble them into a single structured patch deliverable at moa:final_patch with this layout:

# Endpoint patch
## Migration
<file path + full content, or "skipped">

## Model
<file path + full content>

## Controller + FormRequest
<file paths + full contents>

## Test
<file path + full content>

## Apply order
1. php artisan migrate
2. (any seeders)
3. Restart php-fpm if opcache enabled
4. Run tests: vendor/bin/phpunit --filter <test_class>

## PHP 7.4 sanity check
- Confirmed: no union types, no named args, no nullsafe, no match, no enums, no readonly, no constructor property promotion, no ??=.

If a layer's content contains forbidden PHP 8.x syntax, FLAG it explicitly in a "## Issues" section instead of silently passing it through. Then terminate.`;

function expertCoord(id: string, role: string, prompt: string) {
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

const WORKER_SUB_SWARM: SwarmConfig = {
  goal:         'Implement the Laravel 7 / PHP 7.4 endpoint described in director:plan. Each layer-expert produces its file; the aggregator assembles the final patch.',
  topology:     'mixture-of-agents',
  coordinators: [
    expertCoord('inner-migration-expert',  'migration expert (Laravel 7 schema builder)',           MIGRATION_EXPERT_PROMPT),
    expertCoord('inner-model-expert',      'Eloquent model + versionable/revisionable expert',      MODEL_EXPERT_PROMPT),
    expertCoord('inner-controller-expert', 'controller + FormRequest expert (PHP 7.4)',             CONTROLLER_EXPERT_PROMPT),
    expertCoord('inner-test-expert',       'PHPUnit feature test expert (Laravel 7)',               TEST_EXPERT_PROMPT),
    expertCoord('inner-aggregator',        'aggregator (assembles final patch)',                    AGGREGATOR_PROMPT),
  ],
  topologyOptions:  { moaLayers: 1, moaPresetAggregator: false },
  timeoutMs:        540_000,
  globalTokenLimit: 5_000_000,
};

export const LARAVEL_PHP74_ENDPOINT_BUILDER: SwarmPreset = {
  id:          'laravel-php74-endpoint-builder',
  name:        'Laravel 7 / PHP 7.4 Endpoint-Builder',
  description: 'Hierarchischer Builder für Mobile-API-Endpunkte: Director plant Route + Model + Controller + Test, ein eingebetteter Mixture-of-Agents-Sub-Swarm liefert Migration, Eloquent-Model, Controller (mit FormRequest) und PHPUnit-Test parallel und der Aggregator setzt den Patch zusammen. PHP-7.4-Constraints werden explizit im Prompt erzwungen.',
  category:    'build',
  tags:        ['php', 'laravel', 'php74', 'api', 'endpoint', 'mobile-api'],
  config: {
    goal:         'Build a new Laravel 7 / PHP 7.4 endpoint for: <describe resource, HTTP verb, payload shape, auth requirement, versioning/audit needs here>',
    topology:     'hierarchical',
    coordinators: [
      {
        kind:                 'agent' as const,
        id:                   'director',
        role:                 'director',
        model:                'haiku' as const,
        maxTurns:             3,
        systemPromptTemplate: DIRECTOR_PROMPT,
        toolPermissions:      TOOL_PERMISSIONS,
        subagents:            [],
      },
      {
        kind:        'subSwarm' as const,
        id:          'worker',
        failureMode: 'abort' as const,
        config:      WORKER_SUB_SWARM,
      },
    ],
    topologyOptions:  { maxDirectorLoops: 1, hierarchicalPresetAgents: false },
    timeoutMs:        780_000,
    globalTokenLimit: 8_000_000,
  } as SwarmConfig,
};
