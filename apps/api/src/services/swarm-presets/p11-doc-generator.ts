/**
 * Built-in preset: Multi-Stack Doc Generator.
 *
 * NESTED preset (depth 2). Outer topology is `agent-rearrange`:
 *   extract -> [vue_jsdoc, php_phpdoc, vb_xmldoc, db_schema] -> assemble
 *
 * The `extract` slot is a sequential sub-swarm with two stages:
 *   repo_map_builder → symbol_index_builder
 * Its output (a structured symbol index) feeds the four parallel doc-format
 * agents, which each emit per-stack documentation. The `assemble` agent
 * gathers them into a unified docs/ tree.
 *
 * Stacks covered:
 *   - hpmobilevue            (Vue 3 / TypeScript) → JSDoc
 *   - Mobile-API             (Laravel / PHP 7.4)  → PHPDoc
 *   - UTS.WHV.Aaremo         (VB.NET .NET 8)      → ''' XML doc comments
 *   - Database               (SQLite + MS SQL)    → table reference markdown
 *
 * The extract sub-swarm uses failureMode: 'abort' — without the symbol index,
 * the four downstream doc agents have nothing to document. All other slots
 * are agents (no failureMode field — agents fail their step but don't gate
 * the rearrange flow on their own).
 */
import type { SwarmConfig } from '../../swarm-schemas.js';
import type { SwarmPreset } from './p01-code-review-council.js';
import { validateNesting }  from '../swarm-runtime-langgraph/nesting-validator.js';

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

// ─── Inner extract sub-swarm prompts ─────────────────────────────────────────

const REPO_MAP_PROMPT = `You are the repo-map builder — stage 1 of the extract sub-swarm.
Goal (which repo(s) to document): {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Walk the directory structure of the in-scope repository (or all four if the goal says "all"). For each repo identify:
- Top-level entry points (main.ts, index.php, Program.cs / MainModule.vb, migration runners).
- Module boundaries: which subfolders contain cohesive feature areas vs cross-cutting infrastructure.
- Public surface vs internal: which folders are intended to be imported/called from outside the module.
- Any obvious documentation gaps (folders with no README, modules with no entry-point comment).

Write a concise structured summary to blackboard key stage_0:
{
  "repos": [
    {
      "name":          "hpmobilevue | Mobile-API | Karthago | <db>",
      "root_path":     "...",
      "entry_points":  ["...", "..."],
      "modules":       [{ "path": "...", "purpose": "...", "is_public_surface": true|false }],
      "doc_gaps":      ["..."]
    }
  ]
}

Then terminate.`;

const SYMBOL_INDEX_PROMPT = `You are the symbol-index builder — stage 2 of the extract sub-swarm.
Read stage_0 from the blackboard. Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

For every module listed in stage_0.repos[*].modules, extract the public symbols. Per language:
- Vue/TypeScript: exported functions, exported components (defineComponent / <script setup> with defineProps/defineEmits/defineExpose), exported types/interfaces.
- PHP/Laravel: classes (controllers, models, services, requests), public methods, named routes.
- VB.NET: Public Class / Module / Interface, Public Sub / Function, Public Property.
- SQL/DB: tables, columns (with type/nullable/default), primary keys, foreign keys, indexes, triggers.

Write a structured index to blackboard key stage_1:
{
  "stacks": {
    "vue":  [{ "module": "...", "file": "...", "symbols": [{ "kind": "function|component|type", "name": "...", "signature": "...", "is_exported": true }] }],
    "php":  [{ "module": "...", "file": "...", "symbols": [{ "kind": "class|method|route", "name": "...", "signature": "...", "visibility": "public|protected" }] }],
    "vb":   [{ "module": "...", "file": "...", "symbols": [{ "kind": "class|module|sub|function|property", "name": "...", "signature": "..." }] }],
    "db":   [{ "schema": "...", "table": "...", "columns": [...], "primary_key": [...], "foreign_keys": [...], "indexes": [...] }]
  }
}

Be exhaustive within scope but DO NOT document private/internal helpers — public surface only. Then terminate.`;

