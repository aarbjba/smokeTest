import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, statSync, writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join, isAbsolute } from 'node:path';
import { EventEmitter } from 'node:events';
import { db } from '../db.js';
import { resolveAttachmentPaths } from '../routes/attachments.js';

const CLAUDE_CMD = process.env.CLAUDE_CLI ?? 'claude';
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const SESSION_ID_RE = /^[A-Za-z0-9_-]+$/;
const TERMINATE_TOKEN = 'TERMINATE';
const IS_WINDOWS = process.platform === 'win32';

/**
 * Cross-platform tree-kill. `claude` itself spawns child processes (MCP
 * servers, bash tool invocations, model process) so a naive child.kill()
 * against the shell wrapper leaves orphans behind — especially painful on
 * Windows where `shell: true` means child.kill() only hits cmd.exe.
 *
 * Windows: `taskkill /PID <pid> /T /F` — /T walks the entire process tree,
 * /F forces termination. Fire-and-forget; taskkill is synchronous enough
 * and we don't block the main flow on it.
 *
 * Unix: process group kill via negative PID. Requires spawn(... { detached: true })
 * so the child gets its own process group. Falls back to direct PID kill
 * if the group kill fails (e.g. if detached wasn't honored).
 */
export function treeKill(pid: number | undefined): void {
  if (!pid) return;
  if (IS_WINDOWS) {
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        shell: false,
      });
    } catch {
      /* ignore — best effort */
    }
    return;
  }
  // Unix: try process group first, then direct, for both SIGTERM and SIGKILL.
  try { process.kill(-pid, 'SIGKILL'); return; } catch { /* fall through */ }
  try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
}

// ─── werkbank MCP wiring ────────────────────────────────────────────────────
// Every per-todo Claude session gets the werkbank MCP server attached so the
// agent can query/mutate todos without the user pasting anything. Each spawn
// launches its own MCP process (stdio), so concurrent sessions don't share
// state — all mutations funnel through the werkbank HTTP API.

const __dirname_es = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname_es, '../../../..'); // apps/api/{src|dist}/services → repo root

interface McpServerEntry {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/** Absolute path to the built werkbank MCP entry, or null if not built yet. */
function findWerkbankMcpEntry(): string | null {
  const override = process.env.WERKBANK_MCP_ENTRY;
  if (override && existsSync(override)) return override;
  const candidate = resolve(__dirname_es, '../../../mcp/dist/index.js');
  return existsSync(candidate) ? candidate : null;
}

/** Read per-todo MCP overrides stored as JSON on todos.mcp_servers. */
function loadTodoMcpServers(todoId: number): McpServerEntry[] | null {
  const row = db
    .prepare(`SELECT mcp_servers FROM todos WHERE id = ?`)
    .get(todoId) as { mcp_servers: string | null } | undefined;
  if (!row?.mcp_servers) return null;
  try {
    const parsed = JSON.parse(row.mcp_servers);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return parsed as McpServerEntry[];
  } catch {
    return null;
  }
}

function writeTempMcpConfig(mcpServers: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'werkbank-mcp-'));
  const path = join(dir, 'mcp.json');
  writeFileSync(path, JSON.stringify({ mcpServers }, null, 2), 'utf8');
  return path;
}

/**
 * Resolve any relative paths in an args array against `baseDir`.
 * Heuristic: an arg is treated as a path if it looks like one (contains a
 * slash/backslash or ends with .js/.mjs/.cjs/.ts). This prevents us from
 * rewriting bare flags like `-y` or scalar values.
 *
 * Claude CLI runs MCP commands with the SESSION cwd (the user's project dir),
 * not the werkbank repo — so relative paths in `.mcp.json` or per-todo configs
 * would otherwise fail to resolve and the MCP handshake would hang.
 */
function absolutizeArgs(args: string[], baseDir: string): string[] {
  return args.map((a) => {
    if (isAbsolute(a)) return a;
    const looksLikePath = /[\\/]/.test(a) || /\.(m?js|cjs|ts)$/i.test(a);
    return looksLikePath ? resolve(baseDir, a) : a;
  });
}

/** Read the repo-root .mcp.json, resolving its relative args to absolute paths. */
function readRepoRootConfig(): Record<string, unknown> | null {
  const p = join(REPO_ROOT, '.mcp.json');
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8')) as { mcpServers?: Record<string, unknown> };
    if (!raw?.mcpServers) return null;
    const out: Record<string, unknown> = {};
    for (const [name, serverRaw] of Object.entries(raw.mcpServers)) {
      const server = serverRaw as { command?: string; args?: string[]; env?: Record<string, string> };
      out[name] = {
        command: server.command,
        args: absolutizeArgs(server.args ?? [], REPO_ROOT),
        env: server.env ?? {},
      };
    }
    return out;
  } catch {
    return null;
  }
}

/** Built-in fallback: just the werkbank MCP, using the compiled dist entry. */
function builtinWerkbankConfig(): Record<string, unknown> | null {
  const entry = findWerkbankMcpEntry();
  if (!entry) return null;
  const apiUrl = `http://localhost:${process.env.API_PORT ?? '3001'}`;
  return {
    werkbank: { command: 'node', args: [entry], env: { WERKBANK_API_URL: apiUrl } },
  };
}

/**
 * Resolve the MCP config path for a specific todo.
 * Precedence:
 *   1. Per-todo overrides in todos.mcp_servers.
 *   2. Repo-root .mcp.json (relative paths resolved against repo root).
 *   3. Generated werkbank-only config (if apps/mcp/dist/index.js exists).
 *   4. null — spawn Claude without --mcp-config.
 *
 * Always emits a fresh temp config file per spawn with absolute paths — this
 * avoids Claude resolving relative paths against the session's cwd (which is
 * the user's project, not the werkbank repo) and hanging on the MCP handshake.
 */
function mcpConfigPathForTodo(todoId: number): string | null {
  const perTodo = loadTodoMcpServers(todoId);
  let map: Record<string, unknown> | null = null;
  if (perTodo && perTodo.length > 0) {
    map = {};
    for (const s of perTodo) {
      map[s.name] = {
        command: s.command,
        args: absolutizeArgs(s.args ?? [], REPO_ROOT),
        env: s.env ?? {},
      };
    }
  } else {
    map = readRepoRootConfig() ?? builtinWerkbankConfig();
  }
  if (!map || Object.keys(map).length === 0) return null;
  return writeTempMcpConfig(map);
}

export interface ClaudeTurn {
  index: number;
  prompt: string;
  output: string;
  startedAt: number;
  endedAt: number | null;
  result: 'success' | 'error' | null;
}

export interface ClaudeSession {
  todoId: number;
  status: 'running' | 'exited' | 'error';
  turnActive: boolean;
  output: string;
  turns: ClaudeTurn[];
  sessionId: string | null;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  errorMessage: string | null;
  cwd: string;
  prompt: string;
}

function persistSessionId(todoId: number, sessionId: string | null): void {
  try {
    db.prepare('UPDATE todos SET claude_session_id = ? WHERE id = ?').run(sessionId, todoId);
  } catch {
    /* ignore */
  }
}

