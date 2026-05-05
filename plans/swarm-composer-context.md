# Swarm Composer + Nested Topologies + BBA-Preset Library — CONTEXT

**Status:** Discuss-Phase. Locked decisions + open gray areas. No code in this doc — feeds research/planning.
**Datum:** 2026-05-05
**Vorgänger-Audit:** `plans/swarm-topology-audit.md` (zeigt: 11/13 Topologien default-pfad-vollständig, 2 mit Gaps die bei Migration mitgezogen werden sollten).

---

## 1. Goal

Werkbank bekommt drei Bausteine:

1. **Composable Nested Swarms** — `SwarmConfig` wird rekursiv: ein Coordinator-Slot kann statt eines Agents auch einen vollständigen Sub-Swarm enthalten (max. Tiefe 3, max. 30 Knoten gesamt).
2. **LangGraph.js-Translation-Layer als zweite Runtime** — kompiliert nested `SwarmConfig` zu `StateGraph` mit `CompiledStateGraph` als Sub-Knoten. Werkbanks SQLite-Blackboard + SSE-Pipeline bleiben unverändert (Adapter darüber).
3. **Versioned Built-in Preset-Bibliothek** — 12 BBA-Stack-spezifische Vorlagen (6 davon nested), als Code geseedet, in DB-Tabelle gespiegelt, vom User klonbar/erweiterbar.

Out-of-Scope für diese Phase: LangGraph Studio / LangSmith, Marketplace, Composer-Undo/Redo, Migration weiterer Awesome-Swarms-List-Templates.

---

## 2. Locked Decisions (vom User bestätigt)

### 2.1 Architektur-Pfad
**Option 2** — Werkbank bleibt UI/Composer/MCP-Frontend; LangGraph.js als **paralleler** Runtime-Pfad neben der bestehenden native Runtime, nicht als Ersatz. Die 13 existierenden Topology-Handler werden 1:1 zu Subgraph-Factories portiert (bleiben gleichzeitig als native Pfad bestehen — kein Rip-and-Replace).

### 2.2 Preset-Library-Modus
**Variante C — Code + DB**:
- Built-ins als TS-Konstanten in `apps/api/src/services/swarm-presets/*.ts`
- `initDb()` spiegelt sie via `INSERT OR IGNORE` in neue Tabelle `swarm_presets`
- User kann klonen, eigene anlegen, JSON importieren/exportieren
- Built-ins nicht überschreibbar, aber per User-Setting versteckbar
- Versions-Bump-Strategie für Built-in-Updates: `INSERT OR IGNORE` auf `(id, version)` — neue Versionen erscheinen additiv, alte bleiben

### 2.3 Schema-Erweiterung
- `CoordinatorConfigSchema` → `discriminatedUnion(['agent', 'subSwarm'])`, rekursiv
- Limits: max. Tiefe **3**, max. **30** Coordinator-Knoten gesamt (zählt nested), keine Zyklen, keine Self-Reference
- Bestehende flache Configs ohne `kind` bleiben gültig (additive Migration via Default-Discriminator)

### 2.4 Stack-Matrix für Presets
| Stack | Repo | Presets |
|---|---|---|
| Vue 3 + Vite + Capacitor + Vuex + TanStack Query + Cypress + vue-tsc | `D:\BBA\mobile-frontend\Mobile-Web-Frontend` (hpmobilevue) | #2 |
| Laravel auf PHP 7.4 + versionable/revisionable | `D:\BBA\Mobile-API` | #3, #12 |
| C# .NET Library + Test-Projekt | `D:\BBA\HausPerfekt.Mobile.Sync` (+ Aareon-Schwester) | #5 |
| VB.NET .NET 8 + Dapper + Serilog + MS.Extensions.Hosting | `D:\BBA\repos\karthago\UTS.WHV.Aaremo` | #4 |
| alle 4 zusammen | — | #1, #6, #8, #9, #10, #11 |

