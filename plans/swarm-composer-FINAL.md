# Swarm Composer — Final Delivery Summary

**Milestone complete:** 2026-05-06
**Commits:** 34 atomic commits on `main` (`e10b90d..ede9fc1`)
**Builds:** `apps/api`, `apps/web` — both `tsc` clean
**Verification:** 18/18 assertions green across 5 blocks

---

## What Was Delivered

### Schema & Validation (Wave 1)
- **Discriminated union** (`kind: 'agent' | 'subSwarm'`) enabling recursive nesting
- **Nesting validator** — max depth 3, max 30 nodes, cycle detection
- **`swarm_presets` table** with deferred-import seed hook for built-in presets
- **BetterSqliteSaver** — custom LangGraph checkpointer avoiding `node-sqlite3` driver conflict

### LangGraph Runtime (Wave 2)
- **Runtime dispatch** — `runtime: 'native' | 'langgraph'` field routes to correct engine
- **Node-coordinator** — `RunnableLambda` wrapper integrating Claude CLI with LangGraph nodes
- **Blackboard adapter** — transactional read/write mirroring the native runtime's SQL-based blackboard
- **Lifecycle propagator** — subgraph error/end handling with per-topology `failureMode`
- **Token rollup** — `kind` column discriminator prevents double-counting in nested runs

### Subgraph Factories (Wave 3)
13 topology factories, each producing a compiled `StateGraph`:

| Category | Topologies |
|---|---|
| Simple (5) | concurrent, sequential, round-robin, majority-voting, mixture-of-agents |
| Medium (4) | debate-with-judge, council-as-judge, hierarchical, groupchat |
| Complex (4) | agent-rearrange, graph-workflow, heavy-swarm, planner-worker |

### MCP Composer Server (Wave 4)
11 tools: `init_root`, `add_node`, `set_topology`, `set_coordinator`, `replace_subtree`, `remove_node`, `validate_tree`, `propose_topology`, `run_tree`, `list_presets`, `use_preset`

### Built-in Presets (Wave 5)
12 production presets across 3 nesting levels:

| Preset | Topology | Nesting |
|---|---|---|
| Code-Review Council | council-as-judge | flat |
| Sync-Konflikt-Strategie | debate-with-judge | flat |
| Bug-Triage | groupchat | flat |
| Test-Generator | mixture-of-agents | flat |
| Vue 3 Component Builder | sequential | 1-level nested |
| Laravel PHP 7.4 Endpoint Builder | sequential | 1-level nested |
| VB.NET Karthago Service Builder | sequential | 1-level nested |
| C# Sync-Worker Builder | sequential | 1-level nested |
| Deep-Dive Debug | heavy-swarm | 1-level nested |
| PHP/Laravel Upgrade Planner | planner-worker | 1-level nested |
| Full-Stack Mobile Feature | sequential | 2-level nested |
| Multi-Stack Doc-Generator | sequential | 2-level nested |

### Frontend Composer (Wave 6)
- **3-pane layout**: Preset Browser | Tree Editor | JSON Preview + Event Ticker
- **Recursive tree editor** with color-coded topology badges, inline editing, status badges
- **Preset browser** with category icons, search, user-only filter, clone/export/import/hide/delete
- **Live JSON preview** with hand-rolled syntax highlighting
- **SSE event ticker** — color-coded events, pause/resume, type filter, last-200 virtualization
- **Save-as-preset modal** — name/category/tags/description
- **Snapshot undo** (max 10) in Pinia store
- Routes: `/swarm/composer` and `/swarm/composer/:presetId`

### Verification Suite (Wave 7)
5 test blocks, 18 assertions, all green:
- T7.1: Factory smoke (13 topologies) + nesting-validator (14 assertions)
- T7.2: All 12 built-in presets pass Zod + nesting validation
- T7.3: Backwards-compatible flat config (no `kind` field) still parses
- T7.4: Token rollup excludes `kind='rollup'` rows from global sum
- T7.5: VB.NET regex catches C#-isms, passes clean VB