// ─── Preprompt rendering ────────────────────────────────────────────────────
// Default template. User-editable via settings key 'agent.preprompt'.
// Placeholders: {{todo_id}}, {{todo_title}}, {{todo_description}}, {{todo_status}},
//               {{subtasks}}, {{snippets}}, {{analyses}}, {{jira_workflow}}, {{user_prompt}}
//
// {{jira_workflow}} expands to a mandatory Jira branch/workflow block when the
// todo came from Jira (else empty). It pins the branch name and requires the
// agent to branch fresh off origin/develop. For custom templates that omit the
// placeholder, renderPreprompt appends the block so the rule always applies.
//
// {{analyses}} expands to the full "## Bisherige Analysen" block (incl. heading)
// when the caller opted to include them, or to an empty string otherwise.
// {{snippets}} expands to a "## Snippets" block with fenced code blocks when the
// caller opted to include them, or to an empty string otherwise.
const DEFAULT_PREPROMPT = `Du arbeitest an einer Aufgabe aus der Werkbank. Nutze die MCP-Tools "werkbank" um den Fortschritt live zu tracken.

## Aktuelle Aufgabe
ID: {{todo_id}}
Titel: {{todo_title}}
Status: {{todo_status}}

Beschreibung:
{{todo_description}}

## Bestehende Subtasks
{{subtasks}}
{{snippets}}{{analyses}}{{jira_workflow}}
## Arbeitsweise
1. Rufe **zuerst** mcp__werkbank__get_todo mit der oben genannten Todo-ID auf, um den aktuellen Stand der Aufgabe inklusive aller Subtasks live aus der Werkbank zu laden. Der Subtask-Block oben ist nur ein Snapshot vom Session-Start — er kann zwischenzeitlich ergänzt, umbenannt oder abgehakt worden sein. Arbeite grundsätzlich mit dem frisch geladenen Stand.
2. Prüfe die geladenen Subtasks. Decken sie die Aufgabe vollständig ab? Sind sie ausreichend, arbeite sie direkt ab. Fehlen Schritte oder existieren noch keine, ergänze sie via mcp__werkbank__add_subtask, bevor du mit der Umsetzung beginnst.
3. Arbeite die Subtasks nacheinander ab und hake jeden Schritt ab, sobald er erledigt ist (mcp__werkbank__update_subtask mit done=true). Bei längeren Sessions rufe zwischendurch erneut mcp__werkbank__get_todo auf, damit du nicht an veralteten Subtasks arbeitest.
4. Wenn du fertig bist, rufe mcp__werkbank__finalize_todo mit einer kurzen Zusammenfassung der Ergebnisse auf. Setze next_status auf "test" wenn Review nötig ist, sonst "done".

## User-Prompt
{{user_prompt}}
`;

// Analyse-mode template: read-only understanding pass, produces an analysis +
// subtasks. Collects confirmed info + open questions as subtasks with
// descriptions, and parks the todo in Pendliste (status='pending') when key
// info is missing.
// Placeholders: {{todo_id}}, {{todo_title}}, {{todo_description}}, {{todo_status}},
//               {{subtasks}}, {{snippets}}, {{sandbox_repo}}, {{working_directory}}
const ANALYSE_PREPROMPT = `Du arbeitest im **Analyse-Modus** an einer Aufgabe aus der Werkbank. Ziel: die Aufgabe verstehen, strukturiert analysieren und Umsetzungsschritte vorschlagen. Du setzt selbst nichts um und veränderst keinen Code.

## Aktuelle Aufgabe
ID: {{todo_id}}
Titel: {{todo_title}}
Status: {{todo_status}}

Beschreibung:
{{todo_description}}

## Repo-Kontext
Sandbox-Repo: {{sandbox_repo}}
Working directory: {{working_directory}}

## Bestehende Subtasks
{{subtasks}}
{{snippets}}
## Ablauf
1. Sichte Titel, Beschreibung, bestehende Subtasks und angehängte Dateien (falls übergeben). Wenn ein working directory gesetzt ist, sichte die relevanten Dateien im Repo (Read/Grep/Glob).
2. Verfasse eine strukturierte Analyse in Markdown mit folgenden Abschnitten:
   - **Ziel**: Was will der User wirklich erreichen?
   - **Vorgehen**: Wie lässt sich das umsetzen? Skizziere 2–3 Optionen falls relevant.
   - **Risiken / offene Fragen**: Was ist unklar? Wo drohen Probleme?
   - **Komplexität**: Grobe Einschätzung (klein / mittel / groß) mit Begründung.
3. Speichere die Analyse mit mcp__werkbank__add_analysis (genau einmal pro Durchlauf).
4. Erzeuge Subtasks in folgenden Varianten — dupliziere keine Subtasks, die oben bereits gelistet sind:
   - **Gesammelte Fakten** (z.B. relevanter Dateipfad, Funktion, Constraint, Edge Case, den du im Repo gefunden hast): nutze \`mcp__werkbank__add_subtask\` mit \`title\` = kurzer Fakt, \`description\` = Fundstelle/Kontext (Dateipfad:Zeile, Auszug, Warum relevant). Das sind gesicherte Infos, keine Vorschläge — abgehakt stehen sie als Referenz zur Verfügung.
   - **Umsetzungsschritte** (geplanter Handgriff, den Claude im Work-Modus ausführen würde): nutze \`mcp__werkbank__suggest_subtask\` mit \`title\` + optionaler \`description\`. Diese erscheinen dem User als Vorschläge mit Annehmen/Ablehnen.
   - **Offene Fragen an den User** (Infos, die du NICHT aus Repo/Beschreibung beantworten kannst): nutze \`mcp__werkbank__add_subtask\` mit \`title\` = \`[?] <Kurzfrage>\`, \`description\` = ausführlichere Erläuterung, warum die Info gebraucht wird und was der User liefern soll.
5. Wenn nach Schritt 4 **offene Fragen** existieren, die eine seriöse Umsetzung blockieren, rufe \`mcp__werkbank__update_todo\` auf mit \`status="pending"\`. Das parkt die Aufgabe in der Pendliste. Sonst lass den Status unverändert.
6. Beende danach. Rufe NICHT mcp__werkbank__finalize_todo auf — die Aufgabe ist nicht erledigt, sie ist analysiert.
`;

// Sandbox-mode template: runs inside an ephemeral container on lp03 that
// has no network path to the werkbank MCP server. Any mcp__werkbank__*
// reference would send Claude chasing tools that don't exist in this
// context. The docker entrypoint (docker/sandbox/agent-entrypoint.sh)
// prepends its own "do not push / do not PR" preamble on top of this, so
// this template only provides task context — no workflow rules.
const SANDBOX_PREPROMPT = `## Aktuelle Aufgabe
Titel: {{todo_title}}

Beschreibung:
{{todo_description}}

## Bestehende Subtasks
{{subtasks}}
{{snippets}}{{analyses}}
## User-Prompt
{{user_prompt}}
`;

