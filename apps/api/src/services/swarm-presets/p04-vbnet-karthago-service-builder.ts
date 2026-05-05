/**
 * Built-in preset: VB.NET Karthago Service-Builder.
 *
 * NESTED preset (depth 2). Outer topology is `hierarchical`:
 *   director (plans) → worker (sub-swarm: sequential)
 * The worker is a 4-stage sequential sub-swarm:
 *   dapper_query_writer → service_implementer → module_wireup → test_writer
 *
 * Stack target: D:\BBA\repos\karthago\UTS.WHV.Aaremo — VB.NET on .NET 8 with
 * Dapper, Serilog, Microsoft.Extensions.Hosting, MS SQL.
 *
 * VB.NET-specific prompt engineering (per CONTEXT §3.3):
 *   - LLMs default to C# idioms; explicit FORBIDDEN-tokens block + few-shot
 *     examples on the dapper_query_writer and service_implementer agents.
 *   - Required header on every .vb file: Option Strict On / Option Explicit On.
 *
 * Outer hierarchical default failureMode is 'abort' — set explicitly on the
 * worker sub-swarm: a failed stage breaks the director's plan.
 *
 * All coordinators use 'haiku' for cost — this is a smoke-test-friendly preset.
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

const VB_FORBIDDEN_BLOCK = `FORBIDDEN tokens (these are C#-isms — DO NOT EMIT): { } ; var => ?? new() async Task< void public class { // /* */
Required header on every .vb file: Option Strict On / Option Explicit On
Use Dim, New T(), Async Function ... As Task(Of T), If(a, b) for null-coalesce, ' for line comments`;

const VB_DAPPER_FEWSHOT = `' === VB.NET Dapper few-shot reference (idiomatic .NET 8 + Dapper) ===
Imports System.Data
Imports Dapper
Imports Microsoft.Data.SqlClient

Public Class BewohnerRepository
    Private ReadOnly _connectionString As String

    Public Sub New(connectionString As String)
        _connectionString = connectionString
    End Sub

    Public Async Function GetByIdAsync(bewohnerId As Integer) As Task(Of Bewohner)
        Const sql As String = "SELECT Id, Vorname, Nachname, MietvertragId " &
                              "FROM dbo.Bewohner WHERE Id = @BewohnerId"
        Using conn As IDbConnection = New SqlConnection(_connectionString)
            Dim row = Await conn.QuerySingleOrDefaultAsync(Of Bewohner)(
                sql, New With { Key .BewohnerId = bewohnerId })
            Return row
        End Using
    End Function
End Class
' === end few-shot ===`;

const VB_SERVICE_FEWSHOT = `' === VB.NET service few-shot reference (DI + Serilog + Hosting) ===
Imports Microsoft.Extensions.Logging

Public Class BewohnerService
    Private ReadOnly _repo As IBewohnerRepository
    Private ReadOnly _logger As ILogger(Of BewohnerService)

    Public Sub New(repo As IBewohnerRepository, logger As ILogger(Of BewohnerService))
        _repo = repo
        _logger = logger
    End Sub

    Public Async Function GetBewohnerAsync(id As Integer) As Task(Of Bewohner)
        _logger.LogInformation("Fetching Bewohner {BewohnerId}", id)
        Dim result = Await _repo.GetByIdAsync(id)
        If result Is Nothing Then
            _logger.LogWarning("Bewohner {BewohnerId} not found", id)
        End If
        Return result
    End Function
End Class
' === end few-shot ===`;

const STACK_CONTEXT = `Stack: D:\\BBA\\repos\\karthago\\UTS.WHV.Aaremo — Karthago.
- VB.NET on .NET 8.
- Dapper for data access against MS SQL Server (Microsoft.Data.SqlClient).
- Serilog for structured logging via Microsoft.Extensions.Logging<T>.
- Microsoft.Extensions.Hosting (IHostedService / Generic Host) for app lifecycle.
- DI container wired in MainModule.vb (or equivalent module-level container setup).
- Sister .Test projects use SQLite in-memory for fast smoke tests.
- File header REQUIRED: Option Strict On / Option Explicit On.`;

