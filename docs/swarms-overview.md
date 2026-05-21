# Swarms in Werkbank — Topologien & MCP-Kommunikation

Dieses Dokument fasst die 13 unterstützten Swarm-Topologien zusammen und erklärt,
über welche **MCP-Tools** die einzelnen Coordinators (Agenten) untereinander kommunizieren.

Quelldateien:
- Topologie-Metadaten: `apps/api/src/services/swarm-topology/metadata.ts`
- Topologie-Handler:   `apps/api/src/services/swarm-topology/*.ts`
- MCP-Server (Kommunikation): `apps/mcp/src/swarm-server.ts`
- MCP-Wiring pro Run: `apps/api/src/services/swarm-mcp-config.ts`

---

## 1. Wie reden die Agenten miteinander?

Jeder Swarm-Run startet **eine eigene SQLite Run-DB** (WAL-Mode). Für jeden
Coordinator-Prozess wird zusätzlich eine Instanz des **Swarm-MCP-Servers**
(`apps/mcp/src/swarm-server.ts`) per `stdio` gespawnt. Der MCP-Server ist der
**einzige** Kommunikationskanal — Coordinators sehen sich nie direkt; sie
schreiben/lesen nur in die geteilte Run-DB über MCP-Tools.

```
┌────────────┐   stdio   ┌──────────────────┐   SQLite (WAL)   ┌────────────┐
│ Coordinator│◄─────────►│  swarm-mcp (pro  │◄────────────────►│  Run-DB    │
│  (Claude)  │           │  Coordinator)    │                  │ blackboard │
└────────────┘           └──────────────────┘                  │ bus_msg... │
                                                                └────────────┘
```

Die Run-DB enthält die zentralen Tabellen:

| Tabelle        | Zweck                                                                                                    |
| -------------- | -------------------------------------------------------------------------------------------------------- |
| `blackboard`   | Versionierter Key/Value-Store. `is_current=1` markiert die aktuelle Version, alte Versionen bleiben.    |
| `bus_messages` | Direkte Peer-Nachrichten (1:1 oder Broadcast) mit `hop_count`-Limit von 6.                              |
| `events`       | Replay-Log pro Agent (`progress`, `blackboard:write`, `bus:message`, `coordinator:terminate`, …).        |
| `agents`       | Status/Lifecycle der Coordinators (`running`, `terminated`, …).                                          |
| `swarm_tasks`  | Task-Queue mit Optimistic-Locking — nur von **Planner-Worker** verwendet.                                |

### Geteilte MCP-Tools (alle Topologien)

Diese Tools stehen jedem Coordinator zur Verfügung; die Berechtigungen sind in
`SAMPLE_TOOL_PERMISSIONS` (`metadata.ts`) als Defaults gesetzt.

| Tool              | Eingaben                                                | Wirkung                                                                                       |
| ----------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `write_blackboard`| `caller_id`, `key`, `value`                             | Versioniertes Schreiben. Vorgängerversion wird `is_current=0` gemarkt.                        |
| `read_blackboard` | `caller_id`, `key`                                      | Liest aktuelle Version (oder `null`).                                                          |
| `list_blackboard` | `caller_id`, optional `prefix`                          | Listet alle aktuellen Einträge (Inbox-Keys werden ausgeblendet).                              |
| `send_to_peer`    | `caller_id`, `to_agent` ("`broadcast`"\|ID), `payload`, `kind` (`send`/`request`/`reply`), `reply_to?` | Inbox-Nachricht an Peer. Schreibt zusätzlich `inbox:<peer>:<msgId>` ins Blackboard. Hop-Limit 6. |
| `check_inbox`     | `caller_id`                                             | Konsumiert (löscht) alle eigenen Inbox-Nachrichten und liefert sie zurück.                    |
| `report_progress` | `caller_id`, `message`, `percent?`                      | Schreibt ein `progress`-Event (sichtbar im SSE-Stream + Replay).                              |
| `terminate`       | `caller_id`, `reason?`                                  | Markiert Agent als `terminated`, schreibt `status:<id>=terminated` ins Blackboard.            |

### Tools nur für Planner-Worker

| Tool            | Eingaben                                                     | Wirkung                                                                       |
| --------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `publish_tasks` | `caller_id`, `tasks[]` mit `id`, `title`, `description`, `priority`, `depends_on` | Planner publiziert das volle Task-DAG (idempotent über `id`).                 |
| `claim_task`    | `worker_id`                                                  | Atomisches Claimen einer ready Task (alle Deps `completed`); inkl. Dep-Results. |
| `complete_task` | `worker_id`, `task_id`, `result`                             | Markiert eigene Claim-Task als `completed` mit Optimistic-Locking.            |
| `fail_task`     | `worker_id`, `task_id`, `error_msg`                          | Markiert eigene Claim-Task als `failed` (kein Auto-Retry).                    |

### Kommunikations-Idiome

