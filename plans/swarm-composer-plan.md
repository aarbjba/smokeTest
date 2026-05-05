# Swarm Composer + Nested Topologies + BBA-Preset Library — PLAN

**Status:** Plan-Phase. Übersetzt `swarm-composer-context.md` in atomare, ausführbare Tasks (jeder = ein Commit).
**Datum:** 2026-05-05
**Decision-Source:** `plans/swarm-composer-context.md` (alle Architektur-Decisions G1–G5 gelockt).

---

## 0. Goal & Acceptance

**Done = alle drei Punkte erfüllt:**

1. **Composable Nested Swarms**: Ein User kann im Composer einen Sub-Swarm-Knoten anlegen, dessen `failureMode` togglen, und der Run läuft auf der LangGraph-Runtime durch — bis Tiefe 3 / 30 Knoten.
2. **12 BBA-Presets** sind seedbar, klonbar, jeder läuft mindestens einmal grün durch (Token-Cap 50k pro Preset für Smoke-Test).
3. **Backwards-Compat**: Alle existierenden flachen Configs (`swarm_configs`-Tabelle vor dieser Phase) laufen unverändert auf dem nativen Runtime-Pfad. Kein Datenverlust, keine Migration nötig.

**Nicht-Ziele:** Keine UI für LangSmith/Studio, keine Marketplace, kein Composer-Undo/Redo.

---

## 1. Modul-Tree (von der CONTEXT übernommen)

### Backend
- `apps/api/src/swarm-schemas.ts` — Schema-Erweiterung
- `apps/api/src/db.ts` — Tabelle + Seed-Hook
- `apps/api/src/services/swarm-runtime-langgraph/`
  - `index.ts`
  - `node-coordinator.ts`
  - `blackboard-adapter.ts`
  - `lifecycle-propagator.ts`
  - `token-rollup.ts`
  - `nesting-validator.ts`
  - `checkpoint-saver-better-sqlite.ts`
  - `subgraph-factories/{index,concurrent,sequential,mixture-of-agents,majority-voting,round-robin,debate-with-judge,council-as-judge,hierarchical,groupchat,agent-rearrange,graph-workflow,heavy-swarm,planner-worker}.ts`
- `apps/api/src/services/swarm-presets/`
  - `index.ts` (Built-in-Liste exportieren)
  - `{p01-code-review-council,…,p12-php-laravel-upgrade}.ts` (12 Files)
- `apps/api/src/routes/swarm-presets.ts`
- `apps/api/src/routes/swarm-runs.ts` (nur Dispatch-Erweiterung)
- `apps/api/src/services/vb-net-verify.ts` (Roslyn `vbc`-Loop, Sandbox-Aufruf)

### MCP
- `apps/mcp/src/composer-server.ts` (neu)

### Frontend
- `apps/web/src/components/SwarmComposer/`
  - `ComposerView.vue` (Route-Container)
  - `SwarmTreeNode.vue` (rekursiv — Agent oder Sub-Swarm)
  - `PresetBrowser.vue`
  - `LiveJsonPreview.vue`
  - `FailureModeToggle.vue`
- `apps/web/src/stores/composer.ts`
- `apps/web/src/router/index.ts` (zwei neue Routen)

### Sandbox
- `docker/sandbox/Dockerfile` (.NET SDK Layer für VB.NET-Verify) — additiv

---

## 2. Wave-Plan

```
Wave 1 (Foundation, parallel)         Schema, DB-Tabelle, Saver, Validator
       ↓
Wave 2 (Runtime backbone, sequential) Entry, Node-Wrapper, Adapter, Lifecycle, Token-Rollup
       ↓
Wave 3 (Topology factories, parallel) 13 Factories in 3 Schwierigkeitsgruppen
       ↓
Wave 4 (Composer MCP + Routes + VB)  parallel zu Wave 5/6
Wave 5 (Built-in Presets, parallel)  flach → 1-level-nested → 2-level-nested
Wave 6 (Frontend, parallel zu W4/W5) Composer-Editor + Preset-Browser
       ↓
Wave 7 (Verification)                 E2E-Smoke aller 12 Presets, BC-Test, Token-Cap-Test
```