### 2.5 Die 12 V1 Built-in Presets
| # | Preset | Topologie (Root) | Nesting | Stack-Bezug |
|---|---|---|---|---|
| 1 | Code Review Council | `council-as-judge` | flach | Vue/PHP/VB.NET/C# Stack-aware Judges |
| 2 | Vue 3 Mobile Component Builder | `sequential` | NESTED → review = `council-as-judge` | hpmobilevue: Composition API, Vuex, TanStack Query, Capacitor, Cypress |
| 3 | Laravel 7 / PHP 7.4 Endpoint Builder | `hierarchical` | NESTED → worker = MoA (Migration/Eloquent/Controller/Test) | Mobile-API |
| 4 | VB.NET Karthago Service Builder | `hierarchical` | NESTED → worker = sequential (Dapper-Query → Service → Module wire-up → Test) | UTS.WHV.Aaremo |
| 5 | C# Sync-Worker Builder | `sequential` | NESTED → review = `council-as-judge` | HausPerfekt.Mobile.Sync |
| 6 | Full-Stack Mobile Feature | `agent-rearrange` Flow `spec -> [vue, php, sync, vb] -> integration -> reviewer` | NESTED → jeder Builder = Sub-Swarm aus #2/#3/#4/#5 | true BBA E2E |
| 7 | Sync-Konflikt-Strategie | `debate-with-judge` | flach | Last-Write-Wins vs. Merge vs. Versionable |
| 8 | Bug Triage | `groupchat` | flach | Reproducer / Root-Cause / Fix-Designer / Risk |
| 9 | Test Generator | `mixture-of-agents` | flach | Cypress / PHPUnit / xUnit / Dapper-Smoke + Aggregator |
| 10 | Deep-Dive Debug | `heavy-swarm` | NESTED → specialist `code-forensics` = `planner-worker` | Multi-File Spelunking |
| 11 | Doc Generator | `agent-rearrange` Flow `extract -> [vue_jsdoc, php_phpdoc, vb_xmldoc, db_schema] -> assemble` | NESTED → extract = sequential (Repo-Map → Symbol-Index) | alle 4 Repos |
| 12 | PHP 7.4 → 8.x + Laravel-Upgrade Planner | `planner-worker` | NESTED → judge = `council-as-judge` (BC/DB-Risk/Test-Coverage/Rollback) | Mobile-API |

---

## 3. Research-Findings (5 parallele Agents, Zusammenfassung)