- **Pull-basiert (Blackboard):** Concurrent / MoA / Council / Sequential / Round-Robin / Graph / Heavy / Hierarchical / Group-Chat / Agent-Rearrange schreiben Stage-Outputs unter konventionellen Keys (`stage_<n>`, `council:judgment:<id>`, `heavy:final_report`, `round_robin:conversation`, …) und Folge-Stages lesen sie.
- **Push-basiert (Bus):** `send_to_peer` + `check_inbox` für gezielte 1:1-Nachrichten, z. B. Group-Chat `@mentions` oder ad-hoc Klärungsfragen. Hop-Limit 6 verhindert Endlosschleifen.
- **Task-Queue:** Nur Planner-Worker; alles andere läuft über Blackboard.
- **Lifecycle:** `terminate` ist Pflicht — der Runtime wartet auf den `terminated`-Status, sonst greift der Topology-Timeout.

---

## 2. Die 13 Topologien

Reihenfolge entspricht `metadata.ts`. Alle Sample-Configs nutzen `haiku` und
minimale Turns, um Token-Budget zu schonen.

### 2.1 `concurrent` — Concurrent
Alle Coordinators starten **parallel** mit demselben Goal. Kein Aggregator.
Standard-Pattern für Hub-and-Spoke / parallele Recherche.
- **Rollen:** beliebig, ≥ 1 Coordinator.
- **Kommunikation:** Optional Blackboard, sonst unabhängig.

### 2.2 `debate-with-judge` — Debate with Judge
Pro / Con / Judge debattieren in `debateRounds` Runden. Judge-Synthese seedet
die nächste Runde (Refinement-Loop).
- **Rollen:** genau 3, mit Substrings `pro`, `con`, `judge`.
- **Optionen:** `debateRounds` (1–10), `debatePresetAgents`.

### 2.3 `mixture-of-agents` — Mixture of Agents (MoA)
`moaLayers` parallele Experten-Layer + finaler Aggregator. Jeder Layer sieht
alle Outputs der vorherigen Layer.
- **Rollen:** ≥ 2, genau eine `aggregator`.
- **Optionen:** `moaLayers` (1–10), `moaPresetAggregator`.

### 2.4 `majority-voting` — Majority Voting
`majorityLoops` × (alle Experten parallel → Consensus-Coordinator synthesiert).
Consensus seedet die nächste Loop. Für hochstakes Entscheidungen.
- **Rollen:** ≥ 3, genau eine `consensus`.
- **Optionen:** `majorityLoops`, `majorityPresetConsensus`.

### 2.5 `sequential` — Sequential Pipeline
Lineare Pipeline `A → B → C → …` in Array-Reihenfolge. Jeder Stage konsumiert
den `stage_<n-1>`-Blackboard-Eintrag.
- **Rollen:** ≥ 2 in gewünschter Pipeline-Reihenfolge.
- **Optionen:** `sequentialDriftDetection` (Drift-Judge am Ende), `sequentialLoops` (iterative Verfeinerung).

### 2.6 `hierarchical` — Director + Workers
Director plant JSON-Tasks, Workers führen parallel aus, Director bewertet.
Bis zu `maxDirectorLoops` Iterationen mit Verdict-basiertem Abbruch.
- **Rollen:** ≥ 2, genau eine `director`.
- **Optionen:** `maxDirectorLoops`, `hierarchicalPresetAgents`.

### 2.7 `round-robin` — Round-Robin (AutoGen-style)
`roundRobinLoops` × (alle Coordinators reihum, Reihenfolge pro Loop neu
randomisiert). Jeder sieht die volle wachsende Conversation
(`round_robin:conversation`).
- **Rollen:** ≥ 2, gleichberechtigt.
- **Optionen:** `roundRobinLoops`, `roundRobinPresetAgents`.

### 2.8 `groupchat` — GroupChat (collaborative)
N-Agent-Konversation mit `@mention`-Adressierung. Drei Speaker-Strategien:
`round-robin` (alle reihum), `random` (zufälliger Agent pro Loop),
`random-dynamic` (erster zufällig, danach folgt `@mentions` bis keine mehr da).
- **Rollen:** ≥ 2, gleichberechtigt; IDs sind Mention-Adressen.
- **Optionen:** `groupchatLoops`, `groupchatPresetAgents`, `groupchatSpeakerStrategy`.
- **Bus-Tool:** `send_to_peer` ist hier zentral.

### 2.9 `council-as-judge` — Council as a Judge
N parallele Dimensions-Judges (Accuracy, Helpfulness, Coherence,
Conciseness, Harmlessness, Instruction-Adherence) + 1 Aggregator. Quality-Gate-Pattern.
- **Rollen:** ≥ 2 (Judges + 1 `aggregator`).
- **Optionen:** `councilPresetAgents`.