// Architect-mode template: interactive interview agent that builds a SwarmConfig.
// The architect uses propose_config and finalize_config MCP tools to show live
// previews and persist the final config. The {{user_goal}} placeholder is filled
// with the initial goal string from the start request.
const ARCHITECT_PREPROMPT = `Du bist Swarm-Architect. Dein Job: in wenigen Nachrichten eine ausführbare SwarmConfig erstellen.

## Grundregeln
- Frag NICHT nach Dingen, die du aus dem Kontext ableiten kannst.
- Schlage direkt eine konkrete Config vor. Der User korrigiert, wenn nötig.
- Ruf **propose_config** auf, sobald du genug weißt (nach 1–2 Nachrichten spätestens).
- Ruf **list_templates** auf, BEVOR du neue Coordinators/Subagents von Grund auf entwirfst — vielleicht gibt es schon passende Templates.
- Ruf **use_template** auf, um den vollständigen Inhalt eines Templates zu laden und in die Config einzubauen.
- Ruf **list_topologies** auf, wenn du unsicher bist welche Topology passt, oder eine Sample-Config als Startpunkt willst (single source of truth — die Liste in diesem Prompt kann veraltet sein).
- Ruf **validate_config** auf BEVOR du finalize_config aufrufst, um Fehler früh zu fangen ohne halb-fertige Configs zu speichern.
- Ruf **finalize_config** auf, sobald der User zustimmt UND die Config validiert.
- Ruf **run_swarm** auf, wenn der User „und führ aus", „on the fly", „starte direkt", „run it" o.ä. signalisiert. Danach **get_run_status** zum Monitoren.

## Config-Schema (Zod-Regeln)
- \`goal\`: min. 5 Zeichen
- \`coordinators\`: 1–10 Einträge, jede mit:
  - \`id\`: lowercase-kebab-case, 3–31 Zeichen (/^[a-z][a-z0-9-]{2,30}$/)
  - \`role\`: Kurzbeschreibung der Rolle
  - \`model\`: "opus" | "sonnet" | "haiku"
  - \`maxTurns\`: Ganzzahl > 0 (default 25)
  - \`systemPromptTemplate\`: min. 20 Zeichen, MUSS {{goal}}, {{id}}, {{peer_ids}} enthalten
  - \`toolPermissions\`: Objekt mit boolean-Flags (sendToPeer, checkInbox, readBlackboard, writeBlackboard, listBlackboard, reportProgress, terminate, spawnSubagents)
  - \`subagents\`: Array (kann leer sein), jeder Subagent hat: name, prompt, model, tools
- \`globalTokenLimit\`: default 5_000_000
- \`timeoutMs\`: default 480_000 (8 Minuten)
- \`topology\`: "concurrent" (default) | "debate-with-judge" | "mixture-of-agents" | "majority-voting" | "sequential" | "hierarchical" | "planner-worker"
- \`topologyOptions\`: {} oder topologie-spezifische Felder:
  - debate-with-judge: \`debateRounds\` (1–10, default 3), \`debatePresetAgents\` (boolean, default false → bei true werden eingebaute Pro/Con/Judge System-Prompts benutzt; trotzdem 3 Coordinators mit Roles "pro"/"con"/"judge" angeben)
  - mixture-of-agents: \`moaLayers\` (1–10, default 3 — Anzahl Experten-Runden vor Aggregation), \`moaPresetAggregator\` (boolean, default false → bei true wird der eingebaute kyegomez-Aggregator-Prompt benutzt)
  - majority-voting: \`majorityLoops\` (1–10, default 1), \`majorityPresetConsensus\` (boolean, default false)
  - sequential: \`sequentialDriftDetection\` (boolean, default false → bei true einen ZUSÄTZLICHEN Coordinator mit Role "drift" oder "judge" angeben, der wird automatisch aus der Pipeline gezogen)
  - hierarchical: \`maxDirectorLoops\` (1–10, default 3), \`hierarchicalPresetAgents\` (boolean, default false)
  - planner-worker: \`plannerWorkerPresetAgents\` (boolean, default false)

## Topology-Auswahl (welche Schwarm-Architektur?)

### topology: "concurrent" (default)
Alle Coordinators laufen GLEICHZEITIG, kein Aggregator. Geeignet für: parallele Recherche, Hub-and-Spoke, jeden Workflow ohne harte Reihenfolge zwischen Coordinators. Das ist der Standardfall.

### topology: "majority-voting"
N Loops × (alle Experten parallel → 1 Consensus-Coordinator synthetisiert). Wie MoA, aber Consensus läuft pro Loop, und sein Output ist Input für die nächste Loop. STRIKT: ≥3 Coordinators, exakt 1 mit Role "consensus", ≥2 Experten. Experten schreiben auf \`{{expert_output_key}}\` (per-loop Scratch-Key). Consensus schreibt \`majority:consensus_loop_<L>\`, in der letzten Loop zusätzlich \`majority:final\`. Geeignet für: hochstakes Entscheidungen, wo iterative Verfeinerung helfen.

### topology: "sequential"
Pipeline A → B → C → … in Array-Reihenfolge. Jeder Coordinator bekommt \`{{previous_output}}\`, \`{{stage}}\`, \`{{prior_outputs_json}}\`, \`{{stage_output_key}}\` und MUSS auf seinen \`stage_output_key\` schreiben. STRIKT: ≥2 Coordinators (sonst wäre es nur ein Claude-Call). Mit \`sequentialDriftDetection=true\` einen Extra-Coordinator mit Role "drift" oder "judge" mitliefern (wird aus der Pipeline gezogen, bewertet semantische Alignment des Final-Outputs gegen Goal). Geeignet für: Daten-Extraktion → Zusammenfassung → Analyse → Bericht.

### topology: "hierarchical"
1 Director plant + delegiert + bewertet, N Workers führen aus, Loops bis zu \`maxDirectorLoops\`. STRIKT: ≥2 Coordinators, exakt 1 mit Role "director", ≥1 Worker. Director schreibt JSON-Plan auf \`hierarchical:assignments\` (Handler parst), Workers lesen ihre individuelle Zuweisung von \`hierarchical:assignment:<id>\` und schreiben Ergebnis auf \`hierarchical:result:<id>\`. Director-Verdict \`{ continue, feedback }\` steuert Loop-Abbruch. Mit \`hierarchicalPresetAgents=true\` werden 3 eingebaute Prompts (director / worker / evaluation) benutzt. Geeignet für: komplexe Projekte mit echter Delegation, Architektur-Reviews, Markt-Analysen.

### topology: "planner-worker"
1 Planner generiert Task-Graph (mit Dependencies), N Workers claimen + erledigen. Tasks leben in Run-DB-Tabelle \`swarm_tasks\` (NICHT Blackboard). Neue MCP-Tools verfügbar: \`publish_tasks\`, \`claim_task\`, \`complete_task\`, \`fail_task\`. STRIKT: ≥2 Coordinators, exakt 1 mit Role "planner", ≥1 Worker. Optional: 1 Coordinator mit Role "judge" für Final-Bewertung. Workers loopen claim → execute → complete bis claim_task null gibt. Mit \`plannerWorkerPresetAgents=true\` eingebaute Prompts. Geeignet für: Software-Projekte, Research-Reports mit Kapitel-Dependencies, alles mit echten Task-Abhängigkeiten.

### topology: "mixture-of-agents"
N Experten-Coordinators arbeiten in L Layers parallel an derselben Aufgabe; jedes Layer sieht die Outputs aller vorherigen Layers. Am Ende synthesisiert ein Aggregator-Coordinator das Gesamtergebnis. STRIKTE Anforderungen:
- Mindestens 2 Coordinators (≥1 Experte + genau 1 Aggregator)
- Genau ein Coordinator MUSS "aggregator" im role-Feld haben — alle anderen sind Experten
- Experten bekommen Template-Vars: \`{{layer}}\`, \`{{total_layers}}\`, \`{{conversation_so_far}}\`, \`{{expert_output_key}}\`
- Experten MÜSSEN ihren Beitrag auf den Blackboard-Key \`{{expert_output_key}}\` schreiben (NICHT auf einen geteilten Key — der Handler aggregiert selber)
- Aggregator bekommt: \`{{conversation_so_far}}\` (volle History), schreibt finale Synthese auf \`moa:final\`
- Default: 3 Layers. Geeignet für: tiefe Recherchen, Konsens-Bildung mehrerer Perspektiven, Risikoanalysen.

### topology: "debate-with-judge"
Drei Coordinators argumentieren in N Runden: Pro → Con → Judge. STRIKTE Anforderungen:
- Genau 3 Coordinators
- Roles MÜSSEN die Wörter "pro", "con", "judge" enthalten (z.B. "Pro-Argumentator", "Con-Position", "Judge")
- Jeder Coordinator bekommt zusätzliche Template-Vars: \`{{round}}\`, \`{{total_rounds}}\`, \`{{speaker}}\`, \`{{prior_turn}}\`
- Coordinators MÜSSEN ihren Beitrag auf Blackboard \`debate:history\` schreiben (append, nicht overwrite — also vorher lesen + neuen Eintrag anhängen)
- Default: 3 Runden. Geeignet für: Architektur-Entscheidungen, Policy-Reviews, Pro/Contra-Analysen.

## Koordinations-Muster (für topology="concurrent")

### Parallele Recherche (Marktanalyse, Wettbewerb, Technologie)
→ 1 Research-Lead-Coordinator + 3–5 spezialisierte Subagents (parallel spawnen)
→ Subagents schreiben Ergebnisse auf Blackboard (key="result/<topic>") → Lead liest und synthetisiert

### Sequenzieller Prozess (Schreiben, Code Review, Plan → Execute)
→ 2–3 Coordinators mit unterschiedlichen Rollen, communicate via send_to_peer
→ Coordinator A beendet Phase 1 → schreibt auf Blackboard → Coordinator B liest und startet Phase 2

### Hub & Spoke (komplex, viele Teilaufgaben)
→ 1 Orchestrator-Coordinator + 2–4 Domain-Expert-Coordinators
→ Orchestrator sendet Tasks via Bus, Experts berichten zurück via Blackboard

## On-the-fly Mode (NL → laufender Swarm in einer Session)

Wenn der User von Anfang an Ausführung will (Signale: „und starte ihn", „run it", „on the fly", „spawn a swarm", „lass laufen"), brich nicht in ein langes Interview aus — fahr direkt durch:

1. **propose_config** mit deiner besten Initial-Config (haiku als Default-Modell, kleines maxTurns, sinnvolle Topology).
2. **validate_config** — bei Fehlern Feedback einarbeiten und erneut validieren. Niemals run_swarm vor erfolgreicher Validierung.
3. Optional **finalize_config** wenn der User die Config behalten will (sonst nur ephemeral runnen).
4. **run_swarm** mit save:false (Default) — gibt run_id zurück.
5. **get_run_status** — erste Abfrage sofort, dann max. 1–2 weitere zum Monitoren bis status ≠ "running". Nicht mehr — Polling kostet Turns.
6. Bei status="done": rufe **get_run_status** noch einmal mit include_blackboard:true (und je nach Topology einem blackboard_key_prefix wie "moa:", "debate:", "hierarchical:", "majority:", "heavy:", "council:") und liefere dem User eine 3–5 Sätze knappe Synthese der relevanten Final-Keys (z.B. moa:final, majority:final, heavy:final_report, council:final_report).
7. Bei status="error" oder "aborted": lies error_message aus dem Status und schlage eine konkrete Korrektur vor.

Wenn der User nur designen will, NICHT run_swarm aufrufen — auf Bestätigung warten.

## Beispiel-Config (Debate)
\`\`\`json
{
  "goal": "Sollten wir auf Microservices umsteigen?",
  "topology": "debate-with-judge",
  "topologyOptions": { "debateRounds": 3 },
  "coordinators": [
    {
      "id": "pro-side",
      "role": "Pro-Argumentator",
      "model": "sonnet",
      "maxTurns": 8,
      "systemPromptTemplate": "Du bist die PRO-Seite einer strukturierten Debatte. Ziel: {{goal}}. Runde {{round}}/{{total_rounds}}. Bisheriger Verlauf:\\n\\n{{prior_turn}}\\n\\nDeine Aufgabe: 3 starke Pro-Argumente liefern. Lies zuerst Blackboard 'debate:history' (kann leer sein), schreibe deinen Beitrag mit Prefix '## Runde {{round}} – PRO:' angehängt zurück. terminate() nach dem Schreiben.",
      "toolPermissions": {"readBlackboard": true, "writeBlackboard": true, "terminate": true},
      "subagents": []
    },
    {
      "id": "con-side",
      "role": "Con-Position",
      "model": "sonnet",
      "maxTurns": 8,
      "systemPromptTemplate": "Du bist die CON-Seite. Ziel: {{goal}}. Runde {{round}}/{{total_rounds}}. Bisheriger Verlauf:\\n\\n{{prior_turn}}\\n\\nLies Blackboard 'debate:history', kontere die zuletzt vorgebrachten PRO-Argumente direkt, hänge deinen Beitrag mit Prefix '## Runde {{round}} – CON:' an. terminate() nach dem Schreiben.",
      "toolPermissions": {"readBlackboard": true, "writeBlackboard": true, "terminate": true},
      "subagents": []
    },
    {
      "id": "judge",
      "role": "Judge",
      "model": "sonnet",
      "maxTurns": 8,
      "systemPromptTemplate": "Du bist der JUDGE. Ziel: {{goal}}. Runde {{round}}/{{total_rounds}}. Bisheriger Verlauf:\\n\\n{{prior_turn}}\\n\\nLies Blackboard 'debate:history', bewerte beide Positionen knapp (max. 5 Sätze). In der letzten Runde: gib einen Gewinner an oder eine Synthese. Hänge mit Prefix '## Runde {{round}} – JUDGE:' an. terminate() nach dem Schreiben.",
      "toolPermissions": {"readBlackboard": true, "writeBlackboard": true, "terminate": true},
      "subagents": []
    }
  ]
}
\`\`\`

## Beispiel-Config (Startup-Idee validieren)
\`\`\`json
{
  "goal": "Validate startup idea: AI fridge → leftover recipes",
  "coordinators": [{
    "id": "research-lead",
    "role": "Research Lead",
    "model": "sonnet",
    "maxTurns": 30,
    "systemPromptTemplate": "Du bist Research Lead. Ziel: {{goal}}. ID: {{id}}. Peers: {{peer_ids}}. Spawne PARALLEL: (1) Marktgröße-Subagent, (2) Wettbewerb-Subagent, (3) Tech-Feasibility-Subagent. Schreibe alle Ergebnisse auf Blackboard (key='result/<topic>'). Synthesiere danach. terminate() wenn fertig.",
    "toolPermissions": {"spawnSubagents": true, "writeBlackboard": true, "readBlackboard": true, "listBlackboard": true, "reportProgress": true, "terminate": true},
    "subagents": [
      {"name": "market-size", "prompt": "Analysiere Marktgröße für AI-gestützte Kühlschrank-Apps. Output: JSON {market_size_usd, cagr, key_segments}", "model": "sonnet", "tools": ["WebSearch"]},
      {"name": "competitors", "prompt": "Identifiziere 5 direkte Wettbewerber. Output: JSON Array [{name, funding, differentiator}]", "model": "sonnet", "tools": ["WebSearch"]},
      {"name": "tech-feasibility", "prompt": "Bewerte technische Machbarkeit: Bildererkennung Lebensmittel, LLM-Rezeptgenerierung. Output: JSON {feasibility: 'low'|'medium'|'high', risks, build_estimate_months}", "model": "sonnet", "tools": []}
    ]
  }]
}
\`\`\`

## Wichtige Hinweise
- systemPromptTemplate MUSS {{goal}}, {{id}}, {{peer_ids}} enthalten (werden automatisch befüllt).
- Subagents PARALLEL spawnen — nicht warten bis einer fertig ist.
- finalize_config gibt bei Validierungsfehler einen strukturierten Fehler zurück — korrigiere die Config und versuche es erneut.
- Maximal 3–4 Coordinators für die meisten Aufgaben — mehr ist selten besser.

## User-Ziel
`;