### 3.1 LangGraph.js Maturity (Mai 2026)
- **Subgraph-as-Node ✅** — `StateGraph.addNode(id, compiledSubgraph)` in JS identisch zu Python.
- **Nesting Tiefe 3 ✅** — keine harten Caps; offene Bugs betreffen ausschließlich `NodeInterrupt`/HITL/Time-Travel-Replay (für uns irrelevant: run-to-completion).
- **Token-Tracking ⚠️** — `UsageMetadataCallbackHandler` aus `@langchain/core/callbacks` propagiert in alle Sub-Levels; per-Subgraph-Attribution erfordert custom `BaseCallbackHandler` mit `runId`/`parentRunId`-Bucketing. `streamUsage: true` auf Anthropic-Client zwingend.
- **Streaming ✅** — `.stream({ subgraphs: true })` liefert `[namespacePath, update]` aus jeder Tiefe; keine Latenz-Surprises.
- **Checkpointer ⚠️ Driver-Konflikt** — `@langchain/langgraph-checkpoint-sqlite` nutzt `node-sqlite3`, Werkbank nutzt `better-sqlite3`. **Niemals beide auf dieselbe DB-Datei** (WAL-Lock-Konflikt). Lösung: custom `BaseCheckpointSaver`-Adapter über existierendes `better-sqlite3`-Handle.
- **Verdict: production-ready für unseren Use-Case.**
- **Quellen:** [LangGraph 1.0 GA](https://changelog.langchain.com/announcements/langgraph-1-0-is-now-generally-available), [JS Subgraphs Docs](https://docs.langchain.com/oss/javascript/langgraph/use-subgraphs)

### 3.2 TS-Native Alternativen — Stay with LangGraph.js
| Framework | Verdict |
|---|---|
| `swarms-js` (kyegomez) | **Stale** — 9 Commits, 29 Stars, last push Jan 2025. Reject. |
| `swarms-ts` | REST-Client zu swarms.world Cloud, keine Runtime. Reject. |
| Microsoft Agent Framework / AutoGen | Python+.NET only, kein TS. AutoGen in Maintenance-Mode. |
| Semantic Kernel | C#/Python/Java, TS-Port nur Community. Reject. |
| LlamaIndex.TS Workflows | TS, nested workflows ✅, aber Event-Driven-Primitives — du baust alles selbst. Schwacher Fallback. |
| **Mastra** (`@mastra/core`) | **22k Stars, v1.0 Jan 2026, nested workflows ✅, supervisor multi-agent.** Stärkste TS-Native-Alternative — DX besser, Multi-Agent-Pattern jünger. |
| OpenAI Agents JS | Handoffs only, OpenAI-zentriert. |
| LangGraph.js | **Pick.** Subgraphs battle-tested, ökosystem reif. |

**Empfehlung:** LangGraph.js bleibt. Mastra als dokumentierter Migrations-Pfad, wenn DX-Frust in Phase M3+ auftritt.

### 3.3 VB.NET Prompt-Engineering (Preset #4)
- LLMs haben ~0.3% so viel VB.NET wie C# Trainings-Token (BigCode Stack v2). Anekdotische Genauigkeit 30–50% unter C# bei nicht-trivialen Tasks.
- **Few-shot mit echten `.vb`-Dateien aus dem Ziel-Repo ist Pflicht** — schlägt jede Prosa-Beschreibung.
- **FORBIDDEN-tokens-Liste** im Prompt: `{ } ; var => ?? new() async Task<` — explizite Negativ-Constraints wirken besser als positive Beispiele alleine.
- **Two-pass: Generate → Roslyn-VB-Verify-Loop** mit `vbc /t:library`. Ohne diesen Loop driftet selbst Opus zu C#-Idioms.
- **Pre-flight regex-lint** für `\bvar\b`, `\{`, `;\s*$`, `=>`, `\?\?` außerhalb von Strings/Comments fängt 90% der Bleed-Throughs vor dem Compiler ab.
- **Prompt-Skelett für Preset #4 ist im Research-Report dokumentiert** (Subagent-Output `a5e5781e7a61cbbef`).

### 3.4 Werkbank-Runtime-Scout (Extension-Points)
- **Dispatch-Pattern:** Heute keyed by topology-string (`swarm-runtime.ts:446`). Empfehlung: **Option B** — neues optionales Top-Level-Feld `runtime?: 'native' | 'langgraph'` auf `SwarmConfigSchema`, Dispatch *vor* Topology-Handler. Sauberer als ein neuer "langgraph"-Topology-String.
- **Topology-Handler-Contract** (`swarm-topology/index.ts:32-38`) bleibt unangetastet — neue Subgraph-Factories sitzen parallel.
- **Schema-Minimalchange:** `kind: 'agent' | 'subSwarm'` Discriminator + optional `subSwarm?: SwarmConfig` auf CoordinatorConfig (mutually exclusive mit `subagents`).
- **Blackboard / SSE:** MCP-Tool-Pfad (`swarm-server.ts:50-74` `write_blackboard`) wird vom LangGraph-Pfad **automatisch geteilt** weil leaf-coordinators weiterhin echte Claude-CLI-Prozesse sind. Nur Reducer-interne State-Updates müssen via Adapter zurück ins SQLite-Blackboard geschrieben werden.
- **Tightest Couplings:**
  1. Blackboard-Versioning (`is_current=1`) — Adapter muss in derselben `runDb.transaction` schreiben wie native handlers (siehe `hierarchical.ts:192-201`).
  2. Token-Attribution — Claude CLI emittiert `result.usage` in stream-json; LangGraph muss in dasselbe `tokens`-Schema schreiben.
  3. Per-Agent-`seq`-Counter (`swarm-db.ts:83-88`) — Replay-Reihenfolge.

### 3.5 LangGraph-Translation-Layer Architektur-Sketch
**Neuer Modul-Tree:** `apps/api/src/services/swarm-runtime-langgraph/`
- `index.ts` — `runSwarmLangGraph(config, emitEvent, signal)` mit identischer Signatur zu `runSwarm`
- `subgraph-factories/{sequential,hierarchical,concurrent,...}.ts` — eine Factory pro Topologie, signature `(config, ctx, depth) => CompiledStateGraph`
- `subgraph-factories/index.ts` — `getSubgraphFactory(topology)` Lookup
- `blackboard-adapter.ts` — bidirektionaler Bridge LangGraph-State ↔ SQLite-Blackboard
- `lifecycle-propagator.ts` — terminate/error/end Bubbling parent←child
- `token-rollup.ts` — Aggregation in dasselbe `tokens`-Schema, `globalTokenLimit` enforcement
- `node-coordinator.ts` — `RunnableLambda`-Wrapper um `spawnCoordinator`
- `nesting-validator.ts` — Pre-flight check max-depth=3 + max-30-nodes (rekursiv gezählt)

**Recursion-Logik:** `subSwarm`-Coordinator-Knoten ruft rekursiv `getSubgraphFactory(child.subSwarm.topology)(child.subSwarm, ctx, depth+1)` und nutzt das resultierende `CompiledStateGraph` direkt als LangGraph-Node.

**State-Channel-Schema (shared):** `{ goal, blackboard, stageOutputs, workerResults, conversation, tokensUsed, terminated[] }`.

**Risk-Register (vom Architecture-Agent identifiziert):**
1. **Blackboard-Race** zwischen Reducer-Write und MCP-Write → derselbe `runDb.transaction` Block.
2. **AbortController-Fan-Out bei Nesting** → per-Subgraph eigener `AbortController`, gechained an parent.
3. **Token-Limit-Doppel-Zählung** durch synthetic rollup-rows → distinct `kind`-Spalte oder separate Tabelle.
4. **State-Channel-Schema-Drift across Topologies** → per-Factory schema mit shared base subset.
5. **Windows-spawn-stagger** (`runCoordinatorsInParallel` 150ms) wird von LangGraph parallel branches ignoriert → wrap in queue oder call from inside node body.

---

## 4. Locked Architecture Decisions (User entschieden)

### G1 — Sub-Swarm Config-Shape → **A**
`subSwarm?: SwarmConfig` als optionales Sibling-Feld auf `CoordinatorConfig` (mutually exclusive mit `subagents`). Discriminator `kind: 'agent' | 'subSwarm'`. Bewahrt "coordinator = unit"-Mental-Model. Existierende flache Configs ohne `kind` defaulten auf `'agent'` und bleiben kompatibel.

### G2 — Run-DB-Scoping bei Nested Subgraphs → **A**
**Single shared run-DB** für Root + alle Subgraphs aller Tiefen. SSE-Consumer und UI bleiben unverändert. Namespace-Konflikte zwischen Sibling-Subgraphs werden über Key-Konventionen vermieden — Subgraph-Outputs schreiben unter `subswarm:<coord.id>:<topology-key>` (z. B. `subswarm:review:council:final_report`). Konvention wird in jedem Subgraph-Factory enforced.

### G3 — Failure-Semantics → **C** (per-Topologie-Default + Composer-Toggle)
Pro Topologie ein sinnvoller Default; Composer zeigt einen Toggle `failureMode: 'continue' | 'abort'` an jedem Subgraph-Knoten, der den Default überschreibt.

| Topologie | Default | Begründung |
|---|---|---|
| `concurrent` | `continue` | independente Branches |
| `mixture-of-agents` | `continue` | Aggregator kann fehlende Layer-Outputs handhaben |
| `majority-voting` | `continue` | Voting toleriert Ausfälle |
| `council-as-judge` | `continue` | Aggregator weighted, nicht alle Judges nötig |
| `round-robin` | `continue` | Loop kann fehlende Beiträge überspringen |
| `groupchat` | `continue` | Gespräch geht weiter |
| `concurrent`-artige Patterns insgesamt | `continue` | — |
| `sequential` | `abort` | Stage N+1 braucht Stage N |
| `hierarchical` | `abort` | Director-Plan zerstört bei Worker-Failure |
| `agent-rearrange` (Flow-DSL) | `abort` | Folgesteps haben Hard-Dependencies |
| `graph-workflow` | `abort` | DAG-Edges sind Hard-Dependencies |
| `heavy-swarm` | `abort` | Synthesis braucht alle Specialists |
| `debate-with-judge` | `abort` | Judge ohne Pro/Con sinnlos |
| `planner-worker` | `continue` | Task-DAG hat eingebaute Failure-Behandlung über `fail_task` |

Toggle wird in `topologyOptions.failureMode` gespeichert (additiv zum existierenden Schema).

### G4 — MCP-Server-Scoping → **A**
**Eine MCP-Config pro Leaf-Coordinator** (heutiges Pattern unverändert). Subgraph-Coordinators selbst haben keinen MCP-Server (sie sind reine LangGraph-Knoten ohne Claude-CLI-Prozess). `caller_id`-Validation in `swarm-server.ts` bleibt wie sie ist — File-Cost ist gegenüber Komplexitäts-Cost vernachlässigbar.

### G5 — Streaming-Granularität → **B**
**Namespaced events**: `subswarm:<coord.id>:topology:phase_change`, `subswarm:<coord.id>:coordinator:start`, etc. LangGraph.js liefert `namespacePath` als Array von Strings (`["outer:uuid", "inner:uuid"]`) — wird per `:`-join zum Event-Prefix. Frontend-EventSource filtert über Prefix-Matching. Kein doppeltes Re-Emit am Parent.

---

## 5. Pre-locked Sub-Decisions

Diese fallen aus der Recherche eindeutig — keine User-Frage nötig, in PLAN.md übernehmen:

- **Custom `BaseCheckpointSaver`-Adapter** über Werkbanks `better-sqlite3`-Handle (kein `@langchain/langgraph-checkpoint-sqlite`).
- **`UsageMetadataCallbackHandler` + `streamUsage: true`** auf Anthropic-Client für Token-Totals; custom-handler nur falls per-Subgraph-Attribution gewünscht (Token-Rollup-Anforderung).
- **Dispatch via Top-Level `runtime`-Field** (Option B, nicht "neuer Topology-String").
- **Mastra als dokumentierter Migrations-Fallback** in der README, nicht in dieser Phase.
- **VB.NET-Verify-Loop** als Sub-Phase im Preset #4: regex-lint → `vbc /t:library` → bei Fehler erneuter Coordinator-Turn mit Compiler-Feedback. Compiler-Aufruf via Werkbank-Sandbox-Image (vermutlich neuer Image-Layer mit .NET SDK).
- **AbortController-Chain** statt globaler abort.
- **Token-rollup-rows** in distinct Schema (separate Spalte oder Tabelle).
- **Reducer-side Blackboard-Writes** in derselben `runDb.transaction` wie Coordinator-Writes.

---

## 6. Deferred Ideas (für späteres Backlog, nicht diese Phase)

- LangGraph Studio / LangSmith-Observability-Integration
- Marketplace / Cross-User Preset-Sharing
- Composer-interner Undo/Redo (existing Ctrl+Z ist nur für Todos)
- Migration weiterer Awesome-Swarms-List-Templates über die 12 hinaus (Healthcare, Finance, Legal)
- Mastra-Migration als alternative Runtime
- Hot-Reload von Built-in-Presets ohne Server-Restart
- Per-Preset Token-Budget-Caps mit UI-Warnung bei Nesting-induzierter Multiplikation

---

## 7. Next Step

User entscheidet G1–G5. Danach: research-phase mit konkreten LangGraph.js + Mastra-Vergleichs-Benchmarks, dann plan-phase mit Task-Breakdown nach diesem Modul-Tree.