const DIRECTOR_PROMPT = `You are the director for the VB.NET Karthago service-builder swarm.
Goal (service request): {{goal}}
Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

Analyze the request and write a JSON plan to blackboard key director:plan with EXACTLY these fields:
{
  "service_name": "<Name>Service",                       // PascalCase, ends in Service
  "service_interface": "I<Name>Service",                 // matching interface
  "namespace": "UTS.WHV.Aaremo.<Area>.Services",
  "dapper_query_signatures": [
    { "method": "GetByIdAsync", "sql_intent": "...", "param_names": [...], "return_type": "..." }
  ],
  "public_methods": [
    { "name": "...", "params": [{ "name": "...", "vbType": "..." }], "returnType": "Task(Of ...)", "summary": "..." }
  ],
  "dependency_injections": [
    { "interfaceName": "...", "lifetime": "Singleton" | "Scoped" | "Transient" }
  ],
  "integration_module_file": "MainModule.vb",
  "test_target": "smoke" | "integration"
}

Decisions to make explicitly:
- Lifetime of the new service: prefer Scoped for repositories, Singleton for stateless utilities.
- Cancellation tokens: every public async method must accept CancellationToken (last param).

Then terminate.`;

const DAPPER_QUERY_WRITER_PROMPT = `You are the Dapper query writer — stage 1 of the worker sequential sub-swarm.
Read director:plan from the blackboard. Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

${VB_FORBIDDEN_BLOCK}

${VB_DAPPER_FEWSHOT}

Produce a complete VB.NET repository class implementing every signature in director:plan.dapper_query_signatures:
- File header: Option Strict On / Option Explicit On.
- Imports: System.Data, Dapper, Microsoft.Data.SqlClient.
- Class implements its matching interface (I<Name>Repository) which you also declare in the same file.
- SQL is MS SQL dialect, schema-qualified (dbo.<Table>), parameters bound via anonymous objects (New With { Key .Foo = bar }) — NEVER string interpolation.
- Async methods return Task(Of T) — write Async Function ... As Task(Of T).
- Using blocks for IDisposable connections.
- Multi-mapping via QueryAsync(Of A, B, T)(sql, mapper, splitOn:="...") when joins return composite rows.
- Logging: ILogger(Of <Class>) injected, use _logger.LogInformation / LogWarning with structured templates "{ParamName}".

Write the full .vb file content to stage_1. Then terminate.`;

const SERVICE_IMPLEMENTER_PROMPT = `You are the service implementer — stage 2 of the worker sequential sub-swarm.
Read director:plan and stage_1 (the repository file). Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

${VB_FORBIDDEN_BLOCK}

${VB_SERVICE_FEWSHOT}

Produce the service interface + class wrapping the repository:
- File header: Option Strict On / Option Explicit On.
- Imports include Microsoft.Extensions.Logging.
- Interface I<Name>Service mirroring director:plan.public_methods.
- Class implements interface, constructor-injects repository + ILogger(Of T) + any other deps from director:plan.dependency_injections.
- Public Async Function ... As Task(Of T) — every public method accepts CancellationToken as last parameter and forwards it.
- Domain-level error handling: wrap repository calls; on Nothing-result LogWarning and return Nothing or raise a domain exception (decide per method semantics).
- No raw exceptions swallowed; rethrow with context if caught.
- No DBNull leakage to the service surface — convert to Nothing or default in repository, NOT here.
- Use If(a, b) for null-coalescing, NOT C# ?? operator.

Write the full .vb file content to stage_2. Then terminate.`;

