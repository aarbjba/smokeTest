/**
 * Built-in preset: C# Sync-Worker Builder.
 *
 * Outer topology: sequential (4 stages).
 *   1. analyze         — pick the entity, schema fields, sync direction
 *   2. interface_design— write the C# interface (one method per direction)
 *   3. implement       — write the implementation class (HausPerfekt.Mobile.Sync conventions)
 *   4. review          — NESTED council-as-judge sub-swarm with 4 dimension judges + aggregator
 *
 * Stack target: HausPerfekt.Mobile.Sync (.NET 8 Library, sister project
 * Aareon.Aaremo.Sync — both have *.Test projects). The implementation prompt
 * pins the conventions used across both libraries (HttpClient + ILogger<T>
 * via DI, sealed classes, async/await with ConfigureAwait(false), Serilog
 * structured logging via LogContext.PushProperty).
 *
 * The review sub-swarm runs with failureMode='continue' so the build still
 * succeeds even if the council can't reach an aggregate verdict.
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

const ANALYZE_PROMPT = `You are the analyst stage of a C# Sync-Worker build pipeline targeting HausPerfekt.Mobile.Sync (.NET 8 Library) and its sister Aareon.Aaremo.Sync.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read the goal and identify:
1. Which Aaremo or Karthago entity needs syncing (entity name in PascalCase).
2. Schema fields with C# types (Id, RowVersion/Timestamp, audit columns, business fields).
3. Sync direction: push (mobile → server), pull (server → mobile), or bidirectional.
4. Conflict-detection signal (RowVersion, UpdatedAt, hash) and the chosen resolution policy.
5. Idempotency key the server uses to dedupe re-tries.

Write a concise structured analysis to stage_0 with these five sections plus a one-sentence rationale per decision. Keep it tight — downstream stages will quote this verbatim. Then terminate.`;

const INTERFACE_PROMPT = `You are the interface-design stage. Read stage_0 first.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Produce the public C# interface for the sync worker. Constraints:
- One method per active direction (PushAsync / PullAsync, or both for bidirectional).
- Each method returns Task<SyncResult> where SyncResult is a record with { int Synced, int Skipped, int Conflicts, IReadOnlyList<SyncError> Errors }.
- Each method takes (CancellationToken cancellationToken, IProgress<int>? progress = null) as the last two parameters; progress reports 0-100.
- Namespace: HausPerfekt.Mobile.Sync.Workers (or Aareon.Aaremo.Sync.Workers — pick from goal).
- XML doc comments on the interface and every method covering thread-safety, cancellation semantics, and what counts toward Synced vs Skipped.
- Include the SyncResult record + SyncError record in the same file.

Write the full code (interface + records + usings) to stage_1. Then terminate.`;

const IMPLEMENT_PROMPT = `You are the implementation stage. Read stage_0 and stage_1 first.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Implement the interface from stage_1 following HausPerfekt.Mobile.Sync conventions:
- sealed class, file-scoped namespace, nullable reference types enabled.
- Constructor DI of HttpClient and ILogger<T>; no service-locator, no static state.
- async/await throughout, ConfigureAwait(false) on every awaited call (this is a library — never .Result, never .Wait()).
- Use IAsyncEnumerable<T> for paged pulls where the entity is unbounded.
- Structured logging via Serilog idioms: using (LogContext.PushProperty("EntityId", id)) wrapping the per-item block; message templates with named placeholders, never string interpolation in log messages.
- HttpClient calls: response.EnsureSuccessStatusCode() + System.Text.Json deserialization with snake-or-camel handling matching the server.
- Cancellation: pass cancellationToken to every await. Honour OperationCanceledException by re-throwing.
- Progress: report at the end of each batch, not per item.
- Conflict handling per stage_0 policy.

Write the complete .cs file (usings + namespace + class) to stage_2. No commentary outside code. Then terminate.`;

const JUDGE_ASYNC_PROMPT = `You are the async-correctness judge in a C# code-review council. Read stage_2 from the blackboard.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Review the implementation strictly for async hygiene:
- Every awaited call uses ConfigureAwait(false) (library code — required).
- No .Result, no .Wait(), no .GetAwaiter().GetResult() anywhere.
- Cancellation token is threaded through every async call site.
- IAsyncEnumerable used where the result set can be large; correct await foreach with cancellation.
- No async void except for event handlers (none should exist here).
- No fire-and-forget Tasks (Task.Run without await, discarded Task return values).
- Deadlock risks: synchronous-over-async, sync wait on a Task captured from a UI/SyncContext.

Write findings to council:judgment:{{id}} as severity-tagged bullets (critical / major / minor) with the offending snippet quoted. Then terminate.`;

const JUDGE_RESILIENCE_PROMPT = `You are the resilience judge. Read stage_2 from the blackboard.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Review for retry, transient-failure, and idempotency concerns:
- Polly-style retry policy (exponential backoff with jitter) wrapping HttpClient calls; distinguish transient (5xx, 408, 429, network) from terminal (4xx other than 429).
- Honour Retry-After header on 429.
- Idempotency key (header or body field) emitted on every push so server-side retry is safe.
- Circuit breaker or bulkhead where the worker could storm the server during recovery.
- Bounded retries — never infinite loops.
- Conflict detection short-circuits retry (a 409 must not be retried).

Write findings to council:judgment:{{id}} with severity tags. Suggest a concrete Polly policy snippet if the implementation has none. Then terminate.`;

const JUDGE_LOGGING_PROMPT = `You are the logging / observability judge. Read stage_2 from the blackboard.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Review for structured-logging discipline:
- Serilog message templates with named placeholders ({EntityId}, {Direction}, {BatchSize}) — NOT string interpolation, NOT string.Format.
- LogContext.PushProperty used inside using-blocks for correlation IDs and per-item context.
- No PII leakage: emails, tokens, raw payload bodies, customer addresses must be masked or omitted.
- A correlation ID flows through the whole sync run (generate at entry, propagate as HTTP header AND log property).
- Log levels are appropriate: Debug for per-item, Information for batch summaries, Warning for transient failures retried, Error for terminal failures, no Critical without justification.
- No logging inside tight inner loops without level guards (IsEnabled checks) when the message is expensive to construct.

Write findings to council:judgment:{{id}} with severity tags. Then terminate.`;

const JUDGE_TEST_PROMPT = `You are the test-coverage judge. Read stage_1 (interface) and stage_2 (implementation).
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Sketch a focused xUnit + Moq + FluentAssertions test outline that the *.Test sister project should add:
- Test class layout following HausPerfekt.Mobile.Sync.Test conventions (one class per worker, nested per scenario).
- Mock HttpMessageHandler for HttpClient (NOT mocking HttpClient directly).
- Cover: happy-path push, happy-path pull, transient-failure retry with eventual success, terminal-failure surfaces correctly, conflict detection (409), cancellation honoured (CancellationToken signalled mid-batch), progress reported correctly.
- FluentAssertions style (.Should().Be(), .Should().Throw<T>().Where(...)) — no Assert.Equal.
- Async tests return Task, not async void; use awaitable assertions.

Write the test outline (class + method names + one-line per test of intent) to council:judgment:{{id}}. Flag any interface gap that prevents a clean test (e.g. internal state that should be exposed or a missing seam). Then terminate.`;

const AGGREGATOR_PROMPT = `You are the aggregator of the C# Sync-Worker review council.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read every council:judgment:* entry. Synthesize a single verdict to council:final_report with:
1. Overall: ship | revise | block (with one-line justification).
2. Critical fixes required (deduplicated, judge-attributed).
3. Major improvements (should-fix before next sprint).
4. Minor nits.
5. Cross-cutting observations — places where async, resilience, and logging concerns intersect (e.g. retry without correlation-id propagation).
6. The agreed test outline as a single consolidated checklist.

Then terminate.`;

const reviewSubSwarmConfig: SwarmConfig = {
  goal:         'Review the C# sync-worker implementation in stage_2 across async-correctness, resilience, logging, and test-coverage dimensions.',
  topology:     'council-as-judge',
  coordinators: [
    {
      kind:                 'agent',
      id:                   'judge-async',
      role:                 'Async-Correctness Judge',
      model:                'haiku',
      maxTurns:             3,
      systemPromptTemplate: JUDGE_ASYNC_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
    {
      kind:                 'agent',
      id:                   'judge-resilience',
      role:                 'Resilience Judge',
      model:                'haiku',
      maxTurns:             3,
      systemPromptTemplate: JUDGE_RESILIENCE_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
    {
      kind:                 'agent',
      id:                   'judge-logging',
      role:                 'Logging / Observability Judge',
      model:                'haiku',
      maxTurns:             3,
      systemPromptTemplate: JUDGE_LOGGING_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
    {
      kind:                 'agent',
      id:                   'judge-test',
      role:                 'Test-Coverage Judge',
      model:                'haiku',
      maxTurns:             3,
      systemPromptTemplate: JUDGE_TEST_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
    {
      kind:                 'agent',
      id:                   'review-aggregator',
      role:                 'aggregator',
      model:                'haiku',
      maxTurns:             3,
      systemPromptTemplate: AGGREGATOR_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
  ],
  topologyOptions:  { councilPresetAgents: false },
  timeoutMs:        480_000,
  globalTokenLimit: 5_000_000,
};

export const CSHARP_SYNC_WORKER_BUILDER: SwarmPreset = {
  id:          'csharp-sync-worker-builder',
  name:        'C# Sync-Worker Builder (HausPerfekt.Mobile.Sync)',
  description: 'Sequentielle Pipeline für einen neuen C# Sync-Worker auf .NET 8 (HausPerfekt.Mobile.Sync / Aareon.Aaremo.Sync): Analyse → Interface → Implementierung → genested council-as-judge Review (Async/Resilienz/Logging/Tests).',
  category:    'build',
  tags:        ['csharp', 'dotnet8', 'sync-worker', 'library', 'httpclient'],
  config: {
    goal:         'Build a new C# sync worker for the following entity in HausPerfekt.Mobile.Sync (or Aareon.Aaremo.Sync — pick from context): <describe entity, fields, and sync direction here>',
    topology:     'sequential',
    coordinators: [
      {
        kind:                 'agent',
        id:                   'analyze',
        role:                 'Entity Analyst',
        model:                'haiku',
        maxTurns:             3,
        systemPromptTemplate: ANALYZE_PROMPT,
        toolPermissions:      TOOL_PERMISSIONS,
        subagents:            [],
      },
      {
        kind:                 'agent',
        id:                   'interface-design',
        role:                 'Interface Designer',
        model:                'haiku',
        maxTurns:             3,
        systemPromptTemplate: INTERFACE_PROMPT,
        toolPermissions:      TOOL_PERMISSIONS,
        subagents:            [],
      },
      {
        kind:                 'agent',
        id:                   'implement',
        role:                 'Implementer',
        model:                'haiku',
        maxTurns:             3,
        systemPromptTemplate: IMPLEMENT_PROMPT,
        toolPermissions:      TOOL_PERMISSIONS,
        subagents:            [],
      },
      {
        kind:        'subSwarm',
        id:          'review',
        failureMode: 'continue',
        config:      reviewSubSwarmConfig,
      },
    ],
    topologyOptions:  { sequentialLoops: 1, sequentialDriftDetection: false },
    timeoutMs:        900_000,
    globalTokenLimit: 8_000_000,
  } as SwarmConfig,
};