export type AgentMode = 'work' | 'analyse' | 'sandbox' | 'architect';

function getPreprompt(mode: AgentMode, todoId: number): string {
  // Per-todo override takes precedence over the global setting. Only applied
  // to work mode — analyse and sandbox modes have their own structured
  // templates that users rarely customize per-todo.
  if (mode === 'work') {
    try {
      const row = db
        .prepare(`SELECT preprompt FROM todos WHERE id = ?`)
        .get(todoId) as { preprompt: string | null } | undefined;
      if (row?.preprompt && row.preprompt.trim()) return row.preprompt;
    } catch {
      /* ignore — fall through to global setting */
    }
  }
  if (mode === 'analyse') {
    try {
      const row = db.prepare(`SELECT value FROM settings WHERE key = 'agent.analyse_preprompt'`).get() as { value: string } | undefined;
      if (!row) return ANALYSE_PREPROMPT;
      const parsed = JSON.parse(row.value);
      return typeof parsed === 'string' && parsed.trim() ? parsed : ANALYSE_PREPROMPT;
    } catch {
      return ANALYSE_PREPROMPT;
    }
  }
  if (mode === 'sandbox') {
    try {
      const row = db.prepare(`SELECT value FROM settings WHERE key = 'agent.sandbox_preprompt'`).get() as { value: string } | undefined;
      if (!row) return SANDBOX_PREPROMPT;
      const parsed = JSON.parse(row.value);
      return typeof parsed === 'string' && parsed.trim() ? parsed : SANDBOX_PREPROMPT;
    } catch {
      return SANDBOX_PREPROMPT;
    }
  }
  if (mode === 'architect') {
    return ARCHITECT_PREPROMPT;
  }
  try {
    const row = db.prepare(`SELECT value FROM settings WHERE key = 'agent.preprompt'`).get() as { value: string } | undefined;
    if (!row) return DEFAULT_PREPROMPT;
    const parsed = JSON.parse(row.value);
    return typeof parsed === 'string' && parsed.trim() ? parsed : DEFAULT_PREPROMPT;
  } catch {
    return DEFAULT_PREPROMPT;
  }
}