---

## 3. Tasks

### Wave 1 — Foundation

#### T1.1 — Schema extension (CoordinatorConfig discriminated union)
- **File:** `apps/api/src/swarm-schemas.ts`
- **Change:** `CoordinatorConfigSchema` wird `z.discriminatedUnion('kind', [AgentCoordinatorSchema, SubSwarmCoordinatorSchema])`. `AgentCoordinatorSchema` = heutiges Schema mit `kind: z.literal('agent').default('agent')`. `SubSwarmCoordinatorSchema` = `{ kind: z.literal('subSwarm'), id: string, failureMode?: z.enum(['continue','abort']).optional(), config: SwarmConfigSchema }`. `SwarmConfigSchema` muss lazy referenziert werden (`z.lazy(() => SwarmConfigSchema)`).
- **Add:** `SwarmConfigSchema` bekommt `runtime: z.enum(['native','langgraph']).optional()`.
- **Tests:** Manuell via `validate_config` MCP-Tool: alte flache Config muss `kind: 'agent'`-Default kriegen und unverändert valide sein.
- **Commit:** `feat(swarm): discriminated-union for nested coordinators`

#### T1.2 — Nesting validator
- **File:** `apps/api/src/services/swarm-runtime-langgraph/nesting-validator.ts` (neu)
- **Export:** `validateNesting(config: SwarmConfig): { valid: boolean; errors: string[]; depth: number; nodeCount: number }`. Rekursiver Walk; max-depth=3, max-30-nodes-total, no self-reference (DFS-Stack vergleicht IDs), no cycles (geht nicht in DAG ohne explizite Edges, aber `subSwarm`-Knoten dürfen ihre eigene Coordinator-ID nicht intern reusen).
- **Wire:** `swarm-runtime.ts` ruft das vor jedem Run auf, gibt 400 zurück wenn invalid.
- **Tests:** Inline `console.assert` für drei Fälle: depth-3 valid, depth-4 invalid, 31-Knoten invalid.
- **Commit:** `feat(swarm): nesting-validator with depth + node-count limits`

#### T1.3 — `swarm_presets` Tabelle + Seed-Hook
- **File:** `apps/api/src/db.ts`
- **Change:** Neue Tabelle:
  ```sql
  CREATE TABLE IF NOT EXISTS swarm_presets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',  -- JSON array
    config_json TEXT NOT NULL,        -- full SwarmConfig JSON
    is_builtin INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'user',
    version INTEGER NOT NULL DEFAULT 1,
    hidden INTEGER NOT NULL DEFAULT 0,    -- per-user hide for built-ins
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_swarm_presets_category ON swarm_presets(category);
  CREATE INDEX IF NOT EXISTS idx_swarm_presets_builtin ON swarm_presets(is_builtin);
  ```
- **Hook:** `seedBuiltinPresets()` läuft nach Tabellen-Init, importiert `BUILTIN_PRESETS` aus `services/swarm-presets/index.ts` (in T5.x gefüllt), `INSERT OR IGNORE` keyed auf `(id, version)` — neue Versions erscheinen additiv.
- **Commit:** `feat(swarm): swarm_presets table + builtin seed hook`

#### T1.4 — Custom BaseCheckpointSaver über better-sqlite3
- **File:** `apps/api/src/services/swarm-runtime-langgraph/checkpoint-saver-better-sqlite.ts` (neu)
- **Class:** `BetterSqliteSaver extends BaseCheckpointSaver` aus `@langchain/langgraph`. Implementiert `put`, `putWrites`, `getTuple`, `list`. Nutzt **dasselbe** `Database`-Handle wie `db.ts` (kein eigener Connect — sonst WAL-Konflikt). Eigene Tabelle `langgraph_checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint_data, metadata_data)` mit `PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)`.
- **Tests:** Inline-Smoke: put + getTuple roundtrip mit Buffer-Daten.
- **Commit:** `feat(swarm): better-sqlite3 BaseCheckpointSaver adapter`

