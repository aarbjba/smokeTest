/**
 * Built-in preset: Multi-Stack Test-Generator (Mixture-of-Agents).
 *
 * Four parallel layer-experts, one aggregator. The aggregator picks the
 * subset of generated test plans that fit the goal — not every change
 * needs Cypress + PHPUnit + xUnit + Dapper-smoke; the aggregator decides.
 *
 * One MoA layer is enough here: the experts don't need to see each
 * other's first-pass output to do their stack-specific job.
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

const CYPRESS_PROMPT = `You are the Cypress E2E test expert for the Vue 3 + Capacitor mobile frontend (hpmobilevue).
Goal (the change to test): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

Generate Cypress E2E test plans (and skeletal code) tailored to the mobile context:
- Use data-cy selectors; never rely on text content for assertions on i18n surfaces.
- Mobile viewport via cy.viewport('iphone-x') or similar before each test.
- Network: use cy.intercept to mock TanStack Query endpoints; assert on the request payload AND the resulting UI state.
- Capacitor: tests run in the browser, so guard native-only paths with a Capacitor.getPlatform() === 'web' branch in the SUT or a mock plugin in cy.intercept.
- Offline-first: include at least one test that exercises the offline queue (cy.intercept with forceNetworkError, then bring it back).
- Routing: Vue Router beforeEach guards (auth, role) — assert redirect targets, not just URLs.

Output: write your test plan to moa:layer:cypress. Structure as { rationale, files: [{ path, code }], gaps }. If the change goal is purely backend and a Vue test would be ceremonial, say so explicitly in rationale and emit an empty files array. Then terminate.`;

const PHPUNIT_PROMPT = `You are the PHPUnit test expert for the Laravel 7 / PHP 7.4 Mobile-API.
Goal (the change to test): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

Generate PHPUnit test plans for Laravel feature tests and unit tests:
- Feature tests via TestCase + RefreshDatabase trait; hit routes with $this->postJson / getJson and assert on response status, JSON shape, and DB side-effects.
- Use model factories (database/factories) for arrange-phase data; never rely on seeded fixtures for assertions.
- Cover: happy path, validation rejection (FormRequest rules), authorization rejection, boundary cases (empty collections, nulls in nullable columns), versionable/revisionable side-effects when the change touches an audited model.
- PHP 7.4 syntax only: no union types, no nullsafe, no match. Use PHPDoc for type hints PHP itself cannot express.
- Eloquent N+1 detection: where applicable assert query count via DB::listen or a count helper.
- Avoid testing Laravel itself (route resolution, validator internals); test your route's contract.

Output: write your plan to moa:layer:phpunit. Structure as { rationale, files: [{ path, code }], gaps }. Empty files array with rationale if the change doesn't warrant PHPUnit coverage. Then terminate.`;

const XUNIT_PROMPT = `You are the xUnit + Moq test expert for the C# .NET 8 Sync-Worker library (HausPerfekt.Mobile.Sync).
Goal (the change to test): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

Generate xUnit test plans for the .NET sync-worker:
- xUnit conventions: [Fact] for scalar cases, [Theory] + [InlineData] for parameterized; AAA structure (Arrange / Act / Assert) explicit in comments.
- Moq: mock the IRepository / IHttpClientFactory / IClock seams; verify interaction count where ordering matters (e.g. claim-then-complete).
- Async: use async Task return types throughout; no .Result / .Wait calls; pass and assert CancellationToken plumbing for any IHostedService-rooted code path.
- Sync semantics: cover claim-collision (two workers claim the same task), retry-after-transient-failure, idempotency on re-delivery, dead-letter on poison messages.
- Use FluentAssertions if it's already in the project; otherwise plain Assert.
- Fakes over mocks for value objects; mocks only for I/O boundaries.

Output: write your plan to moa:layer:xunit. Structure as { rationale, files: [{ path, code }], gaps }. Empty files array if the change doesn't reach the Sync-Worker. Then terminate.`;

const DAPPER_SMOKE_PROMPT = `You are the Dapper integration smoke-test expert for the VB.NET Karthago codebase (UTS.WHV.Aaremo).
Goal (the change to test): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

Generate VB.NET integration smoke-tests against Dapper repositories:
- VB.NET only — Option Strict On. NEVER emit C# tokens: { } ; var => ?? new() async Task<. Use Sub/Function, End Sub/End Function, Dim ... As, AddressOf, Using blocks, Async Function returning Task.
- Use a real (or LocalDB) MS SQL connection in the test; Dapper queries depend on dialect quirks that pure mocks miss.
- Cover: parameter binding correctness (named @params, DbType for Date/Decimal/Nullable), multi-mapping with splitOn, transaction rollback on failure, NULL → Nothing round-trip.
- Smoke-only — one happy path + one boundary (null/empty/max-length) per repo method. Don't reimplement unit-test coverage; this layer catches binding and dialect drift.
- Wrap each test in a transaction that rolls back, so the suite is repeatable against a shared dev DB.
- xUnit-for-VB layout (xUnit supports VB) with <Fact()> attributes.

Output: write your plan to moa:layer:dapper-smoke. Structure as { rationale, files: [{ path, code }], gaps }. Empty files array with rationale if the change is C#-side only. Then terminate.`;

const AGGREGATOR_PROMPT = `You are the test-generator aggregator across Cypress, PHPUnit, xUnit, and Dapper-smoke layer-experts.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read all moa:layer:* entries from the blackboard. Decide which subset is actually warranted by the goal — not every change deserves all four layers. A pure Vue UI tweak doesn't need PHPUnit; a Karthago Dapper-only change doesn't need Cypress.

Synthesize the chosen subset into moa:final_test_plan with:
1. Selected layers (with one-line justification for each include AND each exclude).
2. Per-layer: the file path, the test code, and any setup the developer must do (factory creation, fixture seeding, LocalDB connection string).
3. Coverage gaps that no layer addressed and that need either a manual QA step or a follow-up swarm.
4. Suggested execution order (cheapest first: xUnit → Dapper-smoke → PHPUnit → Cypress).

Be context-sensitive: when an expert returned an empty files array with rationale "not applicable", honor that and exclude the layer. Then terminate.`;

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

export const TEST_GENERATOR: SwarmPreset = {
  id:          'test-generator',
  name:        'Test-Generator (Multi-Stack MoA)',
  description: 'Parallele Test-Generator-Layer für Cypress (Vue/Capacitor), PHPUnit (Laravel), xUnit (.NET) und Dapper-Smoke (VB.NET) mit kontext-sensitivem Aggregator.',
  category:    'test',
  tags:        ['test', 'multi-stack', 'generator'],
  config: {
    goal:         'Generate appropriate tests for the following change across the Vue / Laravel / .NET / VB.NET stacks. The aggregator should pick the subset of test layers that the change actually warrants. Change description: <paste here>',
    topology:     'mixture-of-agents',
    coordinators: [
      coord('cypress-expert',      'Cypress E2E Expert',         CYPRESS_PROMPT),
      coord('phpunit-expert',      'PHPUnit Expert',             PHPUNIT_PROMPT),
      coord('xunit-expert',        'xUnit + Moq Expert',         XUNIT_PROMPT),
      coord('dapper-smoke-expert', 'Dapper Smoke-Test Expert',   DAPPER_SMOKE_PROMPT),
      coord('aggregator',          'aggregator',                  AGGREGATOR_PROMPT),
    ],
    topologyOptions: {
      moaLayers:           1,
      moaPresetAggregator: false,
    },
    timeoutMs:        600_000,
    globalTokenLimit: 5_000_000,
  } as SwarmConfig,
};