---

## What Was Deferred

| Item | Reason |
|---|---|
| Presets as JSON files (instead of .ts) | User decision: keep code-seeded approach (Variant C) |
| VB.NET sandbox Docker layer (.NET SDK 8) | Needs dedicated infrastructure work |
| Drag-to-nest in Composer UI | UI has add/remove/topology-change; drag is cosmetic polish |
| LangSmith/Studio integration | Requires user account + external service wiring |
| Mastra migration path | Documented as fallback only; not in scope |
| Hot-reload built-in presets | Requires `initDb()` re-run; acceptable for dev workflow |
| Per-preset token-budget cap with UI warning | Future enhancement for nesting-induced multiplication |

---

## How to Use the Composer

### Via Web UI
1. Start dev server: `npm run dev`
2. Navigate to `http://127.0.0.1:5173/swarm/composer`
3. **Browse presets** in the left panel — filter by category, search, clone existing ones
4. **Edit tree** in the center panel — add/remove coordinators, change topologies, toggle failure modes
5. **Preview JSON** in the right panel — live-updating config
6. **Run** — click play; watch events stream in the ticker
7. **Save as preset** — custom presets persist in the database

### Via MCP (Claude CLI integration)
```
init_root        — start a new tree with goal + topology
add_node         — add an agent or sub-swarm coordinator
set_topology     — change topology of current tree
set_coordinator  — modify agent properties
validate_tree    — check nesting limits + schema
run_tree         — execute the current tree config
list_presets     — browse available presets
use_preset       — load a preset as the current tree
```

### Via API
```
GET    /api/swarm-presets              — list all presets
GET    /api/swarm-presets/:id          — get one preset
POST   /api/swarm-presets              — create user preset
PUT    /api/swarm-presets/:id          — update user preset
DELETE /api/swarm-presets/:id          — delete user preset
POST   /api/swarm-presets/:id/clone    — clone preset
POST   /api/swarm-presets/import       — import from JSON
GET    /api/swarm-presets/:id/export   — export as JSON
PATCH  /api/swarm-presets/:id/hide     — toggle hidden flag
POST   /api/swarm/validate             — validate config
POST   /api/swarm/run                  — run a swarm config
```

---

## Token Budget Reference

| Preset | globalTokenLimit |
|---|---:|
| Code-Review Council | 5,000,000 |
| Sync-Konflikt-Strategie | 5,000,000 |
| Bug-Triage | 5,000,000 |
| Test-Generator | 5,000,000 |
| Vue 3 Component Builder | 8,000,000 |
| Laravel PHP 7.4 Endpoint Builder | 8,000,000 |
| VB.NET Karthago Service Builder | 8,000,000 |
| C# Sync-Worker Builder | 8,000,000 |
| PHP/Laravel Upgrade Planner | 10,000,000 |
| Deep-Dive Debug | 12,000,000 |
| Multi-Stack Doc-Generator | 15,000,000 |
| Full-Stack Mobile Feature | 20,000,000 |

Flat presets cap at 5M tokens. Single-nested 8–12M. Two-level nested 15–20M.
The nesting validator ensures max-depth=3 and max-30-nodes to bound runaway costs.

---

## Architecture Notes

- **No shared types package** — backend Zod schema is source of truth; frontend mirrors by hand
- **Custom checkpointer** — `BetterSqliteSaver` avoids `node-sqlite3` driver conflict with Werkbank's `better-sqlite3`
- **Token `kind` column** — lazy migration in run-DBs (not main DB), idempotent `ALTER TABLE ADD COLUMN`
- **12 documented `as any` casts** — LangGraph.js v1.x generics too narrow for dynamic node names + custom state channels
- **Sub-swarm output convention** — outputs land under `subswarm:<coordId>:<topology-key>` to avoid sibling key conflicts