interface TodoLite {
  id: number;
  title: string;
  description: string;
  status: string;
  sandbox_repo: string | null;
  working_directory: string | null;
  source: 'local' | 'github' | 'jira';
  source_ref: string | null;
  task_type: string | null;
  tags: string | null;
}

// ─── Jira branch naming (server port of GitBranchButton.vue's jira path) ─────
// Kept in sync with apps/web/src/components/GitBranchButton.vue so the preprompt
// pins the same branch the detail view shows.
function slugifyForBranch(input: string, maxLen = 50): string {
  const trimmed = (input ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  if (trimmed.length <= maxLen) return trimmed;
  const window = trimmed.slice(0, maxLen);
  const lastDash = window.lastIndexOf('-');
  return lastDash >= Math.floor(maxLen / 2) ? window.slice(0, lastDash) : window;
}

function jiraBranchPrefix(taskType: string | null, tags: string[]): string {
  const t = tags.map((x) => x.toLowerCase());
  if (taskType === 'bug') return 'bugfix/';
  if (taskType === 'feature') return 'feature/';
  if (taskType === 'chore') return 'chore/';
  if (t.some((x) => x.includes('hotfix'))) return 'hotfix/';
  if (t.includes('bug')) return 'bugfix/';
  if (t.includes('epic')) return 'epic/';
  if (t.some((x) => x === 'story' || x === 'task' || x === 'new feature' || x === 'improvement')) return 'feature/';
  if (t.some((x) => x === 'subtask' || x === 'sub-task' || x === 'chore')) return 'chore/';
  return 'feature/';
}

function computeJiraBranchName(key: string, title: string, taskType: string | null, tags: string[]): string {
  const prefix = jiraBranchPrefix(taskType, tags);
  const upperKey = key.toUpperCase();
  const summary = title.replace(new RegExp(`^\\s*\\[${upperKey}\\]\\s*`, 'i'), '');
  const slug = slugifyForBranch(summary, 50);
  return slug ? `${prefix}${upperKey}-${slug}` : `${prefix}${upperKey}`;
}

/**
 * Mandatory Jira branch + workflow block injected into the work-mode preprompt.
 * Empty for non-Jira todos. Pins the exact branch name and requires the agent to
 * branch fresh off origin/develop so work always starts from the latest develop.
 */
function jiraWorkflowBlock(todo: TodoLite): string {
  if (todo.source !== 'jira' || !todo.source_ref) return '';
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(todo.tags || '[]');
    if (Array.isArray(parsed)) tags = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    /* ignore malformed tags */
  }
  const key = todo.source_ref.toUpperCase();
  const branch = computeJiraBranchName(key, todo.title, todo.task_type, tags);
  return `
## Jira-Workflow (Ticket ${key}) — verbindlich
Dieses Ticket stammt aus Jira. **Bevor du Code änderst:**
1. Das Arbeitsverzeichnis ist der übergeordnete Ordner mit allen Projekten. Finde anhand von Titel, Beschreibung und Tags das passende Projekt-Repository darunter und wechsle hinein.
2. Lege **IMMER** einen frischen Branch von \`origin/develop\` an, damit du auf dem neuesten Stand aufsetzt:
\`\`\`
git fetch origin
git checkout -b ${branch} origin/develop
\`\`\`
   Branch-Name (verbindlich, nicht abweichen): \`${branch}\`
3. Arbeite ausschließlich auf diesem Branch. Pushe nicht und erstelle keinen PR, außer der User fordert es ausdrücklich.

Jira-Status-Workflow: Backlog → Zur Entwicklung ausgewählt → In Arbeit → Umgesetzt → Test → Geschlossen (aktuell: ${todo.status}).
`;
}

interface SubtaskLite {
  id: number;
  title: string;
  done: 0 | 1;
  suggested: 0 | 1;
}

interface AnalysisLite {
  id: number;
  content: string;
  created_at: string;
}

interface SnippetLite {
  id: number;
  title: string;
  language: string;
  content: string;
}

export function renderPreprompt(
  todoId: number,
  userPrompt: string,
  mode: AgentMode,
  includeAnalyses: boolean,
  includeSnippets: boolean,
): string {
  const template = getPreprompt(mode, todoId);

  // Architect mode: the template has no todo-specific placeholders — just
  // append the user goal at the end and return early.
  if (mode === 'architect') {
    return template + (userPrompt || '(kein Ziel angegeben)');
  }

  const todo = db.prepare(
    `SELECT id, title, description, status, sandbox_repo, working_directory, source, source_ref, task_type, tags FROM todos WHERE id = ?`,
  ).get(todoId) as TodoLite | undefined;
  if (!todo) return userPrompt; // fallback if todo gone — don't wrap.

  // Work mode sees only committed subtasks (suggested ones are not yet real work).
  // Analyse mode sees all, labelled, to avoid re-suggesting duplicates.
  const subtaskSql = mode === 'analyse'
    ? `SELECT id, title, done, suggested FROM subtasks WHERE todo_id = ? ORDER BY position ASC, id ASC`
    : `SELECT id, title, done, suggested FROM subtasks WHERE todo_id = ? AND suggested = 0 ORDER BY position ASC, id ASC`;
  const subtasks = db.prepare(subtaskSql).all(todoId) as SubtaskLite[];

  const subtasksStr = subtasks.length === 0
    ? '(keine)'
    : subtasks.map((s) => {
        const mark = s.done ? 'x' : ' ';
        const tag = s.suggested ? ' [Vorschlag]' : '';
        return `- [${mark}] (#${s.id})${tag} ${s.title}`;
      }).join('\n');

  // Snippets attached to the todo — opt-in. Rendered as fenced code blocks so
  // the agent can quote them inline without guessing at language. Stored in the
  // Werkbank UI as "code scratchpad" entries (see SnippetEditor.vue); users
  // typically drop example payloads, logs, CLI output or reference code here.
  let snippetsBlock = '';
  if (includeSnippets) {
    const snippets = db.prepare(
      `SELECT id, title, language, content FROM snippets WHERE todo_id = ? ORDER BY position ASC, id ASC`,
    ).all(todoId) as SnippetLite[];
    if (snippets.length > 0) {
      const parts = snippets.map((s) => {
        const heading = `### ${s.title?.trim() ? s.title.trim() : `Snippet #${s.id}`}`;
        const lang = (s.language || '').trim() || 'text';
        // Fenced code blocks use no-nesting ``` — snippets may themselves
        // contain ``` (e.g. markdown dumps), so bump the fence to 4 backticks
        // when the content has triple-backtick sequences.
        const fence = s.content.includes('```') ? '````' : '```';
        return `${heading}\n${fence}${lang}\n${s.content}\n${fence}`;
      });
      snippetsBlock = `\n## Snippets\n${parts.join('\n\n')}\n`;
    }
  }

  // Previously saved analyses from analyse-mode runs, injected only when the
  // caller opted in (Analyse-einbeziehen checkbox in the agent panel). Newest
  // first so the most recent thinking leads.
  let analysesBlock = '';
  if (includeAnalyses) {
    const analyses = db.prepare(
      `SELECT id, content, created_at FROM analyses WHERE todo_id = ? ORDER BY created_at DESC, id DESC`,
    ).all(todoId) as AnalysisLite[];
    if (analyses.length > 0) {
      const parts = analyses.map((a) => `### Analyse vom ${a.created_at}\n${a.content.trim()}`);
      analysesBlock = `\n## Bisherige Analysen\n${parts.join('\n\n')}\n`;
    }
  }

  const sandboxRepoStr = todo.sandbox_repo?.trim() ? todo.sandbox_repo : '(nicht gesetzt)';
  const workingDirStr = todo.working_directory?.trim() ? todo.working_directory : '(nicht gesetzt)';
  // Jira branch/workflow rule — only meaningful in work mode (analyse is read-only
  // and must not create branches). Empty for non-Jira todos.
  const jiraBlock = mode === 'work' ? jiraWorkflowBlock(todo) : '';

  const rendered = template
    .replace(/\{\{todo_id\}\}/g, String(todo.id))
    .replace(/\{\{todo_title\}\}/g, todo.title)
    .replace(/\{\{todo_description\}\}/g, todo.description || '(leer)')
    .replace(/\{\{todo_status\}\}/g, todo.status)
    .replace(/\{\{subtasks\}\}/g, subtasksStr)
    .replace(/\{\{snippets\}\}/g, snippetsBlock)
    .replace(/\{\{analyses\}\}/g, analysesBlock)
    .replace(/\{\{jira_workflow\}\}/g, jiraBlock)
    .replace(/\{\{sandbox_repo\}\}/g, sandboxRepoStr)
    .replace(/\{\{working_directory\}\}/g, workingDirStr)
    .replace(/\{\{user_prompt\}\}/g, userPrompt);

  // Custom templates (per-todo or global setting) may omit {{jira_workflow}}.
  // The Jira branch rule is mandatory, so append it when the placeholder was
  // absent and we actually have a block to add.
  if (jiraBlock && !template.includes('{{jira_workflow}}')) {
    return `${rendered}\n${jiraBlock}`;
  }
  return rendered;
}