### Wave 2 — Runtime Backbone (sequential)

#### T2.1 — Runtime entry + dispatch
- **File:** `apps/api/src/services/swarm-runtime-langgraph/index.ts` (neu) + `apps/api/src/routes/swarm-runs.ts` (Dispatch-Edit)
- **Export:** `runSwarmLangGraph(config, emitEvent, signal): Promise<{runId, status}>` mit identischer Signatur zu `runSwarm`. Entscheidet Top-Level: validateNesting → buildRunDb → buildState → getSubgraphFactory(config.topology) → graph.invoke({callbacks: [usageHandler]}) → finalize.
- **Dispatch in `swarm-runs.ts`:**
  ```ts
  const useLangGraph =
    config.runtime === 'langgraph' ||
    (config.runtime !== 'native' && hasSubSwarmAnywhere(config));
  await (useLangGraph ? runSwarmLangGraph : runSwarm)(config, emitEvent, signal);
  ```
- **`hasSubSwarmAnywhere(config)`** — Helper, walkt Coordinator-Tree.
- **Commit:** `feat(swarm): langgraph runtime dispatch + entry stub`

#### T2.2 — Node-Coordinator wrapper
- **File:** `apps/api/src/services/swarm-runtime-langgraph/node-coordinator.ts`
- **Export:** `coordinatorToNode(coord, ctx, depth): RunnableLambda`. Wrapper um existierendes `spawnCoordinator` aus `swarm-runtime.ts:277`. Eingangs-State-Slice → setzt template-Variablen → spawn → Output schreibt nach `state.blackboard[<conventional-key>]`. Reuse `spawnCoordinator` un-touched (nicht refactoren in dieser Phase).
- **Commit:** `feat(swarm): RunnableLambda coordinator-as-node wrapper`

#### T2.3 — Blackboard adapter
- **File:** `apps/api/src/services/swarm-runtime-langgraph/blackboard-adapter.ts`
- **Export:** `writeBlackboardKey(ctx, callerId, key, value)` schreibt via `runDb.transaction` in dieselbe `blackboard`-Tabelle wie der MCP-Server (`apps/mcp/src/swarm-server.ts`). Verwendet die existierenden Versions-Insert-Patterns aus `hierarchical.ts:192-201` als Vorlage.
- **Read:** `readBlackboardKey(ctx, key)` — `is_current=1` row.
- **Commit:** `feat(swarm): blackboard-adapter for langgraph runtime`

#### T2.4 — Lifecycle propagator + Token rollup
- **Files:** `apps/api/src/services/swarm-runtime-langgraph/lifecycle-propagator.ts` + `token-rollup.ts`
- **Lifecycle:** `wrapSubgraphForLifecycle(graph, coordId, ctx, failureMode)` — try/catch um `graph.invoke`. Bei Throw: emit `subswarm:<coordId>:coordinator:error`, then if `failureMode === 'abort'` → `ctx.abort.abort()` und re-throw; else → return `{error}` als State-Update.
- **Token-Rollup:** Nach Subgraph-Ende: SUM `tokens` rows für synthetische `agentId='subswarm:<coordId>'` Aggregat-Row (mit `kind='rollup'` Spalte → migration: `ALTER TABLE tokens ADD COLUMN kind TEXT DEFAULT 'leaf'`). `globalTokenLimit`-SUM-Query in `swarm-runtime.ts:249-254` filtert auf `kind='leaf'` damit Doppel-Zählung wegfällt.
- **Commit:** `feat(swarm): lifecycle propagation + token rollup with kind discriminator`

### Wave 3 — Subgraph Factories (parallel, 13 Topologien in 3 Gruppen)

Jede Factory hat dieselbe Signature: `(config, ctx, depth) => CompiledStateGraph`. Wird einzeln getestet via existing E2E-Test-Suite (`tests/swarm-topology-e2e.test.ts` o. ä. — siehe Existing-Test-Suite).

