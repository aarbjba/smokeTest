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
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, appendFileSync, existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

function tsx(script) {
  return spawnSync('npx', ['tsx', script], { cwd: ROOT, shell: true, stdio: 'pipe' });
}

// ─── T7.1 — Nesting-validator + factory smoke ──────────────────────────────
function t71() {
  {
    const r = tsx('apps/api/scripts/subgraph-factories-smoke.ts');
    if (r.status === 0) {
      record('T7.1', 'factory-smoke (13 topologies compile)', true);
    } else {
      record('T7.1', 'factory-smoke (13 topologies compile)', false, r.stderr?.toString().slice(0, 200) ?? `exit ${r.status}`);
    }
  }
  {
    const r = tsx('apps/api/scripts/nesting-validator-smoke.ts');
    if (r.status === 0) {
      record('T7.1', 'nesting-validator-smoke (depth + count limits)', true);
    } else {
      record('T7.1', 'nesting-validator-smoke (depth + count limits)', false, r.stderr?.toString().slice(0, 200) ?? `exit ${r.status}`);
    }
  }
}

// ─── T7.2 — All 12 built-in presets validate ───────────────────────────────
function t72() {
  const r = tsx('tests/swarm-composer/validate-presets.ts');
  if (r.status !== 0) {
    record('T7.2', 'preset-validation-subprocess', false, r.stderr?.toString().slice(0, 200) ?? `exit ${r.status}`);
    return;
  }
  const results = JSON.parse(r.stdout.toString());
  for (const p of results) {
    record('T7.2', `preset:${p.id}`, p.zodOk && p.nestOk, p.zodErr ?? p.nestErr);
  }
}

// ─── T7.3 — Backwards-compat for flat configs without `kind` ───────────────
function t73() {
  const r = tsx('tests/swarm-composer/check-flat-bc.ts');
  if (r.status !== 0) {
    record('T7.3', 'flat-config-bc', false, r.stderr?.toString().slice(0, 200) ?? `exit ${r.status}`);
    return;
  }
  const data = JSON.parse(r.stdout.toString());
  if (data.ok) {
    record('T7.3', 'flat-config-bc (parses + kind defaulted to agent)', true);
  } else {
    record('T7.3', 'flat-config-bc (parses + kind defaulted to agent)', false, data.err ?? `kind=${data.kind}`);
  }
}

// ─── T7.4 — Token rollup with kind discriminator ───────────────────────────
function t74() {
  const r = tsx('tests/swarm-composer/check-token-rollup.ts');
  if (r.status !== 0) {
    record('T7.4', 'token-rollup', false, r.stderr?.toString().slice(0, 200) ?? `exit ${r.status}`);
    return;
  }
  const data = JSON.parse(r.stdout.toString());
  if (data.ok) {
    record('T7.4', 'token-rollup-excludes-rollup-rows (leaf-only sum=150)', true);
  } else {
    record('T7.4', 'token-rollup-excludes-rollup-rows (leaf-only sum=150)', false, `expected 150, got ${data.sum}`);
  }
}

// ─── T7.5 — VB.NET verify regex + skipCompile ──────────────────────────────
function t75() {
  const r = tsx('tests/swarm-composer/check-vb-verify.ts');
  if (r.status !== 0) {
    record('T7.5', 'vb-net-verify', false, r.stderr?.toString().slice(0, 200) ?? `exit ${r.status}`);
    return;
  }
  const data = JSON.parse(r.stdout.toString());
  if (data.badFlags >= 2) {
    record('T7.5', 'vb-regex-catches-csharp-isms', true);
  } else {
    record('T7.5', 'vb-regex-catches-csharp-isms', false, `expected >=2 flags, got ${data.badFlags}`);
  }
  if (data.goodFlags === 0) {
    record('T7.5', 'vb-regex-allows-clean-vb', true);
  } else {
    record('T7.5', 'vb-regex-allows-clean-vb', false, `unexpected flags: ${data.goodFlags}`);
  }
}

// ─── Driver ─────────────────────────────────────────────────────────────────
function main() {
  console.log('Wave 7 verification suite');
  console.log('=========================');

  t71();
  t72();
  t73();
  t74();
  t75();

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

main();