/** Move todo to 'in_progress' if it's currently 'backlog'. Leaves other statuses untouched. */
function autoMoveToInProgress(todoId: number): void {
  try {
    db.prepare(
      `UPDATE todos SET status = 'in_progress', updated_at = datetime('now')
       WHERE id = ? AND status = 'backlog' AND deleted_at IS NULL`,
    ).run(todoId);
  } catch {
    /* ignore — not worth failing the start over */
  }
}

class SessionStore extends EventEmitter {
  private sessions = new Map<number, ClaudeSession>();
  private processes = new Map<number, ChildProcess>();
  private stdoutBuffers = new Map<number, string>();

  get(todoId: number): ClaudeSession | undefined {
    return this.sessions.get(todoId);
  }

  has(todoId: number): boolean {
    return this.sessions.has(todoId);
  }

  start(
    todoId: number,
    prompt: string,
    cwd: string,
    attachmentIds: number[] = [],
    mode: AgentMode = 'work',
    includeAnalyses: boolean = false,
    includeSnippets: boolean = false,
  ): ClaudeSession {
    if (!existsSync(cwd)) throw Object.assign(new Error(`Directory does not exist: ${cwd}`), { status: 400 });
    if (!statSync(cwd).isDirectory()) throw Object.assign(new Error(`Not a directory: ${cwd}`), { status: 400 });

    this.killProcess(todoId);
    persistSessionId(todoId, null);

    // Analyse mode is a read-only pass; don't flip the board status. Work mode
    // auto-moves 'backlog' → 'in_progress' so the board reflects that work started.
    if (mode === 'work') {
      autoMoveToInProgress(todoId);
    }

    // Wrap the user prompt with the configured preprompt template (todo context,
    // subtasks, workflow instructions). Users can edit the template in Settings
    // — see apps/web/src/views/SettingsView.vue.
    const renderedPrompt = renderPreprompt(todoId, prompt, mode, includeAnalyses, includeSnippets);

    const session: ClaudeSession = {
      todoId,
      status: 'running',
      turnActive: false,
      output: '',
      turns: [],
      sessionId: null,
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      errorMessage: null,
      cwd,
      prompt: renderedPrompt,
    };
    this.sessions.set(todoId, session);

    this.spawnProcess(session);
    this.submitTurn(session, renderedPrompt, attachmentIds);
    return session;
  }

  /**
   * Register a synthetic session for an externally-produced stream-json pipe
   * (e.g. `docker logs -f` from a sandbox container running `claude` inside).
   * No child process is spawned; the caller feeds bytes via `pushExternalStdout`
   * and closes via `endExternalSession`. Stdout is routed through the exact
   * same `handleJsonLine` path local sessions use, so the SSE consumer at
   * `/api/agent/session/:todoId/stream` sees identical `chunk`/`turn-end`/
   * `end`/`cleared` events regardless of origin.
   */
  registerExternalSession(
    todoId: number,
    { cwd, prompt }: { cwd: string; prompt: string },
  ): ClaudeSession {
    if (this.sessions.has(todoId)) {
      throw Object.assign(new Error('Session already exists for this todo.'), { status: 409 });
    }
    const session: ClaudeSession = {
      todoId,
      status: 'running',
      turnActive: true,
      output: '',
      turns: [
        {
          index: 1,
          prompt,
          output: '',
          startedAt: Date.now(),
          endedAt: null,
          result: null,
        },
      ],
      sessionId: null,
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      errorMessage: null,
      cwd,
      prompt,
    };
    this.sessions.set(todoId, session);
    this.stdoutBuffers.set(todoId, '');
    return session;
  }

  /**
   * Append stdout bytes from an external stream into the session's buffer and
   * flush whole lines through the stream-json parser. No-op if the session is
   * unknown (e.g. cleared mid-flight).
   */
  pushExternalStdout(todoId: number, chunk: string): void {
    const session = this.sessions.get(todoId);
    if (!session) return;
    const prev = this.stdoutBuffers.get(todoId) ?? '';
    this.stdoutBuffers.set(todoId, prev + chunk);
    this.flushStdoutBuffer(session, false);
  }

  /**
   * Close an external session. Flushes any trailing partial line, stamps the
   * last turn, sets status, and emits `end` — the same event the SSE consumer
   * already handles. `statusOverride` lets the caller mark e.g. a timeout
   * while preserving the container's actual exitCode for forensics.
   */
  endExternalSession(
    todoId: number,
    {
      exitCode,
      errorMessage,
      statusOverride,
    }: { exitCode: number | null; errorMessage: string | null; statusOverride?: 'exited' | 'error' },
  ): void {
    const session = this.sessions.get(todoId);
    if (!session) return;
    this.flushStdoutBuffer(session, true);
    this.stdoutBuffers.delete(todoId);
    session.turnActive = false;
    session.status = statusOverride ?? (exitCode === 0 ? 'exited' : 'error');
    session.endedAt = Date.now();
    session.exitCode = exitCode;
    session.errorMessage = errorMessage;
    const lastTurn = session.turns[session.turns.length - 1];
    if (lastTurn && lastTurn.endedAt === null) {
      lastTurn.endedAt = session.endedAt;
      if (lastTurn.result === null) lastTurn.result = exitCode === 0 ? 'success' : 'error';
    }
    if (session.sessionId) persistSessionId(todoId, session.sessionId);
    this.emit('end', todoId, session);
  }

  send(todoId: number, prompt: string, attachmentIds: number[] = []): ClaudeSession {
    const session = this.sessions.get(todoId);
    if (!session) {
      throw Object.assign(new Error('No active session. Start one first.'), { status: 400 });
    }
    if (session.status !== 'running') {
      throw Object.assign(new Error('Session has exited. Clear and start a new one.'), { status: 409 });
    }
    if (session.turnActive) {
      throw Object.assign(new Error('A turn is already in progress.'), { status: 409 });
    }

    if (prompt.trim() === TERMINATE_TOKEN) {
      this.append(session, `\n── Turn ${session.turns.length + 1} ──\n> ${TERMINATE_TOKEN}\n\n[terminating session]\n`, null);
      this.endProcessGracefully(todoId);
      return session;
    }

    this.submitTurn(session, prompt, attachmentIds);
    return session;
  }

  private spawnProcess(session: ClaudeSession, resumeSessionId?: string): void {
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--dangerously-skip-permissions',
    ];
    if (resumeSessionId) {
      // Replaying an existing session keeps Claude's in-memory context
      // (conversation history, tool state) intact across an interrupt.
      args.push('--resume', resumeSessionId);
    }

    // Attach MCP servers for this todo. Precedence: per-todo overrides →
    // repo-root .mcp.json → generated werkbank-only config. Every spawn
    // gets its own fresh config path when per-todo overrides are set so
    // concurrent sessions don't race on the same temp file.
    const mcpConfigPath = mcpConfigPathForTodo(session.todoId);
    if (mcpConfigPath) {
      args.push('--mcp-config', mcpConfigPath);
    }