**Konvention für Subgraph-Outputs:** Schreiben unter Key `subswarm:<coordId>:<topology-key>` (z. B. `subswarm:review:council:final_report`).

#### T3.1 — 5 simple Factories (parallel)
- **Files:** `subgraph-factories/{concurrent,sequential,mixture-of-agents,majority-voting,round-robin}.ts`
- Jede portiert die Logik aus `swarm-topology/<name>.ts` 1:1, baut `StateGraph` mit `coordinatorToNode`-Knoten + Edges entsprechend Topologie. Sequential = chain. Concurrent = `START → all in parallel → END`. MoA = layers via parallel-then-aggregator. Majority-voting = parallel-vote + consensus-coordinator. Round-Robin = N parallel branches mit Conversation-State accumulation.
- **Test:** Jede Factory mit dem entsprechenden flat-config sample aus `metadata.ts` invoken, vergleich Blackboard-Keys gegen native-Runtime-Output (gleiche Konventional-Keys wie heute).
- **Commits (5×):** `feat(swarm): langgraph factory <topology>`

#### T3.2 — 4 medium Factories (parallel)
- `debate-with-judge` (3 roles, debate-rounds-loop), `council-as-judge` (judges-parallel + aggregator), `hierarchical` (director-loop mit JSON-task-parsing), `groupchat` (3 speaker strategies).
- **Hierarchical-Detail:** Director plant JSON, Workers parallel, Director evaluiert. Mehrere Loops. State braucht `directorVerdict`-Channel.
- **Commits (4×):** `feat(swarm): langgraph factory <topology>`

#### T3.3 — 4 complex Factories (parallel)
- `agent-rearrange` (Flow-DSL parsing → Layers berechnen → execute), `graph-workflow` (Kahn-toposort + per-layer parallel), `heavy-swarm` (Captain → Specialists → Synthesis mit JSON-question-parsing), `planner-worker` (Task-DAG via swarm_tasks-Tabelle, optimistic-locking bleibt unverändert weil dieselbe Tabelle).
- **Critical:** `planner-worker` MUSS dieselbe `swarm_tasks`-Tabelle nutzen wie native — sonst zerbrechen Worker-Claims über MCP.
- **Commits (4×):** `feat(swarm): langgraph factory <topology>`

### Wave 4 — Composer MCP + Routes + VB-Verify

#### T4.1 — Composer MCP server
- **File:** `apps/mcp/src/composer-server.ts` (neu)
- **Tools:** `init_root(topology, goal)` → tree-state-id; `add_node(parent_path, type, ...)`; `set_topology(path, topology)`; `set_option(path, key, value)`; `set_prompt(path, prompt)`; `replace_subtree(path, config_or_preset_id)`; `validate_tree()` → `validateNesting` + Zod; `propose_tree()` → echo current für Frontend-Live-Preview; `run_tree(save?)` → POST nach `/api/swarm/run-async`; `list_presets`, `use_preset`.
- **State:** in-memory tree per session (stdio-Lifetime), keine DB.
- **Wire:** `apps/mcp/package.json` bin-Entry.
- **Commit:** `feat(mcp): composer-server with tree-edit tools`

#### T4.2 — Preset routes
- **File:** `apps/api/src/routes/swarm-presets.ts` (neu) + `apps/api/src/routes/index.ts` (mount)
- **Endpoints:**
  - `GET /api/swarm/presets` (filter: category, tags, only_user)
  - `GET /api/swarm/presets/:id`
  - `POST /api/swarm/presets` (User-Preset)
  - `PUT /api/swarm/presets/:id` (nur user-presets)
  - `DELETE /api/swarm/presets/:id`
  - `POST /api/swarm/presets/import` (multipart oder JSON-body)
  - `GET /api/swarm/presets/:id/export` (Content-Disposition attachment)
  - `POST /api/swarm/presets/:id/clone` (klont built-in zu user-preset)
  - `POST /api/swarm/presets/:id/hide` / `unhide` (built-in only)
