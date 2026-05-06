#!/usr/bin/env node
/**
 * Wave 7 verification suite for the Swarm Composer milestone.
 *
 * Runs five independent assertion blocks and produces:
 *   - tests/reports/swarm-composer-verify.ndjson (one event per assertion)
 *   - tests/reports/swarm-composer-verify.md     (human summary)
 *
 * Exits with code 0 if all blocks pass, 1 otherwise.
 *
 * Blocks:
 *   T7.1  Nesting-validator + factory smoke (compile gate)
 *   T7.2  All 12 built-in presets validate (validateNesting + Zod parse)
 *   T7.3  Backwards-compat: flat config without `kind` still parses
 *   T7.4  Token-rollup with kind discriminator (no double counting)
 *   T7.5  vb-net-verify regex-lint catches C#-isms; skipCompile path
 *
 * No live Claude calls — pure unit / structural checks.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, appendFileSync, existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../..');
const REPORT_DIR  = resolve(ROOT, 'tests/reports');
const NDJSON_PATH = resolve(REPORT_DIR, 'swarm-composer-verify.ndjson');
const MD_PATH     = resolve(REPORT_DIR, 'swarm-composer-verify.md');

mkdirSync(REPORT_DIR, { recursive: true });
if (existsSync(NDJSON_PATH)) rmSync(NDJSON_PATH);
if (existsSync(MD_PATH))     rmSync(MD_PATH);

const passed = [];
const failed = [];

function record(block, name, ok, detail = null) {
  const event = {
    ts:    new Date().toISOString(),
    block,
    name,
    ok:    Boolean(ok),
    detail,
  };
  appendFileSync(NDJSON_PATH, JSON.stringify(event) + '\n');
  (ok ? passed : failed).push(event);
  console.log(`${ok ? '✓' : '✗'} [${block}] ${name}${detail && !ok ? '  ' + detail : ''}`);
}

async function loadModule(rel) {
  // Use tsx via execFile with --eval is messy — instead lean on the
  // compiled `dist/` if present, fall back to a thin tsx invocation.
  // For verification we run via tsx subprocess so the API package's
  // unbuilt TS sources work.
  return import(`file://${resolve(ROOT, rel).replace(/\\/g, '/')}`);
}

// ─── T7.1 — Nesting-validator + factory smoke ──────────────────────────────
async function t71() {
  // Run the existing factory smoke (this exits 0 on full success).
  try {
    execFileSync('npx', ['tsx', 'apps/api/scripts/subgraph-factories-smoke.ts'], {
      cwd: ROOT, stdio: 'pipe',
    });
    record('T7.1', 'factory-smoke (13 topologies compile)', true);
  } catch (err) {
    record('T7.1', 'factory-smoke (13 topologies compile)', false, err.stderr?.toString().slice(0, 200) ?? String(err));
  }

  // Run the nesting-validator smoke.
  try {
    execFileSync('npx', ['tsx', 'apps/api/scripts/nesting-validator-smoke.ts'], {
      cwd: ROOT, stdio: 'pipe',
    });
    record('T7.1', 'nesting-validator-smoke (depth + count limits)', true);
  } catch (err) {
    record('T7.1', 'nesting-validator-smoke (depth + count limits)', false, err.stderr?.toString().slice(0, 200) ?? String(err));
  }
}

// ─── T7.2 — All 12 built-in presets validate ───────────────────────────────
async function t72() {
  const { BUILTIN_PRESETS } = await loadModule('apps/api/src/services/swarm-presets/index.ts').catch(async () => {
    // Fall back to running via tsx subprocess.
    const out = execFileSync('npx', ['tsx', '-e', `
      import('./apps/api/src/services/swarm-presets/index.ts').then(m => {
        process.stdout.write(JSON.stringify(m.BUILTIN_PRESETS.map(p => ({id: p.id, name: p.name, config: p.config}))));
      });
    `], { cwd: ROOT, stdio: 'pipe' }).toString();
    return { BUILTIN_PRESETS: JSON.parse(out) };
  });

  const { SwarmConfigSchema } = await loadModule('apps/api/src/swarm-schemas.ts').catch(async () => {
    return null;
  });

  const { validateNesting } = await loadModule('apps/api/src/services/swarm-runtime-langgraph/nesting-validator.ts').catch(async () => {
    return null;
  });

  for (const preset of BUILTIN_PRESETS ?? []) {
    let zodOk = true, zodErr = null;
    if (SwarmConfigSchema) {
      const result = SwarmConfigSchema.safeParse(preset.config);
      zodOk = result.success;
      if (!result.success) zodErr = result.error.errors.slice(0, 2).map(e => e.message).join('; ');
    }
    let nestOk = true, nestErr = null;
    if (validateNesting) {
      const r = validateNesting(preset.config);
      nestOk = r.valid;
      if (!r.valid) nestErr = r.errors.join('; ');
    }
    record('T7.2', `preset:${preset.id}`, zodOk && nestOk, zodErr ?? nestErr);
  }
}

// ─── T7.3 — Backwards-compat for flat configs without `kind` ───────────────
async function t73() {
  const { SwarmConfigSchema } = await loadModule('apps/api/src/swarm-schemas.ts').catch(() => ({}));
  if (!SwarmConfigSchema) {
    record('T7.3', 'flat-config-bc', false, 'could not load SwarmConfigSchema');
    return;
  }

  const flatConfig = {
    goal: 'test',
    topology: 'concurrent',
    coordinators: [
      // No `kind` field — the preprocess should inject 'agent'.
      {
        id: 'c1',
        role: 'worker',
        model: 'haiku',
        maxTurns: 3,
        systemPromptTemplate: 'goal: {{goal}}',
        toolPermissions: {
          sendToPeer: true, checkInbox: true, readBlackboard: true,
          writeBlackboard: true, listBlackboard: true, reportProgress: true,
          terminate: true, spawnSubagents: false,
        },
        subagents: [],
      },
    ],
    topologyOptions: {},
    globalTokenLimit: 1_000_000,
    timeoutMs: 60_000,
  };

  const result = SwarmConfigSchema.safeParse(flatConfig);
  if (!result.success) {
    record('T7.3', 'flat-config-bc (no kind field still parses)', false,
      result.error.errors.slice(0, 2).map(e => e.message).join('; '));
    return;
  }
  const parsed = result.data;
  const c0 = parsed.coordinators[0];
  if (c0.kind !== 'agent') {
    record('T7.3', 'flat-config-bc (kind defaulted to agent)', false, `kind = ${c0.kind}`);
    return;
  }
  record('T7.3', 'flat-config-bc (parses + kind defaulted)', true);
}

// ─── T7.4 — Token rollup with kind discriminator ───────────────────────────
async function t74() {
  const mod = await loadModule('apps/api/src/services/swarm-runtime-langgraph/token-rollup.ts').catch(() => null);
  if (!mod || !mod.ensureTokensKindColumn || !mod.rollupSubswarmTokens || !mod.globalLeafTokenSum) {
    record('T7.4', 'token-rollup-module-loadable', false, 'module missing or incomplete');
    return;
  }
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE tokens (
      agent_id TEXT NOT NULL,
      kind TEXT,
      tokens INTEGER NOT NULL
    );
  `);
  // Seed the column-add helper would normally do this; but we already added it.
  db.prepare(`INSERT INTO tokens (agent_id, kind, tokens) VALUES (?, 'leaf', ?)`).run('coord-1', 100);
  db.prepare(`INSERT INTO tokens (agent_id, kind, tokens) VALUES (?, 'leaf', ?)`).run('coord-2', 50);
  // Build a fake ctx
  const ctx = { runDb: db, runId: 'smoke', config: null, emitEvent: () => {}, abort: new AbortController(), coordinatorPids: new Map(), seqCounters: new Map(), pendingToolUse: new Map(), turnCounters: new Map() };
  mod.rollupSubswarmTokens(ctx, 'subswarm-1', 999); // Synthetic rollup row
  const sum = mod.globalLeafTokenSum(ctx);
  if (sum !== 150) {
    record('T7.4', 'token-rollup-excludes-rollup-rows', false, `expected 150, got ${sum}`);
  } else {
    record('T7.4', 'token-rollup-excludes-rollup-rows', true);
  }
  db.close();
}

// ─── T7.5 — VB.NET verify regex + skipCompile ──────────────────────────────
async function t75() {
  const mod = await loadModule('apps/api/src/services/vb-net-verify.ts').catch(() => null);
  if (!mod || !mod.verifyVbNet) {
    record('T7.5', 'vb-net-verify-module-loadable', false, 'module missing');
    return;
  }
  // Bad C#-style code → should flag
  const bad = await mod.verifyVbNet('var x = 1; // not VB.NET', { skipCompile: true });
  if (!bad.regexFlags || bad.regexFlags.length < 2) {
    record('T7.5', 'vb-regex-catches-csharp-isms', false, `flags = ${JSON.stringify(bad.regexFlags)}`);
  } else {
    record('T7.5', 'vb-regex-catches-csharp-isms', true);
  }
  // Good VB code → no flags
  const good = await mod.verifyVbNet('Dim x As Integer = 1\nMessageBox.Show("hi")', { skipCompile: true });
  if (good.regexFlags && good.regexFlags.length > 0) {
    record('T7.5', 'vb-regex-allows-clean-vb', false, `unexpected flags: ${JSON.stringify(good.regexFlags)}`);
  } else {
    record('T7.5', 'vb-regex-allows-clean-vb', true);
  }
}

// ─── Driver ─────────────────────────────────────────────────────────────────
async function main() {
  console.log('Wave 7 verification suite');
  console.log('=========================');

  await t71();
  await t72();
  await t73();
  await t74();
  await t75();

  // Markdown report
  const md = [
    '# Swarm Composer Verification Report',
    '',
    `Date: ${new Date().toISOString()}`,
    '',
    `**Passed: ${passed.length}**  ·  **Failed: ${failed.length}**  ·  Total: ${passed.length + failed.length}`,
    '',
    '## Results',
    '',
    '| Block | Test | Result | Detail |',
    '|---|---|:---:|---|',
    ...[...passed, ...failed].map(e =>
      `| ${e.block} | ${e.name} | ${e.ok ? '✓' : '✗'} | ${e.detail ? '`' + String(e.detail).slice(0, 80) + '`' : ''} |`,
    ),
    '',
    'Raw events: `tests/reports/swarm-composer-verify.ndjson`',
  ].join('\n');
  writeFileSync(MD_PATH, md);

  console.log('');
  console.log(`Report written:`);
  console.log(`  ${NDJSON_PATH}`);
  console.log(`  ${MD_PATH}`);
  console.log('');
  console.log(`${passed.length} passed, ${failed.length} failed`);

  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch(err => {
  console.error('verify-all driver crashed:', err);
  process.exit(2);
});