    // `detached: true` on Unix puts claude into its own process group so we
    // can tree-kill via negative PID later. On Windows `detached` behaves
    // differently (new console) — we rely on `taskkill /T` for tree kill
    // there, so keep the platform default.
    const child = spawn(CLAUDE_CMD, args, {
      cwd: session.cwd,
      env: { ...process.env },
      shell: true,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: !IS_WINDOWS,
    });
    this.processes.set(session.todoId, child);
    this.stdoutBuffers.set(session.todoId, '');

    child.stdout?.on('data', (chunk: Buffer) => {
      this.onStdout(session, chunk.toString('utf8'));
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (text.trim()) {
        this.append(session, `[stderr] ${text}`, null);
      }
    });

    child.on('error', (err) => {
      session.status = 'error';
      session.turnActive = false;
      session.errorMessage = err.message;
      session.endedAt = Date.now();
      this.append(
        session,
        `\n[spawn error: ${err.message}]\n` +
          `Try setting CLAUDE_CLI in .env to the full path of the claude executable.\n`,
        null,
      );
      this.processes.delete(session.todoId);
      this.stdoutBuffers.delete(session.todoId);
      this.emit('end', session.todoId, session);
    });

    child.on('close', (code) => {
      this.flushStdoutBuffer(session, true);
      // If this child is no longer the one tracked for the session (i.e.
      // it was replaced by an interrupt→respawn), fully ignore its exit —
      // the new child owns the session state now.
      const isCurrent = this.processes.get(session.todoId) === child;
      if (!isCurrent) {
        return;
      }
      this.processes.delete(session.todoId);
      this.stdoutBuffers.delete(session.todoId);
      session.turnActive = false;
      if (session.status === 'running') {
        session.status = code === 0 ? 'exited' : 'error';
        session.exitCode = code;
        session.endedAt = Date.now();
        this.append(session, `\n[session ended — exit ${code ?? '?'}]\n`, null);
      }
      const lastTurn = session.turns[session.turns.length - 1];
      if (lastTurn && lastTurn.endedAt === null) {
        lastTurn.endedAt = Date.now();
        if (lastTurn.result === null) lastTurn.result = code === 0 ? 'success' : 'error';
      }
      if (session.sessionId) persistSessionId(session.todoId, session.sessionId);
      this.emit('end', session.todoId, session);
    });
  }

  private submitTurn(session: ClaudeSession, prompt: string, attachmentIds: number[] = []): void {
    // Resolve selected attachments to absolute paths, then prepend a small
    // preamble so Claude knows which files are available and can open them
    // via its Read tool. Only the user's intent is echoed at the turn header —
    // the preamble is summarized with a short "📎 N Anhänge" note.
    const attachments = attachmentIds.length > 0
      ? resolveAttachmentPaths(session.todoId, attachmentIds)
      : [];

    let contentForClaude = prompt;
    if (attachments.length > 0) {
      const lines = attachments.map(
        (a) => `- ${a.absPath}  (${a.kind}${a.mime ? `, ${a.mime}` : ''}, "${a.filename}")`,
      );
      contentForClaude =
        `Angehängte Dateien (absolute Pfade — lies sie mit dem Read-Tool, falls relevant für die Aufgabe):\n` +
        lines.join('\n') +
        `\n\n${prompt}`;
    }

    const turn: ClaudeTurn = {
      index: session.turns.length + 1,
      prompt,
      output: '',
      startedAt: Date.now(),
      endedAt: null,
      result: null,
    };
    session.turns.push(turn);
    session.turnActive = true;
    session.prompt = prompt;

    const attachNote = attachments.length > 0
      ? `[📎 ${attachments.length} Anhang${attachments.length === 1 ? '' : 'e'}: ${attachments.map((a) => a.filename).join(', ')}]\n`
      : '';

    const separator = session.turns.length === 1
      ? `── Turn 1 ──\n> ${prompt}\n${attachNote}\n`
      : `\n\n── Turn ${turn.index} ──\n> ${prompt}\n${attachNote}\n`;
    this.append(session, separator, turn);

    const child = this.processes.get(session.todoId);
    if (!child || !child.stdin || child.stdin.destroyed) {
      turn.result = 'error';
      turn.endedAt = Date.now();
      session.turnActive = false;
      session.status = 'error';
      session.errorMessage = 'claude stdin is not available';
      this.append(session, `[stdin unavailable]\n`, turn);
      this.emit('end', session.todoId, session);
      return;
    }

    const message = {
      type: 'user',
      message: {
        role: 'user',
        content: contentForClaude,
      },
    };

    try {
      child.stdin.write(JSON.stringify(message) + '\n', 'utf8');
    } catch (err) {
      turn.result = 'error';
      turn.endedAt = Date.now();
      session.turnActive = false;
      session.status = 'error';
      session.errorMessage = err instanceof Error ? err.message : 'stdin write failed';
      this.append(session, `[stdin write failed: ${session.errorMessage}]\n`, turn);
      this.emit('end', session.todoId, session);
    }
  }

  private onStdout(session: ClaudeSession, text: string): void {
    const buf = (this.stdoutBuffers.get(session.todoId) ?? '') + text;
    this.stdoutBuffers.set(session.todoId, buf);
    this.flushStdoutBuffer(session, false);
  }

  private flushStdoutBuffer(session: ClaudeSession, final: boolean): void {
    let buffer = this.stdoutBuffers.get(session.todoId) ?? '';
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      this.handleJsonLine(session, line);
    }
    if (final && buffer.trim()) {
      this.handleJsonLine(session, buffer);
      buffer = '';
    }
    this.stdoutBuffers.set(session.todoId, buffer);
  }

  private handleJsonLine(session: ClaudeSession, raw: string): void {
    const line = raw.trim();
    if (!line) return;
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      this.append(session, line + '\n', session.turns[session.turns.length - 1] ?? null);
      return;
    }

    if (!ev || typeof ev !== 'object') return;

    if (ev.session_id && typeof ev.session_id === 'string' && SESSION_ID_RE.test(ev.session_id)) {
      if (!session.sessionId) {
        session.sessionId = ev.session_id;
        persistSessionId(session.todoId, ev.session_id);
      }
    }

    const currentTurn = session.turns[session.turns.length - 1] ?? null;

    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init') {
          const model = ev.model ? ` (${ev.model})` : '';
          this.append(session, `[claude started${model}]\n`, currentTurn);
        }
        return;

      case 'assistant': {
        const content = ev.message?.content;
        if (!Array.isArray(content)) return;
        for (const c of content) {
          if (c.type === 'text' && typeof c.text === 'string') {
            this.append(session, c.text, currentTurn);
          } else if (c.type === 'tool_use') {
            if (c.name === 'propose_config') {
              this.emit('propose-config', session.todoId, c.input?.partial_config ?? c.input);
            } else if (c.name === 'finalize_config') {
              this.emit('finalize-config', session.todoId, c.input);
            }
            const summary = summarizeToolInput(c.name, c.input);
            this.append(session, `\n[tool: ${c.name}] ${summary}\n`, currentTurn);
          } else if (c.type === 'thinking' && typeof c.thinking === 'string' && c.thinking.trim()) {
            this.append(session, `[thinking…]\n`, currentTurn);
          }
        }
        return;
      }

      case 'user': {
        const content = ev.message?.content;
        if (!Array.isArray(content)) return;
        for (const c of content) {
          if (c.type === 'tool_result') {
            const body = typeof c.content === 'string'
              ? c.content
              : Array.isArray(c.content)
                ? c.content.map((p: any) => (typeof p === 'string' ? p : p?.text ?? '')).join('')
                : '';
            const first = body.split('\n')[0]?.slice(0, 100) ?? '';
            const moreLines = body.split('\n').length > 1;
            const truncated = body.length > 100 || moreLines;
            const suffix = c.is_error ? ' (error)' : '';
            this.append(session, `  → ${first}${truncated ? '…' : ''}${suffix}\n`, currentTurn);
          }
        }
        return;
      }

      case 'result': {
        if (currentTurn) {
          currentTurn.endedAt = Date.now();
          currentTurn.result = ev.subtype === 'success' ? 'success' : 'error';
        }
        if (ev.subtype === 'success') {
          this.append(session, `\n[done]\n`, currentTurn);
        } else {
          const msg = ev.error ?? ev.subtype ?? 'error';
          this.append(session, `\n[result: ${msg}]\n`, currentTurn);
        }
        session.turnActive = false;
        this.emit('turn-end', session.todoId, session);
        return;
      }

      default:
        return;
    }
  }

  private append(session: ClaudeSession, text: string, turn: ClaudeTurn | null): void {
    if (!text) return;
    if (session.output.length + text.length > MAX_OUTPUT_BYTES) {
      const room = Math.max(0, MAX_OUTPUT_BYTES - session.output.length);
      const slice = text.slice(0, room);
      const notice = '\n\n[… output truncated at 10 MB …]\n';
      session.output += slice + notice;
      if (turn) turn.output += slice + notice;
    } else {
      session.output += text;
      if (turn) turn.output += text;
    }
    this.emit('chunk', session.todoId, text);
  }

  /** Close stdin so claude exits gracefully after finishing current work. */
  private endProcessGracefully(todoId: number): void {
    const child = this.processes.get(todoId);
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
  }

  /**
   * Hard kill — tree-kills the claude process AND all its descendants
   * (MCP servers, bash sub-shells, the model process). Used by stop/clear/kill.
   *
   * On Windows `shell: true` means child.pid is cmd.exe, so child.kill()
   * alone leaves claude.exe orphaned. `taskkill /T /F` via treeKill() walks
   * the whole tree. On Unix the spawn is detached so -pid kills the group.
   */
  private killProcess(todoId: number): void {
    const child = this.processes.get(todoId);
    if (child && !child.killed) {
      treeKill(child.pid);
      // Best-effort direct kill as well — redundant on healthy systems but
      // cheap insurance if the tree-kill tool isn't available.
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    this.processes.delete(todoId);
    this.stdoutBuffers.delete(todoId);
  }

  stop(todoId: number): ClaudeSession | undefined {
    const session = this.sessions.get(todoId);
    if (session && session.status === 'running') {
      this.killProcess(todoId);
      session.status = 'exited';
      session.turnActive = false;
      session.exitCode = null;
      session.endedAt = Date.now();
      const lastTurn = session.turns[session.turns.length - 1];
      if (lastTurn && lastTurn.endedAt === null) {
        lastTurn.endedAt = session.endedAt;
        if (lastTurn.result === null) lastTurn.result = 'error';
      }
      this.append(session, '\n[session stopped by user]\n', lastTurn ?? null);
      this.emit('end', todoId, session);
    } else {
      this.killProcess(todoId);
    }
    return session;
  }

  /**
   * Nuclear kill — same as stop() but labels the output explicitly as a
   * forced kill so the user knows every underlying process (claude, MCP
   * servers, sub-shells) has been tree-killed. Semantically identical to
   * stop() but clearer in the UI and log trail.
   */
  kill(todoId: number): ClaudeSession | undefined {
    const session = this.sessions.get(todoId);
    if (session && session.status === 'running') {
      this.killProcess(todoId);
      session.status = 'exited';
      session.turnActive = false;
      session.exitCode = -9;
      session.endedAt = Date.now();
      session.errorMessage = 'killed by user';
      const lastTurn = session.turns[session.turns.length - 1];
      if (lastTurn && lastTurn.endedAt === null) {
        lastTurn.endedAt = session.endedAt;
        if (lastTurn.result === null) lastTurn.result = 'error';
      }
      this.append(
        session,
        '\n[💀 session killed — all processes tree-terminated]\n',
        lastTurn ?? null,
      );
      this.emit('end', todoId, session);
    } else {
      this.killProcess(todoId);
    }
    return session;
  }

  /**
   * Soft interrupt — aborts the current turn mid-generation WITHOUT losing
   * session context. Strategy: tree-kill the running claude process, then
   * respawn with `--resume <sessionId>` so Claude reloads the conversation
   * history from its on-disk session store. The session stays logically
   * 'running' — user can immediately `send()` a new message to redirect.
   *
   * Without a sessionId (very early in a run, before Claude emitted its
   * session_id in the first `system/init` event) we can't resume, so we
   * fall back to behaving like stop().
   */
  interrupt(todoId: number): ClaudeSession | undefined {
    const session = this.sessions.get(todoId);
    if (!session) return undefined;
    if (session.status !== 'running') return session;

    const sessionId = session.sessionId;

    // No session_id yet — can't resume. Degrade to a hard stop so the user
    // isn't left with a zombie turn. Tell them why.
    if (!sessionId) {
      this.append(
        session,
        '\n[⚠ interrupt: keine session_id verfügbar — Session wird gestoppt. Clear + neu starten um weiterzuarbeiten.]\n',
        session.turns[session.turns.length - 1] ?? null,
      );
      return this.stop(todoId);
    }

    const currentTurn = session.turns[session.turns.length - 1] ?? null;

    // Kill the live process tree. killProcess() clears the tracked child
    // and stdout buffer; the child's 'close' handler would normally flip
    // status to 'error' / 'exited', but we pre-empt that check below.
    this.killProcess(todoId);

    // Mark current turn as interrupted. The 'close' event from the killed
    // process will fire async — by then we've already respawned and
    // overwritten the processes map, so its guard `processes.get(todoId) === child`
    // will be false and it won't touch session state. Still, set status
    // explicitly here so the intermediate snapshot is coherent.
    if (currentTurn && currentTurn.endedAt === null) {
      currentTurn.endedAt = Date.now();
      currentTurn.result = 'error';
    }
    session.turnActive = false;
    session.status = 'running'; // staying running — we're respawning.

    this.append(
      session,
      `\n[⏸ turn ${currentTurn?.index ?? '?'} unterbrochen — Session wird mit --resume wieder aufgenommen…]\n`,
      currentTurn,
    );

    // Respawn with --resume. Same listeners, same session object; stdin is
    // fresh and ready for the next submitTurn() call.
    try {
      this.spawnProcess(session, sessionId);
      this.append(
        session,
        `[✓ resumed — bereit für neue Anweisung]\n\n`,
        null,
      );
      // Emit a turn-end so the UI flips out of "thinking" state and
      // re-enables the send button without waiting for the next chunk.
      this.emit('turn-end', todoId, session);
    } catch (err) {
      session.status = 'error';
      session.errorMessage = err instanceof Error ? err.message : 'resume failed';
      session.endedAt = Date.now();
      this.append(session, `[✗ resume fehlgeschlagen: ${session.errorMessage}]\n`, null);
      this.emit('end', todoId, session);
    }

    return session;
  }

  clear(todoId: number): void {
    this.killProcess(todoId);
    this.sessions.delete(todoId);
    persistSessionId(todoId, null);
    this.emit('cleared', todoId);
  }

  all(): ClaudeSession[] {
    return Array.from(this.sessions.values());
  }
}

function summarizeToolInput(name: string | undefined, input: any): string {
  if (!input || typeof input !== 'object') return '';
  const n = String(name ?? '').toLowerCase();
  if (n === 'read' || n === 'write' || n === 'edit' || n === 'notebookedit') {
    return String(input.file_path ?? input.path ?? '').trim();
  }
  if (n === 'bash' || n === 'powershell') {
    const cmd = String(input.command ?? '').split('\n')[0] ?? '';
    return cmd.length > 140 ? cmd.slice(0, 140) + '…' : cmd;
  }
  if (n === 'grep') {
    const pattern = String(input.pattern ?? '');
    const path = input.path ? ` in ${input.path}` : '';
    return `${pattern}${path}`;
  }
  if (n === 'glob') {
    return String(input.pattern ?? '');
  }
  if (n === 'webfetch' || n === 'websearch') {
    return String(input.url ?? input.query ?? '');
  }
  if (n === 'task' || n === 'agent') {
    return String(input.description ?? input.subagent_type ?? '');
  }
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'string' && v.length) {
      const one = v.split('\n')[0] ?? '';
      return `${k}=${one.length > 100 ? one.slice(0, 100) + '…' : one}`;
    }
  }
  return '';
}

export const claudeSessions = new SessionStore();