- **Schema:** `SwarmPresetSchema` in `swarm-schemas.ts`.
- **Commit:** `feat(swarm): preset CRUD + import/export routes`

#### T4.3 — VB.NET Roslyn verify
- **Files:** `apps/api/src/services/vb-net-verify.ts` (neu) + `docker/sandbox/Dockerfile` (Edit)
- **Sandbox-Edit:** `.NET SDK 8` Layer additiv (siehe `docs/sandbox-setup.md`).
- **Verify-Function:** `verifyVbNet(code: string, projectRefs?: string[]): Promise<{ok, errors[], regexFlags[]}>`. Schritt 1: regex-lint (`\bvar\b`, `;\s*$`, `\{`, `=>`, `\?\?` außerhalb Strings). Schritt 2: `vbc /t:library /out:tmp.dll` im Sandbox. Output parsen.
- **Wire:** Wird in Preset #4 (VB.NET Builder) als Verify-Step aufgerufen — Coordinator-Loop kann bei Fehler erneut prompten mit Compiler-Feedback im Prompt.
- **Commit:** `feat(swarm): vb-net Roslyn verify pipeline + sandbox SDK layer`

### Wave 5 — Built-in Presets (parallel zu Wave 4/6, in 3 Gruppen)

#### T5.1 — 4 flache Presets
- `swarm-presets/p01-code-review-council.ts`
- `swarm-presets/p07-sync-konflikt-strategie.ts`
- `swarm-presets/p08-bug-triage.ts`
- `swarm-presets/p09-test-generator.ts`
- Jeder File exportiert einen `SwarmPreset` mit voll spezifizierter `config` (Coordinators mit echten Prompts, korrekten `topologyOptions`, `model: haiku` als Default für Smoke).
- **Stack-Awareness in Prompts:** P01 hat 4 Judges (Vue/PHP/VB.NET/C# Style + Sec). P09 hat 4 Test-Generator-Layer (Cypress/PHPUnit/xUnit/Dapper-Smoke).
- **Commits (4×):** `feat(swarm-preset): <id>`

#### T5.2 — 6 single-level-nested Presets
- `p02-vue3-mobile-component-builder` (sequential → review=council)
- `p03-laravel-php74-endpoint-builder` (hierarchical → worker=MoA)
- `p04-vbnet-karthago-service-builder` (hierarchical → worker=sequential) — **inkl. VB-Verify-Hook im letzten Sequential-Stage**
- `p05-csharp-sync-worker-builder` (sequential → review=council)
- `p10-deep-dive-debug` (heavy → specialist code-forensics=planner-worker)
- `p12-php-laravel-upgrade-planner` (planner-worker → judge=council)
- **Spezial P04:** Few-shot-Prompt mit zwei real `.vb`-File-Excerpts aus `D:\BBA\repos\karthago\UTS.WHV.Aaremo\` als Style-Anchor + FORBIDDEN-tokens-Liste laut CONTEXT § 3.3.
- **Commits (6×):** `feat(swarm-preset): <id>`

#### T5.3 — 2 two-level-nested Presets
- `p06-fullstack-mobile-feature` — agent-rearrange Flow `spec -> [vue, php, sync, vb] -> integration -> reviewer`. Jeder von vue/php/sync/vb ist ein Sub-Swarm der die Configs aus #2/#3/#5/#4 inline einbettet (deep clone). Tiefe = 2.
- `p11-doc-generator` — agent-rearrange Flow `extract -> [vue_jsdoc, php_phpdoc, vb_xmldoc, db_schema] -> assemble`. `extract` ist Sub-Swarm sequential (Repo-Map → Symbol-Index). Tiefe = 2.
- **Validation:** `validateNesting` über jedes Preset im Test — beide müssen `depth=2` haben, beide ≤ 30 Knoten.
- **Commits (2×):** `feat(swarm-preset): <id>`

#### T5.4 — Built-in registry
- **File:** `apps/api/src/services/swarm-presets/index.ts`
- **Export:** `BUILTIN_PRESETS: SwarmPreset[]` array mit allen 12. `seedBuiltinPresets()` aus T1.3 importiert hier.
- **Commit:** `feat(swarm-preset): built-in registry index`

### Wave 6 — Frontend (parallel zu W4/W5)

#### T6.1 — Composer Tree Editor
- **Files:** `apps/web/src/components/SwarmComposer/{ComposerView,SwarmTreeNode,FailureModeToggle}.vue`
- **`SwarmTreeNode.vue`** rekursiv. Knoten = Topologie-Card mit Coordinators (Agent-Card oder expandable Sub-Swarm-Card). Drag-to-nest optional (V2). `FailureModeToggle` nur an Sub-Swarm-Knoten — zeigt per-Topologie-Default als Placeholder, User kann override.
- **Commit:** `feat(web): swarm composer tree editor`

#### T6.2 — Preset Browser
- **File:** `apps/web/src/components/SwarmComposer/PresetBrowser.vue`
- Filter: Kategorie-Tabs, Tag-Chips, Search-Input, Toggle "nur eigene". Klick → "Aus Preset starten" lädt Config in Composer.
- **Commit:** `feat(web): preset browser with filters`

#### T6.3 — Live JSON Preview + Save-as-Preset
- **File:** `apps/web/src/components/SwarmComposer/LiveJsonPreview.vue`
- Reaktiv auf Composer-State, syntax-highlighted, copy-button. "Als Preset speichern"-Modal: Name, Kategorie, Tags.
- **Commit:** `feat(web): live JSON preview + save-as-preset`

#### T6.4 — Composer Store + Routes
- **Files:** `apps/web/src/stores/composer.ts` + `apps/web/src/router/index.ts`
- **Routes:** `/swarm/composer` (leer-Start) und `/swarm/composer/:presetId` (vorausgefüllt).
- **Store:** `composerStore` hält Tree-State, undo-bounded-history (10 entries), validate(), save(), run().
- **Commit:** `feat(web): composer store + routes`

### Wave 7 — Verification

#### T7.1 — E2E nested run smoke
- **File:** `tests/swarm-langgraph-e2e.test.ts` (neu)
- **Test:** Lade Preset #2 (sequential → review=council), invoke runSwarmLangGraph, assert: 4 Coordinator-Spawns aus äußerem Sequential + 4 Judges + 1 Aggregator aus innerem Council = 9 Claude-Prozesse, finaler Blackboard-Key `subswarm:review:council:final_report` existiert, `total_tokens > 0`, `status='done'`.
- **Commit:** `test(swarm): e2e nested-run smoke (preset #2)`

#### T7.2 — Alle 12 Presets grün
- **File:** `tests/swarm-presets-e2e.test.ts`
- **Test:** Iteriere `BUILTIN_PRESETS`, jedem ein triviales Goal injizieren, run mit Token-Cap 50k, assert `status='done'`. Keine Inhaltsprüfung — nur "läuft durch ohne Crash".
- **Commit:** `test(swarm-preset): all 12 built-ins run green`

#### T7.3 — Backwards-Compat
- **File:** `tests/swarm-bc.test.ts`
- **Test:** Lade existierende `swarm_configs`-Rows aus Test-Fixture, run jeweils ohne `runtime`-Field, assert: läuft auf nativer Runtime (`runtime-used` event-property = `native`), keine Schema-Errors auf alter `coordinators[]`-Form ohne `kind`.
- **Commit:** `test(swarm): backwards-compat for pre-nested configs`

#### T7.4 — Token-budget enforcement
- **File:** `tests/swarm-token-cap.test.ts`
- **Test:** Run Preset #6 (2-level nested) mit `globalTokenLimit: 1000` (extra niedrig), assert run wird mit `status='aborted'` und `error_message` enthält "token limit" beendet, `tokens.kind='leaf'` SUM ≤ 1000 (nicht doppelt mit rollup-rows gezählt).
- **Commit:** `test(swarm): token-cap enforcement with rollup-row exclusion`

#### T7.5 — VB.NET verify-loop
- **File:** `tests/vb-net-verify.test.ts`
- **Test:** Inject deliberately-broken VB-Code (mit `var x = 1;`) → `verifyVbNet` returns `ok: false`, `regexFlags` enthält Match. Inject valid VB → `ok: true` (nur wenn .NET-SDK im Sandbox vorhanden — sonst skip mit Console-Warnung).
- **Commit:** `test(swarm): vb-net regex-lint + compile gate`

---

## 4. Dependencies & Critical Path

```
T1.1 ──┬─→ T2.1 ──→ T2.2 ──→ T2.3 ──→ T2.4 ──→ T3.x ──┬─→ T7.1
T1.2 ──┘                                                │
T1.3 ──┐                                                │
T1.4 ──┴─→ T4.x parallel                                │
                                                         │
T5.x parallel (depends on T1.1 + T1.3 only) ────────────┤
T6.x parallel (depends on T4.2) ────────────────────────┤
T4.3 ──→ T7.5                                           │
                                  alle ──→ T7.2/T7.3/T7.4 ✓
```

**Critical Path:** T1.1 → T2.1 → T2.2 → T2.3 → T2.4 → T3.3 (komplexester Factory) → T7.1 — geschätzt **3–4 Tage** für single-track Execution; mit voller Wave-Parallelisierung **~5 Tage** weil Frontend + Presets parallel laufen können.

---

## 5. Risk Register (aus CONTEXT § 3.5, mit Mitigations als Tasks gemappt)

| Risk | Mitigation-Task |
|---|---|
| Blackboard-Race Reducer ↔ MCP | T2.3 (gleiche `runDb.transaction`) |
| AbortController-Fan-Out | T2.4 (per-Subgraph Controller) |
| Token-Doppel-Zählung | T2.4 (`kind`-Spalte) + T7.4 (Test) |
| State-Schema-Drift | T3.x — pro Factory eigenes erweitertes State-Schema, gemeinsame Base aus T2.1 |
| Windows-spawn-stagger | T2.2 — wrapper queued via existing `runCoordinatorsInParallel` |
| LangGraph SqliteSaver Driver-Konflikt | T1.4 (custom adapter) |
| VB.NET Drift zu C# | T4.3 + T5.2 P04 (verify-loop + Few-shot-Anchor) |

---

## 6. Open Items für Execution-Phase

Nicht entscheidbar bevor T2.x fertig ist — werden während Wave 2 inline geklärt:

- Ob `RunnableLambda` oder `RunnableConfig.toolCallable` der bessere Wrapper ist (LangGraph.js v1.0+ — checken anhand Doku während T2.2)
- State-Channel `Annotation.Root({...})` Typing-Strategie (Hand-typed pro Factory vs. ein gemeinsames Annotation und Cast)
- Ob `ATTACH`-View-Strategie für G2 doch nötig wird wenn Sibling-Subgraphs Blackboard-Keys kollidieren — Fallback in T2.3, primär aber Konvention `subswarm:<coordId>:` als Prefix.

---

## 7. Definition of Done (pro Task)

- [ ] Code geschrieben, tsc grün (`npm run build`)
- [ ] Manuell oder via Test verifiziert (Test-Task ist explizit in Wave 7)
- [ ] Atomarer Commit mit konventionellem Message-Format
- [ ] Bei Schema-Änderung: kurzer Eintrag in `docs/swarms-overview.md` (additiv)

## 8. Definition of Done (Phase)

- [ ] Alle 7 Waves grün
- [ ] T7.1 + T7.2 + T7.3 + T7.4 + T7.5 in CI
- [ ] `docs/swarms-overview.md` updated (Sektion "Composable Nested Swarms" + "Preset-Library")
- [ ] `plans/swarm-composer-plan.md` mit `[done]`-Markern pro Task
- [ ] Smoke: User klickt Preset #6 → run → grün