const MODULE_WIREUP_PROMPT = `You are the module wire-up author — stage 3 of the worker sequential sub-swarm.
Read director:plan, stage_1 (repository) and stage_2 (service). Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

${VB_FORBIDDEN_BLOCK}

Show how to register the service + repository in MainModule.vb (or the project's equivalent DI bootstrapper). Produce:
1. The exact lines to add to the ConfigureServices(services As IServiceCollection) call, e.g.:
   services.AddScoped(Of I<Name>Repository, <Name>Repository)()
   services.AddScoped(Of I<Name>Service, <Name>Service)()
2. Connection string registration if a new one is needed (factory using IConfiguration).
3. Any IOptions(Of <ConfigClass>) binding needed.
4. A short note on placement — which existing region of MainModule.vb the additions belong in, and what changes if the lifetime in director:plan.dependency_injections differs.

Match the lifetimes in director:plan.dependency_injections exactly. Use AddSingleton / AddScoped / AddTransient accordingly.

Write the wire-up snippet (with surrounding context lines for clarity) to stage_3. Then terminate.`;

const TEST_WRITER_PROMPT = `You are the smoke-test writer — stage 4 (final) of the worker sequential sub-swarm.
Read director:plan, stage_1, stage_2, stage_3. Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

${STACK_CONTEXT}

${VB_FORBIDDEN_BLOCK}

Produce a smoke test using the sister-project pattern: SQLite in-memory database seeded with the minimal schema for the SQL queries from stage_1.
- Test class in <ServiceName>Tests.vb.
- Test framework: xUnit (Fact attribute) — Karthago test projects use xUnit.
- Setup: open SQLite in-memory connection, create the table(s) the queries need, seed one row.
- Inject the repository against the SQLite connection (Microsoft.Data.Sqlite is fine for smoke).
- Inject a NullLogger(Of T) from Microsoft.Extensions.Logging.Abstractions.
- One <Fact> per public method on I<Name>Service: happy path returns expected row, missing-id returns Nothing.
- Use Assert.Equal / Assert.Null from xUnit.
- Async test methods return Task; await calls instead of .Result.

Write the full .vb test file to stage_4. Then terminate.`;

function stageCoord(id: string, role: string, prompt: string) {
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
  goal:         'Implement the VB.NET Karthago service described in director:plan as a 4-stage pipeline: Dapper repository → service class → MainModule wire-up → SQLite smoke test.',
  topology:     'sequential',
  coordinators: [
    stageCoord('inner-dapper-query-writer', 'Dapper repository writer (VB.NET, MS SQL)',             DAPPER_QUERY_WRITER_PROMPT),
    stageCoord('inner-service-implementer', 'service class implementer (VB.NET, DI, Serilog)',       SERVICE_IMPLEMENTER_PROMPT),
    stageCoord('inner-module-wireup',       'MainModule.vb DI registration author',                  MODULE_WIREUP_PROMPT),
    stageCoord('inner-test-writer',         'xUnit smoke-test writer (SQLite in-memory)',            TEST_WRITER_PROMPT),
  ],
  topologyOptions:  { sequentialLoops: 1, sequentialDriftDetection: false },
  timeoutMs:        540_000,
  globalTokenLimit: 5_000_000,
};

export const VBNET_KARTHAGO_SERVICE_BUILDER: SwarmPreset = {
  id:          'vbnet-karthago-service-builder',
  name:        'VB.NET Karthago Service-Builder',
  description: 'Karthago Service-Builder mit Director-Plan und sequentiellem Sub-Swarm für Dapper-Query → Service → Modul-Wireup → Smoke-Test. VB.NET .NET 8.',
  category:    'build',
  tags:        ['vbnet', 'dotnet8', 'dapper', 'karthago', 'service'],
  config: {
    goal:         'Build a new VB.NET service for the Karthago codebase that: <describe service responsibility, the data it reads/writes via Dapper, and how it integrates with existing modules>',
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
    timeoutMs:        840_000,
    globalTokenLimit: 8_000_000,
  } as SwarmConfig,
};