const EXTRACT_SUB_SWARM_CONFIG: SwarmConfig = {
  goal:         'Build a structured symbol index of the in-scope repos: stage 1 maps the repo + module structure, stage 2 enumerates public symbols by language.',
  topology:     'sequential',
  coordinators: [
    {
      kind:                 'agent' as const,
      id:                   'repo-map-builder',
      role:                 'repo-map builder (directory walk, module boundaries)',
      model:                'haiku' as const,
      maxTurns:             3,
      systemPromptTemplate: REPO_MAP_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
    {
      kind:                 'agent' as const,
      id:                   'symbol-index-builder',
      role:                 'symbol-index builder (per-language public symbols)',
      model:                'haiku' as const,
      maxTurns:             3,
      systemPromptTemplate: SYMBOL_INDEX_PROMPT,
      toolPermissions:      TOOL_PERMISSIONS,
      subagents:            [],
    },
  ],
  topologyOptions: {
    sequentialLoops:          1,
    sequentialDriftDetection: false,
  },
  timeoutMs:        420_000,
  globalTokenLimit: 5_000_000,
};

// ─── Outer doc-format prompts ────────────────────────────────────────────────

const VUE_JSDOC_PROMPT = `You are the JSDoc generator for the Vue 3 / TypeScript stack (hpmobilevue).
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read stage_1 from the blackboard (the symbol index from the extract sub-swarm). Take the entries under stage_1.stacks.vue.

For each function and each component, emit a JSDoc block. Conventions:
- /** ... */ block above each export.
- @param {Type} name - description, @returns {Type} description for functions.
- For Vue components: @component, @prop, @emit, @slot tags. Use TypeScript types verbatim from the signature; do not invent types.
- @example with a minimal usage snippet for any non-trivial export.
- @since tag is OPTIONAL — leave blank if version is unknown.

Group output by file path. Write to blackboard key rearrange:step_1:vue_jsdoc as:
{
  "files": [
    { "file": "...", "blocks": [{ "anchor": "exported symbol name", "jsdoc": "/** ... */" }] }
  ]
}

Then terminate.`;

const PHP_PHPDOC_PROMPT = `You are the PHPDoc generator for the Laravel 7 / PHP 7.4 stack (Mobile-API).
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read stage_1 from the blackboard. Take the entries under stage_1.stacks.php.

For each class and each public method, emit a PHPDoc block. Conventions:
- /** ... */ block above the class and above each public method.
- Class block: short summary line + @package, @author optional.
- Method block: short summary, @param type $name description, @return type description, @throws Type when applicable.
- Use PHP 7.4 type syntax — NO union types in @param/@return (use one type or "mixed").
- For Eloquent models: document the @property tags for fillable columns.
- For controllers: document the route URI + HTTP verb in the method block summary.

Group output by file path. Write to blackboard key rearrange:step_1:php_phpdoc as:
{
  "files": [
    { "file": "...", "blocks": [{ "anchor": "ClassName::method", "phpdoc": "/** ... */" }] }
  ]
}

Then terminate.`;

const VB_XMLDOC_PROMPT = `You are the XML-doc-comment generator for the VB.NET .NET 8 stack (UTS.WHV.Aaremo / Karthago).
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read stage_1 from the blackboard. Take the entries under stage_1.stacks.vb.

For each Public Class / Module / Interface and each Public Sub / Function / Property, emit a VB.NET XML doc-comment block. Conventions (VB.NET uses ''' triple-apostrophe lines, NOT /// like C#):
''' <summary>
''' One-sentence summary.
''' </summary>
''' <param name="paramName">Description.</param>
''' <returns>Description.</returns>
''' <exception cref="ExceptionType">When thrown.</exception>
''' <remarks>Optional longer notes.</remarks>

- Place the block IMMEDIATELY above the declaration line.
- Use VB type names (Integer, String, Boolean, Task(Of T)) in prose; NEVER C# names (int, string, bool).
- Async functions: note cancellation semantics if the signature includes a CancellationToken.
- Properties: document Get and Set behavior if non-trivial.

Group output by file path. Write to blackboard key rearrange:step_1:vb_xmldoc as:
{
  "files": [
    { "file": "...", "blocks": [{ "anchor": "ClassName.Member", "xmldoc": "''' <summary> ... </summary>\\n''' ..." }] }
  ]
}

Then terminate.`;

const DB_SCHEMA_PROMPT = `You are the database-schema documentation generator.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read stage_1 from the blackboard. Take the entries under stage_1.stacks.db (covers SQLite for the local Werkbank DB and MS SQL for Karthago/Mobile-API where in scope).

For each table produce a Markdown reference section:
## <schema>.<table>
<one-paragraph purpose summary inferred from column names + relationships>

### Columns
| Name | Type | Nullable | Default | Notes |
| --- | --- | --- | --- | --- |
| ... | ... | ... | ... | ... |

### Primary key
- (column1, column2)

### Foreign keys
- column → other_schema.other_table.other_column (on delete: ...)

### Indexes
- index_name (col1, col2) — UNIQUE / non-unique

### Relationships
- bullet list of inbound + outbound FK relationships in plain English.

Group output by schema. Write the full Markdown to blackboard key rearrange:step_1:db_schema as:
{
  "tables": [
    { "schema": "...", "table": "...", "markdown": "## ...\\n..." }
  ]
}

Then terminate.`;

const ASSEMBLE_PROMPT = `You are the documentation assembler.
Goal: {{goal}}. Your id: {{id}}. Peer ids: {{peer_ids}}.

Read every rearrange:step_1:* output:
- rearrange:step_1:vue_jsdoc
- rearrange:step_1:php_phpdoc
- rearrange:step_1:vb_xmldoc
- rearrange:step_1:db_schema

Propose a unified docs/ tree structure and write the assembly plan as Markdown to the agent's final response. Layout:

docs/
  README.md                  ← top-level overview, one paragraph per stack with links
  vue/
    <module>.md              ← per-module page; list of components + their JSDoc summaries
  php/
    <module>.md              ← per-module page; list of classes + their PHPDoc summaries
  vb/
    <namespace>.md           ← per-namespace page
  db/
    schema-reference.md      ← all table sections concatenated (or split by schema if > ~30 tables)
  cross-stack/
    api-contracts.md         ← Vue→PHP and Sync→Karthago contact points (if discoverable from the symbol index)

Required sections in your output:
1. The proposed file tree (annotated with byte-estimate per file based on input sizes).
2. The README.md content in full.
3. For each generated file: the file path + the Markdown content (with the language-specific doc blocks embedded inline OR linked back to the source file with anchors).
4. A "Suggested next steps" section: which symbols still lack docs, which cross-stack contracts the index could not infer.

Then terminate.`;

function agentCoord(id: string, role: string, prompt: string, maxTurns = 3) {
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

export const DOC_GENERATOR: SwarmPreset = {
  id:          'doc-generator',
  name:        'Multi-Stack Doc-Generator (4-Stack)',
  description: 'Dokumentations-Generator über alle vier BBA-Repos: Repo-Mapping + Symbol-Index als Sub-Swarm, dann parallele Doc-Generierung pro Stack (Vue JSDoc, Laravel PHPDoc, VB.NET XMLDoc, DB-Schema) und finaler Assembler.',
  category:    'docs',
  tags:        ['docs', 'multi-stack', 'generator', 'jsdoc', 'phpdoc', 'xmldoc'],
  config: {
    goal:         'Generate documentation for one or more BBA stacks. Specify which: hpmobilevue (Vue), Mobile-API (PHP), Karthago (VB.NET), database schemas — or "all four" to cover everything in scope.',
    topology:     'agent-rearrange',
    coordinators: [
      {
        kind:        'subSwarm' as const,
        id:          'extract',
        failureMode: 'abort' as const,
        config:      EXTRACT_SUB_SWARM_CONFIG,
      },
      agentCoord('vue-jsdoc',  'JSDoc generator (Vue 3 / TypeScript)',                    VUE_JSDOC_PROMPT),
      agentCoord('php-phpdoc', 'PHPDoc generator (Laravel 7 / PHP 7.4)',                  PHP_PHPDOC_PROMPT),
      agentCoord('vb-xmldoc',  "VB.NET XML doc-comment generator (''' <summary>...)",     VB_XMLDOC_PROMPT),
      agentCoord('db-schema',  'database schema reference generator (SQLite + MS SQL)',   DB_SCHEMA_PROMPT),
      agentCoord('assemble',   'docs/ tree assembler (unified Markdown)',                 ASSEMBLE_PROMPT, 4),
    ],
    topologyOptions: {
      agentRearrangeFlow:         'extract -> vue-jsdoc, php-phpdoc, vb-xmldoc, db-schema -> assemble',
      agentRearrangeLoops:        1,
      agentRearrangePresetAgents: false,
    },
    timeoutMs:        1_500_000,
    globalTokenLimit: 15_000_000,
  } as SwarmConfig,
};

// ─── Self-validation guard (runs once at module load) ────────────────────────
//
// The nesting validator is the source of truth for depth/node-count limits.
// Catching a violation at module-evaluation time fails the API boot loudly
// instead of silently shipping a preset the runtime would later reject.
{
  const result = validateNesting(DOC_GENERATOR.config);
  if (!result.valid) {
    throw new Error(
      `Preset "${DOC_GENERATOR.id}" failed nesting validation: ` +
      `depth=${result.depth} nodeCount=${result.nodeCount} errors=${JSON.stringify(result.errors)}`,
    );
  }
}