### 2.10 `agent-rearrange` — Agent Rearrange (Flow-DSL)
Schedulet Coordinators per Flow-String:
`research -> writer, reviewer -> editor`.
`->` = sequenziell, `,` = parallel im selben Step. IDs dürfen mehrfach
auftauchen (eigener Step-Output je Vorkommen). `H` (Human-in-the-Loop) wird
abgelehnt.
- **Rollen:** ≥ 2.
- **Optionen:** `agentRearrangeFlow`, `agentRearrangeLoops`, `agentRearrangePresetAgents`.

### 2.11 `graph-workflow` — Graph Workflow (DAG)
Coordinators als Knoten in einem gerichteten azyklischen Graphen. Edges
definieren Abhängigkeiten; Handler berechnet topologische Layers (Kahn) und
führt jeden Layer parallel aus, Layers sequenziell. End-Node-Outputs seedet
nächsten Loop.
- **Rollen:** ≥ 2; keine Self-Loops, keine Zyklen.
- **Optionen:** `graphWorkflowEdges` (`[string,string][]`), `graphWorkflowLoops`, `graphWorkflowPresetAgents`.

### 2.12 `heavy-swarm` — Heavy Swarm (Captain + Specialists + Synthesis)
Captain zerlegt das Goal in JSON-Fragen pro Specialist (z. B. Research /
Analysis / Alternatives / Verification), Specialists antworten parallel,
Synthesis aggregiert zu einem Executive-Report (`heavy:final_report`).
Iteriert optional mit prior-synthesis als Kontext.
- **Rollen:** ≥ 3, genau eine `captain`/`question`, genau eine `synthesis`.
- **Optionen:** `heavyLoops`, `heavyPresetAgents`.

### 2.13 `planner-worker` — Planner + Worker Queue
Planner publiziert ein **Task-DAG** (`publish_tasks`), Workers claimen
(`claim_task`) und melden Ergebnisse (`complete_task`/`fail_task`). Optional
Judge am Ende; Judge kann mit `is_complete=true` früh abbrechen oder
`needs_fresh_start=true` die Queue komplett leeren.
- **Rollen:** ≥ 2, genau eine `planner`, optional eine `judge`, ≥ 1 Worker.
- **Optionen:** `plannerWorkerPresetAgents`, `plannerWorkerLoops`.
- **Spezial-Tools:** `publish_tasks`, `claim_task`, `complete_task`, `fail_task` (oben beschrieben).

---

## 3. Welche Tools werden wo eingesetzt? (Cheat-Sheet)

| Topologie         | Blackboard | Direct Bus (`send_to_peer`) | Task-Queue | Konventionelle Keys                                            |
| ----------------- | :--------: | :-------------------------: | :--------: | -------------------------------------------------------------- |
| concurrent        | optional   | optional                    | —          | —                                                              |
| debate-with-judge | ✓          | —                           | —          | `debate:round_<n>:{pro,con,judge}`                             |
| mixture-of-agents | ✓          | —                           | —          | `moa:layer_<n>:<id>`, `moa:final`                              |
| majority-voting   | ✓          | —                           | —          | `majority:loop_<n>:vote:<id>`, `majority:final`                |
| sequential        | ✓          | —                           | —          | `stage_<n>`                                                    |
| hierarchical      | ✓          | —                           | —          | `director:plan`, `worker:<id>:result`, `director:verdict`      |
| round-robin       | ✓          | —                           | —          | `round_robin:conversation`                                     |
| groupchat         | ✓          | ✓ (`@mentions`)             | —          | `groupchat:conversation`                                       |
| council-as-judge  | ✓          | —                           | —          | `council:judgment:<id>`, `council:final_report`                |
| agent-rearrange   | ✓          | —                           | —          | `rearrange:step_<n>:<id>`                                      |
| graph-workflow    | ✓          | —                           | —          | `graph:node:<id>`                                              |
| heavy-swarm       | ✓          | —                           | —          | `heavy:question:<id>`, `heavy:answer:<id>`, `heavy:final_report` |
| planner-worker    | (status)   | optional                    | ✓          | `swarm_tasks`-Tabelle statt Blackboard                         |

`report_progress` und `terminate` werden in **allen** Topologien aufgerufen.

---

## 4. Run-Lifecycle (Kurzfassung)

1. Runtime erzeugt Run-DB + Tabellen.
2. Pro Coordinator: `buildSwarmMcpConfigFile()` schreibt einen temp MCP-Config-File mit `RUN_DB_PATH`, `RUN_ID`, `AGENT_IDS`.
3. Coordinator-Prozess (Claude CLI) wird mit dieser MCP-Config gestartet.
4. Coordinators rufen MCP-Tools → MCP-Server schreibt in Run-DB → andere Coordinators lesen.
5. SSE-Stream pollt `events`-Tabelle für Live-Updates im UI.
6. Topology-Handler sammelt nach Ablauf die finalen Blackboard-Keys ein und liefert das Result.
