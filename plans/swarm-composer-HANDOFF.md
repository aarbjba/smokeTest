# Swarm Composer — Session-Handoff

**Datum:** 2026-05-06
**Stand:** Wave 1, 2, 3, 6 ✅ committed + builds clean. Wave 7 Test-Suite committed aber noch nicht erfolgreich gelaufen.
**Repo HEAD:** `main` (siehe `git log --oneline -25`)

---

## Was fertig ist

### Foundation + Backend (Wave 1+2+3)
| Commit | Inhalt |
|---|---|
| `e10b90d` | T1.1 Schema: discriminatedUnion `agent`/`subSwarm`, max-depth=3, max-30-nodes |
| `e162daa` | T1.3 `swarm_presets` Tabelle + deferred-import seed-hook |
| `e46d12e` | T1.4 `BetterSqliteSaver` (custom checkpointer, kein driver-conflict) |
| `e9de412 + e3cf6a3` | T5.1 4 flache Presets (Council, Sync-Debate, Bug-Triage, Test-Generator) |
| `17c0b34` | T1.2 nesting-validator (depth/count + smoke) |
| `b6456ea` | T2.1 LangGraph runtime entry + dispatch (Top-Level `runtime` field) |
| `8946c56 + 63a3548 + 6248d1c + a1b5ebe` | T2.2-T2.4 Backbone: node-coordinator, blackboard-adapter, lifecycle-propagator, token-rollup |
| `3fcd21a` | T4.1 Composer MCP Server (11 tools) |
| `33e29c3` | T4.2 Preset CRUD Routes (10 endpoints) |
| `9b60296` | T4.3 VB-Verify (regex + Roslyn `vbc`-loop) |
| `54afdfc + 9d841d6` | T5.2 6 single-level-nested Presets |
| `7ef817d` | T5.3 2 two-level-nested Presets (#6 fullstack, #11 doc-gen) |
| `3d9730a + 5 commits` | T3.1 5 simple Subgraph-Factories + Registry |
| `9233bdd + 594c65e + 5e9faf4 + f2b0b39` | T3.2 4 medium Factories |
| `9f994be + 500facd + 3d1644d + 536c4f4` | T3.3 4 complex Factories |
| `d4be8be` | Fix: narrow CoordinatorConfig in 8 Factories + register T3.2 |

**Backend status:**
- `npm -w apps/api run build` → 🟢 clean
- `npx tsx apps/api/scripts/subgraph-factories-smoke.ts` → 🟢 13 ok, 0 skipped, 0 failed
- `npx tsx apps/api/scripts/nesting-validator-smoke.ts` → 🟢 14 assertions pass
- `npx tsx apps/api/scripts/runtime-langgraph-helpers-smoke.ts` → 🟢 ok
- `npx tsx apps/api/scripts/checkpoint-saver-smoke.ts` → 🟢 ok
- `npx tsx apps/api/scripts/vb-net-verify-smoke.ts` → 🟢 ok

### Frontend (Wave 6)
**Commit:** `<latest> feat(web): swarm composer with rich tree editor, preset browser, live JSON preview, SSE event ticker`

Files:
- `apps/web/src/types/swarm-composer.ts` — frontend type-mirror + topology color tokens + failureMode defaults
- `apps/web/src/api-composer.ts` — preset CRUD + validate + run + SSE subscription
- `apps/web/src/stores/composer.ts` — Pinia store mit recursive tree, snapshot-undo (max 10), SSE-binding
- `apps/web/src/views/SwarmComposerView.vue` — 3-Pane-Layout (Browser | Editor | JSON/Events)
- `apps/web/src/components/SwarmComposer/SwarmTreeNode.vue` — rekursive Card mit color-coded Topology-Badge, Status-Badge, FailureMode-Toggle, Inline-Edit
- `apps/web/src/components/SwarmComposer/PresetBrowser.vue` — Filter (Kategorie-Icons, Search, only-user, include-hidden), Open/Clone/Export/Hide/Delete/Import
- `apps/web/src/components/SwarmComposer/LiveJsonPreview.vue` — hand-rolled syntax-highlighter (key/string/number/bool/null)
- `apps/web/src/components/SwarmComposer/LiveEventTicker.vue` — SSE-stream, color-coded events, pause, type-filter, virtualized last 200
- `apps/web/src/components/SwarmComposer/SaveAsPresetModal.vue` — name/category/tags/description
- `apps/web/src/styles/swarm-topologies.css` — color tokens (`--topo-<topology>`), pulse + shake animations
- `apps/web/src/styles/swarm-composer.css` — layout chrome
- Routen `/swarm/composer` und `/swarm/composer/:presetId` in `apps/web/src/main.ts`
- Nav-Link 🪄 Composer in `apps/web/src/App.vue`

**Frontend status:** `npm -w apps/web run build` → 🟢 vue-tsc + vite clean

---

## Was offen ist

### Wave 7 — Verification
**Status:** Test-Driver geschrieben (`tests/swarm-composer/verify-all.mjs`) aber **noch nicht erfolgreich gelaufen** — Bash crashte mit `spawnSync npx ENOENT` (PATH issue im Node `child_process.execFileSync` unter Windows).

**Was zu tun ist:**
1. In `tests/swarm-composer/verify-all.mjs` die `execFileSync('npx', ...)` Calls ersetzen durch `execFileSync('npx.cmd', ...)` ODER mit `{ shell: true }` Option ODER direkt mit `node_modules/.bin/tsx` Pfad. Pattern:
   ```js
   import { spawnSync } from 'node:child_process';
   const result = spawnSync('npx', ['tsx', 'apps/api/scripts/...'], { cwd: ROOT, shell: true, stdio: 'pipe' });
   ```
2. T7.2 lädt Presets dynamisch — der Loader-Pfad funktioniert in Node-ESM nur wenn die `.ts`-Endung mit `--import tsx` gehandled wird ODER wir die Built-in-Liste statisch importieren via `dynamic import()`. Empfehlung: spawn `npx tsx` als Subprocess statt direkt `import()` aus `.mjs`.
3. Run: `node tests/swarm-composer/verify-all.mjs`
4. Output: `tests/reports/swarm-composer-verify.ndjson` + `tests/reports/swarm-composer-verify.md`
5. Bei grünem Output: commit als `test(swarm): wave-7 verification suite green (5 blocks, X assertions)`.

### Final Summary
Nach Wave 7 grün: schreibe `plans/swarm-composer-FINAL.md` mit:
- Was geliefert wurde (Übersicht der ~25 Commits)
- Was deferred wurde (siehe Backlog unten)
- Wie der User es benutzt (Composer-Walkthrough)
- Token-Cost-Anker (Built-in-Presets `globalTokenLimit`-Werte)

---

## Bekannte technische Notes

- **Driver-Konflikt (CONTEXT § 3.5):** Werkbank nutzt `better-sqlite3`, LangGraph offizieller Saver `node-sqlite3`. Wir haben `BetterSqliteSaver` selbst geschrieben (`apps/api/src/services/swarm-runtime-langgraph/checkpoint-saver-better-sqlite.ts`), beide DB-Drivers berühren NIE dieselbe Datei.
- **Token-Spalte `kind`:** Migration läuft `lazy` in `runSwarmLangGraph` (kein `db.ts`-Eintrag), idempotent via `PRAGMA table_info`.
- **Conventional Blackboard-Keys:** alle 13 Factories schreiben dieselben Keys wie der native Handler (`stage_<n>`, `moa:layer_<L>:<id>`, `council:judgment:<id>`, `heavy:final_report`, etc.) — siehe `docs/swarms-overview.md`.
- **SubSwarm-Output-Convention:** Sub-Swarm Outputs landen unter `subswarm:<coordId>:<topology-key>` (G2 vermeidet Sibling-Konflikte).
- **`as any` casts in Factories:** LangGraph.js v1.x `Annotation.Root({...})` + `StateGraph` haben zu enge Generics für unsere dynamischen Node-Namen + custom State-Channels. 12 dokumentierte `// eslint-disable-next-line @typescript-eslint/no-explicit-any` Stellen — pragmatisch begrenzt.
- **Worktrees:** 16 Worktrees in `.claude/worktrees/agent-*` sind gelockt vom Claude-Harness. `git worktree remove --force` funktioniert nicht solang die Locks aktiv sind. Können beim Cleanup ignoriert werden.

---

## Backlog (Tech-Debt für separate Sessions)

1. **Refactor: Presets als JSON statt TS** — bereits als spawn-task gechipt. Eliminiert Redundanz zwischen `.ts`-Helper-Files und MCP-Composer-Tools.
2. **VB.NET Sandbox-Layer** — `docker/sandbox/Dockerfile` braucht `.NET SDK 8` für den `vbc /t:library` Verify-Step in Preset #4. Aktuell skipped wenn `vbc` nicht auf PATH.
3. **Drag-to-nest im Composer** — UI hat add/remove + topology-change, aber kein Drag&Drop um Coordinators umzuhängen.
4. **LangGraph Studio Integration** — wenn ein User LangSmith-Account hat, könnte Werkbank den Run als externe URL exponieren.
5. **Mastra als Migrations-Pfad** — dokumentiert in CONTEXT als Fallback wenn LangGraph.js DX-Probleme macht.
6. **Hot-Reload Built-in Presets** — aktuell brauchen sie `initDb()` re-run.
7. **Per-Preset Token-Budget Cap** mit UI-Warnung bei Nesting-induzierter Multiplikation.

---

## Wie Resumen

```bash
cd D:/programme/Werkbank
git log --oneline -25                                        # show all commits
npm -w apps/api  run build                                    # 🟢 should pass
npm -w apps/mcp  run build                                    # 🟢 should pass
npm -w apps/web  run build                                    # 🟢 should pass
npx tsx apps/api/scripts/subgraph-factories-smoke.ts         # 🟢 13/13 ok
npx tsx apps/api/scripts/nesting-validator-smoke.ts          # 🟢 14 assertions
npm run dev                                                   # api+web up; visit http://127.0.0.1:5173/swarm/composer
```

Wave 7 fix:
```bash
# 1. Edit tests/swarm-composer/verify-all.mjs — replace execFileSync('npx', …) with shell: true
# 2. Run:
node tests/swarm-composer/verify-all.mjs
# 3. Inspect tests/reports/swarm-composer-verify.md
# 4. Commit when green.
```

---

## Files Index

```
plans/
├── swarm-composer-context.md       # Discuss-phase decisions (locked)
├── swarm-composer-plan.md          # 7-wave atomic-task plan
├── swarm-composer-HANDOFF.md       # ← this file
└── swarm-composer-FINAL.md         # ← TODO after Wave 7 green

apps/api/src/
├── swarm-schemas.ts                # discriminatedUnion + agentLeaves helper
├── swarm-preset-schema.ts          # SwarmPreset Zod + Row interface
├── db.ts                           # +swarm_presets table + seed hook
├── routes/swarm-presets.ts         # 10 CRUD endpoints
├── services/swarm-presets/         # 12 built-in preset .ts files + index
├── services/vb-net-verify.ts       # regex-lint + Roslyn vbc-loop
└── services/swarm-runtime-langgraph/
    ├── index.ts                    # entry + dispatch + nesting + token-migration
    ├── nesting-validator.ts        # max-depth=3, max-30-nodes
    ├── checkpoint-saver-better-sqlite.ts
    ├── node-coordinator.ts         # RunnableLambda wrapper
    ├── blackboard-adapter.ts       # write/read with same SQL as MCP
    ├── lifecycle-propagator.ts     # subgraph error/end + failureMode
    ├── token-rollup.ts             # kind discriminator (leaf vs rollup)
    └── subgraph-factories/
        ├── index.ts                # registry + BASE_STATE
        ├── register-all.ts         # side-effect imports of all 13
        └── {13 topology factories} .ts

apps/api/scripts/
├── subgraph-factories-smoke.ts     # 13/13 OK
├── nesting-validator-smoke.ts      # 14 assertions OK
├── runtime-langgraph-helpers-smoke.ts # OK
├── checkpoint-saver-smoke.ts       # OK
└── vb-net-verify-smoke.ts          # OK

apps/mcp/src/
└── composer-server.ts              # 11 tools: init_root, add_node, set_*, validate_tree, run_tree, list_presets, use_preset

apps/web/src/
├── types/swarm-composer.ts         # frontend type-mirror + color tokens
├── api-composer.ts                 # composer-only API helpers + SSE
├── stores/composer.ts              # Pinia store with snapshot undo
├── views/SwarmComposerView.vue     # 3-pane layout
├── components/SwarmComposer/
│   ├── SwarmTreeNode.vue           # recursive
│   ├── PresetBrowser.vue
│   ├── LiveJsonPreview.vue
│   ├── LiveEventTicker.vue
│   └── SaveAsPresetModal.vue
└── styles/{swarm-topologies,swarm-composer}.css

tests/swarm-composer/
└── verify-all.mjs                  # ← Wave 7, NEEDS PATH FIX (see above)

C:/Users/bba/.claude/projects/D--programme-Werkbank/memory/
├── MEMORY.md                                       # index entry added
└── project_swarm_composer_directives.md            # standing directives
```

---

**Context-Marker für nächste Session:**
> Werkbank Swarm Composer Phase ist 6/7 fertig. Backend + Frontend builds clean, alle Smoke-Tests grün. Wave 7 hat einen NPX-PATH-Bug in `tests/swarm-composer/verify-all.mjs` der mit `shell: true` zu fixen ist. Nach Wave 7 grün: `plans/swarm-composer-FINAL.md` schreiben. Standing directives in `memory/project_swarm_composer_directives.md` lesen.
